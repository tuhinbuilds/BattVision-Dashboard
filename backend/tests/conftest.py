"""Shared fixtures. Every test gets its own temporary SQLite file: the real
data/telemetry/battvision.db is never opened."""
from __future__ import annotations

import dataclasses
import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import HARDWARE_DOCUMENT, settings  # noqa: E402
from app.database.connection import build_engine  # noqa: E402
from app.main import create_app  # noqa: E402
from app.utils.clock import backend_clock  # noqa: E402

LOCAL_CLIENT = ("127.0.0.1", 50000)


@pytest.fixture()
def as_designed_hardware():
    """The original design for one test: every sensor fitted and the load bank switchable.

    The hardware as built (shared/hardware.json) has no INA226 / ADS1115 / ACS758 / DS18B20 and
    no load switching, so the backend refuses capacity tests. That code stays in place for a
    build that fits them (a JSON-only change), and its tests run under this fixture.
    """
    built = settings.hardware
    designed = dataclasses.replace(
        built,
        load_bank_fitted=True,
        fitted_sensors=tuple(str(s["id"]) for s in HARDWARE_DOCUMENT["sensors"]),
    )
    object.__setattr__(settings, "hardware", designed)  # settings is a frozen dataclass
    try:
        yield designed
    finally:
        object.__setattr__(settings, "hardware", built)


@pytest.fixture()
def test_engine(tmp_path: Path):
    engine = build_engine(tmp_path / "test_battvision.db")
    yield engine
    engine.dispose()


@pytest.fixture(autouse=True)
def _isolate_calibration_dir(tmp_path: Path):
    """Ensure tests never read from or mutate production/local ml/models/calibration."""
    from app.services.state_store import state_store

    cal_dir = tmp_path / "calibration"
    prev = state_store.ml_engine.calibration_dir
    state_store.ml_engine.calibration_dir = cal_dir
    try:
        yield cal_dir
    finally:
        state_store.ml_engine.calibration_dir = prev


@pytest.fixture()
def make_client(test_engine, tmp_path: Path):
    """Factory: make_client(client=("10.0.0.5", 1), serial_port=...) -> TestClient (context-managed)."""
    from app.services.state_store import state_store

    opened = []

    def factory(client=LOCAL_CLIENT, serial_port="", background_tasks=False):
        backend_clock.reset()
        app = create_app(db_engine=test_engine, serial_port=serial_port, background_tasks=background_tasks)
        state_store.ml_engine.calibration_dir = tmp_path / "calibration"
        tc = TestClient(app, client=client)
        tc.__enter__()
        opened.append(tc)
        return tc

    yield factory
    for tc in reversed(opened):
        tc.__exit__(None, None, None)
    backend_clock.reset()


@pytest.fixture()
def client(make_client):
    return make_client()


class FakeRuleClock:
    """Clock of the rules' debounce timers: tests advance it instead of sleeping."""

    def __init__(self, start: float = 1000.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture()
def rule_clock(client):
    from app.services.state_store import state_store

    clock = FakeRuleClock()
    state_store.ingestion.rule_clock = clock
    return clock


@pytest.fixture()
def pty_pair():
    """A pseudo-terminal standing in for the ESP32's USB serial port: (master fd, device path)."""
    master, slave = os.openpty()
    path = os.ttyname(slave)
    yield master, path
    for fd in (master, slave):
        try:
            os.close(fd)
        except OSError:
            pass
