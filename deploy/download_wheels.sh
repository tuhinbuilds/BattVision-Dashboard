#!/usr/bin/env bash
# ==============================================================================
# Download every Python package the backend needs as wheels for the Raspberry Pi
# (linux/aarch64), so `pip install --no-index` works on a Pi with no internet.
# Runs on the laptop (macOS or Linux, any CPU). deploy/build_bundle.sh calls it.
#
#   deploy/download_wheels.sh [OUT_DIR]          (default: deploy/out/wheels)
#
#   PI_PYTHON   Python version on the Pi, e.g. 3.11 (default). Raspberry Pi OS
#               Bookworm ships 3.11, Trixie ships 3.13. Check with `python3 -V`.
#   PI_GLIBC    glibc of the Pi as manylinux_X_Y (default 2_36 = Bookworm).
# ==============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$REPO_ROOT/deploy/out/wheels}"
PI_PYTHON="${PI_PYTHON:-3.11}"
PI_GLIBC="${PI_GLIBC:-2_36}"
REQUIREMENTS="$REPO_ROOT/backend/requirements.txt"

fail() { echo "ERROR: $*" >&2; exit 1; }

case "$PI_PYTHON" in
  3.[0-9]|3.[0-9][0-9]) ;;
  *) fail "PI_PYTHON must look like 3.11 (got '$PI_PYTHON')" ;;
esac
[ -f "$REQUIREMENTS" ] || fail "$REQUIREMENTS not found"
ABI="cp${PI_PYTHON/./}"

# A pip to download with. Preferred: a throwaway venv on the Pi's own Python version, made by
# uv (it fetches that Python if needed), so version markers resolve as they will on the Pi.
# Otherwise this machine's python3 -m pip (`pip download` installs nothing).
HELPER_VENV="$REPO_ROOT/deploy/out/.pip-venv-$PI_PYTHON"
if command -v uv >/dev/null 2>&1; then
  if [ ! -x "$HELPER_VENV/bin/python" ]; then
    uv venv --quiet --seed --python "$PI_PYTHON" "$HELPER_VENV"
  fi
  PIP=("$HELPER_VENV/bin/python" -m pip)
elif python3 -m pip --version >/dev/null 2>&1; then
  PIP=(python3 -m pip)
else
  fail "need uv (brew install uv) or a python3 with pip to download the wheels"
fi

mkdir -p "$OUT_DIR"
# pip does not expand manylinux_2_36 to the older glibc levels the Pi also runs, so list every
# level from 2_17 (= manylinux2014) up to the Pi's. Without this, wheels tagged only
# manylinux_2_28 (numpy, pandas, scipy, scikit-learn) are "not found".
GLIBC_MINOR="${PI_GLIBC#2_}"
case "$GLIBC_MINOR" in ''|*[!0-9]*) fail "PI_GLIBC must look like 2_36 (got '$PI_GLIBC')" ;; esac
PLATFORMS=()
for minor in $(seq 17 "$GLIBC_MINOR"); do PLATFORMS+=(--platform "manylinux_2_${minor}_aarch64"); done
TARGET=(
  --only-binary=:all:
  "${PLATFORMS[@]}"
  --platform manylinux2014_aarch64
  --python-version "$PI_PYTHON"
  --implementation cp
  --abi "$ABI"
  --dest "$OUT_DIR"
  --disable-pip-version-check
)

# Pin to the versions the backend tests ran against: the dev venv (backend/.venv) becomes a
# constraints file. Without it pip takes the newest releases, which were not tested here.
CONSTRAINTS=()
DEV_PYTHON="$REPO_ROOT/backend/.venv/bin/python"
if [ -x "$DEV_PYTHON" ]; then
  CONSTRAINTS_FILE="$REPO_ROOT/deploy/out/constraints.txt"
  mkdir -p "$(dirname "$CONSTRAINTS_FILE")"
  if command -v uv >/dev/null 2>&1; then
    uv pip freeze --python "$DEV_PYTHON" > "$CONSTRAINTS_FILE"
  else
    "$DEV_PYTHON" -m pip freeze > "$CONSTRAINTS_FILE"
  fi
  CONSTRAINTS=(-c "$CONSTRAINTS_FILE")
  echo "Pinned to the $(grep -c '==' "$CONSTRAINTS_FILE") versions in backend/.venv"
else
  echo "WARNING: no backend/.venv to pin from; taking the newest releases (run the backend tests first)"
fi

echo "Downloading wheels for linux/aarch64, CPython $PI_PYTHON, into $OUT_DIR"
# pip evaluates environment markers with THIS machine's values, not the Pi's. SQLAlchemy needs
# greenlet only when platform_machine is aarch64/x86_64, which an arm64 Mac is not, so it is
# named here explicitly. pip itself is downloaded so the Pi can bootstrap it without ensurepip.
"${PIP[@]}" download "${TARGET[@]}" ${CONSTRAINTS[@]+"${CONSTRAINTS[@]}"} -r "$REQUIREMENTS" greenlet pip

# Check, with the Pi's markers, that the folder alone satisfies requirements.txt. uv can
# resolve for another platform; without uv the check is skipped (setup_pi.sh fails loudly
# on the Pi if anything is missing).
if command -v uv >/dev/null 2>&1; then
  echo "Checking that the wheels alone satisfy requirements.txt on aarch64 / CPython $PI_PYTHON"
  uv pip compile --quiet --no-index --find-links "$OUT_DIR" \
    --python-platform "aarch64-manylinux_${PI_GLIBC}" --python-version "$PI_PYTHON" \
    --no-header --output-file "$OUT_DIR/../pi-requirements.lock" \
    ${CONSTRAINTS[@]+"${CONSTRAINTS[@]}"} "$REQUIREMENTS"
  echo "OK: resolved offline ($(grep -c '==' "$OUT_DIR/../pi-requirements.lock") packages)"
else
  echo "uv not found: skipped the offline resolution check"
fi

echo "$PI_PYTHON" > "$OUT_DIR/PI_PYTHON"
echo "Done: $(find "$OUT_DIR" -name '*.whl' | wc -l | tr -d ' ') wheels"
