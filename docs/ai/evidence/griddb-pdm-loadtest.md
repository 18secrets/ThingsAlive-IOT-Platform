# GridDB load test for predictive maintenance, on Railway

Run 2026-12-16 on Railway Development, natively (x86_64), against a throwaway GridDB
(`griddb-loadtest`, GridDB 5.6.0 CE, its own 50 GB volume) started with the live `griddb`
service's own start command. Runner: `griddb-loadtest-runner`, `scripts/griddb-bench/pdm-load.js`.
Branch `test/griddb-pdm-loadtest`, base `origin/main` at `af413f0`. Live data was never touched.

QGDB1 (`griddb-benchmark.md`) ran emulated, so its timings never counted. These do.

## What was loaded

D65's shape as built: one container per series per month, named as the app names them.

| Run | Data | Readings | Load rate |
|---|---|---|---|
| A: fleet + motors | 17 machines × 10 signals at 30 s, plus 20 motors × 3 vibration axes at 1 s, 90 days | 44,064,000 fleet loaded; vibration stopped at ~362M (disk full) | 122,114 /s fleet; 104k–128k /s vibration |
| B: all sensors | 17 machines × the 7 construction demo sensors (coolant, hydraulic oil, oil pressure, engine load, fuel level, fuel use, running status) at 1 s, 20 days | 205,632,000, count matched | 113,987 /s, steady from start to end |

Both loads ran with `logWriteMode 1` (see below); a multiPut of one hour × 119 series took
3.3 s median, 5.1 s worst.

## Storage

Run B at rest: data files 10,656,618,943 bytes for 205,632,000 readings = **51.8 B a reading**,
the same as QGDB1's 51.5 B. Transaction log 0.6 MB after the restart's checkpoint.

Run A filled its 50 GB volume at roughly 410M readings. That is not the per-reading cost: during
a sustained bulk load the transaction log grows until a checkpoint clears it. **Budget volume
headroom for the log during any bulk import or backfill**, not only for the data.

## The finding that matters first: live's log write mode

Live `griddb` starts with `logWriteMode 0`: every commit waits for its log record on disk.
On a Railway volume that costs **~5.7 ms a row**:

| multiPut of | `logWriteMode 0` (live today) | `logWriteMode 1` (flush every second) |
|---|---|---|
| 1 row | 16 ms | 5 ms |
| 100 rows | 640 ms | 7 ms |
| 1,000 rows | 5.6 s | 7 ms |
| 10,000 rows | 57.6 s | 74 ms |
| 50,000 rows | not run | 166 ms |

So live ingest is capped near **175 rows/s**, and any burst (a logger's store-and-forward dump,
a backfill, a demo reset) is paid for at that rate. Mode 1 risks losing up to one second of
acknowledged writes if the machine itself fails; a GridDB process crash alone loses nothing
the OS has already been handed. Nothing in DECISIONS.md records why live uses 0.
**Tapas approved the change; live moved to `logWriteMode 1` at 08:59 UTC on 16 Dec**: one
substring of the `griddb` service's start command (its `sed` now writes 1), applied through
Railway's API with a read-back that matched, then a deploy. Both `gs_node.json` copies read 1
afterwards and the node came back ACTIVE, with no GridDB errors in the writers' logs.

## Real time: one reading per sensor every second (run B data, 119 sensors, 10 minutes)

Each second the runner writes one reading to each of the 119 series in one `multiPut`
(119 containers, one row each), then waits for the next second. A second whose write takes
longer than a second means ingest is falling behind.

| Run | Write per second, median / p95 / max | Seconds that fell behind |
|---|---|---|
| `logWriteMode 0` (live today), reader running | 1.30 / 1.50 / 1.87 s | **600 of 600** |
| `logWriteMode 1`, reader running | 0.89 / 1.04 / 1.37 s | 78 of 600 |
| `logWriteMode 1`, writer alone (`LIVE_READER=0`) | 0.94 / 1.21 / 2.13 s | 184 of 600 |

The writer alone was no faster than with the reader beside it, so the reads were not what
slowed it. **The cost is per container per call, not per reading.** A 50,000-row multiPut into one
container took 166 ms; 119 one-row writes into 119 containers take ~0.9-1.3 s. So live's
setting is one limit and the shape of the write is the other. A real ingest that buffers a
few seconds per series and writes them together pays the per-container cost once per batch,
not once per reading; that, not only the log mode, is what makes per-second sampling fit.

The reads the side process made during these runs reported 3-5 ms for a 20-day stats read
that took 220 ms in the reads phase. That is not believable and is left out until explained.

The first attempt at this phase died: the reader hit `60157 DS_CONTAINER_UNEXPECTEDLY_REMOVED`
on a cached container handle while the writer ran, and the writer then crashed on the closed
pipe. The runner now counts read errors and carries on; the two runs above logged none.

## Reads (run B, one series at 1 s unless stated; median of 5 after a warm-up)

| Read | Readings | Time |
|---|---|---|
| Raw, 1 hour | 3,600 | 15 ms |
| Raw, 1 day | 86,400 | 259 ms |
| Raw, 7 days | 604,800 | 1.71 s |
| Raw, 20 days | 1,728,000 | **refused**: `CM_MEMORY_LIMIT_EXCEEDED` (transactionWork 128 MB) |
| Mean and spread over 20 days, computed in GridDB (COUNT, AVG, VARIANCE per month) | 1,728,000 | **220 ms** |
| Hourly trend line over the window (`TIME_SAMPLING`) | 480 points | **14 ms** |
| Mean and spread, all 7 sensors of one machine | 7 × 1,728,000 | 1.70 s |
| Machine page: 12 h × 7 sensors, raw | 302,400 | 916 ms |
| Nightly baseline sweep: all 119 series, 20 days each, in-store stats | 205.6M covered | 128 s |

**What this means for predictive maintenance at 1 s sampling:** a baseline or wear trend must
ask GridDB for statistics or sampled points, never pull the raw window. One query cannot
return more than roughly a million rows under the default memory limit, and the in-store
statistics are ~10× faster than reading 7 days raw. Today's app reads raw rows into Node;
at 30 s sampling that is fine (86k rows a month), at 1 s it is not.

## Not done

- Run A's reads (the volume filled first); run B covers the same read shapes on 20 days.
- 90-day windows at 1 s: 90 days of 7 sensors × 17 machines is ~925M readings, ~48 GB of
  data before log headroom.
- `storeMemoryLimit` and the transaction work memory were left at the image defaults, as live.
