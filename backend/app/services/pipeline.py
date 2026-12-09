"""
One ingest path for both channels:

  HTTP   POST /api/v1/telemetry/ingest  (run in a worker thread by the route)
  BRIDGE USB serial reader thread        (no HTTP hop)

``process`` does all blocking work (SQLite, rules, capacity-test integration) and returns
what has to be broadcast; ``broadcast`` sends it from the event loop.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.schemas.telemetry import TelemetryPacketV1
from app.services.capacity_tests import Sample
from app.telemetry.ingestion import IngestionResult, alert_message, group_voltages_of


@dataclass
class PipelineOutcome:
    result: IngestionResult
    messages: List[Dict[str, Any]] = field(default_factory=list)  # {"event", "data"}


class TelemetryPipeline:
    def __init__(self, store: Any) -> None:
        self.store = store

    def process(self, packet: TelemetryPacketV1, channel: str) -> PipelineOutcome:
        store = self.store
        db: Session = store.session_factory()
        try:
            result = store.ingestion.ingest_packet(packet, db, channel=channel)
        finally:
            db.close()
        outcome = PipelineOutcome(result=result)
        if not result.accepted or result.snapshot is None:
            return outcome

        snap = result.snapshot
        store.link_monitor.note_frame(channel)
        store.bms_adapter.update(snap.get("bms"), snap["received_at"])
        outcome.messages.append({"event": "telemetry", "data": snap})
        for rule in result.new_alerts:
            outcome.messages.append({"event": "diagnostic_alert", "data": alert_message(rule, packet.source.value)})

        # Pack temperature probes: cell probes, or the DALY's NTC probes in a build without them.
        cell_temps = [
            float(v) for k in settings.thresholds.pack_probe_keys if (v := packet.temperatures.get(k)) is not None
        ]
        # Capacity-test progress and results reach the dashboard through the service's
        # listeners (registered in the app lifespan), whichever thread ends the test.
        store.capacity.on_sample(
            Sample(
                ts_ms=int(result.effective_ts_ms or 0),
                pack_voltage=snap.get("pack_voltage"),
                pack_current=snap.get("pack_current"),
                group_voltages=snap.get("group_voltages"),
                cell_temps=cell_temps,
                critical_rule_ids=[r.id for r in result.triggered_rules if r.state == "CRITICAL"],
                source=packet.source.value,
                dsg_mos=packet.bms.dsg_mos if packet.bms is not None else None,
                device_id=packet.device_id,
                sequence=packet.sequence,
                uptime_ms=packet.uptime_ms,
                bms_protection_flags=tuple(
                    str(f) for f in (packet.bms.protection_flags if packet.bms is not None else []) if f
                ),
                bms_fault_code=packet.bms.fault_code if packet.bms is not None else None,
            )
        )
        return outcome

    async def broadcast(self, outcome: PipelineOutcome) -> None:
        for message in outcome.messages:
            await self.store.ws_hub.broadcast(message["event"], message["data"])


BroadcastFn = Callable[[str, Dict[str, Any]], None]
