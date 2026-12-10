#!/usr/bin/env bash
# Start the Vani FastAPI service locally (uvicorn via run.py, port 8080).
# Idempotent: if /health already answers, does nothing.
# Honors VANI_DRY_RUN from the caller's environment (e.g. VANI_DRY_RUN=1 ./start_vani.sh).
set -u
cd "$(dirname "$0")/.."
PORT=8080
LOG=data/vani-service.log
PIDFILE=data/vani-service.pid

if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "vani-service already healthy on :${PORT}"
  exit 0
fi

set -a; [ -f .env ] && . ./.env; set +a
export VANI_DRY_RUN="${VANI_DRY_RUN:-}"

nohup python3 run.py >>"$LOG" 2>&1 &
echo $! > "$PIDFILE"
echo "started vani-service pid $(cat "$PIDFILE") (VANI_DRY_RUN='${VANI_DRY_RUN}')"

for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "healthy: http://127.0.0.1:${PORT}/health"
    # Fresh start: re-point the Twilio number's inbound voice webhook
    # at the current PUBLIC_BASE_URL (tunnels are ephemeral). Warning
    # only on failure — outbound dialing is unaffected.
    if [ -x scripts/sync_inbound_webhook.sh ]; then
      scripts/sync_inbound_webhook.sh || echo "WARN: inbound webhook sync failed (see above); inbound calls may not reach this instance" >&2
    fi
    exit 0
  fi
  sleep 1
done
echo "ERROR: /health did not come up in 30s; see $LOG" >&2
exit 1
