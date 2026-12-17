#!/usr/bin/env bash
# Same steps as the live service's start command, one per line.
set -e
mkdir -p /var/lib/gridstore/conf /var/lib/gridstore/data /var/lib/gridstore/log /var/lib/gridstore/txnlog /var/lib/gridstore/backup
chown -R gsadm:gridstore /var/lib/gridstore
# 0 (the default here) is what live runs: every commit waits for the log on disk. The
# load test found that costs ~5.7 ms a row on a Railway volume, so the mode can be set
# per run to measure the difference; it never changes what live runs.
sed -i "s/\"logWriteMode\":1/\"logWriteMode\":${GRIDDB_LOG_WRITE_MODE:-0}/" /usr/griddb-5.6.0/conf_multicast/gs_node.json
grep -o '"logWriteMode":[^,]*' /usr/griddb-5.6.0/conf_multicast/gs_node.json
sed 's/isSystemInitialized=1/isSystemInitialized=0/' /start-griddb.sh > /tmp/start.sh
chmod 755 /tmp/start.sh
cd /tmp
echo "griddb boot: addresses $(hostname -I)"
exec runuser -u gsadm -- bash /tmp/start.sh griddb
