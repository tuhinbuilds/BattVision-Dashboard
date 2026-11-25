"""
ESP32-S3 -> Raspberry Pi serial bridge (USB-C serial, newline-delimited JSON).

Runs in its own threads, started by the FastAPI lifespan when BV_SERIAL_PORT is set:
- reader: parses each line with LineFramedTelemetryTransport.parse_frame and hands the
  packet straight to the ingest pipeline (no HTTP hop); bad lines are counted, never fatal;
  lines with a "type" key (acks from the firmware) go to ``on_device_message``;
- reconnect: if the port cannot be opened or the cable is pulled, retries every 2 s;
- writer: ``send_command`` writes "LOAD ON <id>" / "LOAD OFF"; a heartbeat "HB" every 2 s
  lets the firmware switch the load off by itself if the Pi goes away.
"""
from __future__ import annotations

import json
import threading
import time
from typing import Any, Callable, Dict, Optional

from app.hardware.serial_transport import LineFramedTelemetryTransport, PacketParseError
from app.schemas.telemetry import TelemetryPacketV1
from app.utils.logging_config import emit_log

MAX_LINE_BYTES = 8192


class SerialBridge:
    def __init__(
        self,
        port: str,
        baud: int,
        transport: LineFramedTelemetryTransport,
        on_packet: Callable[[TelemetryPacketV1], None],
        on_bad_line: Callable[[str], None],
        on_port_state: Callable[[bool], None],
        on_device_message: Callable[[Dict[str, Any]], None] = lambda _m: None,
        reconnect_s: float = 2.0,
        heartbeat_s: float = 2.0,
        serial_factory: Optional[Callable[..., Any]] = None,
    ) -> None:
        self.port = port
        self.baud = baud
        self.transport = transport
        self.on_packet = on_packet
        self.on_bad_line = on_bad_line
        self.on_port_state = on_port_state
        self.on_device_message = on_device_message
        self.reconnect_s = reconnect_s
        self.heartbeat_s = heartbeat_s
        self._serial_factory = serial_factory
        self._serial: Any = None
        self._write_lock = threading.Lock()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        self.bad_lines = 0
        self.frames = 0
        self.commands_sent = 0
        self.last_error: Optional[str] = None

    # ------------------------------------------------------------- lifecycle
    def start(self) -> None:
        self._stop.clear()
        for target, name in ((self._run_reader, "bv-serial-reader"), (self._run_heartbeat, "bv-serial-heartbeat")):
            thread = threading.Thread(target=target, name=name, daemon=True)
            thread.start()
            self._threads.append(thread)
        emit_log("SERIAL", f"Serial bridge started on {self.port} at {self.baud} baud")

    def stop(self) -> None:
        self._stop.set()
        self._close()
        for thread in self._threads:
            thread.join(timeout=3)
        self._threads.clear()

    @property
    def is_open(self) -> bool:
        return self._serial is not None

    # ---------------------------------------------------------------- serial
    def _open(self) -> bool:
        try:
            if self._serial_factory is not None:
                handle = self._serial_factory(self.port, self.baud)
            else:
                import serial  # pyserial

                handle = serial.Serial(self.port, self.baud, timeout=0.5, write_timeout=1.0)
        except Exception as exc:  # noqa: BLE001 - missing device, permissions, busy port
            self.last_error = f"Cannot open {self.port}: {exc}"
            return False
        # Bytes queued before the port was opened usually start in the middle of a line; drop
        # them so every (re)plug does not count a bad frame.
        reset = getattr(handle, "reset_input_buffer", None)
        if callable(reset):
            try:
                reset()
            except Exception:  # noqa: BLE001
                pass
        self._serial = handle
        self.last_error = None
        self.transport._connected = True  # noqa: SLF001 - transport health reflects the port
        self.on_port_state(True)
        emit_log("SERIAL", f"Opened {self.port}")
        # Heartbeat at once: the firmware refuses LOAD ON until it has seen a recent HB.
        self.send_command("HB")
        # Ask for the firmware status line (I2C scan, DS18B20 roles, calibrations): its BOOT line
        # was probably sent before this port was opened. Older firmware acks UNKNOWN_COMMAND.
        self.send_command("STATUS")
        return True

    def _close(self) -> None:
        handle, self._serial = self._serial, None
        if handle is not None:
            try:
                handle.close()
            except Exception:  # noqa: BLE001
                pass
            self.transport.mark_disconnected("Serial port closed")
            self.on_port_state(False)

    def send_command(self, command: str) -> bool:
        """Writes one command line. Returns False when the port is not open or the write fails."""
        line = (command.strip() + "\n").encode("ascii", errors="replace")
        with self._write_lock:
            handle = self._serial
            if handle is None:
                return False
            try:
                # No flush(): on POSIX it is tcdrain(), which blocks until the other end has
                # read the bytes. A stalled ESP32 must never hang the backend; the write
                # itself is bounded by write_timeout.
                handle.write(line)
            except Exception as exc:  # noqa: BLE001
                self.last_error = f"Write failed: {exc}"
                return False
        self.commands_sent += 1
        return True

    # --------------------------------------------------------------- threads
    def _run_heartbeat(self) -> None:
        while not self._stop.wait(self.heartbeat_s):
            if self._serial is not None:
                self.send_command("HB")

    def _run_reader(self) -> None:
        buffer = b""
        was_open_logged = False
        while not self._stop.is_set():
            if self._serial is None:
                if not self._open():
                    if not was_open_logged:
                        emit_log("SERIAL", self.last_error or "Serial port unavailable", level="WARNING")
                        was_open_logged = True
                    self._stop.wait(self.reconnect_s)
                    continue
                was_open_logged = False
                buffer = b""
            try:
                chunk = self._serial.read(512)
            except Exception as exc:  # noqa: BLE001 - cable pulled, device reset
                self.last_error = f"Read failed: {exc}"
                emit_log("SERIAL", f"{self.port} lost: {exc}; retrying every {self.reconnect_s:.0f} s", level="WARNING")
                self._close()
                continue
            if not chunk:
                continue
            buffer += chunk
            while b"\n" in buffer:
                raw, buffer = buffer.split(b"\n", 1)
                self._handle_line(raw)
            if len(buffer) > MAX_LINE_BYTES:
                buffer = b""
                self._bad("Line too long")

    def _bad(self, reason: str) -> None:
        self.bad_lines += 1
        try:
            self.on_bad_line(reason)
        except Exception:  # noqa: BLE001
            pass

    def _handle_line(self, raw: bytes) -> None:
        text = raw.decode("utf-8", errors="replace").strip()
        if not text:
            return
        # Non-telemetry messages from the firmware (acks, boot banners as JSON)
        if text.startswith("{") and '"type"' in text:
            try:
                message = json.loads(text)
            except json.JSONDecodeError:
                message = None
            if isinstance(message, dict) and "type" in message and "sequence" not in message:
                try:
                    self.on_device_message(message)
                except Exception as exc:  # noqa: BLE001
                    emit_log("SERIAL", f"Device message handler failed: {exc}", level="WARNING")
                return
        try:
            packet = self.transport.parse_frame(text)
        except PacketParseError as exc:
            self._bad(str(exc)[:200])
            return
        self.frames += 1
        try:
            self.on_packet(packet)
        except Exception as exc:  # noqa: BLE001 - storage problems must not kill the reader
            self._bad(f"Ingest failed: {exc}")

    def health(self) -> Dict[str, Any]:
        return {
            "port": self.port,
            "baud": self.baud,
            "open": self.is_open,
            "frames": self.frames,
            "bad_lines": self.bad_lines,
            "commands_sent": self.commands_sent,
            "last_error": self.last_error,
        }
