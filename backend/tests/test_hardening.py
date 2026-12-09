"""Prompt 2: validation, security, integrity, history, serial bridge, capacity tests, time sync."""
from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

import pytest

from app.communication.ws_manager import WebSocketHub
from app.config import settings
from app.schemas.telemetry import TelemetryPacketV1
from app.database.models import TelemetryRecordORM
from app.services import history
from app.services.state_store import state_store
from app.telemetry.ingestion import IngestionError
from app.utils.clock import backend_clock

T0 = datetime(2026, 11, 20, 10, 0, 0, tzinfo=timezone.utc)


def packet(
    seq: int,
    ts: Optional[datetime] = None,
    v: Optional[float] = 13.0,
    i: Optional[float] = -5.2,  # canonical: + = charge, - = discharge
    device: str = "BV-TEST",
    groups: Any = "auto",
    temps: Optional[Dict[str, Optional[float]]] = None,
    version: str = "1.0",
    source: str = "SIMULATION",
    **extra: Any,
) -> Dict[str, Any]:
    pkt: Dict[str, Any] = {
        "schema_version": version,
        "device_id": device,
        "sequence": seq,
        "source": source,
        "pack_voltage": v,
        "pack_current": i,
        "current_convention": "POSITIVE_CHARGE_NEGATIVE_DISCHARGE",
        "temperatures": temps or {"TEMP-01": 30.0, "TEMP-02": 31.0, "TEMP-03": 29.0, "TEMP-04": 26.0},
        "accelerometer": {"x": 0.0, "y": 0.0, "z": 1.0},
        "gyroscope": {"x": 0.0, "y": 0.0, "z": 0.0},
    }
    if ts is not None:
        pkt["timestamp"] = ts.isoformat()
    if groups == "auto":
        pkt["cell_voltages"] = None if v is None else [round(v / 4, 4)] * 4
    elif groups is not None:
        pkt["cell_voltages"] = groups
    pkt.update(extra)
    return pkt


def ingest(client, pkt) -> Any:
    return client.post("/api/v1/telemetry/ingest", json=pkt)


# ------------------------------------------------------------------ validation
def test_nan_and_infinity_are_rejected_with_422_and_counted(client):
    raw = json.dumps(packet(1, T0)).replace('"pack_voltage": 13.0', '"pack_voltage": NaN')
    assert "NaN" in raw
    res = client.post("/api/v1/telemetry/ingest", content=raw, headers={"content-type": "application/json"})
    assert res.status_code == 422
    raw_inf = json.dumps(packet(2, T0, temps={"TEMP-01": float("inf")}))
    assert "Infinity" in raw_inf
    assert client.post("/api/v1/telemetry/ingest", content=raw_inf, headers={"content-type": "application/json"}).status_code == 422
    status = client.get("/api/v1/status").json()
    assert status["ingestion_stats"]["rejected"] == 2
    assert status["ingestion_stats"]["accepted"] == 0
    # nothing advanced: SoC never initialised, no row stored
    assert status["soc"]["soc_pct"] is None
    assert client.get("/api/v1/telemetry/history").json()["record_count"] == 0


def test_huge_sequence_is_rejected(client):
    assert ingest(client, packet(2**70, T0)).status_code == 422
    assert ingest(client, packet(2**53 + 1, T0)).status_code == 422
    assert ingest(client, packet(2**53, T0)).status_code == 200


def test_naive_and_aware_timestamps_do_not_500(client):
    aware = packet(1, T0, state_of_charge=80.0)
    naive = packet(2, None, state_of_charge=None)
    naive["timestamp"] = (T0 + timedelta(seconds=1)).replace(tzinfo=None).isoformat()
    zulu = packet(3, None)
    zulu["timestamp"] = (T0 + timedelta(seconds=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    for p in (aware, naive, zulu):
        assert ingest(client, p).status_code == 200
    rows = client.get("/api/v1/telemetry/history").json()["records"]
    assert [r["timestamp"] for r in rows] == [
        T0.isoformat(),
        (T0 + timedelta(seconds=1)).isoformat(),
        (T0 + timedelta(seconds=2)).isoformat(),
    ]
    soc = client.get("/api/v1/status").json()["soc"]["soc_pct"]
    assert soc is not None and soc < 80.0  # integrated across the mixed formats


def test_received_at_is_stamped_and_used_when_device_has_no_clock(client):
    before = datetime.now(timezone.utc) - timedelta(seconds=1)
    ingest(client, packet(1, datetime(1970, 1, 1, tzinfo=timezone.utc)))
    ingest(client, packet(2, None, version="1.1", uptime_ms=1234))
    rows = client.get("/api/v1/telemetry/history").json()["records"]
    for row in rows:
        received = datetime.fromisoformat(row["received_at"])
        assert received >= before
        assert row["timestamp"] == row["received_at"]  # effective time = receive time
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["uptime_ms"] == 1234 and latest["device_timestamp"] is None


def test_v10_still_needs_a_timestamp_v11_does_not(client):
    assert ingest(client, packet(1, None, version="1.0")).status_code == 422
    assert ingest(client, packet(2, None, version="1.1")).status_code == 200


def test_soc_does_not_advance_when_the_insert_fails(client, monkeypatch):
    assert ingest(client, packet(1, T0, i=-6.0, state_of_charge=50.0)).status_code == 200
    before = client.get("/api/v1/status").json()["soc"]["soc_pct"]
    from sqlalchemy.orm import Session

    def boom(self):  # noqa: ANN001
        raise RuntimeError("disk full")

    monkeypatch.setattr(Session, "commit", boom)
    res = client.post("/api/v1/telemetry/ingest", json=packet(2, T0 + timedelta(seconds=5), i=-6.0))
    monkeypatch.undo()
    assert res.status_code == 503
    status = client.get("/api/v1/status").json()
    assert status["soc"]["soc_pct"] == before
    assert status["ingestion_stats"]["rejected"] == 1
    # the next packet integrates from the last COMMITTED sample, not the failed one
    assert ingest(client, packet(2, T0 + timedelta(seconds=5), i=-6.0)).status_code == 200
    after = client.get("/api/v1/status").json()["soc"]["soc_pct"]
    assert after == pytest.approx(before - 6.0 * (5 / 3600) / 18.0 * 100, abs=0.006)  # API rounds to 0.01 %


def test_ingestion_error_type_is_raised_on_storage_failure():
    assert issubclass(IngestionError, RuntimeError)


# -------------------------------------------------------------------- security
def test_foreign_cors_origin_is_refused(client):
    evil = client.options(
        "/api/v1/health",
        headers={"Origin": "http://evil.example", "Access-Control-Request-Method": "GET"},
    )
    assert "access-control-allow-origin" not in evil.headers
    simple = client.get("/api/v1/health", headers={"Origin": "http://evil.example"})
    assert "access-control-allow-origin" not in simple.headers
    ok = client.get("/api/v1/health", headers={"Origin": "http://localhost:5173"})
    assert ok.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "access-control-allow-credentials" not in ok.headers


def test_websocket_checks_origin(client):
    from starlette.websockets import WebSocketDisconnect

    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/telemetry", headers={"Origin": "http://evil.example"}) as ws:
            ws.receive_json()
    with client.websocket_connect("/ws/telemetry", headers={"Origin": "http://localhost:5173"}) as ws:
        assert ws.receive_json()["event"] == "backend_status"
    # same-origin (dashboard served by the Pi itself)
    with client.websocket_connect("/ws/telemetry", headers={"Origin": "http://testserver"}) as ws:
        assert ws.receive_json()["event"] == "backend_status"


def test_non_local_ingest_is_refused_by_default(make_client):
    lan = make_client(client=("192.168.4.23", 40000))
    res = ingest(lan, packet(1, T0))
    assert res.status_code == 403
    assert lan.get("/api/v1/status").json()["ingestion_stats"]["rejected"] == 1


def test_lan_ingest_flag_allows_the_simulated_sender(make_client):
    import dataclasses

    original = settings.runtime
    object.__setattr__(settings, "runtime", dataclasses.replace(original, allow_lan_ingest=True))
    try:
        lan = make_client(client=("192.168.4.23", 40000))
        assert ingest(lan, packet(1, T0)).status_code == 200
    finally:
        object.__setattr__(settings, "runtime", original)


def test_serial_hardware_packets_are_refused_over_http(client):
    res = ingest(client, packet(1, T0, source="SERIAL_HARDWARE"))
    assert res.status_code == 403
    assert "bridge" in res.json()["detail"]


def test_health_has_no_database_path_and_a_real_db_check(client, monkeypatch):
    body = client.get("/api/v1/health").json()
    assert "database_path" not in body
    assert body["database_connected"] is True
    assert all("battvision.db" not in str(v) for v in body.values())
    import app.api.routes as routes

    monkeypatch.setattr(routes, "check_database", lambda _factory: False)
    body = client.get("/api/v1/health").json()
    assert body["database_connected"] is False and body["status"] == "DEGRADED"


# ------------------------------------------------------------------- integrity
def test_events_from_two_devices_do_not_collide(client, rule_clock):
    hot = {"TEMP-01": 48.0, "TEMP-02": 44.0, "TEMP-03": 44.0, "TEMP-04": 44.0}
    assert ingest(client, packet(7, T0, device="ESP-A", temps=hot)).status_code == 200
    assert ingest(client, packet(7, T0, device="ESP-B", temps=hot)).status_code == 200
    rule_clock.advance(10.0)  # temperature debounce
    assert ingest(client, packet(8, T0 + timedelta(seconds=10), device="ESP-A", temps=hot)).status_code == 200
    assert ingest(client, packet(8, T0 + timedelta(seconds=10), device="ESP-B", temps=hot)).status_code == 200
    events = client.get("/api/v1/diagnostics/events").json()["stored_events"]
    ids = [e["event_id"] for e in events if e["rule_id"] == "TEMP_PACK"]
    assert len(ids) == 2 and len(set(ids)) == 2
    assert any("ESP-A" in i for i in ids) and any("ESP-B" in i for i in ids)


def test_events_are_stored_on_transitions_only(client, rule_clock):
    hot = {"TEMP-01": 48.0, "TEMP-02": 44.0, "TEMP-03": 44.0, "TEMP-04": 44.0}
    seq = 0
    for _ in range(12):  # 12 s above 45 degC: raised once after the 10 s debounce
        seq += 1
        ingest(client, packet(seq, T0 + timedelta(seconds=seq), temps=hot))
        rule_clock.advance(1.0)
    seq += 1
    ingest(client, packet(seq, T0 + timedelta(seconds=seq)))  # 31 degC: clears (below 42 degC)
    for _ in range(11):  # and fires again
        rule_clock.advance(1.0)
        seq += 1
        ingest(client, packet(seq, T0 + timedelta(seconds=seq), temps=hot))
    events = client.get("/api/v1/diagnostics/events").json()["stored_events"]
    assert [e["rule_id"] for e in events].count("TEMP_PACK") == 2


def test_logs_return_the_real_count(client):
    body = client.get("/api/v1/logs?limit=300&category=NOPE_NOT_A_CATEGORY").json()
    assert body["count"] == 0 and body["logs"] == []
    body = client.get("/api/v1/logs?limit=300").json()
    assert body["count"] == len(body["logs"])


def test_since_is_compared_as_a_time(client):
    for k in range(3):
        ingest(client, packet(k + 1, T0 + timedelta(minutes=k)))
    # Same instant written three ways: ISO with offset, Zulu, epoch ms
    cut = T0 + timedelta(minutes=1)
    for since in (
        cut.astimezone(timezone(timedelta(hours=5, minutes=30))).isoformat(),
        cut.strftime("%Y-%m-%dT%H:%M:%SZ"),
        str(int(cut.timestamp() * 1000)),
    ):
        rows = client.get("/api/v1/telemetry/history", params={"since": since}).json()["records"]
        assert [r["sequence"] for r in rows] == [2, 3], since
    assert client.get("/api/v1/telemetry/history", params={"since": "garbage"}).status_code == 422


def test_broadcast_is_concurrent_and_drops_a_slow_client():
    class FakeWs:
        def __init__(self, delay: float) -> None:
            self.delay = delay
            self.received = []
            self.closed = False

        async def send_json(self, message):
            await asyncio.sleep(self.delay)
            self.received.append(message)

        async def close(self):
            self.closed = True

    async def scenario():
        hub = WebSocketHub()
        fast, slow = FakeWs(0.0), FakeWs(30.0)
        hub._connections.extend([fast, slow])  # noqa: SLF001
        started = time.monotonic()
        await hub.broadcast("telemetry", {"x": 1})
        return hub, fast, slow, time.monotonic() - started

    hub, fast, slow, elapsed = asyncio.run(scenario())
    assert elapsed < settings.runtime.ws_send_timeout_seconds + 1.0
    assert fast.received and not slow.received
    assert hub.client_count == 1 and slow.closed


# ---------------------------------------------------------------- history / cycles
def synthetic_session(client, start: datetime = T0) -> None:
    """10 min discharge at ~5.2 A, 2 min rest, 5 min charge at -5 A (1 Hz)."""
    seq = 0
    v = 13.2
    for s in range(600):
        seq += 1
        v -= 0.001
        ingest(client, packet(seq, start + timedelta(seconds=s), v=round(v, 3), i=-5.2, state_of_charge=90.0 if seq == 1 else None))
    for s in range(600, 720):
        seq += 1
        ingest(client, packet(seq, start + timedelta(seconds=s), v=13.1, i=0.0))
    for s in range(720, 1020):
        seq += 1
        ingest(client, packet(seq, start + timedelta(seconds=s), v=13.6, i=5.0,
                              temps={"TEMP-01": 33.0, "TEMP-02": 34.0, "TEMP-03": 27.0, "TEMP-04": 26.0}))


def test_aggregate_and_cycles_for_a_synthetic_session(client, test_engine):
    synthetic_session(client)
    from_ms = int(T0.timestamp() * 1000)
    to_ms = from_ms + 17 * 60_000
    agg = client.get("/api/v1/history/aggregate", params={"from": from_ms, "to": to_ms, "bucket": 60}).json()
    assert agg["sources"] == ["raw"]
    assert len(agg["points"]) == 17
    first = agg["points"][0]
    assert first["sample_count"] == 60
    assert first["pack_current"]["mean"] == pytest.approx(-5.2)
    assert first["pack_voltage"]["max"] > first["pack_voltage"]["min"]
    assert first["T1"]["mean"] == pytest.approx(30.0)
    assert first["imbalance_mv"]["mean"] == pytest.approx(0.0)
    assert agg["points"][-1]["pack_current"]["mean"] == pytest.approx(5.0)

    cycles = client.get("/api/v1/cycles", params={"from": from_ms, "to": to_ms}).json()
    assert [s["type"] for s in cycles["sessions"]] == ["DISCHARGE", "CHARGE"]
    dis, chg = cycles["sessions"]
    assert dis["ah"] == pytest.approx(5.2 * 599 / 3600, rel=0.01)
    assert dis["wh"] == pytest.approx(dis["ah"] * 12.9, rel=0.03)
    assert dis["duration_s"] == pytest.approx(599)
    assert dis["mean_current_a"] == pytest.approx(-5.2)  # signed canonical; ah is a magnitude
    # all four probes are pack probes (the DALY NTCs); no probe sits on a heatsink in this build
    assert dis["max_cell_temp_c"] == 31.0 and dis["max_heatsink_temp_c"] is None
    assert chg["ah"] == pytest.approx(5.0 * 299 / 3600, rel=0.01)
    assert chg["mean_current_a"] == pytest.approx(5.0)
    assert chg["max_cell_temp_c"] == 34.0
    assert cycles["lifetime"]["discharge_ah"] == pytest.approx(dis["ah"], rel=0.01)
    assert cycles["lifetime"]["equivalent_full_cycles"] == pytest.approx(dis["ah"] / 18.0, rel=0.01)

    # Roll up into minutes and drop the raw rows: long-range history must survive.
    from sqlalchemy.orm import sessionmaker

    db = sessionmaker(bind=test_engine)()
    try:
        now_ms = to_ms + 365 * 86_400_000
        result = history.run_maintenance(db, now_ms, retention_days=30)
        assert result["minutes_written"] == 17
        assert result["raw_rows_deleted"] == 1020
        assert db.query(TelemetryRecordORM).count() == 0
    finally:
        db.close()
    agg_old = client.get("/api/v1/history/aggregate", params={"from": from_ms, "to": to_ms, "bucket": 300}).json()
    assert agg_old["sources"] == ["minute"]
    assert agg_old["points"][0]["sample_count"] == 300
    assert agg_old["points"][0]["pack_current"]["mean"] == pytest.approx(-5.2)
    assert agg_old["points"][0]["pack_voltage"]["max"] == pytest.approx(first["pack_voltage"]["max"])
    lifetime = client.get("/api/v1/cycles", params={"from": from_ms, "to": to_ms}).json()["lifetime"]
    assert lifetime["discharge_ah"] == pytest.approx(dis["ah"], rel=0.01)


def test_aggregate_limits(client):
    assert client.get("/api/v1/history/aggregate", params={"from": 0, "to": 10_000_000_000, "bucket": 1}).status_code == 422
    assert client.get("/api/v1/history/aggregate", params={"from": 2000, "to": 1000}).status_code == 422
    empty = client.get("/api/v1/history/aggregate").json()
    assert empty["points"] == []


def test_retention_keeps_recent_raw_rows(client, test_engine):
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now - timedelta(days=40)))
    ingest(client, packet(2, now - timedelta(minutes=5)))
    from sqlalchemy.orm import sessionmaker

    db = sessionmaker(bind=test_engine)()
    try:
        result = history.run_maintenance(db, int(now.timestamp() * 1000), retention_days=30)
        assert result["raw_rows_deleted"] == 1
        assert [r.sequence for r in db.query(TelemetryRecordORM).all()] == [2]
    finally:
        db.close()


def test_system_endpoint_reports_real_or_null_metrics(client):
    body = client.get("/api/v1/system").json()
    for key in ("cpu_pct", "memory", "soc_temp_c", "disk", "uptime_s", "backend_uptime_s", "time_sync"):
        assert key in body
    if not body["is_linux"]:
        assert body["soc_temp_c"] is None and body["uptime_s"] is None


# -------------------------------------------------------------------- time sync
def test_time_sync_applies_an_offset_only_above_two_minutes(client):
    now_ms = int(time.time() * 1000)
    small = client.post("/api/v1/time/sync", json={"client_epoch_ms": now_ms + 30_000}).json()
    assert small["offset_applied"] is False and small["offset_ms"] == 0
    big = client.post("/api/v1/time/sync", json={"client_epoch_ms": now_ms + 3_600_000}).json()
    assert big["offset_applied"] is True and abs(big["offset_ms"] - 3_600_000) < 5_000
    ingest(client, packet(1, None, version="1.1"))
    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    received = datetime.fromisoformat(row["received_at"])
    assert abs((received - datetime.now(timezone.utc)).total_seconds() - 3600) < 5
    assert client.post("/api/v1/time/sync", json={"client_epoch_ms": 1000}).status_code == 422
    assert client.get("/api/v1/status").json()["time_sync"]["offset_applied"] is True


# ---------------------------------------------------------------- packet 1.1 / BMS
def test_v11_fields_and_daly_adapter(client):
    bms = {"cell_voltages": [3.30, 3.31, 3.30, 3.29], "soc": 81.0, "chg_mos": True, "dsg_mos": True,
           "protection_flags": [], "cycles": 12, "ntc": [27.0, 27.5]}
    assert client.get("/api/v1/status").json()["bms"]["status"] == "NOT_CONFIGURED"
    res = ingest(client, packet(1, None, version="1.1", groups=None, group_voltages=[3.3, 3.31, 3.3, 3.29],
                                current_acs758=5.25, load_on=True, uptime_ms=5000, bms=bms))
    assert res.status_code == 200
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["group_voltages"] == [3.3, 3.31, 3.3, 3.29] == latest["cell_voltages"]
    assert latest["imbalance_mv"] == pytest.approx(20.0)
    assert latest["current_acs758"] == 5.25 and latest["load_on"] is True
    status = client.get("/api/v1/status").json()["bms"]
    assert status["status"] == "CONNECTED" and status["latest"]["cycles"] == 12
    sensors = {s["sensor_id"]: s for s in client.get("/api/v1/sensors").json()["sensors"]}
    # As built there is no ACS758: whatever a packet carries, the sensor reports NOT_FITTED.
    assert sensors["ACS758-50B"]["fitted"] is False and sensors["ACS758-50B"]["status"] == "NOT_FITTED"
    assert sensors["ACS758-50B"]["last_value"] is None
    assert sensors["DALY"]["status"] == "CONNECTED" and sensors["DALY"]["fitted"] is True
    # a nulled-out BMS block does not count as a frame
    ingest(client, packet(2, None, version="1.1", bms={"cell_voltages": [None, None, None, None]}))
    assert client.get("/api/v1/status").json()["bms"]["frames_received"] == 1


def test_daly_soc_seeds_an_uninitialised_coulomb_counter(client):
    """Firmware packets carry no state_of_charge; the DALY's SoC is the starting point."""
    ingest(client, packet(1, None, version="1.1", bms={"cell_voltages": [None, None, None, None], "soc": 90.0}))
    assert client.get("/api/v1/status").json()["soc"]["soc_pct"] is None  # no DALY frame, no seed
    bms = {"cell_voltages": [3.30, 3.31, 3.30, 3.29], "soc": 81.0}
    ingest(client, packet(2, None, version="1.1", bms=bms))
    soc = client.get("/api/v1/status").json()["soc"]
    assert soc["soc_pct"] == pytest.approx(81.0, abs=0.1) and soc["calibrated"] is False
    # once running, a different DALY value does not reset the counter
    ingest(client, packet(3, None, version="1.1", bms={**bms, "soc": 20.0}))
    assert client.get("/api/v1/status").json()["soc"]["soc_pct"] == pytest.approx(81.0, abs=0.5)
    assert ingest(client, packet(4, None, version="1.1", bms={**bms, "soc": 140.0})).status_code == 422


def test_lost_link_judges_only_the_link_not_the_last_values():
    """After the Pi link timeout the last packet is history: value rules are NOT_EVALUATED."""
    from app.diagnostics.alert_rules import AlertRuleEngine
    from app.schemas.telemetry import TelemetryPacketV1
    from app.telemetry.ingestion import rule_inputs_for

    pkt = TelemetryPacketV1.model_validate(packet(1, None, v=9.9, i=-5.0, groups=[2.45, 2.48, 2.5, 2.47], version="1.1"))
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    _, state = engine.evaluate(rule_inputs_for(pkt, 1.0, None), None, 0.0)
    results, state = engine.evaluate(rule_inputs_for(pkt, 1.0, None), state, 6.0)  # past the 5 s debounce
    live = {r.id: r.state for r in results}
    assert live["CELL_UNDER_VOLTAGE"] == "CRITICAL" and live["PI_LINK"] == "PASS"
    lost = {r.id: r.state for r in engine.evaluate(rule_inputs_for(pkt, 25.0, None), state, 30.0)[0]}
    assert lost["PI_LINK"] != "PASS" and lost["PI_LINK"] != "NOT_EVALUATED"
    assert lost["CELL_UNDER_VOLTAGE"] == "NOT_EVALUATED" and lost["TEMP_PACK"] == "NOT_EVALUATED"


# --------------------------------------------------------------- serial bridge
def _wait(predicate, timeout=8.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def _read_commands(master: int, timeout: float = 4.0) -> str:
    import select

    out = b""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            out += os.read(master, 4096)
    return out.decode()


def test_bridge_stores_packets_with_received_at_and_counts_bad_lines(make_client, pty_pair):
    master, path = pty_pair
    client = make_client(serial_port=path)
    assert _wait(lambda: state_store.bridge is not None and state_store.bridge.is_open)
    line = json.dumps(packet(1, None, version="1.1", source="SERIAL_HARDWARE", uptime_ms=1000)) + "\n"
    os.write(master, b"this is not json\n")
    os.write(master, line.encode())
    os.write(master, b'{"type":"boot","fw":"0.1"}\n')
    assert _wait(lambda: client.get("/api/v1/telemetry/history").json()["record_count"] == 1)
    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    assert row["source"] == "SERIAL_HARDWARE"
    assert row["received_at"] and row["timestamp"] == row["received_at"]
    status = client.get("/api/v1/status").json()
    assert status["link"]["esp32_link"] == "CONNECTED"
    assert status["link"]["transport"] == "SERIAL"
    assert status["link"]["bad_frames"] == 1
    assert status["serial_bridge"]["bad_lines"] == 1
    assert status["ingestion_stats"]["rejected"] == 1
    # the bridge writes heartbeats
    assert "HB" in _read_commands(master, timeout=3.0)


def test_bridge_with_missing_port_reports_disconnected_and_never_crashes(make_client):
    client = make_client(serial_port="/dev/does-not-exist-bv")
    time.sleep(0.3)
    link = client.get("/api/v1/status").json()["link"]
    assert link["esp32_link"] == "DISCONNECTED" and link["pi_link_lost"] is True
    assert client.get("/api/v1/health").json()["status"] == "OK"


# ---------------------------------------------------------------- capacity tests
@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_needs_a_live_link(client):
    res = client.post("/api/v1/capacity-tests/start", json={})
    assert res.status_code == 409 and "telemetry" in res.json()["detail"]


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_auto_stops_at_cut_off_and_integrates_ah(client):
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now, v=13.2, i=0.3))
    started = client.post("/api/v1/capacity-tests/start", json={"notes": "bench"}).json()
    assert started["status"] == "RUNNING" and started["load_commanded"] is False  # no bridge: SIMULATION only
    assert client.post("/api/v1/capacity-tests/start", json={}).status_code == 409  # one at a time

    v = 13.0
    seq = 1
    for s in range(1, 500):
        seq += 1
        v = 13.0 - s * 0.0075  # reaches 10.0 V
        res = ingest(client, packet(seq, now + timedelta(seconds=s), v=round(v, 4), i=-5.0))
        assert res.status_code == 200
        if v <= 10.0:
            break
    runs = client.get("/api/v1/capacity-tests").json()
    assert runs["running"] is None
    test = runs["tests"][0]
    assert test["status"] == "COMPLETED"
    assert "Cut-off" in test["stop_reason"]
    seconds = s - 1  # integrated intervals at 5 A (the first sample after start has no predecessor)
    assert test["ah_integrated"] == pytest.approx(5.0 * seconds / 3600, rel=0.02)
    assert test["end_voltage"] <= 10.0
    assert test["soh_pct"] == pytest.approx(test["ah_integrated"] / 18.0 * 100, rel=0.01)
    assert test["mean_temp_c"] == pytest.approx(29.0)  # mean of the four pack probes (30, 31, 29, 26)
    assert test["reference_capacity_ah"] == 18.0


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_that_did_not_start_full_gives_no_soh(client):
    """Started at 60 % SoC: the Ah are stored, but they are not the pack's capacity."""
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now, v=13.2, i=0.3, state_of_charge=60.0))
    started = client.post("/api/v1/capacity-tests/start", json={}).json()
    assert started["start_soc_pct"] == pytest.approx(60.0, abs=0.5)
    seq = 1
    for s in range(1, 500):
        seq += 1
        v = 13.0 - s * 0.02
        ingest(client, packet(seq, now + timedelta(seconds=s), v=round(v, 4), i=-5.0))
        if v <= 10.0:
            break
    test = client.get("/api/v1/capacity-tests").json()["tests"][0]
    assert test["status"] == "COMPLETED" and test["soh_pct"] is None
    assert "started at 60 % SoC" in test["stop_reason"]
    detail = client.get(f"/api/v1/capacity-tests/{test['test_id']}").json()
    assert detail["soh_pct"] is None and detail["start_soc_pct"] == pytest.approx(60.0, abs=0.5)


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_stops_on_lowest_cell_and_ignores_under_voltage_critical(client):
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now))
    client.post("/api/v1/capacity-tests/start", json={})
    # lowest group at 2.55 V: under-voltage CRITICAL (< 2.60) but above the 2.5 V cut-off
    ingest(client, packet(2, now + timedelta(seconds=1), v=10.38, groups=[2.62, 2.61, 2.60, 2.55]))
    assert client.get("/api/v1/capacity-tests").json()["running"] is not None
    ingest(client, packet(3, now + timedelta(seconds=2), v=10.15, groups=[2.56, 2.55, 2.54, 2.50]))
    test = client.get("/api/v1/capacity-tests").json()["tests"][0]
    assert test["status"] == "COMPLETED" and "lowest cell" in test["stop_reason"]


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_aborts_on_critical_alert_and_operator_stop(client, rule_clock):
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now))
    client.post("/api/v1/capacity-tests/start", json={})
    hot = {"TEMP-01": 56.0, "TEMP-02": 31.0, "TEMP-03": 29.0, "TEMP-04": 26.0}
    ingest(client, packet(2, now + timedelta(seconds=1), temps=hot))
    assert client.get("/api/v1/capacity-tests").json()["running"] is not None  # not yet: 10 s debounce
    rule_clock.advance(10.0)
    ingest(client, packet(3, now + timedelta(seconds=11), temps=hot))
    test = client.get("/api/v1/capacity-tests").json()["tests"][0]
    assert test["status"] == "ABORTED" and "TEMP_PACK" in test["stop_reason"]
    assert test["soh_pct"] is None

    ingest(client, packet(4, now + timedelta(seconds=12)))
    started = client.post("/api/v1/capacity-tests/start", json={}).json()
    stopped = client.post(f"/api/v1/capacity-tests/{started['test_id']}/stop").json()
    assert stopped["status"] == "ABORTED" and stopped["stop_reason"] == "Stopped by operator"
    assert client.post(f"/api/v1/capacity-tests/{started['test_id']}/stop").status_code == 404


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_aborts_on_lost_link(client):
    ingest(client, packet(1, datetime.now(timezone.utc)))
    client.post("/api/v1/capacity-tests/start", json={})
    ended = state_store.capacity.check_link(True)
    assert ended["status"] == "ABORTED" and "Link lost" in ended["stop_reason"]


@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_over_the_bridge_sends_load_on_and_off(make_client, pty_pair):
    master, path = pty_pair
    client = make_client(serial_port=path)
    assert _wait(lambda: state_store.bridge is not None and state_store.bridge.is_open)
    os.write(master, (json.dumps(packet(1, None, version="1.1", source="SERIAL_HARDWARE")) + "\n").encode())
    assert _wait(lambda: client.get("/api/v1/status").json()["link"]["esp32_link"] == "CONNECTED")
    started = client.post("/api/v1/capacity-tests/start", json={})
    assert started.status_code == 200, started.text
    test_id = started.json()["test_id"]
    assert started.json()["load_commanded"] is True
    assert f"LOAD ON {test_id}" in _read_commands(master, timeout=1.0)
    os.write(master, (json.dumps(packet(2, None, version="1.1", source="SERIAL_HARDWARE", v=9.9, i=-5.0)) + "\n").encode())
    assert _wait(lambda: client.get("/api/v1/capacity-tests").json()["running"] is None)
    assert client.get("/api/v1/capacity-tests").json()["tests"][0]["status"] == "COMPLETED"
    assert "LOAD OFF" in _read_commands(master, timeout=1.0)


def test_bridge_asks_for_the_firmware_status_and_keeps_it(make_client, pty_pair):
    master, path = pty_pair
    client = make_client(serial_port=path)
    assert _wait(lambda: state_store.bridge is not None and state_store.bridge.is_open)
    commands = _read_commands(master, timeout=1.0)
    assert "HB" in commands and "STATUS" in commands  # the BOOT line may predate the open port
    os.write(master, (json.dumps({"type": "status", "event": "REQUEST", "firmware": "1.2.0",
                                  "ds18b20": {"count": 4}}) + "\n").encode())
    assert _wait(lambda: (client.get("/api/v1/status").json()["device_status"] or {}).get("event") == "REQUEST")
    assert client.get("/api/v1/status").json()["link"]["bad_frames"] == 0  # not counted as telemetry
    state_store.device_status = None


@pytest.mark.usefixtures("as_designed_hardware")
def test_interrupted_runs_are_marked_aborted_on_restart(make_client):
    first = make_client()
    ingest(first, packet(1, datetime.now(timezone.utc)))
    test_id = first.post("/api/v1/capacity-tests/start", json={}).json()["test_id"]
    # simulate a crash: forget the in-memory run without finishing it
    state_store.capacity._run = None  # noqa: SLF001
    second = make_client()
    test = second.get("/api/v1/capacity-tests").json()["tests"][0]
    assert test["test_id"] == test_id and test["status"] == "ABORTED"
    assert "restarted" in test["stop_reason"]


@pytest.mark.usefixtures("as_designed_hardware")
def test_fake_serial_esp32_obeys_load_commands():
    from tools.fake_serial_esp32 import FakeEsp32

    dev = FakeEsp32(soc_pct=90.0, accel=1.0)
    idle = dev.packet(1.0)
    assert idle["schema_version"] == "1.1" and "timestamp" not in idle and idle["load_on"] is False
    dev.handle_command("LOAD ON CAP-1")
    on = dev.packet(1.0)
    assert on["load_on"] is True and on["pack_current"] < -5.0
    assert json.loads(dev.outbox[-1]) == {"type": "ack", "cmd": "LOAD_ON", "id": "CAP-1", "ok": True}
    dev.last_heartbeat -= 11
    assert dev.packet(1.0)["load_on"] is False  # heartbeat timeout
    event = json.loads(dev.outbox[-1])
    assert event == {"type": "event", "event": "LOAD_FORCED_OFF", "id": "CAP-1", "reason": "HEARTBEAT_TIMEOUT",
                     "cutoff": False}


@pytest.mark.usefixtures("as_designed_hardware")
def test_fake_serial_esp32_mirrors_firmware_failsafes_bms_fields_and_status():
    from tools.fake_serial_esp32 import FakeEsp32

    dev = FakeEsp32(soc_pct=90.0)
    pkt = dev.packet(1.0)
    bms = pkt["bms"]
    for key in ("pack_voltage", "current", "remaining_capacity_ah", "state", "balancing", "temp_max",
                "temp_min", "fault_code"):
        assert key in bms
    assert bms["state"] == "IDLE" and len(bms["balancing"]) == settings.battery.series_groups
    TelemetryPacketV1.model_validate(pkt)  # the backend accepts firmware 1.2 fields

    dev.handle_command("STATUS")
    status = json.loads(dev.outbox[-1])
    assert status["type"] == "status" and status["event"] == "REQUEST" and "sequence" not in status
    for key in ("i2c", "ds18b20", "ina226", "acs758_zero", "daly"):
        assert key in status

    empty = FakeEsp32(soc_pct=0.0)  # pack below the 10.0 V cut-off
    empty.packet(1.0)
    empty.handle_command("LOAD ON CAP-2")
    refused = json.loads(empty.outbox[-1])
    assert refused["ok"] is False and refused["reason"] in ("PACK_CUTOFF", "GROUP_CUTOFF")

    low = FakeEsp32(soc_pct=0.5)  # ~2.54 V per group at rest, ~2.48 V under load
    low.packet(1.0)
    low.handle_command("LOAD ON CAP-3")
    assert json.loads(low.outbox[-1])["ok"] is True
    low.packet(1.0)
    forced = json.loads(low.outbox[-1])
    assert forced["event"] == "LOAD_FORCED_OFF" and forced["cutoff"] is True
    assert forced["reason"] in ("PACK_CUTOFF", "GROUP_CUTOFF") and low.load_on is False


@pytest.mark.usefixtures("as_designed_hardware")
def test_firmware_cutoff_completes_the_test_other_reasons_abort(client):
    ingest(client, packet(1, datetime.now(timezone.utc)))
    test_id = client.post("/api/v1/capacity-tests/start", json={}).json()["test_id"]
    ended = state_store.capacity.on_device_message(
        {"type": "event", "event": "LOAD_FORCED_OFF", "id": test_id, "reason": "PACK_CUTOFF", "cutoff": True}
    )
    assert ended["status"] == "COMPLETED" and "PACK_CUTOFF" in ended["stop_reason"]

    ingest(client, packet(2, datetime.now(timezone.utc)))
    test_id = client.post("/api/v1/capacity-tests/start", json={}).json()["test_id"]
    ended = state_store.capacity.on_device_message(  # a fault never counts as a cut-off
        {"type": "event", "event": "LOAD_FORCED_OFF", "id": test_id, "reason": "HEATSINK_CRITICAL", "cutoff": True}
    )
    assert ended["status"] == "ABORTED"


def test_firmware_status_line_is_kept_and_reported(client):
    assert client.get("/api/v1/status").json()["device_status"] is None
    state_store.on_device_message({"type": "status", "event": "BOOT", "firmware": "1.2.0",
                                   "i2c": {"found": ["0x40", "0x48"], "count": 2}})
    status = client.get("/api/v1/status").json()["device_status"]
    assert status["event"] == "BOOT" and status["i2c"]["count"] == 2 and "received_at" in status
    assert client.get("/api/v1/communication").json()["device_status"]["firmware"] == "1.2.0"
    state_store.device_status = None


def test_firmware_12_bms_fields_are_validated_and_stored(client):
    bms = {"cell_voltages": [3.3, 3.31, 3.3, 3.29], "soc": 81.0, "pack_voltage": 13.2, "current": 5.1,
           "remaining_capacity_ah": 14.6, "state": "DISCHARGE", "balancing": [False, True, False, None],
           "temp_max": 31.0, "temp_min": 25.0, "fault_code": 0}
    assert ingest(client, packet(1, None, version="1.1", bms=bms)).status_code == 200
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["bms"]["state"] == "DISCHARGE" and latest["bms"]["balancing"][1] is True
    assert ingest(client, packet(2, None, version="1.1", bms={**bms, "state": "SLEEP"})).status_code == 422


@pytest.mark.usefixtures("as_designed_hardware")
def test_firmware_load_forced_off_aborts_the_test(client):
    ingest(client, packet(1, datetime.now(timezone.utc)))
    test_id = client.post("/api/v1/capacity-tests/start", json={}).json()["test_id"]
    assert state_store.capacity.on_device_message({"type": "event", "event": "LOAD_FORCED_OFF", "id": "OTHER"}) is None
    ended = state_store.capacity.on_device_message(
        {"type": "event", "event": "LOAD_FORCED_OFF", "id": test_id, "reason": "HEARTBEAT_TIMEOUT"}
    )
    assert ended["status"] == "ABORTED" and "HEARTBEAT_TIMEOUT" in ended["stop_reason"]


def test_spa_fallback_serves_index_for_deep_links(make_client, tmp_path, monkeypatch):
    import dataclasses

    from app.config import settings as cfg

    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html>BattVision</html>")
    (dist / "assets" / "app.js").write_text("console.log(1)")
    original = cfg.frontend_dist_dir
    object.__setattr__(cfg, "frontend_dist_dir", dist)
    try:
        client = make_client()
        for path in ("/", "/live", "/history", "/alerts/anything"):
            res = client.get(path)
            assert res.status_code == 200 and "BattVision" in res.text, path
        assert client.get("/assets/app.js").text == "console.log(1)"
        assert client.get("/assets/missing.js").status_code == 404
        assert client.get("/api/v1/nope").status_code == 404
        assert client.get("/api/v1/health").json()["status"] == "OK"
        assert client.get("/../../etc/passwd").status_code in (200, 404)
        assert "root:" not in client.get("/%2e%2e/%2e%2e/etc/passwd").text
    finally:
        object.__setattr__(cfg, "frontend_dist_dir", original)


def test_aggregate_reports_simulated_rows_per_bucket(client, test_engine):
    from sqlalchemy.orm import sessionmaker

    start = T0
    for k in range(120):
        assert ingest(client, packet(k + 1, start + timedelta(seconds=k))).status_code == 200
    from_ms = int(start.timestamp() * 1000)
    agg = client.get("/api/v1/history/aggregate", params={"from": from_ms, "to": from_ms + 120_000, "bucket": 60}).json()
    assert [p["simulated_count"] for p in agg["points"]] == [60, 60]
    assert [p["sample_count"] for p in agg["points"]] == [60, 60]
    db = sessionmaker(bind=test_engine)()
    try:
        history.run_maintenance(db, from_ms + 10 * 60_000, retention_days=30)
    finally:
        db.close()
    rolled = client.get("/api/v1/history/aggregate", params={"from": from_ms, "to": from_ms + 120_000, "bucket": 120}).json()
    assert rolled["sources"] == ["minute"]
    assert rolled["points"][0]["simulated_count"] == 120


# ------------------------------------------------------------- prompt 6: health
@pytest.mark.usefixtures("as_designed_hardware")
def test_capacity_test_keeps_its_curve_and_cycle_position(client):
    now = datetime.now(timezone.utc)
    ingest(client, packet(1, now, v=13.3, i=0.2, version="1.1", bms={"cycles": 37}))
    started = client.post("/api/v1/capacity-tests/start", json={}).json()
    assert started["bms_cycles_at_start"] == 37
    # Equivalent full cycles count hardware telemetry only: simulated packets add no wear.
    assert started["cycles_at_start"] is None
    seq = 1
    for s in range(1, 900):
        seq += 1
        v = round(13.2 - s * 0.004, 4)
        ingest(client, packet(seq, now + timedelta(seconds=s), v=v, i=-5.0, version="1.1", bms={"cycles": 37}))
        if v <= 10.0:
            break
    test = client.get("/api/v1/capacity-tests").json()["tests"][0]
    assert test["status"] == "COMPLETED" and test["bms_cycles_at_start"] == 37
    detail = client.get(f"/api/v1/capacity-tests/{test['test_id']}").json()
    curve = detail["curve"]
    assert 2 < len(curve) <= 600
    assert curve[0]["ah"] == 0 and curve[-1]["v"] <= 10.0
    assert curve[-1]["ah"] == pytest.approx(test["ah_integrated"], rel=0.01)
    assert client.get("/api/v1/capacity-tests/CAP-nope").status_code == 404


def test_load_steps_give_internal_resistance(client):
    now = datetime.now(timezone.utc)
    # rest at 13.30 V, load on (5 A, 13.02 V), steady, load off back to 13.25 V
    rows = [(13.30, -0.1), (13.30, -0.1), (13.02, -5.1), (13.00, -5.1), (12.99, -5.1), (13.25, -0.1)]
    for k, (v, i) in enumerate(rows):
        ingest(client, packet(k + 1, now - timedelta(seconds=len(rows) - k), v=v, i=i))
    body = client.get("/api/v1/health/load-steps").json()
    assert body["count"] == 2
    on, off = body["steps"]
    assert on["kind"] == "LOAD_ON" and off["kind"] == "LOAD_OFF"
    assert on["r_ohm"] == pytest.approx(0.28 / 5.0, rel=0.01)
    assert off["r_ohm"] == pytest.approx(0.26 / 5.0, rel=0.01)
    assert on["simulated"] is True


def test_model_card_is_reported_only_when_present(tmp_path):
    from app.ml.inference_engine import EdgeMLInferenceEngine

    engine = EdgeMLInferenceEngine(models_dir=tmp_path)
    status = engine.get_status()
    assert status["status"] == "MODEL_NOT_DEPLOYED" and status["card"] is None
    assert status["mae"] is None and status["soh_pct"] is None and status["projection"] is None

    card = {
        "name": "BV-SoH-RUL",
        "version": "1.0.0",
        "algorithm": "GBR",
        "artifact": "model.joblib",
        "training_datasets": ["Severson 2019"],
        "held_out": {"cells": 12, "mae": 1.9, "rmse": 2.6, "r2": 0.94},
        "deployed_at": "2026-12-01T10:00:00Z",
    }
    (tmp_path / "model_card.json").write_text(json.dumps(card))
    status = engine.get_status()
    assert status["status"] == "MODEL_ARTIFACT_MISSING" and status["deployed"] is False
    assert status["card"]["held_out"]["r2"] == 0.94
    (tmp_path / "model.joblib").write_bytes(b"x")
    status = engine.get_status()
    assert status["deployed"] is True and status["model_name"] == "BV-SoH-RUL"
    assert status["validation_metrics_available"] is True
    # metadata only: predictions are never invented
    assert status["soh_pct"] is None and status["rul_cycles"] is None and status["projection"] is None

    (tmp_path / "model_card.json").write_text("{not json")
    assert engine.get_status()["card"] is None


def test_system_reports_the_database_size(client):
    body = client.get("/api/v1/system").json()
    assert set(body["database"]) == {"size_mb", "file"}
    assert body["time_sync"]["note"]
