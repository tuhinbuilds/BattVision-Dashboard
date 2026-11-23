#!/usr/bin/env bash
# ==============================================================================
# BattVision offline installer for the Raspberry Pi 4 (64-bit Raspberry Pi OS).
# Run from the unpacked bundle made by deploy/build_bundle.sh on the laptop:
#
#   tar xzf battvision-pi.tar.gz && sudo ./battvision/setup_pi.sh
#
# Needs no internet, no Node and no apt: the dashboard is pre-built (dist/) and every
# Python package comes from the bundle's wheels/. Safe to re-run for an upgrade: code,
# venv and unit are replaced; data/ (the SQLite database) and .env are kept.
#
# Installs to /opt/battvision (override with BV_INSTALL_DIR). The service runs as the
# non-root user "battvision", which is in the dialout group for the ESP32 serial port.
# ==============================================================================
set -euo pipefail
umask 022

BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${BV_INSTALL_DIR:-/opt/battvision}"
SERVICE_USER="battvision"
SERVICE_NAME="battvision-backend.service"
WHEELS="$BUNDLE_DIR/wheels"

fail() { echo "ERROR: $*" >&2; exit 1; }
step() { echo; echo "=== [$1/6] $2"; }

# ------------------------------------------------------------------ 1. checks
step 1 "Check the Pi and the bundle"
[ "$(id -u)" -eq 0 ] || fail "run with sudo: sudo $0"
case "$INSTALL_DIR" in
  *[!A-Za-z0-9/._-]*) fail "BV_INSTALL_DIR may only use letters, digits and / . _ - (got '$INSTALL_DIR')" ;;
  /?*) ;;
  *) fail "BV_INSTALL_DIR must be an absolute path (got '$INSTALL_DIR')" ;;
esac
[ "$(uname -m)" = "aarch64" ] || fail "this needs 64-bit Raspberry Pi OS (uname -m is $(uname -m), wheels are for aarch64)"
command -v python3 >/dev/null 2>&1 || fail "python3 not found (it ships with Raspberry Pi OS)"
command -v systemctl >/dev/null 2>&1 || fail "systemd not found"
getent group dialout >/dev/null || fail "the dialout group does not exist"

for f in PI_PYTHON BUILD_INFO dist/index.html backend/app/main.py backend/requirements.txt \
         shared/hardware.json env.example "$SERVICE_NAME"; do
  [ -e "$BUNDLE_DIR/$f" ] || fail "bundle is incomplete: $f missing (rebuild with deploy/build_bundle.sh)"
done
PI_PY="$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
BUNDLE_PY="$(cat "$BUNDLE_DIR/PI_PYTHON")"
[ "$PI_PY" = "$BUNDLE_PY" ] || fail "this Pi has Python $PI_PY but the wheels are for $BUNDLE_PY. On the laptop: PI_PYTHON=$PI_PY deploy/build_bundle.sh"
PIP_WHEEL="$(find "$WHEELS" -maxdepth 1 -name 'pip-*.whl' -print -quit)"
[ -n "$PIP_WHEEL" ] || fail "no pip wheel in $WHEELS"
echo "Python $PI_PY, bundle: $(tr '\n' ' ' < "$BUNDLE_DIR/BUILD_INFO")"

# ------------------------------------------------------------------ 2. user
step 2 "Service user '$SERVICE_USER' (no login, in dialout)"
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  echo "user exists"
else
  useradd --system --user-group --home-dir "$INSTALL_DIR" --no-create-home \
          --shell /usr/sbin/nologin "$SERVICE_USER"
  echo "created"
fi
usermod -a -G dialout "$SERVICE_USER"
id "$SERVICE_USER"

# ------------------------------------------------------------------ 3. files
step 3 "Install files to $INSTALL_DIR (data/ and .env are kept)"
if systemctl is-active --quiet "$SERVICE_NAME"; then
  systemctl stop "$SERVICE_NAME"
  echo "stopped the running service"
fi
mkdir -p "$INSTALL_DIR/backend"
rm -rf "$INSTALL_DIR/dist" "$INSTALL_DIR/shared" "$INSTALL_DIR/backend/app" "$INSTALL_DIR/backend/tools"
cp -R "$BUNDLE_DIR/dist" "$BUNDLE_DIR/shared" "$INSTALL_DIR/"
cp -R "$BUNDLE_DIR/backend/app" "$BUNDLE_DIR/backend/tools" "$INSTALL_DIR/backend/"
cp "$BUNDLE_DIR/backend/requirements.txt" "$BUNDLE_DIR/BUILD_INFO" "$INSTALL_DIR/backend/"
cp "$BUNDLE_DIR/env.example" "$INSTALL_DIR/.env.example"
cp "$BUNDLE_DIR/setup_hotspot.sh" "$INSTALL_DIR/"
# Code belongs to root and is read-only for the service; only data/ is writable.
chown -R root:root "$INSTALL_DIR/dist" "$INSTALL_DIR/shared" "$INSTALL_DIR/backend"

mkdir -p "$INSTALL_DIR/data/telemetry" "$INSTALL_DIR/data/models" \
         "$INSTALL_DIR/data/exports" "$INSTALL_DIR/data/experiments"
# Databases from an older root-run install become the service user's.
chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/data"
chmod 750 "$INSTALL_DIR/data"

if [ -f "$INSTALL_DIR/.env" ]; then
  echo "kept the existing $INSTALL_DIR/.env"
else
  cp "$BUNDLE_DIR/env.example" "$INSTALL_DIR/.env"
  echo "created $INSTALL_DIR/.env from the example (BV_SERIAL_PORT=/dev/ttyACM0)"
fi
# The service must be able to read it (python-dotenv), nobody else needs to.
chown "root:$SERVICE_USER" "$INSTALL_DIR/.env"
chmod 640 "$INSTALL_DIR/.env"

# ------------------------------------------------------------------ 4. venv
step 4 "Python environment from the bundled wheels (offline)"
VENV="$INSTALL_DIR/backend/.venv"
rm -rf "$VENV"
# --without-pip: works even where python3-venv (ensurepip) is not installed; pip is then
# run straight from its wheel and installs itself into the venv.
python3 -m venv --without-pip "$VENV"
"$VENV/bin/python" "$PIP_WHEEL/pip" install --no-index --find-links "$WHEELS" \
  --no-cache-dir --disable-pip-version-check --quiet pip -r "$INSTALL_DIR/backend/requirements.txt"
"$VENV/bin/python" -c "import fastapi, uvicorn, sqlalchemy, serial, dotenv, pydantic; print('imports OK')"
"$VENV/bin/python" -m compileall -q "$INSTALL_DIR/backend/app"
chown -R root:root "$VENV"
# Read the port the service will use, with the same config code (and .env) as the service.
PORT="$(cd "$INSTALL_DIR/backend" && env -u PORT -u BV_PORT -u BV_HOST \
        "$VENV/bin/python" -c 'from app.config import settings; print(settings.port)')"

# ------------------------------------------------------------------ 5. systemd
step 5 "Install and start $SERVICE_NAME"
# The unit names /opt/battvision; write it with the actual install directory.
sed "s#/opt/battvision#$INSTALL_DIR#g" "$BUNDLE_DIR/$SERVICE_NAME" > "/etc/systemd/system/$SERVICE_NAME"
chmod 644 "/etc/systemd/system/$SERVICE_NAME"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

# ------------------------------------------------------------------ 6. verify
step 6 "Verify the service really started"
show_logs_and_fail() {
  echo "--- last service log lines ---" >&2
  journalctl -u "$SERVICE_NAME" -n 60 --no-pager >&2
  fail "$1"
}
probe() {
  # Health must answer JSON, and / must be the dashboard, not an error page.
  "$VENV/bin/python" - "$PORT" <<'PY'
import json, sys, urllib.request
base = "http://127.0.0.1:%s" % sys.argv[1]
with urllib.request.urlopen(base + "/api/v1/health", timeout=2) as r:
    health = json.load(r)
with urllib.request.urlopen(base + "/", timeout=2) as r:
    page = r.read().decode("utf-8", "replace")
if '<div id="root">' not in page:
    sys.exit("dashboard index.html not served")
print("health: backend %s, database %s" % (health.get("status"), health.get("database_connected")))
PY
}
healthy=0
for _ in $(seq 1 30); do
  if probe 2>/dev/null; then healthy=1; break; fi
  sleep 1
done
[ "$healthy" -eq 1 ] || show_logs_and_fail "no answer on http://127.0.0.1:$PORT within 30 s"
# Still up a few seconds later and not crash-looping (Restart=always would hide that).
restarts_before="$(systemctl show -p NRestarts --value "$SERVICE_NAME")"
sleep 5
systemctl is-active --quiet "$SERVICE_NAME" || show_logs_and_fail "the service stopped after starting"
restarts_after="$(systemctl show -p NRestarts --value "$SERVICE_NAME")"
[ "$restarts_before" = "$restarts_after" ] || show_logs_and_fail "the service is restarting in a loop"
probe
[ "$(systemctl show -p User --value "$SERVICE_NAME")" = "$SERVICE_USER" ] || fail "the unit does not run as $SERVICE_USER"

# ------------------------------------------------------------------ done
SERIAL="$(cd "$INSTALL_DIR/backend" && "$VENV/bin/python" -c 'from app.config import settings; print(settings.hardware.serial_port or "")')"
echo
echo "=========================================================================="
echo "BattVision is running as '$SERVICE_USER' and starts at boot."
echo "  On this Pi:      http://127.0.0.1:$PORT"
for ip in $(hostname -I); do
  case "$ip" in *:*) ;; *) echo "  On the network:  http://$ip:$PORT" ;; esac
done
echo "  By name:         http://$(hostname).local:$PORT   (needs mDNS / avahi-daemon)"
if [ -z "$SERIAL" ]; then
  echo "  Serial bridge:   off (BV_SERIAL_PORT empty in $INSTALL_DIR/.env)"
elif [ -e "$SERIAL" ]; then
  echo "  Serial bridge:   $SERIAL present"
else
  echo "  Serial bridge:   $SERIAL NOT present yet: plug in the ESP32-S3 (the bridge retries every 2 s),"
  echo "                   or set BV_SERIAL_PORT to /dev/serial/by-id/... in $INSTALL_DIR/.env"
fi
echo "  Phones: run sudo $INSTALL_DIR/setup_hotspot.sh once (see docs/deployment/DEPLOYMENT_GUIDE.md)"
echo "  Logs:   journalctl -u $SERVICE_NAME -f"
echo "=========================================================================="
