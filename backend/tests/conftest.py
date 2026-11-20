"""Shared fixtures. Every test gets its own temporary SQLite file: the real
data/telemetry/battvision.db is never opened."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.database.connection import build_engine  # noqa: E402
from app.main import create_app  # noqa: E402
from app.utils.clock import backend_clock  # noqa: E402

LOCAL_CLIENT = ("127.0.0.1", 50000)


@pytest.fixture()
def test_engine(tmp_path: Path):
    engine = build_engine(tmp_path / "test_battvision.db")
    yield engine
    engine.dispose()


@pytest.fixture()
def make_client(test_engine):
    """Factory: make_client(client=("10.0.0.5", 1), serial_port=...) -> TestClient (context-managed)."""
    opened = []

    def factory(client=LOCAL_CLIENT, serial_port="", background_tasks=False):
        backend_clock.reset()
        app = create_app(db_engine=test_engine, serial_port=serial_port, background_tasks=background_tasks)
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
