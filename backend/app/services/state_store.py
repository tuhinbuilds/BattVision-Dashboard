"""Backend runtime state: services, adapters and the WebSocket hub (one instance per app)."""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from sqlalchemy.orm import Session

from app.communication.ws_manager import WebSocketHub
from app.config import settings
from app.utils.logging_config import emit_log
from app.diagnostics.alert_rules import AlertRuleEngine, AlertRuleTracker
from app.hardware.bms_adapter import DalySmartBMSAdapter
from app.hardware.edge_metrics import PortableEdgeMetricsAdapter
from app.hardware.serial_transport import LineFramedTelemetryTransport
from app.ml.health_services import RemainingUsefulLifeService, StateOfHealthService
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.schemas.telemetry import DataSourceType
from app.services.capacity_tests import CapacityTestService
from app.services.link_monitor import LinkMonitor
from app.telemetry.ingestion import TelemetryIngestionService
from app.telemetry.soc_service import CoulombCountingSoCService
from app.utils.clock import backend_clock


class BackendStateStore:
    def __init__(self) -> None:
        from app.database.connection import SessionLocal

        self.reset(SessionLocal)

    def reset(self, session_factory: Callable[[], Session]) -> None:
        """Fresh runtime state (used at app creation and by tests)."""
        from app.services.pipeline import TelemetryPipeline

        self.session_factory = session_factory
        self.clock = backend_clock
        self.ws_hub = WebSocketHub()
        self.bms_adapter = DalySmartBMSAdapter()
        self.edge_metrics = PortableEdgeMetricsAdapter()
        self.link_monitor = LinkMonitor()
        self.serial_transport = LineFramedTelemetryTransport(
            transport_name="ESP32_SERIAL_TRANSPORT",
            source_type=DataSourceType.SERIAL_HARDWARE,
            port_label=settings.hardware.serial_port,
            baud_label=str(settings.hardware.serial_baud_rate),
        )
        self.bridge: Optional[Any] = None  # SerialBridge when BV_SERIAL_PORT is set
        self.soc_service = CoulombCountingSoCService()
        self.alert_rules = AlertRuleTracker(AlertRuleEngine(settings.thresholds, settings.battery))
        self.ml_engine = EdgeMLInferenceEngine()
        self.soh_service = StateOfHealthService()
        self.rul_service = RemainingUsefulLifeService()
        self.ingestion = TelemetryIngestionService(
            soc_service=self.soc_service,
            rules=self.alert_rules,
            clock=self.clock,
        )
        self.capacity = CapacityTestService(
            session_factory=lambda: self.session_factory(),
            clock=self.clock,
            send_command=self.send_command,
            bridge_connected=self.bridge_connected,
        )
        self.pipeline = TelemetryPipeline(self)
        # Latest firmware status line ({"type": "status", ...}: I2C scan, DS18B20 ROMs and roles,
        # INA226 calibration, ACS758 zero, DALY counters), with the time it arrived.
        self.device_status: Optional[Dict[str, Any]] = None

    def on_device_message(self, message: Dict[str, Any]) -> None:
        """Firmware lines with a "type": status lines are kept, the rest go to the capacity test."""
        if message.get("type") == "status":
            self.device_status = {**message, "received_at": self.clock.now().isoformat()}
            emit_log("SERIAL", f"Firmware status ({message.get('event', '?')}): {message.get('firmware', '?')}")
            return
        self.capacity.on_device_message(message)

    def send_command(self, command: str) -> bool:
        return bool(self.bridge is not None and self.bridge.send_command(command))

    def bridge_connected(self) -> bool:
        return bool(self.bridge is not None and self.bridge.is_open)


state_store = BackendStateStore()
