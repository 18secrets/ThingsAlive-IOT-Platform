#!/usr/bin/env bash
# Re-point the Twilio number's inbound voice webhook at the current
# PUBLIC_BASE_URL (/voice-inbound). Thin wrapper: loads .env, runs
# the python sync (which verifies by read-back). Non-fatal by
# default — start_vani.sh calls it on fresh starts and only warns.
set -u
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
python3 scripts/sync_inbound_webhook.py
