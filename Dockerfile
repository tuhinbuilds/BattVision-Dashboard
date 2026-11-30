# ==============================================================================
# BattVision: dashboard + edge backend in one image (cloud or x86 demo host).
# The Raspberry Pi does NOT use this image; it installs the offline bundle from
# deploy/build_bundle.sh (see docs/deployment/DEPLOYMENT_GUIDE.md).
#
#   docker build -t battvision .
#   docker run -p 8000:8000 -v battvision-data:/app/data battvision
#
# Stage 1 builds the React dashboard (dist/). Stage 2 runs FastAPI + SQLite as the
# non-root user "battvision" and serves dist/ on the same port.
# ==============================================================================

# ------------------------------------------------------------------ stage 1: dashboard
FROM node:20-alpine AS frontend-builder
WORKDIR /build

COPY package.json package-lock.json tsconfig*.json vite.config.ts index.html ./
RUN npm ci

# shared/hardware.json is the single hardware configuration (src/ imports it)
COPY shared ./shared
COPY src ./src
RUN npm run typecheck && npm run build

# ------------------------------------------------------------------ stage 2: backend
FROM python:3.11-slim AS runtime
WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    BV_HOST=0.0.0.0 \
    BV_PORT=8000 \
    PORT=8000 \
    BV_ML_DIR=/app/ml \
    BV_MODELS_DIR=/app/ml/models

COPY backend/requirements.txt ./backend/
RUN pip install --no-cache-dir -r backend/requirements.txt

COPY shared ./shared
COPY backend/app ./backend/app
COPY backend/tools ./backend/tools
# ML: the shared feature / prediction code and the trained models, read-only in the image
# (BV_MODELS_DIR points here, not into the /app/data volume, so models always match the code).
COPY ml/predict.py ./ml/predict.py
COPY ml/battvision_ml ./ml/battvision_ml
COPY ml/models/battvision_soh.joblib ml/models/battvision_rul.joblib ml/models/model_card.json \
     ml/models/reference_ageing.json ml/models/dataset_replay.json ./ml/models/
COPY --from=frontend-builder /build/dist ./dist
# Fail the build if the runtime cannot load both models and predict once.
RUN cd backend && python -m tools.ml_smoke_test

# Non-root: only data/ (SQLite, exports) is writable. Mount a volume on /app/data,
# or every database row is lost with the container.
RUN useradd --system --uid 10001 --user-group --home-dir /app --shell /usr/sbin/nologin battvision \
 && mkdir -p data/telemetry data/models data/exports data/experiments \
 && chown -R battvision:battvision data
VOLUME ["/app/data"]
USER battvision

EXPOSE 8000

# python is in the image anyway; no curl needed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os, sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:%s/api/v1/health' % os.environ.get('PORT', '8000'), timeout=4).status == 200 else 1)"

WORKDIR /app/backend
# PORT (set by hosts such as Render / Railway) overrides BV_PORT
CMD ["python", "-m", "app"]
