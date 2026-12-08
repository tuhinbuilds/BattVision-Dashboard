#!/usr/bin/env bash
# ==============================================================================
# Build the offline install bundle for the Raspberry Pi, on the laptop.
# The Pi then needs no Node, no npm and no internet.
#
#   deploy/build_bundle.sh [user@pi-host]
#
# 1. type-checks and builds the dashboard (dist/, first-visit mode HARDWARE);
# 2. downloads the backend's Python wheels for linux/aarch64 (deploy/download_wheels.sh);
# 3. assembles deploy/out/battvision/ and packs deploy/out/battvision-pi.tar.gz;
# 4. with a host argument, copies the archive there with scp.
#
# Then on the Pi:  tar xzf battvision-pi.tar.gz && sudo ./battvision/setup_pi.sh
# PI_PYTHON / PI_GLIBC are passed through to download_wheels.sh (defaults: 3.11 / 2_36).
# Works with the macOS system bash (3.2).
# ==============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$REPO_ROOT/deploy/out"
BUNDLE="$OUT/battvision"
ARCHIVE="$OUT/battvision-pi.tar.gz"
PI_HOST="${1:-}"

fail() { echo "ERROR: $*" >&2; exit 1; }
step() { echo; echo "=== [$1/4] $2"; }

command -v npm >/dev/null 2>&1 || fail "npm is needed on the laptop (Node 20+)"
[ -f "$REPO_ROOT/shared/hardware.json" ] || fail "shared/hardware.json is missing"
[ -d "$REPO_ROOT/node_modules" ] || fail "node_modules is missing: run 'npm ci' once (needs internet)"

step 1 "Type-check and build the dashboard"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE"
(
  cd "$REPO_ROOT"
  npm run typecheck
  # Built straight into the bundle, so the repo's own dist/ (DEMO default) is left alone.
  # VITE_API_BASE_URL is forced empty: the Pi serves the dashboard itself, so it must call
  # its own origin. A laptop .env with VITE_API_BASE_URL=http://127.0.0.1:8000 would
  # otherwise be baked in, and a phone or laptop on the hotspot would call its own localhost.
  VITE_API_BASE_URL='' VITE_DEFAULT_MODE=HARDWARE npx vite build --outDir "$BUNDLE/dist" --emptyOutDir --logLevel warn
)
[ -f "$BUNDLE/dist/index.html" ] || fail "the build produced no dist/index.html"

step 2 "Download Python wheels for the Pi"
"$REPO_ROOT/deploy/download_wheels.sh" "$BUNDLE/wheels"
mv "$BUNDLE/wheels/PI_PYTHON" "$BUNDLE/PI_PYTHON"

step 3 "Assemble the bundle"
mkdir -p "$BUNDLE/backend"
cp -R "$REPO_ROOT/backend/app" "$REPO_ROOT/backend/tools" "$BUNDLE/backend/"
cp "$REPO_ROOT/backend/requirements.txt" "$BUNDLE/backend/"
cp -R "$REPO_ROOT/shared" "$BUNDLE/"
# ML: the one copy of the feature / prediction code (BV_ML_DIR) and the trained models
# (installed into data/models = BV_MODELS_DIR). Both models, the card and the replay trace
# come from the same training run; the raw dataset and the training code stay on the laptop.
ML_MODEL_FILES="battvision_soh.joblib battvision_rul.joblib model_card.json reference_ageing.json dataset_replay.json"
mkdir -p "$BUNDLE/ml/models"
cp "$REPO_ROOT/ml/predict.py" "$BUNDLE/ml/"
cp -R "$REPO_ROOT/ml/battvision_ml" "$BUNDLE/ml/"
for f in $ML_MODEL_FILES; do
  [ -f "$REPO_ROOT/ml/models/$f" ] || fail "ml/models/$f is missing (train with ml/train.py)"
  cp "$REPO_ROOT/ml/models/$f" "$BUNDLE/ml/models/"
done
cp "$REPO_ROOT/deploy/setup_pi.sh" "$REPO_ROOT/deploy/setup_hotspot.sh" "$REPO_ROOT/deploy/battvision-backend.service" "$BUNDLE/"
# Daily database snapshot (installed by hand, runbook section K; the installer does not enable it).
cp "$REPO_ROOT/deploy/battvision-backup.py" "$REPO_ROOT/deploy/battvision-backup.service" "$REPO_ROOT/deploy/battvision-backup.timer" "$BUNDLE/"
cp "$REPO_ROOT/.env.example" "$BUNDLE/env.example"
find "$BUNDLE" \( -name __pycache__ -o -name .DS_Store -o -name '*.pyc' \) -prune -exec rm -rf {} +
chmod +x "$BUNDLE/setup_pi.sh" "$BUNDLE/setup_hotspot.sh"
{
  BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "built_at=$BUILT_AT"
  # reported by GET /api/v1/health -> deployment.release_id (backend app/deployment.py)
  echo "release_id=battvision-$(node -p "require('$REPO_ROOT/package.json').version")-$(date -u +%Y%m%d-%H%M%S)-cc2"
  echo "current_convention=POSITIVE_CHARGE_NEGATIVE_DISCHARGE (v2, db schema 10)"
  echo "dashboard_version=$(node -p "require('$REPO_ROOT/package.json').version")"
  echo "pi_python=$(cat "$BUNDLE/PI_PYTHON")"
  echo "default_mode=HARDWARE"
  echo "model_version=$(node -p "require('$REPO_ROOT/ml/models/model_card.json').version")"
} > "$BUNDLE/BUILD_INFO"

step 4 "Pack $ARCHIVE"
# No macOS resource forks or extended attributes in the archive (GNU tar on the Pi warns about them).
TAR_FLAGS=()
case "$(tar --version 2>/dev/null)" in *bsdtar*) TAR_FLAGS=(--no-xattrs --no-mac-metadata) ;; esac
COPYFILE_DISABLE=1 tar ${TAR_FLAGS[@]+"${TAR_FLAGS[@]}"} -czf "$ARCHIVE" -C "$OUT" battvision
echo "Bundle: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"

if [ -n "$PI_HOST" ]; then
  echo "Copying to $PI_HOST:~/"
  scp "$ARCHIVE" "$PI_HOST:~/"
fi

cat <<EOF

Next, on the Pi (no internet needed):
  tar xzf battvision-pi.tar.gz
  sudo ./battvision/setup_pi.sh
${PI_HOST:+(copied to $PI_HOST:~/battvision-pi.tar.gz)}
EOF
