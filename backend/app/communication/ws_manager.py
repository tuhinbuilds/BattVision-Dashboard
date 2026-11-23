"""WebSocket hub: concurrent broadcast with a per-client send timeout."""
from __future__ import annotations

import asyncio
from typing import Any, Dict, List

from fastapi import WebSocket

from app.config import settings
from app.utils.logging_config import emit_log


class WebSocketHub:
    def __init__(self) -> None:
        self._connections: List[WebSocket] = []

    @property
    def client_count(self) -> int:
        return len(self._connections)

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._connections.append(ws)
        emit_log("WEBSOCKET", f"Dashboard client connected (total={len(self._connections)})")

    def disconnect(self, ws: WebSocket) -> None:
        if ws in self._connections:
            self._connections.remove(ws)
            emit_log("WEBSOCKET", f"Dashboard client disconnected (total={len(self._connections)})")

    async def _send(self, ws: WebSocket, message: Dict[str, Any]) -> bool:
        try:
            await asyncio.wait_for(ws.send_json(message), timeout=settings.runtime.ws_send_timeout_seconds)
            return True
        except Exception:  # noqa: BLE001 - slow, closed or broken clients are dropped
            return False

    async def broadcast(self, event_type: str, payload: Dict[str, Any]) -> None:
        """Sends to every client at once; a client that is slow or broken is dropped."""
        clients = list(self._connections)
        if not clients:
            return
        message = {"event": event_type, "data": payload}
        results = await asyncio.gather(*(self._send(ws, message) for ws in clients))
        for ws, ok in zip(clients, results):
            if not ok:
                self.disconnect(ws)
                try:
                    await ws.close()
                except Exception:  # noqa: BLE001
                    pass
