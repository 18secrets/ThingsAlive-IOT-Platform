# QGDB — hot telemetry on GridDB (D65)

Paste into Claude Code CLI in the repository root.
Read `CLAUDE.md` first; every rule in it applies. Read D12, D13, D14 and **D65** in
`docs/ai/DECISIONS.md` before anything else.

Four tasks, in order. Each is its own branch and its own MR. Do not start the next until
the previous one is merged.

---

## QGDB1 — benchmark before anything moves

**Branch:** `feature/griddb-benchmark` off `origin/main`.

D65 is a bet on growth; this task is the evidence. Nothing under `src/` changes.

- A throwaway GridDB (Docker `griddb/griddb`, pinned tag) and the local Postgres with the
  QPART1 partitions.
- Load the same synthetic set into both: 170 assets × 10 signals × 90 days at 30 s
  (~441M rows; a 10% slice first to check the harness).
- Measure, and write the numbers to `docs/ai/evidence/griddb-benchmark.md`:
  1. Disk size, data plus indexes.
  2. Batched ingest rate, plus one logger backlog of 960 readings per signal.
  3. The machine page read: a 12-hour series × 8 signals for one machine (D29).
  4. The replay read: 90 days for one machine (D28).
  5. A late reading re-sent for an existing timestamp: it overwrites itself, with no
     duplicate.
- Scripts go in `scripts/griddb-bench/`. Uses `griddb-node-api` there only.

**Done when:** the evidence file states, for each of the four reasons in D65, whether
GridDB won and by how much. If it lost on storage or reads, stop and report; D65 is
reopened, not carried.

## QGDB2 — the `TelemetryStore` port, Postgres behind it

**Branch:** `feature/telemetry-store-port`.

Pure refactor. No GridDB yet, no behaviour change.

- `src/telemetry/store/telemetry-store.ts`: the interface. Write a batch, read a window
  for one series, read a window for many series, read the latest per series, and read
  for export. Every method takes a server-resolved tenant, never a container or table name.
- `PostgresTelemetryStore` implements it over today's table.
- Move every reader of `telemetry_reading` outside `src/telemetry` onto the port. As of
  `5e68598` that is about 25 files (`grep -rln "telemetry_reading\|TelemetryReading" src`).
  The five that JOIN in SQL become read-then-join in the service, still bounded by their
  window.
- An architecture test that fails if anything outside `src/telemetry` names
  `telemetry_reading` or the entity.

**Done when:** the full suite passes with no existing test edited. If one has to change,
stop and report it.

## QGDB3 — `GridDbTelemetryStore` and dual write

**Branch:** `feature/griddb-telemetry-store`.

- Add `griddb-node-api` (approved in D65) and the GridDB C client to the Dockerfile.
- `GridDbTelemetryStore`: one TimeSeries container per series per month, named as D65
  says, row key `source_timestamp`. Container names come only from the resolved tenant
  plus IMEI plus signal plus month, sanitised; a name that would not round-trip is refused.
  A window that crosses a month reads both containers and merges in order.
- Writes follow D65's first-wins procedure: Postgres advisory lock per container, read present keys, put only
  the absent ones, commit. `put` alone is never used for a reading.
- `TELEMETRY_STORE_WRITE=postgres|dual` and `TELEMETRY_STORE_READ=postgres|griddb`,
  defaulting to `postgres` / `postgres`. Dual write goes to GridDB first, then Postgres,
  then the watermark (D65's ordering).
- Tests, against a GridDB in the test setup:
  - a re-sent reading for the same timestamp is stored once, with the **first** value and
    the **first** `received_at`, and is counted as a duplicate;
  - two overlapping batches for the same series fired together (`Promise.allSettled`) both
    settle, each timestamp is stored once, and it holds the first value;
  - a read for tenant A never returns tenant B's series, attempted, not asserted by name;
  - the port's contract suite passes against both stores.

**Railway:** a GridDB service is new, so creating it is safe by construction. Setting the
two `TELEMETRY_STORE_*` variables on existing services is **not** — it needs its own
written instruction naming the service, the variable and the read-append-verify procedure.
Do not redeploy anything.

## QGDB4 — read flip and expiry

**Branch:** `feature/griddb-read-flip`.

- A comparison job: for one shift cycle, every read through the port is served from Postgres
  and compared with GridDB; differences are logged with the series and window.
- After a clean cycle, `TELEMETRY_STORE_READ=griddb` (again, a named variable change).
- The D14 export reads from the port. A month's containers are dropped only after that
  month's export is verified by count and checksum; the drop is refused otherwise, the
  same way the `DROP TABLE` is today. (GridDB 5.x has no row expiry; QGDB1 found it.)
- A test attempts the drop with a mismatched checksum and expects it refused, with the
  containers still readable.
- No migration drops `telemetry_reading`. The partitions age out under D14.

## Open before QGDB3

- Where GridDB runs: a Railway service from the official image, or GridDB Cloud. This decides
  the connection shape (native client against a cluster vs. a notification member list).
- Backups for GridDB on Railway; the Postgres plan's backups do not cover it.
