#!/usr/bin/env bash
set -euo pipefail

OFFLINE_ARG="${1:-}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [[ "$OFFLINE_ARG" == "--offline" ]]; then
  export OFFLINE_MODE="true"
fi
export PYTHONUNBUFFERED="1"

if [[ -x ".venv/bin/python" ]]; then
  PYTHON_EXE=".venv/bin/python"
else
  PYTHON_EXE="python3"
fi

if [[ ! -d "frontend/node_modules" ]]; then
  echo "Missing frontend/node_modules. Run 'npm --prefix frontend install' first." >&2
  exit 1
fi

BACKEND_PID=""
FRONTEND_PID=""

cleanup() {
  echo ""
  echo "Stopping TwinPilot services..."
  if [[ -n "$FRONTEND_PID" ]] && kill -0 "$FRONTEND_PID" 2>/dev/null; then
    kill "$FRONTEND_PID" 2>/dev/null || true
  fi
  if [[ -n "$BACKEND_PID" ]] && kill -0 "$BACKEND_PID" 2>/dev/null; then
    kill "$BACKEND_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

"$PYTHON_EXE" -m uvicorn backend.api.app:app --host 127.0.0.1 --port 8000 &
BACKEND_PID=$!

npm --prefix frontend run dev -- --port 5173 &
FRONTEND_PID=$!

HEALTH_URL="http://127.0.0.1:8000/health"
FRONTEND_URL="http://localhost:5173"

echo "Waiting for $HEALTH_URL ..."
for _ in $(seq 1 90); do
  if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "Backend process exited unexpectedly." >&2
    exit 1
  fi
  if "$PYTHON_EXE" -c "import urllib.request, json; d=json.loads(urllib.request.urlopen('$HEALTH_URL', timeout=2).read()); assert d.get('status')=='ok'" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

echo "Waiting for $FRONTEND_URL ..."
for _ in $(seq 1 40); do
  if "$PYTHON_EXE" -c "import urllib.request; urllib.request.urlopen('$FRONTEND_URL', timeout=2)" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

HEALTH_JSON="$("$PYTHON_EXE" -c "import urllib.request; print(urllib.request.urlopen('$HEALTH_URL', timeout=2).read().decode())")"

echo ""
echo "============================================================"
echo " TwinPilot Demo Ready"
echo "============================================================"
echo " Cockpit URL : $FRONTEND_URL"
echo " API Health  : $HEALTH_URL"
echo " Health JSON : $HEALTH_JSON"
echo "============================================================"
echo "Press Ctrl+C to stop both services."

wait "$BACKEND_PID" "$FRONTEND_PID"
