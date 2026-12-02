#!/usr/bin/env bash
# QGDB1 end to end. Usage: BENCH_LABEL=<where-it-ran> ./run.sh
# The label goes into every result line. Use one that says what the numbers can be
# trusted for, e.g. "mac-arm-emulated" (sizes and behaviour only) or "x86-vm-native".
set -euo pipefail
cd "$(dirname "$0")"
: "${BENCH_LABEL:?set BENCH_LABEL to say where this ran}"
export BENCH_LABEL ASSETS="${ASSETS:-17}" DAYS="${DAYS:-90}"

run() { docker compose --profile run run --rm -T runner node bench.js "$@"; }

docker compose up -d griddb postgres
# The GridDB image has no healthcheck; it is usable once its start script says so.
until docker compose logs griddb 2>/dev/null | grep -q 'cluster has been started'; do sleep 5; done
docker compose --profile run build runner

for step in schema load count; do run "$step"; done

# GridDB's checkpoint interval in this image is 300 s. Wait past it so the files on
# disk are the settled ones. storeTotalUse (chunks in use, memory plus file) is the
# figure to compare; du is recorded alongside for anyone who wants the raw bytes.
sleep 330
docker compose exec -T griddb bash -c '
  gs_stat -u admin/admin | jq -c "{storeTotalUse: .performance.storeTotalUse, dataFileSize: .performance.dataFileSize, storeCompressionMode: .performance.storeCompressionMode}"
  du -sb /var/lib/gridstore/data | cut -f1
  du -sb /var/lib/gridstore/txnlog 2>/dev/null | cut -f1 || echo 0
' | {
  read -r stat; read -r du_data; read -r du_log
  echo "{\"at\":\"$(date -u +%FT%TZ)\",\"label\":\"$BENCH_LABEL\",\"step\":\"size\",\"store\":\"griddb\",\"gsStat\":$stat,\"duDataBytes\":${du_data:-0},\"duTxnlogBytes\":${du_log:-0}}" \
    | tee -a "results/$BENCH_LABEL.jsonl"
}

for step in resend reads backlog expiry; do run "$step"; done
echo "done: results/$BENCH_LABEL.jsonl"
