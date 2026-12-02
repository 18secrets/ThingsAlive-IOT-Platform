# QGDB1 evidence — GridDB vs partitioned Postgres for `telemetry_reading`

Run 2026-12-02 on the Mac (Apple Silicon), label `mac-arm-emulated`. Scripts and raw
lines: `scripts/griddb-bench/`, `scripts/griddb-bench/results/mac-arm-emulated.jsonl`.
Branch base `origin/main` at `5e68598`.

**What this run can be trusted for:** sizes and behaviour. GridDB, its C client and the
runner are x86_64 only and ran under emulation, so **no timing below settles D64's speed
or ingest reasons.** Postgres 18 ran natively, but its client (the runner) was emulated too.
Timings need the same scripts on an x86_64 Linux host.

Data: 17 machines × 10 signals × 90 days at 30 s, 44,064,000 rows (a tenth of D13's
170-machine tenant). The Postgres load was cut off at **33,644,160 rows** (13 of 17 machines
complete) when the Docker VM was stopped from outside the run. Postgres was then measured
on those rows and removed. Per-row figures are unaffected; every Postgres read below is of
machine 0, which was fully loaded.

## Results against D64's four reasons

| Reason | Postgres (partitioned, as on `main`) | GridDB 5.6 CE (D64 shape) | Verdict |
|---|---|---|---|
| **Storage** | 367 B/row incl. indexes (128 B heap) · 12.36 GB for 33.6M rows | **51.5 B/row** · 2.27 GB for 44.1M rows (`storeTotalUse`; data file 2.29 GB) | **GridDB, ~7× smaller.** Most of that is the shape, not the engine (see below) |
| **Ingest** | ~17.6k rows/s for the first 27M, then **~1.2k rows/s** once the random-UUID primary key outgrew memory; 206 GB written to disk for 12 GB of data | 34.1k rows/s, **steady to 44M** (client-bound: GridDB sat at ~1–2% CPU) | Postgres's degradation is real (native server). GridDB's number is emulated; no speed claim |
| **Query speed** | page 87 ms · replay 18.2 s (2.6M rows) | page 195 ms · replay 44.2 s | **Not shown.** Emulated GridDB; nothing here says it is faster |
| **Retention / expiry** | `DROP TABLE` on a monthly partition after a verified export (D14) | **Row expiry refused: `1007 CM_NOT_SUPPORTED`** in 5.x | **D64's expiry plan does not work** as written |

Extrapolated to D13's full tenant (441M rows, 90 days hot): Postgres ~162 GB as the table
stands today (D13 estimated ~110 GB), GridDB ~23 GB. The GridDB transaction log was 2.2 GB
at measurement and must be budgeted on the volume too.

### Why GridDB is smaller, honestly

Per row, Postgres stores `tenant_id`, `imei`, `signal` and `unit` as text, a random `uuid`
`id`, a 24-byte tuple header, and two indexes that both start with `imei, signal`. D64's
GridDB shape puts tenant, IMEI and signal in the container name once per series and keys
rows by timestamp, with no extra index. A narrower Postgres table (an integer series id,
`(series_id, source_timestamp)` as the key, no `uuid`, one index) would close much of the
gap. **That variant was not measured.** It is the obvious control before committing to a
second database on storage grounds alone.

## Behaviour that changes D64

**1. A re-sent reading overwrites, and nobody can tell.** The same reading sent again an
hour later, then with a new value:

| | Postgres (`ON CONFLICT DO NOTHING`) | GridDB (`put` on the row key) |
|---|---|---|
| Value after retry / correction | 57.534 / 57.534 (first wins) | 57.534 / **58.534** (last wins) |
| `received_at` after retry | original kept | **moved by 1 h** |
| Duplicate reported to ingest | yes (`rowCount` 0) | **no** (`put` returns `null`) |

So D64's "a re-sent reading overwrites itself" changes two things the app relies on: the
arrival clock G06 says to preserve, and the duplicate count ingest reports today. Keeping
first-wins on GridDB needs a read before every write (a race between two workers), or a
dedupe that stays in Postgres.

**2. Retention needs a different shape.** With no row expiry, the workable equivalent of
D14's "export, verify, then drop" is **one container per series per month**
(`tr_<tenant>_<imei>_<signal>_<yyyy_mm>`), dropped only after that month's export is
verified, the same as a partition. That multiplies containers by the months held (~4×) and
moves cross-month reads into the store port.

**3. Operational.** GridDB, its C client and `griddb-node-api` are x86_64 only (fine on
Railway, not on ARM Macs). `griddb-node-api@0.8.6` cannot be built from npm; it installs
only with `--ignore-scripts`, using its prebuilt binary. The official Docker image writes its
own IP into its config on first start, so a restarted container with a new IP refuses every
connection until it is recreated.

## What this means for D64

- **Storage:** GridDB wins clearly as designed. Whether the engine or the shape earns it is
  open until the narrow-Postgres control is measured.
- **Speed and ingest:** unproven either way. Needs the x86_64 run.
- **Duplicates and retention:** D64 as written is wrong on both and needs amending before
  QGDB3: first-wins dedupe and arrival-time preservation, and monthly containers in place
  of row expiry.
- **Separately, and true whichever store wins:** today's Postgres ingest collapses ~15× once
  the random-UUID primary key outgrows memory. That is a finding about `main`, not about
  GridDB.

## Not done

- Timings on x86_64 (`BENCH_LABEL=x86-vm-native ./run.sh`).
- The narrow-Postgres control.
- The Postgres backlog step at full size (the database was removed first; the smoke run had
  9,600 rows in 257 ms against 597 ms for GridDB at full size, not comparable).
