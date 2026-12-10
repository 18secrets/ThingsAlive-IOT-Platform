#!/usr/bin/env bash
# vani_ctl.sh — Start / Stop / Restart / Status for the Vani session.
#
# This is the control plane behind the SDR Command Center buttons:
#   scripts/vani_ctl.sh start    bring the full chain live (tunnel ->
#                                service -> webhook sync), no-op if live
#   scripts/vani_ctl.sh stop     stop the service (and the tunnel)
#   scripts/vani_ctl.sh restart  stop, then start
#   scripts/vani_ctl.sh status   rebuild + print data/session_status.json
#
# Every subcommand leaves a fresh data/session_status.json behind
# (built by scripts/vani_status.py). Start ALWAYS force-restarts the
# service process once it decides work is needed — start_vani.sh is
# idempotent on /health, which previously let a stale process keep an
# old PUBLIC_BASE_URL (the Oct 29 stale-config trap); killing the PID
# first makes the restart config-aware.
set -u
cd "$(dirname "$0")/.."
ROOT="$PWD"
PIDFILE=data/vani-service.pid
TUNNEL_PIDFILE=data/tunnel.pid
URLFILE=data/public_url.txt
STATUS=data/session_status.json
LOCAL_HEALTH="http://127.0.0.1:8080/health"

log() { echo "[vani_ctl] $*"; }
fail() { echo "[vani_ctl] ERROR: $*" >&2; exit 1; }

rebuild_status() { python3 scripts/vani_status.py >/dev/null 2>&1 || true; }

snapshot_field() {
  python3 -c "
import json,sys
try: d=json.load(open('$STATUS'))
except Exception: print(''); sys.exit(0)
v=d
for part in '$1'.split('.'):
    v = (v or {}).get(part) if isinstance(v, dict) else None
print('' if v is None else v)
"
}

public_url() { [ -s "$URLFILE" ] && tr -d '[:space:]' < "$URLFILE" || true; }

public_healthy() {
  local url; url="$(public_url)"
  [ -n "$url" ] && curl -fsS --max-time 8 "${url}/health" >/dev/null 2>&1
}

pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

read_pid() { [ -s "$1" ] && tr -d '[:space:]' < "$1" || true; }

# Graceful kill, escalating to -9 after ~3s. Returns 0 if the pid is
# gone (or never existed).
kill_pid_graceful() {
  local pid="$1" i
  pid_alive "$pid" || return 0
  kill "$pid" 2>/dev/null || true
  for i in 1 2 3 4 5 6; do
    pid_alive "$pid" || return 0
    sleep 0.5
  done
  kill -9 "$pid" 2>/dev/null || true
  sleep 0.5
  pid_alive "$pid" && return 1 || return 0
}

# ---------------------------------------------------------------- start

do_start() {
  rebuild_status
  if [ "$(snapshot_field session_live)" = "True" ]; then
    log "ALREADY_LIVE"
    return 0
  fi

  # 1) Something must answer on :8080 BEFORE any tunnel work:
  #    start_tunnel.sh's health gate probes THROUGH the tunnel to the
  #    local service, so with the service down the gate can never pass
  #    and it would burn its whole retry loop (hit in verification).
  #    If the service is down, start it now with whatever .env holds;
  #    it gets force-restarted in step 3 once the final URL is known.
  if ! curl -fsS --max-time 3 "$LOCAL_HEALTH" >/dev/null 2>&1; then
    log "service down — starting it so the tunnel health gate can pass"
    bash scripts/start_vani.sh || fail "pre-tunnel service start failed; see data/vani-service.log"
  fi

  # 2) Tunnel: rebuild only if the current public URL doesn't answer.
  if ! public_healthy; then
    log "public URL unhealthy — rebuilding tunnel"
    bash scripts/start_tunnel.sh || fail "start_tunnel.sh failed; see data/tunnel.log"
    # The tunnel log is append-only across runs: the LAST URL in it is
    # the live one (never head -1 — that resurrected a dead URL on
    # Oct 29). Record it and point the config at it.
    local url
    url=$(grep -oE 'https://[a-z0-9-]+\.(trycloudflare\.com|run\.pinggy-free\.link|free\.pinggy\.net)' data/tunnel.log 2>/dev/null | tail -1 || true)
    [ -n "$url" ] || fail "tunnel came up but no URL found in data/tunnel.log"
    printf '%s' "$url" > "$URLFILE"
    if grep -q '^PUBLIC_BASE_URL=' .env; then
      sed -i "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=${url}|" .env
    else
      printf '\nPUBLIC_BASE_URL=%s\n' "$url" >> .env
    fi
    log "public url: $url"
  fi

  # 3) Service: FORCE-restart so the process loads the current .env.
  local pid; pid="$(read_pid "$PIDFILE")"
  if pid_alive "$pid"; then
    log "stopping existing service pid $pid (forced restart)"
    kill_pid_graceful "$pid" || fail "could not stop service pid $pid"
    # Wait for the port to actually close before rebinding.
    local i
    for i in $(seq 1 10); do
      curl -fsS --max-time 2 "$LOCAL_HEALTH" >/dev/null 2>&1 || break
      sleep 0.5
    done
  fi
  bash scripts/start_vani.sh || fail "start_vani.sh failed; see data/vani-service.log"

  # 4) Point the Twilio number at the current public URL (read-back
  # verified by the sync script itself).
  bash scripts/sync_inbound_webhook.sh || fail "inbound webhook sync failed"

  # 5) Verdict from a fresh snapshot.
  rebuild_status
  local live; live="$(snapshot_field session_live)"
  log "snapshot: $ROOT/$STATUS session_live=$live"
  [ "$live" = "True" ] || fail "start completed but session is not live; see $STATUS issues"
  log "STARTED"
}

# ----------------------------------------------------------------- stop

do_stop() {
  local pid; pid="$(read_pid "$PIDFILE")"
  if pid_alive "$pid"; then
    kill_pid_graceful "$pid" && log "service pid $pid stopped" \
      || log "WARN: service pid $pid did not die"
  else
    log "service not running"
  fi

  # Tunnel: only kill the pid recorded in data/tunnel.pid, and only if
  # its command line is recognizably this service's tunnel (ssh to
  # pinggy or cloudflared) — never a blind pkill.
  local tpid; tpid="$(read_pid "$TUNNEL_PIDFILE")"
  if pid_alive "$tpid"; then
    local cmdline; cmdline=$(tr '\0' ' ' < "/proc/$tpid/cmdline" 2>/dev/null || true)
    case "$cmdline" in
      *pinggy*|*cloudflared*|*trycloudflare*)
        kill_pid_graceful "$tpid" && log "tunnel pid $tpid stopped" \
          || log "WARN: tunnel pid $tpid did not die"
        ;;
      *)
        log "tunnel pid $tpid cmdline not recognized as the vani tunnel — left running"
        ;;
    esac
  else
    log "tunnel process not running"
  fi

  rebuild_status
  log "STOPPED"
}

# ----------------------------------------------------------------- main

case "${1:-}" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop; do_start ;;
  status)  rebuild_status; cat "$STATUS" ;;
  *) echo "usage: $0 start|stop|restart|status" >&2; exit 2 ;;
esac
