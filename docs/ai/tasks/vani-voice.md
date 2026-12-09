# Vani voice integration — plan and status

Source: *Vani × Things Alive IoT Platform — Integration Guide*, 3 Nov 2026 (Vani side live).
Since 5 Nov also Deepak's *Phase 0 Answers*, *Scope Review* and the *Machine Lane Spec* v0.1
(3 Nov), whose §3 is the contract the live service was tested against. Decisions: D60, D61.
Branch: `feature/vani-voice`, off `origin/main` @ `2360b1b`. Merging is Deepak's.
Plan page: https://claude.ai/artifact/LwrCLUXqT6vkgqgmY9whYq

Status vocabulary follows `task-register.md`: an item is **Complete** only once merged to
`main`. Until then, done-on-branch is **In progress**.

## Status — as of 2026-11-06

| # | Step | State | Evidence |
|---|---|---|---|
| 1 | Platform token from Deepak | **Waiting on handover** — it exists (Vani's own `VANI_PLATFORM_TOKEN`); Deepak hands it to the team lead out-of-band | Phase 0 Answers §1 |
| 2 | Severity mapping for our `high` | **Decided** — `warning` (D60); `VANI_HIGH_SEVERITY` stays unset | `src/vani/vani-severity.ts` |
| 3 | Callback URL and its secret | **Agreed** — `X-Vani-Secret`, Vani adds it before the live test. Left: we generate the secret, hand it over out-of-band, send the final URL | `src/vani/vani-outcome.service.ts` |
| 4 | `vani_account_link` | In progress (on branch) | `1763600000000-VaniVoice.ts`, `test/vani-voice.spec.ts` |
| 5 | `vani_machine_link` | In progress (on branch) | same |
| 6 | `vani_call` + `vani_call_outcome` ledger | In progress (on branch) | same |
| 7 | Vani HTTP client | In progress (on branch) | `src/vani/vani-client.ts` |
| 8 | Machine packet | In progress (on branch) — title + summary only, see open item | `src/vani/vani-queue.ts` |
| 9 | Queue with the alert, send once | In progress (on branch) | `src/vani/vani-call-sender.ts`, `test/vani-calls.spec.ts` |
| 10 | Account snapshot push | In progress (on branch) — pushed when the picture changes; status = open alerts; no `health_score` | `src/vani/vani-snapshot.ts`, `1763700000000-VaniSnapshot.ts` |
| 11 | Outcome callback endpoint | In progress (on branch) — `POST /api/v1/vani/outcome-callback`; seven outcomes since `1763900000000-VaniPolicyOutcomes` | `src/vani/vani.controller.ts`, `test/vani-outcomes.spec.ts` |
| 12 | Call-history read API for the UI team | In progress (on branch) — `GET /api/v1/vani/calls?alert=&equipment=` (`prediction.read`) | same |
| 13 | Seed USA test client `usa-test-01` | In progress (on branch) — `npm run seed:vani-test`, local databases only | `src/database/seeds/seed-vani-test.ts`, `test/seed-vani-test.spec.ts` |
| 14 | DG-01 from the library, linked to `dg-01` | In progress (on branch) — library `diesel-generator` granted; site Grapevine, TX | same |
| 15 | Test telemetry for the bearing alert | In progress (on branch) — 72 h of `vibration_velocity` 2.4 → 5.2 mm/s, load ~62%, 1500 rpm; critical rule at 4.5 mm/s (decision 1a) | same |
| 16 | Spec with Vani mocked | In progress — 63 tests, covers steps 4–15 | `test/vani-*.spec.ts`, `test/seed-vani-test.spec.ts` |
| 17 | §7 acceptance run with Deepak | Not started | — |

Commits `cb6a297` (steps 4–9) and the steps 10–12 commit after it. Full suite on the branch
after steps 10–12: 2597 passed, 1 skipped, 0 failed.

## Lane D — acting on the customer's decision (D61), built 2026-11-06

Vani's outcome callback may carry `customer_decision`. `src/vani/vani-decision.ts` acts
on it after the outcome is stored, once per call (`vani_call_action`, migration
`VaniCallDecision1764000000000`, append-only, RLS), with the acknowledgement, the job
and the row in one transaction.

| Decision | What 2.0 does |
|---|---|
| `acknowledged` | Acknowledges the alert |
| `inspection_approved` | Acknowledges it, raises an unassigned job linked to the alert (`high` priority for a critical alert, else `normal`) |
| `call_back_requested`, `declined` | Recorded only |
| anything else | Recorded as `not_acted` / `unknown_decision`; the outcome is still stored |

- Only on `completed_spoke_with_customer`; otherwise `not_spoken_with_customer`.
- Done as the customer: the request's `customer_phone` (else the account link's),
  matched to exactly one `app_user` in the tenant, with the scope `ScopeResolver` gives
  them signed in. No match → `unknown_customer`; suspended or invited →
  `customer_not_active`; no `action.assign` → `not_permitted`, and the acknowledgement is
  rolled back with the job.
- `WorkOrderService.raiseIn` and `AlertService.acknowledgeIn` were split out of
  `raise` and `acknowledge` so all three commit together; the originals are unchanged in
  behaviour.
- `GET /api/v1/vani/calls` returns `decision` per call (or null).
- Vani has not built `customer_decision` yet. The field name and the four values are
  the scope review's; confirm with Deepak before the first live call that uses it.

## Lane B — calls about predictions (D61), built 2026-11-06

`src/vani/vani-prediction-queue.ts`, run by the shift runner straight after the alert
pass. A prediction earns a `trigger_action` call when it is **live, `high` or
`critical`, and `full` confidence** (decided 2026-11-06), on a linked machine of an
enabled account, and no open or acknowledged alert from the same scenario is on that
machine (that alert's own call covers it). One per machine, scenario and shift-local
day, held by `uq_vani_call_prediction_day`.

- Ledger (`VaniTriggerActions1764100000000`): `vani_call.kind`, and `event_id`
  generated as `COALESCE(alert_event_id, trigger_event_id)` — an alert call's event id is
  still its alert id. Outcomes and actions reference the call by `event_id`; their
  `alert_event_id` column holds the event id. Down refuses while a prediction call exists.
- Packet: `trigger.kind = trigger_action`, title "<scenario> risk on <machine>", and a
  context of `alert_title`, `summary`, `prediction` (one spoken sentence: severity, risk
  out of 100, signals out of range) and `confidence` as its own field. No failure window
  or recommended action: 2.0 records neither on a prediction.
- Lane D works on prediction calls: an approved inspection raises the job on the
  machine, linked to the prediction; "acknowledged" is recorded (no alert to acknowledge).
- `GET /api/v1/vani/calls` returns `eventId`, `kind`, `predictionId` and `scenarioName`.
- **Health-band calls are not built.** Since D63 (2026-11-19) there is a score and bands
  (good 80+, watch 60–79, act under 60), computed on request and not stored, so there is
  no history to see a band crossed in. A crossing call needs the score kept per machine
  first; the call packet already carries `health_card` on alert calls.
- Vani's guide shows `context.prediction` as text; the spec shows an object. Since
  9 Dec we send the spec's object `{statement, confidence}`, plus `confidence` on its
  own: the live service drops a text prediction (see "Spec field names" below).
  Not yet sent to the live service: confirm with Deepak that it accepts this
  `trigger_action` body first.

### Spec field names, sent alongside the guide's (9 Dec 2026)

The 8 Dec test call showed the live service reads the Machine Lane Spec's §3.2 names
and silently drops the Integration Guide's §6.2 ones, so the agent had the rule's title
and nothing about the reading. Until Vani accepts both, 2.0 sends both:

| Where | Guide's name (kept) | Spec's name (added) |
|---|---|---|
| Alert call `context` | `summary` | `notes`, the same sentence |
| Alert call `context` | `health_card` | `health_card_summary`, the same sentence |
| Prediction call `context` | `prediction` (text) | `prediction` becomes `{statement, confidence}` |
| Snapshot machine | `status` | `state`, the same line |
| Snapshot machine | `health_score` | `health_card_summary`, the score as a sentence (D63) |

The snapshot's hash covers these fields, so every linked account is pushed once more
on the first pass after deploy.

## Lane C — the fuller snapshot (D61), built 2026-11-06, off by default

With `VANI_SNAPSHOT_DETAIL=true`, each machine in `/platform/account-snapshot` also
carries (`src/vani/vani-snapshot.ts`):

- `recent_alerts[]` — the last 5 from the past 30 days, newest first: `title`,
  `severity`, `state`, `fired_at`, and `resolution` when resolved with a note.
- `open_work_orders[]` — `created` or `in-progress`, soonest due first: `reference`,
  `title`, `status`, `due_at`.
- `open_predictions[]` — each scenario's latest live score from the past 7 days, kept
  when it is `medium` or worse and not `none` confidence: `scenario`, `severity`,
  `risk_score` (rounded), `confidence`, `scored_at`.

Off, the snapshot is exactly what Vani already accepts. **Off until Deepak confirms
Vani reads these fields**: a refused snapshot stops every snapshot for that account.
No health card and no `last_reviewed_at`: 2.0 has no health score, and when the
customer last heard a review is Vani's to know. The Phase 6 ask tool is the other half
of Lane C and is unchanged; `VANI_ASK_ENABLED` turns it on at go-live.

| Variable | Service | Purpose |
|---|---|---|
| `VANI_SNAPSHOT_DETAIL` | scheduler | `true` adds the Lane C fields. Off by default. |

## Linking accounts and machines — staff API, built 2026-11-19

Once Vani operations have registered a customer (guide §3.3), master admin links them
here instead of by seed or SQL (`src/vani/vani-links.controller.ts`,
`test/vani-account-links-http.spec.ts`). `platform.admin` on every route.

| Route | Does |
|---|---|
| `GET /api/v1/platform/vani/accounts/:tenantId` | The link and its machines; 404 if unlinked |
| `PUT /api/v1/platform/vani/accounts/:tenantId` | `{ vaniAccountId, customerPhone?, callbackUrl?, enabled? }`. Creates or replaces; omitted fields are cleared. Idempotent |
| `DELETE /api/v1/platform/vani/accounts/:tenantId` | Unlinks, with every machine link. Past calls are kept |
| `PUT …/:tenantId/machines/:sourceSystem/:externalId` | `{ machineId, spokenName }`, exactly as Vani registered them. Idempotent |
| `DELETE …/:tenantId/machines/:sourceSystem/:externalId` | Unlinks one machine |

- Writes run in the tenant's own session as `ta_app`; the database's rules refuse a
  shared Vani account (409), a Vani machine id on two machines (409), a non-E.164
  phone or plain-http callback (400), a machine before its account (404).
- Changing `vaniAccountId` forgets the last snapshot hash, so the new account gets
  the picture on the next pass; resending the same id does not.
- No list across tenants: that would need the tenant-spanning escape hatch, and staff
  know which tenant they are linking.

## Running the test client locally

```bash
createdb ta2_vani
# migrate, then publish the library on this throwaway database only:
#   seed-catalog.ts --publish   (test databases only — it publishes every draft class)
SEED_VANI_TEST_ENABLED=true DB_DATABASE=ta2_vani npm run seed:vani-test
```

Done on 2026-11-04 against a fresh local `ta2_vani`: tenant `usa-test-client`, one
critical alert raised by the engine, one `vani_call` queued and left `pending` (no Vani
token set, so nothing rang). A second run reports "already present" and changes nothing.
The seed refuses any database host but localhost. There is no reset: start from a fresh
database instead.

Decisions taken for this phase (2026-11-04):
- **1a** — the library `diesel-generator` class has no bearing-temperature signal, so the
  test alert is a critical threshold rule on `vibration_velocity` (ISO 10816-3 zone C/D,
  4.5 mm/s), named in plain words.
- ~~Local only for now~~ — seeding Development approved 2026-11-19 (Tapas). The seed
  writes to a shared host only when the run names it exactly:
  `SEED_VANI_TEST_ALLOW_HOST=<host> SEED_VANI_TEST_ENABLED=true DATABASE_URL=… npm run seed:vani-test`.
  Run after !271–!273 are merged and deployed, so the schema has `recommended_action`.
  The tenant it creates cannot be removed; its queued call is never sent unless the
  scheduler has `VANI_CALLS_ENABLED`, and not at all once a day old.
- **Which alert story** (2026-11-19): the seed tells the guide's bearing story where the
  published `diesel-generator` declares `vibration_velocity` (the full library, locally),
  and a coolant story where it declares only coolant — Development's v1, `coolant_temp_c`
  with a 105 °C critical limit. The coolant rule uses the class's own limit and the
  library's own overheat recommendation. A class with neither is refused before anything
  is written. `test/seed-vani-test-coolant.spec.ts`.

## Configuration this needs on Railway (not yet set — set after the merge, decided 2026-11-06)

Deepak's written approval (Phase 0 Answers §4) covers `VANI_PLATFORM_TOKEN`, `VANI_BASE_URL`,
`VANI_CALLBACK_SECRET` and `VANI_CALLS_ENABLED` on **the existing API service only**. The
sender runs on the **scheduler**, which is where three of them are read (table below), so
the approval does not yet cover what the code needs. Ask for it to name the scheduler too
before setting anything. Nothing is set until the branch is merged and the token handed over.

| Variable | Service | Purpose |
|---|---|---|
| `VANI_BASE_URL` | scheduler | `https://vani-service-production.up.railway.app` |
| `VANI_PLATFORM_TOKEN` | scheduler | From Deepak, out-of-band. Never logged. |
| `VANI_CALLS_ENABLED` | scheduler | `true` to run the sender. Off by default. |
| `VANI_HIGH_SEVERITY` | api + scheduler | Leave unset: `warning` is decided (D60) |
| `VANI_CALLBACK_SECRET` | api | Shared with Vani; sent as `X-Vani-Secret`. Unset, every callback gets 503. |

Unset, nothing is sent and queued requests wait without spending their attempts. A request
older than 24 hours is never sent.

## Open, and blocking something

- **Token** — blocks every live call (step 17). Exists; waiting on Deepak's handover.
- ~~`high` → `critical` or `warning`~~ — `warning`, D60.
- ~~Callback authentication~~ — agreed 5 Nov: `X-Vani-Secret`, added on Vani's side before
  the live test. Until both hold it the endpoint answers 503 and Vani keeps the outcome.
- **Railway approval names the wrong service** — see the configuration section.
- **Migration timestamp shared with `main`** — `origin/main` has
  `1763600000000-NamedFormulaActive`, the same timestamp as this branch's `VaniVoice`.
  TypeORM records migrations by name, so both run, but their order is not defined. With
  `main` merged in (2026-11-06) both ran and the full suite passed; the two touch unrelated
  tables. Left as is rather than renaming a committed migration.
- **Snapshot `health_score`** — since 2026-11-19 (D63) each machine carries the health
  score when 2.0 can work one out, and leaves it off when it cannot (not onboarded,
  logger dark or stale). Confirm Vani accepts a machine without `health_score`.
- ~~One tenant per Vani account~~ — enforced 2026-11-19 by `uq_vani_account_link_account`
  (`1765700000000-VaniAccountOneTenant`), listed in `rls-coverage.spec.ts`'s `GLOBAL_UNIQUE`
  with Tapas's approval. A disabled link still holds its account. The migration refuses
  to run while any account is already shared, and names it.
  `test/vani-account-one-tenant.spec.ts`.
- **What Vani can say** — the packet carries the rule name, the spoken summary and,
  since 2026-11-19, `recommended_action` when the rule has one (D62,
  `1765800000000-AlertRecommendedAction`, `test/alert-recommended-action.spec.ts`). The
  seed's test rule carries the guide's advice. Since D63 an alert call also carries
  `health_card` when the machine can be scored. Prediction window and machine status are
  still not sent: 2.0 records neither as speakable fact.
- ~~Suppressed/deferred callbacks~~ — the Machine Lane Spec §3.4 sends
  `held_for_inbound_review` and `suppressed_by_policy`; both accepted since
  `1763900000000-VaniPolicyOutcomes` (`test/vani-policy-outcomes.spec.ts`). Vani's `reason`
  (e.g. `feature_not_enabled`) is kept in the stored payload. Tapas confirmed on
  2026-11-06 that the live service sends all seven.
- ~~The alert summary Vani reads is machine-written~~ — done 2026-11-04 in
  `src/vani/vani-speech.ts`, without touching the engine's own summary: a threshold alert
  is said from its evidence ("Bearing vibration on Diesel Generator DG-01 has been above
  4.5 millimeters per second on all of the last 10 readings, reaching 5.25 millimeters per
  second."). Other alert kinds keep the engine's wording with snake_case keys made into
  words; a prediction-severity summary still names its scenario slug.
- ~~Companion spec~~ — the bundle's four PDFs are in `docs/ai/vani/` (2026-11-06). The
  Markdown copies and Deepak's own README have not reached us; add them there if they do.

## Phase 6 — analysis tool: built on branch, approved 5 Nov (D61), live after Phase 5

Deepak confirmed Vani can send the caller's E.164 number and a `conversation_id` with each
question. Whether registered numbers are 2.0 users is settled per account at registration.

Answering a customer's questions on an inbound call from live data, rather than the
snapshot alone. Both agents already exist: Vani runs the call, and 2.0's assistant
(`src/assistant/`) runs a Gemini tool loop, up to `MAX_ROUNDS = 5`, over 14 read-only
tools limited to the caller's tenant. No new agent framework.

- **A — Vani calls our tools.** Serve the assistant's read tools over MCP, limited to one
  account. Vani's model chooses. One agent in the path; needs tool-calling on Vani's side.
- **B — Vani asks our assistant.** One endpoint: question in, short speakable answer out.
  One HTTP call for Deepak; two models in the path, roughly 3–8 s per answer on a call.

**Scoping a conversation** (raised 2026-11-04) — every answer filtered as the app filters a
signed-in person:

| Filter | Resolved by | In 2.0 today |
|---|---|---|
| Account | Vani `account_id` → `vani_account_link` → tenant | yes |
| Person | caller's E.164 number → `app_user.phone` in that tenant; unknown, suspended or shared number → snapshot only | phone yes; lookup new |
| Their machines | `ScopeResolverService` → `user_plant_access`, `user_equipment_access` | yes; assistant tools obey it |
| Machine discussed | outbound: `event_id` → `vani_call`; inbound: spoken name against `vani_machine_link`, inside scope | links yes; name matching new |
| Conversation | `conversation_id` from Vani; each turn recorded (question, tools, scope, answer) | new |

To confirm with Deepak: does Vani pass the caller's number and a conversation id, and are
Vani's registered numbers the same people as 2.0 users?

**Decision, 2026-11-04 — Option B; Deepak agreed 2026-11-05.** Vani does not access platform data or
tools. It gets one analysis tool ("ask the platform"): it sends the question, caller number,
account, machine in focus and conversation id; 2.0 runs the analysis with the assistant's
tools under that caller's scope (figures from the platform's own rules and calculations,
the model only words them); only a short speakable answer goes back, with the facts it
rests on kept in the conversation log. An unknown caller, an out-of-scope machine or data
2.0 does not have gets a plain refusal with the reason, never a guess. Option A is set aside.

Both end the guide's "Vani speaks only from the packet" rule, so Deepak agrees first.
LangGraph was considered and not proposed: the loop it provides exists here already,
and it would be a new dependency needing approval by name.

### Built (2026-11-04), behind `VANI_ASK_ENABLED=true`

`POST /api/v1/vani/ask` (`src/vani/vani-ask.service.ts`), authenticated by `X-Vani-Secret`.

Request: `{ account_id, conversation_id, caller_phone (E.164), question (≤ 500 chars),
machine_id?, event_id? }`. Response: `{ conversation_id, status: answered | refused,
answer, reason?, machine? }`. Vani speaks `answer` either way.

1. Account → tenant through `vani_account_link`.
2. Caller → `app_user` by phone in that tenant (with or without the `+`; a number stored
   without its country code does not match). The scope is the one `ScopeResolver` gives a
   signed-in user, so suspended users, unaccepted invitations and missing roles are refused
   exactly as in the app.
3. Machine in focus: the call's `event_id`, else Vani's `machine_id`, else a linked
   machine named in the question (longest name; a tie is no focus), else the machine the
   conversation was already about. Outside the caller's machines → refused.
4. `AssistantService.chat` runs as that caller, with a phone framing (caller's name,
   machine in focus, "one or two short sentences, no codes"). The reply is flattened to
   one spoken line.
5. Every turn, answered or refused, goes to `vani_conversation_turn` (migration
   `VaniConversation1763800000000`; append-only, RLS). The last 6 answered turns of the
   same caller's conversation are sent as history.

Refusals, each a spoken sentence: `unknown_caller`, `caller_not_active`, `unknown_machine`,
`not_your_machine`, `budget_exhausted`, `assistant_unavailable`, `incomplete`.

**Gap found and handled two ways.** `EquipmentService.list` filtered by account only, so
the assistant's `list_equipment` tool (and the console's equipment list) showed a site
manager or operator every machine in the account.
- Stopgap on this branch: `list_equipment` is withheld from a caller whose access is
  limited (`UNSCOPED_TOOLS`), and refused if the model calls it anyway. `AssistantService`
  gained an optional `withhold` list for this; the console passes none.
- Real fix on its own branch, `fix/equipment-list-scope`, for Deepak: `EquipmentService.list`
  honours the caller's assigned machines (`test/equipment-list-scope.spec.ts`). Written
  2026-11-04 but never committed; recovered from its worktree and pushed 2026-11-19.
  Merged as !274 on 2026-11-19.
- Stopgap removed on `fix/vani-ask-list-equipment`, stacked on !274 (2026-11-19):
  `UNSCOPED_TOOLS` is empty, so a limited caller is offered `list_equipment` and hears
  only their own machines. The `test/vani-ask.spec.ts` case that asserted the tool was
  withheld now asserts the narrowed list instead — an existing test changed, approved by
  Tapas on 2026-11-19. The `withhold` mechanism stays, empty.
- Audited 2026-11-04, the seven tools Vani can reach (the assistant's "ask" profile):
  `list_alerts`, `list_incidents` (built from the caller's alerts and work orders),
  `list_work_orders`, `logger_health`, `machine_page` and `machine_geofences` (both refuse a
  machine outside scope) all narrow to the caller's machines. Only `list_equipment` did
  not. The onboarding-only tools were not audited; Vani never reaches them, and
  `machine_onboarding` reads through the same `EquipmentService.list` the fix corrects.

### Retries, outages and bursts (2026-11-05)

- **A retried question is answered once.** `/ask` takes an optional `turn_id`. A retry
  with the same one waits on a transaction-scoped advisory lock held by the first, then
  gets the stored answer: one model run, one row. `uq_vani_turn_turn_id` (tenant,
  conversation, turn id) holds it in the database too. A turn id reused for another
  question or caller is refused `409`. Without a `turn_id`, a retry is answered again —
  ask Deepak to send one, then make it required. `test/vani-ask-turn.spec.ts`.
- **At most 4 questions answered at once per server** (`VANI_ASK_MAX_IN_FLIGHT`). Each
  holds a connection for as long as its answer takes, and the pool has ten. Over the
  limit the caller hears `busy` ("ask me again in a moment") at once; it is not recorded,
  so the retry with the same `turn_id` is answered. Per process: two API replicas allow 8.
- **Circuit breaker on calls and snapshots** (`src/vani/vani-breaker.ts`, one per process,
  shared). A pass ends at the first sign Vani is down (unreachable, 5xx, 429, 401), so an
  outage costs one timeout per pass rather than one per waiting request. Three in a row
  open it for 2 minutes, during which nothing is claimed and no request loses an attempt;
  then one probe decides. A 422 is Vani up. `test/vani-breaker.spec.ts`.
- **Vani's 202 body**, as `test/vani-calls.spec.ts` models the guide, carries
  `disposition` (`dialed`) with `status: queued`. A local mock
  that returns `status: dialed` leaves `disposition` empty — the mock's fault, not ours.
