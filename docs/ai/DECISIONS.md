# Decisions

Settled architecture and the reason. Record once; do not reopen in every conversation.
A decision here is only reversed by a new dated entry that says so.

## D01 — 2.0 never writes to the 1.0 telemetry backend
Read-only through a bounded adapter (`src/legacy`). Users are created in 2.0; the existing
platform keeps the raw data. Any layer that needs to write upstream is wrong about where
its data lives. Matches G05.

## D02 — Row-level security runs under an unprivileged role
`ta_app` owns nothing and cannot `BYPASSRLS`; tenant context is transaction-local; policies
are `FORCE`d. RLS is inert under a superuser even with FORCE, so the role and the
`SET LOCAL` are load-bearing rather than belt-and-braces. Found by a test returning rows it
should not have, not by reading the schema.

## D03 — Capabilities are code, roles are rows
A client can define roles Things Alive has never heard of, so a console that switches on a
role name breaks the first time a customer renames one. `capabilitiesFor(scope)` is the one
answer, used by both the guard and `/me/permissions`; a resolved tenant role wins outright
rather than merging with the static table, or a client could not take a capability away.

## D04 — Granting copies; the copy is the client's
An entitlement copies equipment classes, scenarios, alert templates and causal chains into
the account. Things Alive cannot then write them. Provenance is a content checksum:
`unchangedSinceCopy` compares a fresh checksum against the one stored at copy time,
`newerTemplateAvailable` compares copied version against latest published. Re-granting never
overwrites an existing copy.

This **overrides** shared-contract §2A's "persist versioned references, do not duplicate
authoritative values into an independently editable profile". Both console READMEs endorse
the copy behaviour ("tuned per tenant without touching the underlying Scenario Definition").
Upgrades are surfaced and adopted explicitly, never propagated silently.

## D05 — Published definitions are immutable
`(slug, version)` is unique. A change publishes a new version rather than moving thresholds
under alerts already running on the old one.

## D06 — Mirrors stay upstream-owned; 2.0 owns a table beside them
`equipment_projection` is a read-only mirror and `equipment_profile` holds 2.0's own
attributes next to it. A 2.0 column inside a mirror leaves the next full reconcile unable to
tell upstream drift from a local edit. **Q08S follows this precedent**: `sensor_map_projection`
is not altered, and `signal_binding_version` is a new tenant-owned table beside it.

## D07 — Readiness is per layer; the badge is derived
Storage keeps per-layer availability (shared contract §2A): a machine can be physics-ready,
forecast-blocked and ML-unavailable at once. Display collapses that into the G04 grouping —
Operational, Analytical, Prediction, each row Ready, Pending or Blocked with its reason.
The shipped `availableNow` / `availableLater` / `notApplicable` buckets are retired. Settled
because the delivery kit's G04 and both console READMEs arrived at the same vocabulary
independently.

## D08 — Two model registries, never one control
`llm_provider_config` (answer model) is Master Admin configuration, effective next request.
The embedding profile is pinned and immutable per index generation; changing it invalidates
every stored vector, so it is a reindex migration behind an explicit job and is not reachable
from the provider screen. One combined control is how retrieval gets destroyed silently.

## D09 — Vectors live in the database that holds tenancy
pgvector goes in the existing Postgres, migrated to a pgvector-capable image. No second
database for vectors: one visibility predicate must cover the semantic branch, the lexical
branch and citation downloads, and splitting the store moves retrieval authorization out of
RLS and into application code.

Amended 2026-10-20 by D47: vectors stay in this database, but as `real[]` without pgvector
until the corpus needs an index. The image change is deferred, not done.

## D10 — MCP is internal for now
The adapter is consumed in-process. Remote transport, token audience validation and
client-token forwarding are deliberately out of v1 and are required before any external
consumer. The adapter never implements a second permission policy.

## D11 — The queue is the PostgreSQL outbox
`domain_event` plus the `shift_run` lease ledger. Redis and RabbitMQ are not present and are
not added by assumption.

## D12 — No streaming evaluation layer; scoring stays on shift boundaries
Readings arrive every 30–60 seconds. At ~170 assets and ~10 signals that is ~57 rows/second,
about 0.2% of what one Postgres does with batched inserts, and the next reading is 30,000 ms
away. There is no latency budget to optimise, so no Rust/Go stream worker, no PG-Strom (GPU
only, and not attachable to managed Postgres), no Materialize, and no alerting from memory.

Compute-in-motion also conflicts with the model on purpose: readings are persisted first and
scored on shift boundaries **so a late reading can revise an outcome**. A stream evaluator
cannot revise — it has already alerted.

Four principles from the proposals do transfer, none of them about speed: bounded
pre-allocated buffers for backpressure (the real burst is a store-and-forward logger dumping
an eight-hour backlog, ~960 readings per signal at once); pipelined stages with bounded
queues; deterministic work per cycle — no unbounded query in the hot path, a timeout on
everything, a cap on rows per batch; and fixed-function over dynamic dispatch, which P04's
allowlisted formula AST already is.

**LISTEN/NOTIFY is rejected as an alert path.** Notifications reach only currently-connected
listeners, so a redeploy loses them with no replay; the payload caps at 8000 bytes; a trigger
fires at COMMIT rather than per statement; and PgBouncer in transaction mode breaks LISTEN
outright. An alert lost during a deploy is worse than a polled one, and `domain_event` is
already durable. It remains available as a *wake signal* for the outbox drainer.

## D13 — The scaling axis is storage, not speed
The same arithmetic gives ~1.8B rows/year for one 170-asset tenant — roughly **450 GB**
with the heap tuple plus the dedupe and lookup indexes. That is where this hurts: vacuum,
query planning, backup windows and Railway storage cost.

So: **partition `telemetry_reading` by month with native PostgreSQL declarative
partitioning.** No extension, no image change, no conflict with pgvector, and retention
becomes `DROP TABLE` on a partition rather than a `DELETE` that leaves bloat behind.

TimescaleDB is revisited later and on evidence. Its compression on time-series is genuinely
good, and that is a storage argument rather than an ingest-speed one. If adopted it must be
the **same image that carries pgvector**, or the database splits and D09 breaks.

Nothing in the ingest path changes now. Batched inserts, the dedupe index, watermarks and
late-arrival reconciliation already handle this volume without noticing.

## D14 — 90 days hot, then Parquet outside the database

Raw readings stay at full resolution in `telemetry_reading` for **90 days** — about 441M rows
and ~110 GB for a 170-asset tenant, three or four monthly partitions live at a time — then
export to **Parquet** in object storage and drop the partition. Roughly 11 GB per 90 days
compressed, ~45 GB/year archived. Archives serve model training and historical analytics;
**DuckDB over Parquet** answers the analytics need, so there is no second database.

Four requirements on the export, each for a failure that only appears later:

1. **Archived rows are self-describing.** A raw row is `(imei, signal, value, unit)`, which is
   meaningless in three years once the binding that interpreted it has been superseded and its
   calibration replaced. Denormalise at export: `signal_key`, `measurement_role`, canonical
   unit, `binding_version_id`, `calibration_version_id`, quality flags, and the equipment and
   component it resolved to. Otherwise the archive is numbers nobody can read, and P14's
   dataset is unusable for exactly the reason P14 warns about.
2. **Export, verify, then drop.** Row count and checksum compared against the partition
   before `DROP TABLE`; the drop is refused if they disagree. The failure mode is dropping
   first and discovering the truncation afterwards.
3. **Isolation does not follow the data out.** RLS protects the table; object storage has
   none. Per-tenant prefixes with per-tenant credentials — decided before the first export,
   not after a training job has read across the whole bucket.
4. **90 days is a revision boundary.** Late-arrival handling rewinds and rescores; past the
   window it cannot. An outcome older than 90 days is final, which is a promise to customers
   rather than an operational detail, and belongs somewhere they can see it.

## D15 — Regulatory mandates are library metadata, not a compliance gate

`regulatory_mandates` on a class or model (AIS-140, ICEMA) is descriptive reference data for
the library and for download. **No compliance obligation is attached and none is claimed.**

This corrects an earlier recommendation in this project: that a signal required by a mandate
should report `Blocked` rather than `Pending` when unbound. That assumed the mandates were
obligations. They are not, so mandate-derived signals stay ordinary required or optional per
their class and carry no special severity — presenting them as a gate would imply a
certification nothing here performs. For the same reason the archive in D14 needs no
immutability guarantee and no regulatory retention floor.

## D16 — Alert workflows compile to `alert_rule`; only agent workflows need a new runtime

`alert_rule` stays the runtime's unit of evaluation. `workflow_definition` is the **authored**
layer above it, with a compiler between them. WF04 is a front end plus a compiler, not a new
engine — for `kind = 'alert'`.

Today's triggers already are graph leaves: `signal-threshold` is ReadSignal + Condition,
`no-telemetry` is a freshness gate, `fuel-loss` and `chain-origin` are composite detectors.
A single-condition graph compiles onto the existing table with no schema change. The only
shape that does not fit is multi-condition AND/OR with a sustained window, and that is **one
new trigger kind** holding a compiled expression — not a second runtime.

This avoids the expensive risk: **no migration of live customer alerts.** Hand-authored rules
keep working untouched. Rules the compiler emits carry `compiled_from_workflow_id` and
`graph_hash` and are **not hand-editable** — edit the graph and republish — so there is one
source of truth rather than a rule and a graph drifting apart.

The exception is real and splits the package:

| `kind` | Executes on | Cost |
|---|---|---|
| `alert` | compiler → `alert_rule` → existing runtime | small, can land soon |
| `agent` | `workflow_run` + `workflow_node_state` durable engine | large, waits for Q21E anyway |

Agent graphs genuinely need the durable engine: `HumanApproval` pauses mid-execution and
`alert_rule` has no run state to pause.

## D17 — `frontend/` is the only front end; no UI pages are created here

Corrected 2026-09-24: this originally said both front ends stay. `web/` was already fully
deleted in shared history before `feature/dev` was merged into this branch — the deletion
predates the point the two branches diverged, so merging it brought no decision with it,
deliberate or otherwise. `frontend/` is the only front end and is what ships. No UI pages
are authored from the backend side.

Amended 2026-10-13: for the dashboard-testing fixes (issues 1 to 11 of *Dashboard testing
new 1*), Tapas asked for the matching `frontend/` changes to ship with the backend fix
rather than wait for the UI team. Those MRs touch `frontend/` on purpose. The rule above
still holds everywhere else: no new pages are authored from the backend side, and any
other `frontend/` change needs the same explicit ask.

Amended 2026-11-04: for the two test reports of 3 Nov (*ThingsAlive_Platform2_Test_Report_03112026*
and *Fuel_Prediction_Test_Report*), Tapas asked again for the matching `frontend/` changes
to ship with the backend fixes. Branch `fix/test-report-fuel-03nov` touches `frontend/` on
purpose under that ask, and under no other.

## D42 — QREC1's thirteen questions, answered

Answered by Tapas, 2026-10-19, taking every recommendation in
`prompts/QREC1-prompt.md` §12. Numbered D42 because D18–D41 are already used in
`decisions/ai-layer-decisions.md` — including D21, the decision this task implements.

1. **Ship without QML1.** Detect's residual source reports `not_available` /
   `no_forecast_model` for every forecast-declared signal until a forecast exists.
2. **A bundle belongs to a machine at an instant**, with a nullable `incident_id`
   (foreign key to `incident`) set when a live incident exists.
3. **`prediction.read` may POST.** The write is a derived, immutable record of reads
   the caller could make anyway.
4. **Downtime cost stays `pending`.** `operating_cost_per_hour` is not the cost of a
   machine standing; a `downtime_cost_per_hour` parameter is a follow-up.
5. **`estimated_hours` is labour only.** No downtime line, no fuel line, until the
   library can author either.
6. **Parts are an unpriced list.** Pricing them needs a per-tenant price list.
7. **Precedent searches all history** the tenant holds for the machine.
8. **Precedent is this machine only.** Fleet precedent is a separate, labelled section later.
9. **Module `rec-engine`, routes `rec-evidence`.** The scenario `RecommendationService` keeps its name.
10. **No per-tenant enable/disable** of recommendations yet.
11. **On request only.** Opening a page reads; it never evaluates.
12. **Acceptance into work is its own task**, after QREC2, with its own concurrency test.
13. **`ajv` and `ajv-formats` are devDependencies**, for validating contract payloads in
    tests only. Whether either becomes a runtime dependency is QREC2's question.

## D43 — Workflow compiler: the nine questions QWF1 asked, answered

2026-10-19, answered by Tapas before QWF1 started.

1. **Vocabulary.** The Visual Workflow addendum (WF01–WF08) is not in the repository or
   on any machine that has looked. QWF1's node set is the one derived from D16:
   `ReadSignal`, `Threshold`, `FreshnessGate`, `PredictionSeverity`, `FuelLoss`,
   `ChainOrigin`, `AllOf` / `AnyOf`, `Notify`. If the addendum surfaces, it is reconciled
   against this list, not merged beside it.
2. **The composite is a structured tree of the existing leaf parameter sets**, not a
   formula plan. It satisfies D25 literally — no expression enters the alert path — and
   reuses the leaf evaluators and their wording.
3. **Each leaf keeps its own M-of-N.** A combined window would need readings aligned
   across signals on different clocks, and nobody has decided how.
4. **Caps: 50 nodes, depth 8** (`MAX_WORKFLOW_NODES`, `MAX_WORKFLOW_DEPTH`). An alert
   workflow is a handful of conditions feeding a Notify; raising either is one constant.
5. **No workflow-template table yet.** Assembly composes from the account's copies of
   alert templates and its failure modes.
6. **Everything on `alert.author`**, reads on `prediction.read`. Operator drafting and
   delegated publish (G03) are a later task that adds a capability and a scope, once.
7. **A compiled rule can be switched off and on by itself.** That is operational, not
   semantic; its content still changes only by republishing. The workflow's read shows
   which of its rules are off.
8. **Site- and class-scope publish goes ahead with per-machine readiness listed**, and is
   refused only when no covered machine is ready. Machine scope with any signal unbound
   is refused, as a rule on a machine that is not there is today.
9. **Replay for hand-drawn workflows** comes after QGEN1, as information, never a gate.

## D44 — 2.0's objects share 1.0's Utho bucket, under `ta2/`

Decided 2026-10-19 by Tapas. A **dated exception to D01**, narrow and named: 2.0 writes
class visuals (and later the 3-D twin's assets) into IoT Platform 1.0's Utho object
storage bucket, `bucket-huod37sz` in Noida, under the key prefix `ta2/`
(`ASSET_S3_KEY_PREFIX`). It does not write anywhere else in that bucket, and it writes
nothing to 1.0's database.

Why an exception rather than a bucket of 2.0's own, which was the first choice: the only
Utho credential available is 1.0's object-storage key, and Utho refuses it
`CreateBucket` (403 AccessDenied, tried path-style, with a location constraint and
virtual-host style). A new bucket needs the Utho console or an account API token.

What it costs, stated so it is not forgotten: that key can read and delete everything in
the bucket, including 1.0's nightly `db-backups/` of `iotdb`. Any service holding
`ASSET_S3_*` therefore holds the means to delete 1.0's backups. The prefix keeps 2.0's
*writes* apart; it does not limit the key.

Lifted when a bucket of 2.0's own exists, ideally with a key scoped to it: set the six
`ASSET_S3_*` variables to it and copy `ta2/` across. Stored keys carry no prefix, so
nothing in the database changes.

Found while doing this: 1.0's `.env` names its bucket `bucket-huod37s`, which Utho
refuses; the bucket the key can see is `bucket-huod37sz`. 1.0's backup script uploads to
the first. Its backups may not be landing — for 1.0's owners to check.

## D45 — Who hears about an escalation, and how (QNOTIFY1)

Decided 2026-10-19 by Tapas, taking the recommendations in `prompts/QNOTIFY1-prompt.md` §8.

- **Who.** Level 1 (acknowledgement overdue): the incident's owner; with no owner who
  can see the machine, everyone who holds `action.assign`. Level 2 (resolution
  overdue): the owner and everyone with `action.assign`. "Holds" and "can see" are
  resolved per person through the same `ScopeResolver` the API uses, so suspended and
  invited users are never told, and a site-scoped user only about machines in their
  sites.
- **How.** Email only. SMS or WhatsApp is a separate task with its own provider decision.
- **Backlog.** An event older than 24 hours is not delivered; it is marked `failed`
  with the reason, so nobody gets a day-old page.
- **No opt-outs or quiet hours** in v1: an escalation is something already ignored once.
- **Retries.** 5 attempts, waiting 1, 2, 4 and 8 minutes between them, then `failed`.
- **Levels stand alone.** A level-2 email does not resend a level-1 that failed.

## D46 — How QML1 forecasts: the answers to its seventeen questions

Decided 2026-10-19, answered by Tapas. Numbering follows `prompts/QML1-prompt.md`'s
Questions section; the code that holds each answer is named.

1. **Process boundary.** Node owns the database; Python is a pure stdin/stdout function,
   one child per pass (`src/forecast/forecast-worker.ts`, `python/forecast/infer.py`).
2. **Image.** glibc for both services. The api image (`Dockerfile`, now
   `node:22-bookworm-slim`) never carries Python or torch; the scheduler's
   (`Dockerfile.scheduler`) adds Python 3.11, CPU torch, granite-tsfm and the weights,
   below the source copy. Railway picks a Dockerfile per service, not a build target, so
   the split is two files. **Not yet wired:** `test/deployment.spec.ts` asserts both
   services build from `Dockerfile`, and pointing `railway.scheduler.json` at
   `Dockerfile.scheduler` is that test's change to make, with Deepak confirming the
   scheduler service reads `railway.scheduler.json`.
3. **Cadence.** A platform constant of four hours (`FORECAST_CADENCE_MS`); no column.
4. **Budget.** 25% of the cadence (`FORECAST_BUDGET_RATIO`).
5. **Step and rollup.** Hourly steps; `forecast_input_bucket`, extended incrementally.
6. **Gaps.** Refused below `MIN_COVERAGE_RATIO` (0.5, the KPI evaluator's, reused); only
   gaps between two real buckets are filled, on a straight line; a gap at either end is
   refused; the count of filled steps is on the forecast row (`buildContext`).
7. **Intervals.** Empirical quantiles of the (machine, signal, model)'s clean residuals at
   the same lead time, pooled where a lead has fewer than 20. No band, no forecast shown:
   a machine's first 14 days read `baseline_not_established` (`ForecastReader.chart`).
8. **Residual grain.** Per forecast step, not per raw reading.
9. **Retention.** 90 days for residuals, daily samples, the rollup and skip records.
10. **Model retirement** restarts the 14-day clock: the band is keyed by model.
11. **Band width.** The 2.5th–97.5th percentile of clean residuals, 95% (`BAND_QUANTILES`).
12. **Operating periods only.** Each residual records whether its hour was operating, by the
    KPI baseline's own gate; a machine with no shift schedule never learns a band, and says
    `no_shift_schedule`.
13. **Stale forecast.** Older than the cadence plus one tick (`forecastStaleAfterMs`).
14. **Tenant-added signals** are out of scope for QML1; a follow-up.
15. **CI.** The real-model check is not in CI yet; it is run locally in the amd64 image
    for the MR (`scripts/forecast/real-model-check.js`). A CI job follows the image wiring.
16. **Licence.** granite-timeseries-ttm-r2 at d6a79570… is **Apache-2.0** by its model card
    at that revision (commercial use permitted). The same card says IBM "will not be
    maintaining this code going forward". Recorded on the `forecast_model` row and in the
    migration comment.
17. **Activation.** The migration seeds the pinned row `active`; that seeding is Tapas's
    recorded approval of 19 Oct 2026. Any later activation is a platform-staff action with
    an audit row, after QEVAL1 has reported on the candidate.

## D47 — Vectors without pgvector, for now (QEMB1)

Decided 2026-10-20 by Tapas. **Amends D09**, which put pgvector in the existing Postgres
"migrated to a pgvector-capable image". The first half stands; the second is deferred.

Embeddings are stored as `real[]` in the same Postgres, under the same row-level security,
and compared exhaustively by dot product (the vectors are unit length, so that is the
cosine). No extension, no index structure, no change to the image of the database every
Development service uses. D09's reason — one visibility predicate over everything retrieval
reads — is kept whole, because nothing moves out of the database.

Why: Railway's standard Postgres image (`ghcr.io/railwayapp-templates/postgres-ssl:18`)
does not carry pgvector, so getting it means swapping the image of the live database, and a
tenant's library today is hundreds of entries. Brute force is linear in the vectors one
account holds: measured at 71 ms median for 1,000 and 576 ms for 10,000, on a loaded laptop
(`docs/ai/measurements/QEMB1.md`). At today's size that is tens of milliseconds; an index
now would be bought with the riskiest infrastructure change available, for no gain yet.

Approved at the same time, by name: **`@huggingface/transformers`** as a runtime dependency,
pinned to an exact version, for running `bge-small-en-v1.5` as ONNX in the api (D19). The
model files are baked into the image at build time; nothing is downloaded at runtime.

Revisited on measurement, not on a date. QEMB1's recommendation for the trigger: one tenant
past ~3,000 vectors, or search p95 past 250 ms on Development. The measured curve puts the
first at roughly the second. Moving is one migration that
adds a `vector` column and an HNSW index; the embedding profile and the stored values do not
change, so it is not a reindex.

## D48 — A new tab borrows a sign-in, never a token (test report MAJ-5)

Decided 2026-10-30 by Tapas. Sessions stay per tab, so two tabs can still be two people.
What changes is a tab opened with no session — a second tab, a deep link: it asks the open
tabs over `BroadcastChannel`, and a signed-in one answers with `POST /auth/fork`, a second
refresh token **in the same family**. Copying the tab's own token was not an option:
tokens rotate, so whichever tab refreshed second would present a retired token and reuse
detection would sign both out.

Same family is what bounds it. A fork turns an hour's access token into a refresh token,
so it must not outlive what it came from: it expires with the family's current row, and
sign-out in any tab, a suspension, or reuse detected anywhere ends every tab, as with
one. Client users only; staff tabs stay per tab. Audited as `session.forked`. Signing in
from a deep link now returns to it (`useReturnPath`), never to another origin.

## D49 — An upgrade keeps an account's own widgets

Decided 2026-11-02 by Tapas. Amends QREC0b's merge rule ("a widget the new version no
longer has is dropped"). The rule now drops a widget only when the version the account's
copy came from had it, so the library removed it. A widget that neither version has was
the account's own: it keeps its place, title, size and `template_version`, and the
library's widgets move round it. The preview lists it under `keptCustom`.

Why: formulas already worked this way (`tenant_added`, kept). The layout did not, and
upgrading demo-construction's sixteen classes to v2 deleted the nineteen widgets on each of
83 machine pages, because the demo seed wrote them into the account copy and the library
layout was empty. They were recovered from the table's dead tuples (three classes) and
rebuilt from those (twelve). Accounts still cannot add widgets through the API; that is
QPAGE1's. This only stops an upgrade destroying widgets that got there some other way.

## D50 — Fuel per shift is forecast from the existing platform's shift totals

Decided 2026-11-02 by Tapas. A machine's fuel per shift is forecast from the existing
platform's `equipment_shift_metrics` (litres and working hours per machine per shift),
copied into 2.0 as `legacy_shift_metric`, not from 2.0's hourly telemetry. Forecasts land
in `shift_fuel_forecast` and are served at `GET /equipment/:sourceSystem/:externalId/shift-fuel-forecast`
and `GET /shift-fuel-forecasts` (`prediction.read`). Code: `src/shift-fuel`,
`src/legacy/legacy-shift-metrics.reader.ts`.

Why: a backtest against the existing platform's actuals scored this method about 84%
accurate per machine per week and about 95% per fleet per week. The hourly TTM forecast
(D46), trained on the demo stream's simulated telemetry, scored about 0% against the same
actuals. Fuel per shift is a question about shift totals, and the existing platform
already keeps them, revised when late data arrives. The hourly forecast and the demo
stream are unchanged: they stay for the live signals.

- **Method** `ewma-0.5-28d`: an exponentially weighted average, alpha 0.5, of the same
  machine's same-shift litres over the 28 days before the target's date, oldest first. A
  day with no row, or a row with no figure, is skipped, not counted as zero; no history
  forecasts 0 with `inputs_through` null. Chosen because it is deterministic arithmetic
  with nothing to train (G07), follows a machine moved to harder work within days, and is
  the method the backtest measured. The method is in the forecast's key, so a second one
  can sit beside it and be scored against it rather than replacing it.
- **Which shifts.** The next two that have not ended after the newest synced row: after
  the morning sync, today's two. Issued once and never rewritten. The database holds the
  three rules that make a forecast scorable: nothing from its own day
  (`inputs_through < sdate`), issued before its shift ended, and no update once its shift
  has started (a trigger, for every role; `ta_app` has no UPDATE on the table at all).
- **Placement.** The existing platform's `equnr` is matched to `external_id` among machines
  created in 2.0 (`ta-2.0`), in any account. A number two accounts both hold is placed in
  neither. Machines mirrored from 1.0 (`iot-platform-1`) are keyed by 1.0's row id, not an
  equipment number, so they are not matched.
- **Sync.** Hourly on the scheduler. Each pass re-reads the last 35 days (the 28-day window
  plus a week of known revisions) and upserts; a pass over unchanged data writes nothing.
  One pass at a time, by advisory lock `8_742_310_003`.
- **Connection: its own variables, `LEGACY_SHIFT_DB_*`, not `LEGACY_DB_*`.** Setting
  `LEGACY_DB_*` does two things nobody has asked for: wherever `SHIFT_RUNNER_ENABLED` is on,
  the shift runner stops scoring from the readings already in 2.0 and pulls
  `device_sensor_measurement_logs` instead, so a window whose readings exist only in 2.0
  (every machine the demo stream feeds) comes back empty and is marked scored with nothing
  in it; and every process that has them connects at
  boot and does not start while the far database is unreachable. The new connection is the
  same read-only one (`default_transaction_read_only=on`, and each read also says
  `SET TRANSACTION READ ONLY`), lives in `src/legacy`, and connects on first use, so an
  unreachable database fails a pass, not a boot. It runs only where
  `SHIFT_FUEL_FORECAST_ENABLED=true` as well. Both go on the scheduler service only; the
  api serves forecasts from 2.0's own tables and needs neither. The grant to ask for:
  `SELECT` on `equipment_shift_metrics` (`equnr`, `sdate`, `shift`, `fuel_consumption`,
  `work_hrs_new`, `updated_at`).

## D51 — A second shift fuel method, chosen by setting

Decided 2026-11-02 by Tapas. `recent-0.6-28d` beside D50's `ewma-0.5-28d`: the same-shift
average with alpha 0.6, and 0 when the machine stood idle on both of the latest shifts the
forecast can see. Backtested over 2,800 machine-shifts (5 Oct – 1 Nov) using only the data
there at issue time: 27% per shift, 41% per machine-day, 86% per machine-week, against
25%, 40% and 84%. A small gain, said plainly: how much a running machine burns is what is
hard, and only the day's plan (work orders, site schedule) would move per-shift accuracy
much further.

Chosen by `SHIFT_FUEL_FORECAST_METHOD`, default `ewma-0.5-28d`, rather than replacing the
arithmetic, so the two can be switched without a deploy and D50's rows keep their
meaning; a method's name is on every forecast it issues. Set on the scheduler (which
issues) and the api (which serves only that method's rows). An unknown name stops the
process at boot.

## D52 — While a shift runs, its fuel is re-forecast from the litres already burned

Decided 2026-11-02 by Tapas. (D51 is proposed by the selectable-method MR, !204; this is
numbered past it so the two do not clash.) Every quarter hour of a running shift, each
machine gets a snapshot of the shift's total:
`predicted_l = so_far_l + base_l × hours_remaining / 12`. `so_far_l` is the rise of the
existing platform's cumulative `fuel_consumption` counter since the shift started; `base_l`
is the shift's own D50 forecast (`ewma-0.5-28d`), or, before the morning sync has issued
it, the same function over the same synced history. Snapshots land in
`shift_fuel_nowcast` (method `so-far+ewma-0.5-28d-share`) and are served beside D50's
fields — `nowcast` on `GET /equipment/:sourceSystem/:externalId/shift-fuel-forecast`,
`nowcasts` on `GET /shift-fuel-forecasts`, the newest snapshot of the shift under way —
without changing any field D50 returns. Code: `src/shift-fuel/shift-fuel-nowcast*.ts`,
`LegacyShiftMetricsReader.readFuelCounters`.

Why: a backtest over 1,246 machine-shifts scored this rule's per-shift accuracy at 38%
before the shift (the forecast alone), 44% two hours in, 51% at four hours and 59% at six;
per machine-day 51% → 66%, per fleet-day 76% → 82%. The counter is exact for the part
already burned — its rise over a shift matched `equipment_shift_metrics.fuel_consumption`
within 2 L on 1,224 of 1,296 machine-shifts — so the only guess left is the rest of the
shift, and the forecast's even share of it beat extrapolating the last hour's burn and a
learned model, both of which scored worse: one busy or idle hour is a poor guide to the
next eight, and the forecast already carries the machine's normal shift.

- **Reading the counter.** So far = newest reading at or before the tick, minus the
  counter at the start (the last reading in the five minutes before it, else the first
  after it). No reading since the start: no snapshot — a silent feed is not an idle
  machine. A counter that went backwards (reset, or a device replaced under the same
  series) is clamped to nothing burned. A stale reading is still used and its time kept as
  `counter_at`. Several fuel series on one machine: the one that reported most recently,
  never their sum (two devices on one tank would double every shift). A series whose unit
  is not `liter` is skipped and counted.
- **Load on their database.** Per series, `LIMIT 1` probes down
  `(device_sensor_measurement_id, "timestamp")` — two as a rule, a third only when nothing
  was logged in the five minutes before the start — batched per pass with `LATERAL`, and
  bounded on `created_at` (the partition key) as well as `timestamp`, so only the newest
  one or two partitions are opened. The upper `created_at` bound is the tick itself: a
  snapshot sees only what had reached the existing platform by its `as_of`.
- **Append-only.** Snapshots are what gets scored at two, four and six hours, so `ta_app`
  has `SELECT, INSERT` only and a trigger refuses an UPDATE from every role. The database
  also holds: `as_of` strictly inside its own shift (D50's generated `starts_at`/`ends_at`),
  `counter_at` between the shift start and `as_of`, litres non-negative, and
  `so_far_l ≤ predicted_l ≤ so_far_l + base_l`. One snapshot per machine, shift, method and
  tick (`as_of` is the tick, rounded down), so a second pass in the same quarter hour writes
  nothing; one pass at a time, by advisory lock `8_742_310_004`.
- **Switching it on.** Scheduler service only, the same `LEGACY_SHIFT_DB_*` connection, and
  only where `SHIFT_FUEL_FORECAST_ENABLED=true` **and** `SHIFT_FUEL_NOWCAST_ENABLED=true`;
  `SHIFT_FUEL_NOWCAST_TICK_SECONDS` (default 900, at least 300). Its own flag because it
  reads more than D50 was switched on for: until the grants below exist every tick would
  fail, and probing the existing platform's largest table should start because somebody
  decided it, not because a deploy landed on a scheduler that already had D50 enabled. The
  api needs none of these. The grants the read-only login now needs, beside D50's
  `equipment_shift_metrics`: `SELECT` on `device_sensor_measurement_logs`
  (`device_sensor_measurement_id`, `timestamp`, `value`, `created_at`, `deleted_at`),
  `device_sensor_measurements` (`id`, `device_sensor_id`, `sensor_measurement_id`,
  `deleted_at`), `sensor_measurements` (`id`, `name`, `unit`), `device_sensors` (`id`,
  `device_id`, `deleted_at`), `devices` (`id`, `equipment_id`) and `equipment_master`
  (`id`, `equipment`).

## D53 — Fuel forecast accuracy is scored in 2.0, from 2.0's own tables, and shown in the console

Decided 2026-11-03 by Tapas. How close D50's forecast and D52's in-shift forecast came to
what was burned is served at `GET /shift-fuel-accuracy?from&to&level` (`prediction.read`,
scoped and tenant-isolated like D50's routes) and shown on a page in the 2.0 console,
Administration → Fuel forecast accuracy (`/admin/fuel-forecast-accuracy`). It replaces a
dashboard that was refreshed by hand. Code: `src/shift-fuel/shift-fuel-accuracy*.ts`,
`frontend/src/pages/FuelForecastAccuracyPage.tsx`.

Why: the numbers that say whether D50 and D52 are worth keeping should not depend on
somebody remembering to refresh them. Everything needed is already in 2.0 — the hourly
sync's copy of the existing platform's totals, and the forecasts and snapshots written
before each shift ended — so the page reads only `legacy_shift_metric`,
`shift_fuel_forecast` and `shift_fuel_nowcast`, never the existing platform, and is current
whenever those are.

- **Which shifts.** Completed ones only (shift end ≤ now), in range by `sdate`, with D50's
  shift boundaries. Actual is `legacy_shift_metric.fuel_l`; a row with no figure is not an
  outcome. Forecast is `shift_fuel_forecast.predicted_l`, method `ewma-0.5-28d`, the
  method D50's routes serve. The in-shift forecast at 2, 4 and 6 hours is the newest
  `shift_fuel_nowcast` snapshot with `as_of` ≤ shift start + h.
- **Missing is left out, never zero.** A shift with an actual and no forecast is left out
  of the forecast's score — out of the miss and out of the actual it is divided by — and
  counted (`shiftsWithoutForecast`, "N shifts had no forecast"). Each checkpoint is left
  out the same way, shift by shift (`shiftsWithoutCheckpoint`). A forecast that was never
  issued did not predict that nothing would burn.
- **The score.** `accuracy = max(0, 100 − round(100 × miss / actual))`, null when the
  scored actual is 0. The miss depends on "Count misses per": *Shift*, Σ over machine-shifts
  of |forecast − actual|; *Day*, Σ over (machine, day) of |Σ forecast − Σ actual| for a
  machine, and Σ over days of |fleet day forecast − fleet day actual| for the fleet;
  *Whole range*, |Σ forecast − Σ actual|, per machine or for the fleet. Litres are summed
  in hundredths, as the columns hold them, and rounded once.
- **The fleet** is the machines whose actual total in the range is above 0, all of their
  scored shifts included. A machine that burned nothing stays in the table as "Didn't run"
  and out of the tiles: charging the forecast for a machine nobody ran would score a
  decision about the site, not the forecast.
- **Range** at most 92 days; both dates default to today in India. The page falls back
  to the newest day with a completed, totalled shift (`latestDataDate`) when today has
  none yet, and says so. Its own refresh is every 15 minutes, the nowcast's tick.
- **The arithmetic** is in one pure module (`shift-fuel-accuracy.ts`) the SQL only feeds,
  so the definition above lives in one place and its spec holds it to hand-worked numbers.
- **`frontend/` was edited by explicit exception, for this task only.** The standing rule
  (CLAUDE.md: the UI team builds pages) is unchanged; the user chose to have this page
  built in the 2.0 console.

## D54 — Past shifts get a back-calculated forecast, marked as one

Decided 2026-11-03 by Tapas. D50 forecasts only from the day it went live, so the accuracy
page (D53) had weeks of synced shift totals and nothing to score them against. Each
completed shift with a synced total and no forecast gets what D50's method gives from the
same machine's shifts before it — `forecastShift`, which reads only earlier days of the
same shift, so nothing the live pass could not have seen before the shift started. Code:
`src/shift-fuel/shift-fuel-backfill.ts`, run by hand with
`scripts/backfill-shift-fuel-forecasts.ts <from> <to>` on the owner's login.

- **Marked, not dated back.** `shift_fuel_forecast.backfilled` is true and `issued_at` is
  when it was really written. The rule that a forecast is issued before its shift ends
  now holds for every row that is not back-calculated, and only for those.
- **The app role cannot write the column.** Its INSERT is narrowed to the columns the
  hourly pass writes, so neither kind can pass as the other.
- **A live forecast always wins.** Insert-if-absent, so running it again, or over a range
  the live pass has reached, changes nothing.
- The page scores both kinds alike and says, under "How accuracy is measured", that
  forecasts before 3 Nov 2026 are back-calculated. The same page now has an equipment
  search and hides machines that did not run unless asked.

## D55 — A machine with no history gets expected litres from its class's physics

Decided 2026-11-04 by Tapas, from the fuel test report of 3 Nov (TC-FP-07, TC-FP-09). D50
forecasts a shift from the same machine's last 28 days, so a new machine is forecast at 0.
Beside it, not instead of it, `GET /equipment/:sourceSystem/:externalId/expected-fuel`
answers from the class and the machine's schedule:

  working rate = rated_power_kw × working_load_pct/100 × bsfc_g_per_kwh ÷ 835 g/L,
                 or the class nominal L/h when no BSFC is recorded
  litres       = working rate × shift hours × working_share + idle_fuel_per_hour × the rest

Code: `src/shift-fuel/expected-fuel.ts` (the arithmetic, alone), `expected-fuel-api.service.ts`.

- **Nothing is assumed (G07).** The figures live on `equipment_class_profile`
  (`1763400000000-ClassFuelFigures`), unset until the library team loads them from a
  datasheet through the catalog workbook (optional v5 columns). A missing one blocks the
  answer and is named. A BSFC needs its datasheet (`bsfc_source`) and the power and load it
  multiplies, enforced by the database.
- **Computed on request, stored nowhere.** It reads only the library and the schedule, so it
  is the same answer for the same inputs; D50's forecasts stay the ones that are issued
  before a shift and scored (D53).
- **Shift hours come from the machine's own `equipment_shift` rows.** A library template
  (`shift_template`, `1763500000000-ShiftTemplates`) gives a machine its working day in one
  choice on the equipment form, as copies the account then owns (G13). One is seeded: the
  existing platform's Day 08:00–20:00 and Night 20:00–08:00 Asia/Kolkata, D50's boundaries.
- Template v5 rather than v6 for the new class columns: `class-oem-figures.spec.ts` pins
  v5, and every addition is optional, as v4 → v5's were.

## D56 — Parameters carry their unit into the compiler

Decided 2026-11-09 by Deepak, for the motor library (`Crompton_Pump_Library.xlsx`,
*Universal Parameters & Formulas*). Built in MR !230.

Every motor threshold is a statement about a ratio to a rated value: λ = I / I_rated,
overload at λ > 1.20, "running" above 5% of rated current. Today `@param` compiles as
dimensionless, so `avg(motor_current) / @rated_current` comes out in **A**, and
`λ > 1.2` is then accepted by literal polymorphism while comparing amps with a pure number.
The unit check that exists to catch exactly this passes the wrong thing silently.

- **The parameter catalog's unit becomes the compile unit**, for parameters that declare
  one. `OPERATIONAL_PARAMETERS` already carries a `unit` per name; the compiler is handed
  that map rather than assuming dimensionless.
- **New motor parameters join the closed list with units**: rated voltage (V), rated current
  (A), frequency (Hz), poles, phases, rated output (kW), rated PF, rated efficiency, rated
  slip, temperature rise at rated load (K), thermal time constant (s), insulation class limit
  (degC), operating and warning voltage band (V), locked-rotor multiple, max starts (1/h),
  install head (m), ambient reference (degC).
- **A value is stored in its declared unit or refused.** No conversion (QCE3: a dimension is
  its unit). Writing `rated_current` in mA is refused, not divided by 1000 on the way in.
- **Existing parameters keep compiling as they do now.** Giving `fuel_price` its
  `currency/L` would change the result unit of formulas already published (D05). Moving them
  over is a separate change, one parameter at a time, with the formulas that read each.

## D57 — Rated data lives on a model in the library, not on the class

Decided 2026-11-09 by Deepak. Built on `feature/motor-models-d57`
(`1763700000000-ModelRatings`).

One class covers a range: a single-phase induction motor class spans 0.37 to 2.2 kW, and
rated current differs 6x across it. The workbook's finding V-01 is the failure this
prevents: a firmware global calibrated for a demo motor read a 1 HP pump at 4,600% load.

Three places the rated figures could live:

| | Where | Verdict |
|---|---|---|
| a | One column per figure on `equipment_class_profile`, as D55's fuel figures | No. Eighteen columns, and still one value for a whole range |
| b | Per-machine parameters, typed from the nameplate | Works today with no code, and stays the override. As the only home, every machine of a model is retyped, which is the transcription error a library exists to remove |
| c | **A model in the library**, carrying its rated figures; a machine names its model | **Proposed** |

- **The model is `equipment_template`, extended.** It is already Master Admin's make/model
  library and already copies to the account (`client_equipment_template`). It gains the
  class it belongs to and a child table of ratings: `(template, parameter name, value, unit,
  source)`. A child table, not JSON, so the database refuses an unknown name, a unit that
  disagrees with the catalog, and a duplicate. **`source` is required**: every rated value
  names the datasheet or catalogue page it came from (workbook step A2).
- **A machine names its model** (its own `client_equipment_template`), and parameter
  resolution gains one step: equipment → **model** → equipment_class → site → client. A
  nameplate value typed on the machine still wins, per name, exactly as today.
- **Missing is not configured, never a default** (G07, the workbook's GATE row). A model
  with no rated current leaves every λ formula `not_configured`, named.
- Library → account follows D04: the account's copy is theirs. A corrected catalogue figure
  reaches an account when it copies the model again, not as an edit under their alerts.
- **A rating stores no unit.** Its unit is the rating's own, held in `rating_parameter`
  (the database's copy of the D56 list; a test holds the two equal). A unit stored per row
  could disagree with it; one that is not stored cannot.
- **A model a machine names cannot be deleted** (RESTRICT): every motor KPI on that machine
  would turn `not_configured` from somebody else's screen.
- **A rating has no effective time.** It describes the model, not a moment, so a corrected
  figure applies to every window it is read for.

## D58 — The duty table is a curve on the model, read by one operator

Decided 2026-11-09 by Deepak. Built on `feature/duty-curve-d58`
(`1763800000000-DutyCurves`).

The sensorless design rests on the pump's catalogue performance table: at rated speed,
head H → flow Q → input power P_in, printed per model (Mini 1 HP: 6 m → 4,250 LPH … 50 m →
900 LPH). Flow is estimated by reading that table backwards from measured power, the
expected power at install comes from reading it forwards at install head, and duty-point
deviation compares the two. Formulas cannot do any of this today.

- **Storage: ordered points on the model.** `(template, curve, point, head_m, flow_lpm,
  input_kw)`, with the units fixed by the curve kind and `source` required as for ratings.
  One curve kind, `duty`, to start. A second machine type needing a curve adds a kind, not a
  general-purpose table language.
- **One operator:** `curve_at(column, by_column, x)` reads one column at a value of
  another. `curve_at('flow_lpm', 'head_m', @install_head_m)` is expected flow at install
  head; `curve_at('flow_lpm', 'input_kw', avg(input_power))` is the flow estimate. Linear
  between points. The result carries the column's unit.
- **The column read by must be strictly monotonic.** Head and flow always are, and the
  database holds them to it at commit (rising flow, falling head, at least two points — a
  deferred constraint trigger, since a row CHECK cannot see its neighbours). Input power is
  not: on a self-priming regenerative pump it falls as flow rises, on a centrifugal one it
  rises. So reading *by* power checks its order when read, and a curve where it turns back
  answers `curve_not_monotonic` (not configured) rather than picking one of two flows.
- **No extrapolation.** Outside the printed range the answer is `undefined_result`, named
  as out of curve. A pump running beyond its catalogue table is itself worth knowing, and
  an extrapolated flow would hide it.
- **A machine whose model has no curve is `not_configured`**, decided at evaluation. The
  same formula runs on every model of the class, so publish cannot know.
- **Accuracy is a claim to test, not a property.** The workbook's ±10–15% for estimated flow
  is what POC test T0 measures against a reference meter. Until then the estimate is shown
  as an estimate.

## D59 — An alert bound can be a multiple of a motor rating

Decided 2026-11-09 by Deepak. Built on `feature/rated-alerts-d59`.

U4 (Crompton's Critical/Warning/Normal) needs thresholds relative to each motor: overload
at 1.2 × rated current, the voltage band from the model's own warning lines. A
`signal-threshold` rule compared a signal with one fixed number for the whole class, and
a class spans motors whose rated current differs six-fold.

- **One new parameter, `rating`.** With it, the rule's `max`/`min` are multiples of that
  D56 rating, resolved per machine the way a formula's `@rating` is: nameplate on the
  machine, else its model (D57). `{signal: motor_current, rating: rated_current, max: 1.2}`.
  A voltage band is two rules: `{rating: voltage_warn_high, max: 1}` and
  `{rating: voltage_warn_low, min: 1}`.
- **Still parameters, never an expression** (D34, D25). It reads back as "rise above
  1.2 × rated current", not as amps that are right for one model.
- **Rejected:** a rule kind that watches a formula's value (a new trigger reading compiled
  expressions — D25 and D34 revisited for one use); fixed numbers per model (every model
  its own rules, and a corrected rating would not move its alert).
- **No rating, no alert.** A machine without the rating gets nothing from that rule — not
  a bound guessed from the class — and the skip is logged per shift. Readings in another
  unit than the rating's are not compared with it.
- **Import:** an optional `rating` column on the signal sheet, no template bump (QCE3's
  precedent). One rating per signal row; a band from two different ratings is authored as
  two templates on the class page.
- **Open:** proposal replay passes no ratings, so a rated rule does not fire in a replay;
  and nothing yet shows, per machine, that a rated rule is idle for want of a rating.

## D60 — Our `high` reaches Vani as `warning`; only `critical` calls at night

_Numbered D56 when written; renumbered at the merge with main, which had
already used D56. Vani's migrations and tests still cite it as D56._

Decided 2026-11-05 by Deepak (Vani's calling policy is his), in *Vani Integration — Phase 0
Answers*. Platform 2.0 has five severities and Vani three:

| 2.0 | Vani | What Vani does |
|---|---|---|
| `critical` | `critical` | Calls at once, quiet hours included |
| `high`, `medium`, `low` | `warning` | Calls in the customer's business hours; held 8 PM–8 AM their time |
| `none` | `info` | Never calls; the outcome callback still fires |

- **Night is what `critical` is for.** `high` means "act within the week". When some `high`
  alerts need a night call, raise those rules to `critical` in the platform; do not remap
  the tier. The bearing test alert (plan Phase 4) is a `critical` rule for this reason.
- `VANI_HIGH_SEVERITY` stays unset: the coded default in `src/vani/vani-severity.ts` is
  already `warning`.
- The same answers settle the rest of Phase 0: Vani's outcome callback carries
  `X-Vani-Secret`, which we generate and hand over out-of-band, and Vani adds it before
  the live test. The platform token is Vani's existing `VANI_PLATFORM_TOKEN`, rotated on
  both services in the same sitting.

## D61 — Vani covers four lanes on one contract, and acts only on what the customer says

_Numbered D57 when written; renumbered at the merge with main, which had
already used D57. Vani's migrations and tests still cite it as D57._

Decided 2026-11-05 by Deepak, in *Vani Integration — Scope Review*. The integration is
not alerts-only:

- **A · Alerts** — the plan's Phases 0–5, unchanged; live first.
- **B · Predictions and trigger actions** — `trigger.kind = trigger_action` on the same
  `/platform/alert-call`; Live Predictions and health-band crossings may fire it, with
  `confidence` as its own packet field. Same idempotency and severity policy as A.
- **C · Inbound full review** — the Phase 6 ask tool, approved as built, plus a richer
  snapshot (health card, open predictions, open work orders).
- **D · Operation loop** — the outcome callback gains `customer_decision`
  (`inspection_approved`, `call_back_requested`, `declined`, `acknowledged`) and the
  platform acts on it. Vani acts only on the customer's explicit words, read back before
  she closes. We act on `customer_decision` only, never on the free-text `summary`.

Vani's admin panel switches each lane per account (`features: { alerts, health,
predictions, operations }`, alerts on by default). Those switches are Vani's registry, which
we never write. A trigger for a switched-off feature is accepted and reported as
`suppressed_by_policy` / `feature_not_enabled`, so the callback accepts the Machine Lane
Spec's seven outcomes, not the guide's five (`1763900000000-VaniPolicyOutcomes`).

## D62 — A rule's recommended action is written on the rule, never inferred

Decided 2026-11-19 by Tapas. Vani's packet has a `recommended_action` field (guide §6.2)
and 2.0 sent none: library recommendations hang off failure modes, and nothing links an
alert to a failure mode.

- **Written, not matched.** `alert_rule_template.recommended_action`, copied to
  `alert_rule` with the rest of the rule and the account's to edit after that. NULL means
  the call carries no action; nothing is composed in its place.
- **Matching by signal was set aside.** 487 of 557 failure modes watch one signal, so it
  would usually find something — and sometimes the wrong thing: a "coolant below 0 °C"
  alert would borrow the overheat fix. Linking a template to a failure mode by code was
  also set aside: it reuses the 493 authored recommendations but ties a rule to a class
  version, and every rule still needs linking by hand.
- **In the checksum only when set**, so rules copied before the column existed do not
  read as edited.
- **Frozen at alert time** in `vani_call.request`: editing the rule later does not change
  what the customer could have been told.
- The Excel catalog import reads it from an optional `recommended_action` column on the
  `alert_rule` sheet (2026-11-19, no template bump). A template still in draft is skipped
  there as a conflict, as for any other column; publish it first, or edit it on the page.

## D63 — A machine's health score is 100 less listed deductions, and unknown without data

Decided 2026-11-19 by Tapas, from three options (penalty score, bands only, risk only).
Vani's guide expects a `health_score` in the snapshot and a `health_card` on calls; 2.0
had none. `src/machine-health/health-score.ts`.

- **100, less:** each unresolved alert by severity (critical 40, high 25, medium 10,
  low 5; the worst in full, each further one at half); 0.3 × the highest risk among this
  week's live predictions with any confidence; service overdue 15, due 5. Clamped to
  0–100. Every deduction is returned with what it is about.
- **Bands:** good 80+, watch 60–79, act under 60.
- **No number without data:** no device mapped, no logger measurement, one older than 48
  hours, or a dark or unknown logger → `unknown`, with the reason. A partial or
  intermittent logger still scores, marked `partialData`.
- **Computed on request, not stored.** `GET /api/v1/equipment/:sourceSystem/:externalId/health`
  (`prediction.read`), Vani's snapshot (`health_score`), and the alert call packet
  (`health_card`, one spoken sentence). Health-band crossing calls need a stored history
  and are not built.
- Bands-only was set aside because the guide's field is a number; risk-only because a
  machine with an open critical alert and no prediction would score 100.

## D64 — Dev keeps two months of telemetry; D14's 90 days stays the default

On 30 November Dev's 10 GB Postgres volume filled and the database stopped. The archive
pass (D14) was never switched on there, so every monthly partition since April was still
in place, and November's alone was 4.3 GB. The volume was grown to 30 GB; this is the
part that keeps it from filling again.

- **The hot window is a setting, D14's 90 days unless set.** `TELEMETRY_HOT_DAYS` on the
  scheduler service. Dev sets 60: the current and previous month stay, older months are
  archived to Parquet and dropped exactly as D14 describes. Production is unchanged until
  someone decides otherwise and records it here.
- **Late arrivals stop being revisable sooner where it is set.** D14.4's revision
  boundary moves with the window: on Dev an outcome older than ~60 days is final. That is
  acceptable on Dev and is the reason this is not simply D14 rewritten.
- **Raw motor logger readings get a window of their own.** `motor_sensor_records` is not
  partitioned and holds one row per reading; `MOTOR_RECORDS_RETENTION_DAYS` (unset: kept
  indefinitely) deletes placed readings older than it, daily, in batches. No archive: the
  one-minute telemetry written from them is the record D14 archives. The motor logger
  reports (quality, daily totals, CSV) read raw readings, so a range older than the window
  comes back empty.
- **The rules are in the database.** `prune_motor_sensor_records` never deletes a reading
  the motor job has not placed (the job's queue exists nowhere else), refuses a cutoff
  under 31 days, and is the only way `ta_app` can remove a row. Both settings refuse a
  value under 31 days instead of clamping it: "6" meant as "60" fails loudly and deletes
  nothing.

## D65 — Hot telemetry moves to GridDB; everything else stays in Postgres

Decided 2026-12-02 by Tapas, from two options (telemetry only, replace Postgres entirely).
**Amends D13 and D14** for `telemetry_reading` only. D09/D47, D11 and every table that
2.0 owns are untouched.

- **What moves:** raw readings, `(tenant, imei, signal, source_timestamp) → value, unit,
  received_at, source`. Nothing else. Users, tenants, equipment, bindings, outcomes, the
  outbox, vectors and archive bookkeeping stay in Postgres. So does everything derived
  from readings — predictions, baselines, forecast samples, shift outcomes, alerts — and
  any rollup added later: they are small and join to equipment and tenants. What is
  computed on request (D63's health score, page series, most KPIs) stays computed on
  request, now reading raw values from GridDB.
- **Why:** query speed on time ranges, storage size, ingest headroom, and expiry without
  partition maintenance. D12 and D13 measured that today's volume does not strain Postgres
  on speed, so speed and ingest are a bet on growth, not a fix for a fault. **The cutover
  is gated on a benchmark** (task QGDB1) against the partitioned table on the same data;
  if GridDB does not win on the numbers it is meant to win on, this decision is reopened,
  not quietly carried.
- **Why not all of Postgres:** GridDB has no foreign keys, CHECK constraints, triggers,
  row-level security or `SELECT … FOR UPDATE`, and a transaction covers one container.
  The import-batch lock, the integrity rules this repo keeps in the database, and G01's
  RLS would all become service checks, which lose to a concurrent write.
- **Shape (amended after QGDB1):** one TimeSeries container per series **per month**,
  named `tr_<tenant>_<imei>_<signal>_<yyyy_mm>` (sanitised), row key `source_timestamp`.
  The month is in the name because retention drops whole containers (below); a read
  across a month boundary is two containers, joined in the store port.
- **Duplicates: the first copy wins, as today (amended after QGDB1).** A GridDB `put` on
  an existing key overwrites it and reports nothing, so a retry would move `received_at`
  (the arrival clock G06 preserves) and a corrected resend would replace the value, and
  ingest could no longer count duplicates. So a batch takes a lock per container, reads
  the keys already present in its time range, `put`s only the absent ones, and commits.
  Duplicates are the difference, counted as today. **The lock is a Postgres advisory lock**
  (`pg_advisory_xact_lock` on the container name), held by the writer's Postgres
  transaction until it commits, and taken in sorted container order so two writers cannot
  deadlock. Not a GridDB lock: the Node binding refuses `get(key, forUpdate)`, and a
  `fetch(true)` row lock let a second writer straight through in testing (QGDB3). Every
  GridDB write happens inside a Postgres transaction anyway, so the mutex lives where
  the rest of this repo's integrity rules do. This is the read-then-write CLAUDE.md warns
  about, made safe by the lock; the mirror's spec proves the lock by failing without it,
  and runs two overlapping batches together against a real GridDB (one row per
  timestamp, the first value kept).
- **Amended 2026-12-02 by Tapas: GridDB holds what Postgres holds, revisions included.**
  The bullet above missed one writer. Motor ingest writes a minute when its first batch
  lands and rewrites it, `ON CONFLICT DO UPDATE`, when the next batch completes it (G06
  allows a late revision). The mirror queued inserts only, so GridDB kept the partial
  minute. The dedupe still lives in Postgres: a device's resend is dropped there by
  `ON CONFLICT DO NOTHING` and never queued, so it is still counted and `received_at` is
  still the first arrival. What changed is that GridDB no longer judges. An update
  queues the row too, and the mirror writes the value Postgres holds **when the
  container's lock has been taken**, with a plain `put`. The queue row only says which
  reading changed. So an insert and its revision can be written in either order and
  GridDB still ends with the revision. The advisory lock stays, for that read. Once
  Postgres stops holding readings, the ingest write path must carry the same rule itself:
  first copy for a resend, the latest value for a revision the writer meant.
  `griddb_mirror_requeue(since)` re-offers readings for a back-fill (migration
  `1766900000000`).
- **Reads, 2026-12-02: one port, three modes, a catalog GridDB cannot keep itself.**
  Every raw-reading read goes through `TelemetryStore` (QGDB2). `TELEMETRY_STORE_READ`
  picks the store per process: `postgres` (default), `compare` (Postgres answers, GridDB
  is asked the same and differences are logged with a five-minute tally), `griddb`.
  An unknown value, or a GridDB mode without the connection, reads Postgres and says so.
  GridDB cannot list its containers by prefix, so `telemetry_series_month` lists which
  months of which series it holds, with each month's last arrival. **The mirror writes
  it**, in its transaction and under its per-container lock, not a trigger on
  `telemetry_reading`: a trigger would make every ingest statement update a shared row per
  series, which queues concurrent ingest on one series and can deadlock two that touch
  series in opposite orders. The catalog is read through the caller's tenant session, so
  the row-level policy decides what a tenant sees before GridDB is asked. Compare mode
  cuts each window at now minus two minutes and asks both stores again over the settled
  part. The mirror's lag is not a difference in the data, and counting it would make a
  clean shift impossible. Two devices' readings of one signal at one instant are in no
  promised order in either store, so a bucket's `first`/`last` between them can differ
  without either being wrong.
  **2026-12-03: every read is GridDB's.** The bound reads (the SQL that joined
  `signal_binding_version`) read the bindings from Postgres through the caller's session,
  then the readings from GridDB, and join in Node within the same window. Late arrivals
  are found by `received_at` in the container, pruned by the catalog's
  `last_received_at`. The newest-value and first-reading reads answer from the catalog's
  `last_at`/`first_at` where they can. Only the writes still pass to Postgres. A capped
  read that fills its cap is compared without the rows tied at its last instant; a LIMIT
  among readings that share a moment keeps any of them, in either store.
- **History, 2026-12-02: copied beside the queue, not through it.** What Postgres held
  before the mirror started is copied by `griddb_backfill`, one row per month, requested
  by the owner with `griddb_backfill_request(from, to)`. Through the queue it would take
  about fifteen hours on Dev and hold the "ten minutes behind" alert on the whole time.
  The scheduler copies a chunk after each good mirror pass, through the mirror's own
  write (container lock, then Postgres's current value, then the catalog), so a revision
  landing mid-copy still ends as the final value in GridDB. The cursor moves in the
  copying transaction. A month is `done` only when every series counts the same in both
  stores up to a horizon two minutes before verifying began, and the series account for
  the month's whole Postgres total. Otherwise it is `mismatch`, with the series named.
- **Isolation moves into the read path.** GridDB has no RLS. The tenant is part of the
  container name and is resolved on the server (G01); no caller ever supplies a container
  name. A test reads another tenant's series and expects nothing back.
- **One port, no cross-database joins.** Every reader goes through a
  `TelemetryStore` interface; nothing outside `src/telemetry` names the table or the
  container. The SQL that joins `telemetry_reading` today is rewritten as read-then-join
  in the service, bounded by the window it already has.
- **Not atomic with Postgres.** A reading and the watermark that follows it are now in two
  databases. Order is: write to GridDB, then advance the watermark in Postgres. A crash
  between them re-sends readings, which the row key absorbs; the reverse order could skip
  readings, so it is refused.
- **D14 still holds (amended after QGDB1).** 90 days hot; export to Parquet per tenant
  prefix, verify count and checksum, then `dropContainer` on that month's containers,
  refused if the export does not match, exactly as `DROP TABLE` on a partition is today.
  GridDB 5.x refuses row expiry outright (`1007 CM_NOT_SUPPORTED`), and a clock-driven
  expiry could not wait for a verified export anyway.
- **Client:** `griddb-node-api`, approved by name 2026-12-02. It needs the GridDB C client
  in the image; that is part of the first task, not discovered at deploy. x86_64 only.
  `0.8.6` installs only with `--ignore-scripts` (its published package has no
  `binding.gyp`), using the prebuilt binary it ships.
- **What QGDB1 measured** (`docs/ai/evidence/griddb-benchmark.md`, ARM, GridDB
  emulated): storage 52 bytes per reading against 367 in today's table, about 7× smaller;
  ingest and reads unproven, because emulated timings settle nothing.
- **Proceeding without the rest of the gate.** Tapas waived the x86_64 timing run and the
  narrow-Postgres control on 2026-12-02 and asked for GridDB to receive the data going
  forward. So speed and ingest remain a bet, not a measured result, and anyone reopening
  this should start there. Dual-write is what keeps that bet safe: Postgres stays the
  read source until GridDB has matched it for a shift.
- **Where it runs:** a new `griddb` service in Railway Development from the official
  image, with a volume and a start command that rewrites the node's own address on every
  boot. The image writes its IP into its config only on first start, and Railway gives a
  redeployed container a new one; QGDB1 hit exactly that failure locally.
- **Cutover: a short overlap, then Postgres stops holding readings.** Tapas, 2026-12-02:
  readings are not to live in two places for longer than it takes to prove GridDB. So
  the order is: GridDB service, then a mirror job that copies every inserted reading into
  GridDB (a statement trigger fills a queue table, the outbox pattern of D11, so all six
  writers are covered without touching them), then the read port, then one shift of
  comparison, then reads flip to GridDB and **writers stop inserting into
  `telemetry_reading`**. Its partitions then age out under D64's retention. No migration
  deletes the table.
- **The flip, built 2026-12-03 (`TELEMETRY_STORE_WRITE=griddb`, with `TELEMETRY_STORE_READ=griddb`
  only).** Every writer goes through the port (legacy ingest, the readings import, motor
  ingest, the site twin, and the demo seeds, by Tapas's choice), and in this mode the
  port writes GridDB and nothing to `telemetry_reading`. The rule each writer had in SQL
  is kept in the store: a resend's first copy stands and is counted as a duplicate; a
  revision replaces the value and arrival time and keeps unit and source; a counter
  adds. Each is decided under the mirror's own per-container advisory lock, after
  reading what the container holds. The catalog is written through
  `telemetry_series_note`, which refuses a tenant session another account's series,
  since GridDB has no policy to. **Accepted by Tapas, 3 Dec:** GridDB commits before the
  caller's Postgres transaction, so a rollback after it leaves the readings in GridDB and
  a retry counts them as duplicates. Nothing is lost; a count can over-state duplicates.
  A failed write records itself in `griddb_mirror_state` on its own connection, past the
  rollback, and the next good write clears it; the mirror's ping no longer clears it, so
  the existing email fires from the write path. Trimming a device's readings (the demo's
  'new' machines, none today) is refused in this mode; D14's expiry is how GridDB loses
  readings.
- **The comparison shift was waived, 2026-12-03.** Tapas chose to flip reads and writes on
  Development without the shift of `compare` mode this decision asked for ("Yes, flip now,
  skip compare"). The back-fill had matched all eleven months by count. So GridDB's answers
  were never compared with Postgres's under live traffic, and anyone chasing a reading that
  looks wrong should start there.
- **Expiry, built 2026-12-03 (`GriddbExpiryService`, migration `1767300000000`).** A daily
  pass on the scheduler, behind the same `TELEMETRY_ARCHIVE_ENABLED` as Postgres's archive,
  because D14 is one rule and turning it on for one store would leave the two holding
  different months without anyone choosing that. Per month past the hot window, per account:
  readings to Parquet under `tenants/<id>/telemetry/<yyyy-mm>/griddb-part-<n>.parquet`, in
  the Postgres archiver's format with the binding of the time, read back and checked. A
  GridDB reading has no `id`, so the file's is `imei|signal|epoch ms`. Then the expiry
  takes every one of the month's container locks, counts each container, and asks
  `griddb_expire_month` to accept the totals. The database refuses unless every account the
  catalog lists for the month has a total equal to its newest verified GridDB archive, the
  series counted are all the series listed, the month ended at least 31 days ago, and the
  caller is tenant-spanning. Only then are the containers dropped, before that transaction
  commits. Archives now carry `store`, and `drop_archived_telemetry_partition` accepts only
  Postgres's: a GridDB archive is not proof that a Postgres partition was exported.
- **demo-stream on GridDB, 2026-12-03.** The last writer of `telemetry_reading`: its image
  gains the GridDB client and the service gets the same `TELEMETRY_STORE_*` as the API and
  scheduler, after which the mirror is switched off (`GRIDDB_MIRROR_ENABLED=false`); Tapas
  asked that readings depend on Postgres for nothing beyond the catalog, the container
  locks and the health record, and that everything else stay in Postgres as above. On the
  way, `telemetry_series_note` was found to let a fresh connection with no account set
  write any account's series (a NULL comparison, not a false one); `1767400000000` makes
  that a refusal, and the site-twin demo now writes in the account's own session.
- **The trigger cannot fill the disk.** It enqueues only while the mirror's heartbeat is
  under ten minutes old. A stopped mirror means a gap in GridDB, logged and back-filled,
  never an unbounded queue (28 Nov's full disk is the failure being avoided).
- **An email when GridDB stops taking data.** When a mirror pass fails, or the mirror is
  more than ten minutes behind, the scheduler emails through the existing incident mail
  (the one motor alerts use, `INCIDENT_NOTIFY_ENABLED`): once on the way down, once on recovery,
  never once per pass. After the flip the same check moves to the write path.
- **Amended 2026-12-08 by Tapas: Postgres holds no readings, and the table is dropped.**
  "No dependency on postgres" for telemetry: this reverses "no migration deletes the table"
  above. demo-stream moved to GridDB on Dev on 8 Dec (`TELEMETRY_STORE_*` and `GRIDDB_*` set,
  redeployed from main); after it, Postgres took no new readings and the mirror's queue was
  empty, and every month Feb-Nov had already matched by count in the back-fill. Migration
  `1767500000000` drops `telemetry_reading` and its partitions, the mirror's queue and
  trigger, the back-fill, `ensure_telemetry_partition`, `drop_archived_telemetry_partition`
  and `telemetry_series_rebuild`, and refuses while the queue holds anything. The
  `postgres` and `compare` modes, the Postgres store, the mirror, the back-fill, partition
  maintenance and Postgres's archive pass are removed from the code; `TELEMETRY_STORE_*`
  is no longer read. What stays in Postgres for telemetry: the catalog
  (`telemetry_series_month`, with its policy), the container advisory locks, the failure
  record (`griddb_mirror_state`, name kept) and the archive log. A process without
  `GRIDDB_*` still starts, and its first telemetry call fails naming what is missing.
  The "GridDB has stopped" email moves to `GriddbHealthService` on the scheduler behind
  `GRIDDB_HEALTH_ENABLED=true`: a ping each minute, and the writers' own failure record.
  **Tests** run every reading through the real `GriddbTelemetryStore` over an in-memory
  GridDB (`test/support/memory-griddb.ts`, installed per spec file), because CI has no
  GridDB and its client is x86_64-only; the real-GridDB specs still run when `GRIDDB_HOST`
  is set. What that does not prove is GridDB's own behaviour under load, which was never
  measured (see "Proceeding without the rest of the gate").
- **Amended 2026-12-08 by Tapas: the leftovers.** Expiry runs on Dev with D64's 60 days
  (`TELEMETRY_HOT_DAYS=60`). Its archives go to the Utho class-model bucket, not a bucket
  of their own as D14.3 intends, under `ARCHIVE_S3_KEY_PREFIX=ta2-archive`; the archive log
  still records `tenants/<id>/telemetry/…`, and only where that tree sits in the bucket
  moves. Per-tenant read credentials on that prefix are not configured, so D14.3's
  "a tenant can fetch its own archive" is not true on Dev yet. CI's "Real GridDB" job runs
  `test/griddb-real.spec.ts` against GridDB 5.6.0, including a contract that the in-memory
  stand-in answers every store read as the real one does. Speed is measured where it
  runs: `GET /platform/telemetry-timings` (Things Alive only) and one log line from the
  scheduler 90 s after each start, timing the store's main reads against the device
  with the most series this month. Volume backups for `griddb-volume` are a Railway
  dashboard setting, not code, and are Tapas's to switch on.

## D66 — GridDB keeps exactly 90 days; motor loggers' seconds kept for predictive maintenance

Decided by Tapas, 16 December 2026, after the predictive-maintenance load test
(`docs/ai/evidence/griddb-pdm-loadtest.md`).

- **The hot window is strict.** D65 expired GridDB a whole month at a time, once the month's
  last day was past the window: a reading lived 90 to ~120 days. Now an hourly pass
  (`GriddbTrimScheduler`, behind `TELEMETRY_ARCHIVE_ENABLED`) cuts every month back to the
  start of the UTC day the window begins on, so nothing older than 91 days and an hour
  is in GridDB. `TELEMETRY_HOT_DAYS` still sets the window.
- **The archive stays, with no end date.** Tapas chose this over deleting archives at 90
  days: D14 keeps them as the training history predictive-maintenance models need. Every
  trim is exported, read back and verified before anything leaves GridDB, as a month's
  expiry is. `griddb_trim_month` refuses a removal unless every account's count equals
  a verified archive of exactly that month and that edge. It refuses an edge that is not
  a day's start or is under D64's 31-day floor, a series the caller did not count, and a
  tenant session. Trim archives carry `trimmed_before` and are never taken as a
  whole-month proof, nor the other way round (migration `1767600000000`).
- **Per-second series live in a container per day.** GridDB removes rows one call at a
  time. A day of a per-second series is 86,400 rows (~30 min of calls per motor per day
  at Railway's measured speed), so those series are stored as
  `tr_<tenant>_<imei>_<signal>_<yyyy_mm_dd>` and trimmed by dropping whole days. A series
  is per-second exactly when its signal ends in `_1s`. Minute and slower series keep D65's
  month container and are trimmed row by row (a day of a minute series: 1,440 calls).
  The catalog stays one row per series per month.
- **Motor loggers' seconds go to GridDB, batched.** The 30-second motor pass writes each
  placed second of four signals, `vibration_velocity_1s`, `motor_current_1s`,
  `supply_voltage_1s` and `motor_temperature_1s`, as one write per logger per pass. The
  load test showed one call per reading falls behind at 119 sensors whatever the log mode:
  the cost is per container per call. ~1.6 GB per motor for 90 days, about 30 motors on
  Dev's 50 GB GridDB volume. **Off until `MOTOR_RAW_SECONDS=on`** on the service that runs
  the motor pass.
- **Kept apart from the minute reads.** A read that lists every signal of a device (live
  alerts, shift scoring, latest values, KPIs) leaves out `_1s` series. A read that names
  one gets it. Predictive-maintenance baselines over them must ask GridDB for statistics,
  not raw rows: a raw read past ~1M rows is refused (`CM_MEMORY_LIMIT_EXCEEDED`).
- **Not yet strict:** `motor_sensor_records` in Postgres follows D64's
  `MOTOR_RECORDS_RETENTION_DAYS`, which is unset on Dev (kept indefinitely).

## D67 — A telemetry read waits on GridDB without holding a database connection

Decided by Tapas, 17 December 2026, after GridDB was redeployed onto a new address and the
API stopped answering, logins included, until it was restarted. **Amends D65** for reads
only.

- **What happened:** every telemetry read ran inside its caller's transaction: a catalog
  lookup in Postgres, then window reads in GridDB. While GridDB was being read, the
  connection sat idle in that transaction. When GridDB stopped answering, those idle
  sessions took the whole pool, and a login had no connection to run on. !338 bounded each
  GridDB call at 15 seconds and !340 ends a session left idle in a transaction for 15
  minutes. Those are safety nets. This decision removes the cause on the read path.
- **The rule:** a read looks up the catalog (`telemetry_series_month`, bindings) in a
  short tenant transaction that commits at once, then reads GridDB with no connection
  held. Row-level security still decides which series the tenant may see, before GridDB
  is asked anything. That is G01's guarantee, unchanged. The entry point is
  `scopedTelemetry(ds, scope)`, or `scopedTelemetryFor(ds, tenantId)` for work with no
  request behind it (`src/telemetry/store/scoped-telemetry.ts`). It takes the same read
  methods as the store, without the manager and the tenant.
- **Callers move their reads out of their own transactions.** A caller that reads, then
  computes, then writes becomes: settings in one transaction, telemetry with none, results
  in another. The store's methods are unchanged, because they take anything with a
  `query`.
- **Writes are untouched.** A write holds D65's container lock across its GridDB write,
  and the lock lasts only as long as the transaction that holds it.
- **Out of scope:** Vani answers, rec frames, outbox emails and the GridDB expiry hold
  their transactions across a model call, a send or a drop, on purpose: each lock is what
  stops the same work being done twice. Changing any of them is a separate decision.
- **The cost is consistency across statements.** Each catalog lookup is its own snapshot,
  and so are the caller's own reads before and after it. Readings are appended, not
  edited, so the worst case is a series that has just started showing up one call late.
  Each lookup also costs four statements instead of one (begin, tenant setting, query,
  commit). So a read takes the catalog once for all its segments, never once per segment
  (`segmentRows`, as `latestPerSignalInSegments` already did).
- **Proof:** `test/scoped-telemetry.spec.ts` holds GridDB still and reads
  `pg_stat_activity`. The old path leaves one session idle in transaction, and the D67
  reader leaves none. The same spec shows a tenant cannot read another's series by naming
  its device, and that the reader answers exactly what the old path answers.
- **A function shared across steps takes `TenantReads`, not a manager.** It has `run(fn)`
  for database work and `telemetry` for readings. `tenantReads(ds, tenantId)` gives each
  `run` its own short transaction and reads with none open. `withinTransaction(m,
  tenantId)` runs everything in the caller's transaction, the old way, for a caller whose
  step has not come yet. So the operating gate and the KPI batch move once, and each caller
  changes only which of the two it passes. The ones still passing `withinTransaction` are
  the work that remains.
- **Delivered in steps, one merge request per area, each with a full-suite run:**
  1. The reader, plus the pages (machine page twin data, signal charts, machine events),
     geofence fleet status and GridDB timing.
  2. KPI evaluator, operating gate and OEE.
  3. Prediction, baselines and the rec engine.
  4. Forecast and warm start.
  5. Evaluation and replay.
  6. Everything else. Seeds may keep the old path.

## D68 — Equipment manuals: uploaded PDFs, read into cited passages

Decided by Tapas, 21 December 2026. Old manuals exist for equipment in the library; a
recommendation and the assistant should be able to point at what the manual says, and the
machine's page should link to the manual itself.

- **Two scopes, one table.** `equipment_document.scope` is `class` (Things Alive's, attached
  to a library class by slug, no tenant, shared by every version of the class) or `machine`
  (an account's, attached to one machine by a real foreign key). A machine shows both.
- **Who reads a class manual is a policy, not a WHERE clause (D09).** A second, SELECT-only
  policy lets an account read a class document when it holds a live entitlement to the
  class or has a machine of it; passages follow their document. A tenant session cannot
  write, archive or re-chunk a class document. Not copied on grant
  (`class-content-inventory.ts`): one PDF, read in place.
- **PDF only.** It is the one format with page numbers to cite. Up to 200 MB, 2,000 pages.
- **Text layer first, Gemini for scans.** `pdfjs-dist` (approved by name, pinned 6.5.438)
  reads each page's text in a worker thread — off the API's event loop, and the way an
  ESM-only package loads in this CommonJS build. Pages with no useful text go to the
  assistant's own Gemini configuration (ASSISTANT_*; `MANUAL_READER_MODEL` overrides the
  model), at most `MANUAL_PAGE_READ_LIMIT` (400) per document. Each passage records
  `extraction: text | read`, so an answer quoting a number from a scan can say so. No
  Gemini: scanned pages are counted unread, the rest is still ready.
- **Search is hybrid, and answers ranks.** Passages of ≤1,200 characters, never across a
  page. Meaning: the pinned bge-small profile (D47, `real[]`); words: a generated
  `tsvector` (part numbers and fault codes, where a sentence model is weak). Fused by
  reciprocal rank. No similarity leaves the service (G07). Without model files it is
  words only and says so (`method: "words"`).
- **Indexing never holds a connection across a slow call (D67).** Claim with SKIP LOCKED
  and a 30-minute lease; fetch, parse, read and embed with no transaction; replace the
  passages in one short transaction, only if the claim is still current — archiving wins.
  Runs in the API process (it has the bucket and Gemini; the scheduler has neither), on by
  default wherever asset storage is configured; `MANUAL_INDEXER_ENABLED` overrides.
- **Recommendations cite, they do not change.** The rec-engine's evidence bundles are
  immutable and hashed, so manuals are not folded into them. An alert's references are a
  separate read, searched with the alert's own words (rule name, description, summary,
  recommended action). The assistant gets `search_manuals` and is told to cite (title, p. N)
  and say nothing the passages do not say.
- **Never deleted by the app.** `archived` hides a document; the file and passages stay, so
  a citation made last month still opens at its page.
- **Running headers come off before indexing** (added after the 21 Dec end-to-end run). A
  line at a page's top or bottom on ≥20% of pages (digits folded) is the document's, and is
  removed there only — up to three passes, so a table heading under the header goes too.
  Whether a page is a scan is still judged on its text as printed. Queries with a digit in
  them weigh the word branch double: a part number matches or it does not.
- **Contents pages rank low, not out.** A page with a contents heading line, or five
  dot-leader entries ending in a page label ("…1-1"), keeps a quarter of its fused score —
  it names every system, so it otherwise wins most queries. Judged at search time on the
  whole page, so no schema change and no re-index. A query that mentions contents or an
  index gets them at full weight. A part-number index is not a contents page.
- **Legend pages rank low the same way.** A page headed "Code explanation", "Abbreviations",
  "Glossary" or "How to use this manual", or explaining a table column ("(Column (2))"),
  uses every part word in passing. It keeps the same quarter, unless the query asks what a
  code or term means. Never judged on being front matter: a safety summary is front matter
  too. A bare "Legend" is not one — wiring diagrams carry it.
- **A code question is answered from the legend, piece by piece.** When a query asks what
  a code means, or is nothing but codes ("PAOZZ"), legend passages whose lines open with the
  code or a one- or two-character piece of it ("PA", "O", "Z") go first, marked
  `matchedBy: definition`, their excerpt starting at the definition. A composite code is
  printed whole nowhere in its legend, so neither branch finds it. Lone page labels ("xi")
  come off a page's first and last line: the assistant cited them as page numbers.
- **Presigned URLs carry no checksum parameters.** The S3 client is built with checksums
  `WHEN_REQUIRED`; the SDK's newer default signs a CRC into presigned PUT and GET URLs that
  S3-compatible stores refuse.

## D69 — GridDB Cloud is reached over its Web API, not the native client

Asked for by Tapas, 29 December 2026, for the six months of GridDB Cloud the startup program
gives. **Built and switched off.** Nothing here moves a reading or changes where Dev reads
and writes; that is a separate decision, to be taken on measurements from Railway.

- **Why not the native client** (`feature/griddb-cloud-probe`, measured from India against
  the Singapore instance): `griddb-node-api` reaches Cloud only as a patched build with the
  Enterprise C library. It wrote one reading to each of 30 containers in 7 to 10 seconds
  whichever way it was asked, because it makes at least a round trip per container. And it
  has no async worker: Node stands still for every call. The Web API wrote the same 30 in
  0.3 s with Node free.
- **One switch:** `GRIDDB_CLIENT=webapi`, with Cloud's own `GRIDDB_CLOUD_URL`,
  `_CLUSTER_NAME`, `_DATABASE`, `_USERNAME` and `_PASSWORD`. D65's variables stay as they
  are, so going back is the one switch again. Unset means native. Asked for
  and half configured, telemetry refuses and says so; it never falls back to the other
  store, which would split the readings between two.
- **Same containers, names, locks and write rules.** Only `GridDbWebApiStore` is new.
  The read store now asks for its series together when the backend says that helps
  (`SeriesBackend.concurrent`); the native client does not say so and is asked in turn,
  as before.
- **Tapas, 29 December: the existing Development setup goes through Cloud for a client
  demonstration, every account, with no second set of services; it ends when the free offer
  does.** `griddb-copy` carries readings there beforehand and back afterwards. It takes each
  container's write lock, keeps whichever copy of a reading arrived later, skips a month
  whose counts agree, and may be run again at any time, in either direction.
- **Cloud's allowance is not counted in web requests** (measured 29 December): the plan says
  10,000 per ten minutes, in blocks on the clock's ten-minute marks, and a block over it has
  nearly everything in the next refused (`TXN_DENY_REQUEST`). About 7,000 web requests holding
  some 21,000 container operations were over it; about 4,200 container operations in one
  block were not, and about 3,700 in another were. So some operations count more than once,
  and which is not known: Toshiba has to say. Until then no figure is a safe one, and Cloud
  stays switched off. Development used about 18,900 container operations, over half of it the
  demo's positions. So what the catalog can answer is not asked
  of GridDB, and a simulator's new readings are not looked up before they are written.
- **The demo's positions are written every five minutes, not every minute** (Tapas,
  30 December). They were the largest use left, about 1,700 of some 4,230 container
  operations in ten minutes, and this should take about 1,350 off; not yet measured. The
  cost is a map whose demo machines move in larger steps. A position is still well inside
  the fleet map's 15 minutes for "live".
- **Limits found by trying:** 10 queries in a request (an eleventh is refused), at least 200
  containers in a write. A request that names one missing container is refused whole, so
  its queries are asked again singly. An answer shorter than its own `total` is an error.
- **Trim is cheaper here:** a thousand rows leave in one request, not one call each (D66).
- **Measured through this client, from India:** one reading to each of 40 series 0.36 s; the
  newest of 40 series 0.2 s; one series for a day 0.16 s, for 7 days 0.9 s; 40 series for an
  hour 0.27 s, **for a day 4.4 s**. Railway US East is about 220 ms a round trip from
  Singapore against 80 to 90 here, so expect slower.
- **Not known yet, and needed before a cutover:** how the plan counts requests against its
  10,000 per 10 minutes (one per HTTP request, or one per container in it), whether the
  instance can move nearer to Railway, and times from Railway itself. Cloud admits only
  listed addresses, so Railway needs static outbound IPs first.

## Open, and blocking something

- **`LEGACY_DB_*` credentials** — nothing is scored without them; the largest open item.
  The adapter needs **one table, four columns**: `device_sensor_measurement_logs`
  (`device_sensor_measurement_id`, `timestamp`, `value`, `created_at`), via a login role with
  `default_transaction_read_only = on` and a column-level `SELECT` grant — no write privilege
  anywhere, enforced by the database rather than trusted to our code. Then the seven
  `LEGACY_DB_*` variables on the api and scheduler services. Usually blocked by network reach
  from Railway's egress and by SSL/CA requirements rather than by the credentials themselves.
- **Retention policy** — answered; see D14.
- **Is `device_sensor_measurement_id` → IMEI mapping theirs or ours?** The adapter assumes
  ours, via `sensor_map_projection`. Worth confirming before the first pull.
- ~~Visual Workflow Backend Addendum v1.1~~ — reconstructed 22 September, WF01–WF08. Lives in
  the kit as `layers/Visual-Workflow-Backend-Addendum-v1.1.md`; still to be copied into the
  repository. If the original surfaces, reconcile rather than merging both into the queue.
