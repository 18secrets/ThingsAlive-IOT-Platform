#!/usr/bin/env bash
# Expose the local Vani service at a public https URL and record it in
# data/public_url.txt.
#
# Strategy:
#  1. Cloudflare quick tunnel (trycloudflare) via cloudflared — preferred.
#     NOTE: in this sandbox all egress must traverse an HTTP CONNECT proxy
#     (HTTPS_PROXY) and DNS is sinkholed to fake IPs; cloudflared does NOT
#     honor proxy env vars, so its API call fails here with
#     "tls: first record does not look like a TLS handshake". On a normal
#     network this path works and is used.
#  2. Fallback (works in this sandbox): Pinggy free tunnel over SSH :443,
#     with ssh's ProxyCommand routed through the sandbox egress proxy via
#     socat. Free Pinggy tunnels expire after 60 minutes.
#
# Idempotent: if data/public_url.txt already serves /health, does nothing.
set -u
cd "$(dirname "$0")/.."
PORT=8080
URLFILE=data/public_url.txt
LOG=data/tunnel.log
PIDFILE=data/tunnel.pid
CF="${CLOUDFLARED:-$HOME/workspace/tools/cloudflared}"

healthy_url() { [ -n "${1:-}" ] && curl -fsS --max-time 10 "${1}/health" >/dev/null 2>&1; }

if [ -s "$URLFILE" ] && healthy_url "$(cat "$URLFILE")"; then
  echo "tunnel already up: $(cat "$URLFILE")"
  exit 0
fi
[ -f "$PIDFILE" ] && kill "$(cat "$PIDFILE")" 2>/dev/null; sleep 1

# --- 1) cloudflared quick tunnel -------------------------------------------
if [ -x "$CF" ]; then
  : > "$LOG"
  "$CF" tunnel --url "http://127.0.0.1:${PORT}" --no-autoupdate >>"$LOG" 2>&1 &
  cf_pid=$!
  for i in $(seq 1 20); do
    url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | grep -v '^https://api\.' | tail -1 || true)
    if [ -n "$url" ]; then
      sleep 3
      if healthy_url "$url"; then
        echo "$cf_pid" > "$PIDFILE"
        printf '%s' "$url" > "$URLFILE"
        echo "public url (cloudflared): $url"
        exit 0
      fi
    fi
    kill -0 "$cf_pid" 2>/dev/null || break
    sleep 1
  done
  kill "$cf_pid" 2>/dev/null
  echo "cloudflared path unavailable (see $LOG); falling back to pinggy"
fi

# --- 2) Pinggy over SSH through the egress proxy ----------------------------
PXAUTH=$(python3 -c "
import os,urllib.parse
u=urllib.parse.urlparse(os.environ.get('HTTPS_PROXY',''))
print(f'{u.username}:{u.password}' if u.username else '')
")
: > "$LOG"
ssh -p 443 -R0:127.0.0.1:${PORT} \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o ServerAliveInterval=20 -o ExitOnForwardFailure=yes \
  -o "ProxyCommand=socat - PROXY:hatch-egress-proxy:%h:%p,proxyport=3128,proxyauth=${PXAUTH}" \
  a.pinggy.io >>"$LOG" 2>&1 &
ssh_pid=$!
echo "$ssh_pid" > "$PIDFILE"
for i in $(seq 1 60); do
  url=$(grep -oE 'https://[a-z0-9-]+\.(run\.pinggy-free\.link|free\.pinggy\.net)' "$LOG" | tail -1 || true)
  if [ -n "$url" ] && healthy_url "$url"; then
    printf '%s' "$url" > "$URLFILE"
    echo "public url (pinggy, free tunnel — expires in 60 min): $url"
    exit 0
  fi
  kill -0 "$ssh_pid" 2>/dev/null || break
  sleep 1
done
echo "ERROR: no working tunnel established; see $LOG" >&2
exit 1
