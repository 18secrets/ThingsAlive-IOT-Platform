# The throwaway GridDB for pdm-load.js, started exactly as the live `griddb` service on
# Railway Development is (its start command, copied 2026-12-16), so a load-test number is
# a number about the live setup: synchronous log writes (logWriteMode 0), and the start
# script forced to re-initialise so a redeployed container advertises its new address.
FROM griddb/griddb:5.6.0-jammy
COPY start.sh /railway-start.sh
ENTRYPOINT ["bash", "/railway-start.sh"]
