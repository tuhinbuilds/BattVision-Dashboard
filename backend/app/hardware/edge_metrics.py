"""
Portable operating-system metrics adapter for the edge computer (Raspberry Pi 4) or a dev host.
Reads standard Linux /proc & /sysfs files when available, or os.statvfs / os.getloadavg;
explicitly returns None for unavailable metrics rather than fabricating values.
"""
from __future__ import annotations

import os
import platform
import threading
import time
from pathlib import Path
from typing import Dict, Optional

from app.config import settings
from app.hardware.base import EdgeMetricsAdapter


class PortableEdgeMetricsAdapter(EdgeMetricsAdapter):
    def __init__(self, proc_root: Path = Path("/proc"), sys_root: Path = Path("/sys")) -> None:
        self._started_at = time.monotonic()
        self._proc = proc_root
        self._sys = sys_root
        self._cpu_lock = threading.Lock()
        self._last_cpu: Optional[tuple[int, int]] = None  # (idle, total) jiffies

    # ----------------------------------------------------------- /proc readers
    def _read_cpu_times(self) -> Optional[tuple[int, int]]:
        stat = self._proc / "stat"
        try:
            first = stat.read_text(encoding="utf-8").splitlines()[0].split()
        except (OSError, IndexError):
            return None
        if not first or first[0] != "cpu":
            return None
        values = [int(x) for x in first[1:]]
        idle = values[3] + (values[4] if len(values) > 4 else 0)  # idle + iowait
        return idle, sum(values[:8])

    def cpu_percent(self) -> Optional[float]:
        """Busy % since the previous call (first call samples over 200 ms)."""
        with self._cpu_lock:
            previous = self._last_cpu
            if previous is None:
                previous = self._read_cpu_times()
                if previous is None:
                    return None
                time.sleep(0.2)
            current = self._read_cpu_times()
            if current is None:
                return None
            self._last_cpu = current
        idle = current[0] - previous[0]
        total = current[1] - previous[1]
        if total <= 0:
            return None
        return round(max(0.0, min(100.0, (1.0 - idle / total) * 100.0)), 1)

    def memory(self) -> Dict[str, Optional[float]]:
        out: Dict[str, Optional[float]] = {"total_mb": None, "available_mb": None, "used_pct": None}
        try:
            values: Dict[str, int] = {}
            for line in (self._proc / "meminfo").read_text(encoding="utf-8").splitlines():
                key, _, rest = line.partition(":")
                if rest.strip():
                    values[key.strip()] = int(rest.strip().split()[0])  # kB
        except (OSError, ValueError):
            return out
        total, avail = values.get("MemTotal"), values.get("MemAvailable")
        if total:
            out["total_mb"] = round(total / 1024.0, 1)
            if avail is not None:
                out["available_mb"] = round(avail / 1024.0, 1)
                out["used_pct"] = round((total - avail) / total * 100.0, 1)
        return out

    def soc_temperature_c(self) -> Optional[float]:
        try:
            raw = (self._sys / "class" / "thermal" / "thermal_zone0" / "temp").read_text(encoding="utf-8").strip()
            return round(float(raw) / 1000.0, 1)
        except (OSError, ValueError):
            return None

    def uptime_s(self) -> Optional[float]:
        try:
            return round(float((self._proc / "uptime").read_text(encoding="utf-8").split()[0]), 1)
        except (OSError, ValueError, IndexError):
            return None

    def disk(self) -> Dict[str, Optional[float]]:
        path = settings.database_path.parent
        try:
            st = os.statvfs(str(path if path.exists() else settings.database_path.parent.parent))
        except OSError:
            return {"total_gb": None, "free_gb": None, "used_pct": None}
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        return {
            "total_gb": round(total / 1e9, 2) if total else None,
            "free_gb": round(free / 1e9, 2),
            "used_pct": round((total - free) / total * 100.0, 1) if total else None,
        }

    def read_system(self) -> Dict[str, object]:
        """Real host metrics for GET /api/v1/system; anything unreadable is null."""
        try:
            load = [round(x, 2) for x in os.getloadavg()]
        except (OSError, AttributeError):
            load = None
        return {
            "platform": platform.system(),
            "machine": platform.machine(),
            "is_linux": platform.system() == "Linux",
            "cpu_pct": self.cpu_percent(),
            "cpu_count": os.cpu_count(),
            "load_avg": load,
            "memory": self.memory(),
            "soc_temp_c": self.soc_temperature_c(),
            "disk": self.disk(),
            "uptime_s": self.uptime_s(),
            "backend_uptime_s": int(time.monotonic() - self._started_at),
        }

    def _read_linux_cpu_temp(self) -> Optional[float]:
        thermal_path = Path("/sys/class/thermal/thermal_zone0/temp")
        if thermal_path.exists():
            try:
                raw = thermal_path.read_text(encoding="utf-8").strip()
                return round(float(raw) / 1000.0, 1)
            except (OSError, ValueError):
                return None
        return None

    def _read_linux_mem_pct(self) -> Optional[float]:
        meminfo = Path("/proc/meminfo")
        if not meminfo.exists():
            return None
        try:
            values: Dict[str, int] = {}
            for line in meminfo.read_text(encoding="utf-8").splitlines():
                parts = line.split(":")
                if len(parts) == 2:
                    key = parts[0].strip()
                    val = int(parts[1].strip().split()[0])
                    values[key] = val
            total = values.get("MemTotal")
            avail = values.get("MemAvailable")
            if total and avail is not None:
                return round(((total - avail) / total) * 100.0, 1)
        except (OSError, ValueError):
            return None
        return None

    def _read_storage_pct(self) -> Optional[float]:
        try:
            st = os.statvfs(str(settings.database_path.parent))
            total = st.f_blocks * st.f_frsize
            free = st.f_bavail * st.f_frsize
            if total > 0:
                return round(((total - free) / total) * 100.0, 1)
        except OSError:
            return None
        return None

    def _read_load_pct(self) -> Optional[float]:
        try:
            load1, _, _ = os.getloadavg()
            cpus = os.cpu_count() or 1
            return round(min(100.0, (load1 / cpus) * 100.0), 1)
        except (OSError, AttributeError):
            return None

    def read_metrics(self) -> Dict[str, object]:
        return {
            "platform": "LINUX EDGE COMPUTER" if platform.system() == "Linux" else f"DEV HOST ({platform.system()})",
            # Target edge computer from shared/hardware.json (not auto-detected from the host)
            "sbc_model": settings.hardware.edge_computer_model,
            "python_version": platform.python_version(),
            "cpu_load_pct": self._read_load_pct(),
            "memory_used_pct": self._read_linux_mem_pct(),
            "storage_used_pct": self._read_storage_pct(),
            "cpu_temp_c": self._read_linux_cpu_temp(),
            "backend_uptime_seconds": int(time.monotonic() - self._started_at),
            "internet_required": False,
        }
