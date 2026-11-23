"""Run the backend with the host and port from the environment / .env (BV_HOST, BV_PORT).

    cd backend && python -m app
"""
from __future__ import annotations

import uvicorn

from app.config import settings


def main() -> None:
    uvicorn.run("app.main:app", host=settings.host, port=settings.port, proxy_headers=False)


if __name__ == "__main__":
    main()
