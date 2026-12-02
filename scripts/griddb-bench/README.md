# QGDB1 — GridDB vs partitioned Postgres for `telemetry_reading`

The benchmark D64 is gated on. Same synthetic data into both stores, then size, ingest,
reads, resend behaviour and retention. Nothing here is part of the app build; it runs in
Docker with its own `package.json`.

## Run

```sh
cd scripts/griddb-bench
BENCH_LABEL=x86-vm-native ./run.sh          # 17 machines × 10 signals × 90 days, ~44M rows
ASSETS=170 BENCH_LABEL=x86-vm-full ./run.sh  # the full tenant, ~441M rows, ~160 GB free disk
docker compose down -v                       # removes both databases' volumes
```

Results append to `results/<BENCH_LABEL>.jsonl`, one JSON line per step and store.

## Where the numbers can be trusted

GridDB, its C client and the runner are **x86_64 only**. On an ARM Mac they run under
emulation, so their timings measure the emulator. Label an ARM run `*-emulated` and take
only **sizes and behaviour** from it. Timings (ingest, backlog, reads) need an x86_64 Linux
host. Same scripts, a different label.

Both databases are capped at 2 CPUs and 3 GB in `docker-compose.yml`, so neither one wins on
resources. Postgres is 18, the version Railway runs.

## What each step measures

| Step | What | Decision |
|---|---|---|
| `load` | batched ingest rate, all series | D12, D64 |
| `count` / size | rows, Postgres heap and total incl. indexes; GridDB `storeTotalUse` | D13 |
| `resend` | the same reading again: once an hour late, once with a new value | G06, ingest dedupe |
| `reads` | machine page: 12 h × 8 signals (D29); replay: 90 days × all signals (D28), median of 5 after a warm-up | D28, D29 |
| `backlog` | one logger dumping 8 h, 960 readings per signal | D12 |
| `expiry` | whether GridDB can expire rows by age | D14 |

## Restarting Docker mid-run

The `griddb/griddb` image writes the container's IP into `gs_node.json` on first start and
never again. If the Docker VM restarts and the container comes back on a new IP, every
client call fails with `CC_PLATFORM_ERROR … Connection refused`. Recreate it:
`docker compose rm -sf griddb && docker volume rm griddb-bench_griddb-data`.

## Known client quirk

`griddb-node-api@0.8.6` declares a native build but does not publish `binding.gyp`, so
`npm install` fails. Install with `--ignore-scripts`; the package's prebuilt N-API
`griddb.node` loads against C client 5.6.0. QGDB3's Dockerfile needs the same.
