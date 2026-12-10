# Vani — Things AI Sales-Team Voice Agent Service

> **In this repository (10 Dec 2026).** Vani was handed over by Deepak on 9 Dec and is
> now maintained here. It is a Python service with its own Railway project (`vani`,
> service `vani-service`, environment production) and is **not** built or deployed by
> this repository's CI. To deploy, link a throwaway folder to that project
> (`cd "$(mktemp -d)" && railway link -p vani -e production -s vani-service`; linking
> inside this repository re-links the platform), then from there run
> `railway up <path to this repo>/vani-service --path-as-root`. Keep
> `.python-version` (3.12): Railway's default builder now uses Python 3.13, which has no
> `audioop`, and the service crashes on start without it. pyenv reads the same file, so
> run the offline suites (`scripts/test_*.py`) with a Python 3.12 virtualenv
> **activated**: some tests start helper scripts through `python3`, and without the
> venv on `PATH` pyenv answers "version 3.12 is not installed". The handover notes and the
> fixes made on 10 Dec are in `docs/handover/`.

Vani is the AI voice of **Things Alive Solutions** (system: Things AI; caller-ID
name: "Things Alive AI"). She presents as the Things Alive **sales team** — never
as Deepak — and her only job is booking 20-minute meetings with Deepak
Panguluri, CTO. Design source of truth: `../ThingsAlive_ThingsAI_VoiceAgent_Blueprint_20261028.md`
(scripts approved v1.2; three-engine router v1.3.1/v1.3.2). Credit policy
source: `../CREDITS_LEDGER.md`.

## Architecture

```
Deepak arms a call (panel) ─────► POST /calls (context packet)
                                      │
Twilio number (Grapevine TX 817) ◄────┘  places call, AMD on
        │ answered
        ▼
POST /voice ──► TwiML <Connect><Stream> ──► WS /media-stream
                                              │
                                       CallSession ──► TranscriptRecorder
                                              │            (data/transcripts/)
                          EngineRouter (per call) │
                     ┌────────────────────────────┼────────────────────┐
                     ▼                            ▼                    ▼
              Gemini Live API           Deepgram Voice Agent     OpenAI Realtime
              (default, ~$0.04/min)     (2nd, credit bank)       (failover)
                                              │
                              book_meeting tool ──► BookingService (STUB)
                                              │
                     call end ──► credits attribution ──► data/usage_log.md
```

- **Call-initiation rule (Deepak, Nov 2, 2026):** no call is ever
  generated from an email step — after an email step, the next action
  is the next email step only. A call happens only when Deepak arms
  one (panel arm, lane override, his own dial, or his Log a call).
  A call that was made earns a follow-up DUE item dated one week
  later (+7 days, weekend roll-forward), owned by Deepak's decision —
  never an auto-armed or auto-queued Vani call. This removes the
  Oct 24 – Nov 2 "call ~24h after a step lands" choreography.
- **One conversation layer** (`vani/prompts.py`): Vani's approved system
  prompt — exact opener/disclosure/shield/grace wording from blueprint §5 —
  with the per-call context packet injected (name, company, title, track,
  email hook, research note, step/attempt, the two offered times). The same
  prompt drives all three engines.
- **Router** (`vani/router.py`): per-call engine pick in the standing order
  **Gemini → Deepgram → OpenAI** (v1.3.2). An engine error benches that
  engine for the session; the *next* call shifts down the order (a live call
  never migrates). Every completed call is priced at the ledger's all-in
  rates (Gemini $0.04, Deepgram $0.09, OpenAI $0.055/min est.) and appended
  to `data/usage_log.md` in the exact `CREDITS_LEDGER.md` table format.
- **Credits** (`vani/credits.py`): `data/credits_state.json` mirrors the
  ledger — Deepgram signup credit **$200, verified Oct 28, 2026**. Deepgram
  calls burn that credit first (splitting to the paid meter at the edge);
  other legs bill their paid-meter labels. Balances re-verify manually at
  campaign start (update the JSON) — there is no background re-verification,
  per the token-economy rule.
- **Voicemail**: Twilio async AMD verdict is checked when the media stream
  starts; a machine answer switches the session to voicemail mode — the
  engine connects muted and is never asked to speak the message. Since
  Nov 3 the drop itself is a Twilio redirect: when the mailbox greeting
  ends (AMD end-of-greeting event, or a bounded 25 s wait with a 2 s
  `<Pause>`), the live call is redirected to `/voice-vm`, where Twilio's
  own `<Say>` (Polly.Joanna-Neural) speaks the approved §6 script
  (per-track question variant) and hangs up. The outcome claims
  "Voicemail dropped" only when Twilio accepted the redirect AND the
  completed call outlasted the message's estimated speak time.
- **Booking** (`vani/booking.py`): the `book_meeting` tool is a clean
  interface; the shipped implementation is a **stub** that logs the intended
  booking to `data/bookings.jsonl` and returns a stub event id the agent can
  confirm aloud. Drop in a real Google Calendar implementation behind the
  same signature when the calendar credential lands.
- **Transcripts**: every call writes `data/transcripts/<ts>_<call_id>.md`
  (human-readable, for Deepak's review gate) and `.jsonl` (event stream).

## Run it

```bash
pip install -r requirements.txt
cp .env.example .env   # fill in credentials (see below)
set -a; source .env; set +a
python run.py          # uvicorn on :8080
```

Twilio needs a public HTTPS/WSS route to this service (`PUBLIC_BASE_URL`,
e.g. an ngrok tunnel for the pilot). Point a dev tunnel at port 8080 and set
`PUBLIC_BASE_URL` to its https origin.

Endpoints: `GET /health` · `POST /calls` (context-packet JSON → places the
call; `VANI_DRY_RUN=1` registers without dialing) · `POST /voice` (TwiML) ·
`POST /amd` · `POST /status` · `WS /media-stream` · `GET /usage` ·
`GET /credits`.

Call control is token-gated when `VANI_API_TOKEN` is set (Nov 3, 2026):
`POST /calls` and `POST /calls/{id}/end|stop|takeover` require
`Authorization: Bearer <token>` (401 otherwise). The hosted Railway
deployment sets it; unset = local-trust mode, which is how the VM
instance serves the Command Center's localhost contracts. Twilio
webhooks and the read-only GETs stay open by design.

Operator restart (Nov 3, 2026): `POST /admin/restart` sits behind the
same token gate. It answers `202 {"status":"restarting"}`, then exits
the process with code 1 — Railway's ON_FAILURE restart policy revives
it (a clean exit would stay down). `/health` exposes
`process_started_at` so a restart can be proven by the boot marker
changing. The Command Center's Start/Restart buttons drive this; a
call in flight at restart time is dropped (accepted, and logged).

## Two-way calling — inbound mode (added Oct 29, 2026)

The 817 number is wired for inbound: its Twilio voice webhook points at
`POST /voice-inbound`, and `scripts/start_vani.sh` re-points it at the
current `PUBLIC_BASE_URL` on every fresh service start
(`scripts/sync_inbound_webhook.sh`, read-back verified, state in
`data/inbound_sync.json`) because the tunnel URL is ephemeral.

- **Caller recognition** (`vani/contacts.py` → `data/contacts.json`,
  rebuilt by `scripts/rebuild_contacts.py` and auto-refreshed after
  calls): merges the campaign call-sheet CSVs (goal `files/` dir) with
  the service's own history — `data/call_history.jsonl` (every queued
  / completed attempt), transcripts, and bookings — keyed by E.164
  number. Lookup tolerates any common US number format.
- **Inbound session** (`vani/prompts.py: build_inbound_system_prompt`):
  a recognized caller is greeted by name with continuity from their
  history (why Vani called, the hook, prior outcomes) and continues
  into discovery + the two-times meeting offer (next business day,
  10:00 AM / 2:30 PM CT); an unknown caller gets the generic mode
  (identify, learn name/company/need, same booking path). Disclosure
  and claims discipline are identical to outbound. Booking works
  inbound via the same `book_meeting` tool. Transcripts and usage
  rows are written exactly like outbound, direction=inbound.
- **Escalation** (`vani/escalation.py`): the `escalate_to_deepak`
  tool — plus hard triggers (caller asks for a human/Deepak; the same
  question defeats her twice) — speaks the bridging line, redirects
  the live call to `/dial-bridge`, which `<Dial>`s Deepak at
  +1 201-203-1340 (caller-ID = the 817 number, 25s timeout).
  `/dial-result` logs the outcome and returns the caller to Vani:
  no-answer → she opens with the apology + two-times/message offer;
  connected → a brief wrap-up. Every escalation lands in
  `data/escalations.jsonl` (initiated / connected / no-answer /
  failed).
- Smoke: `python scripts/smoke_inbound.py` (24 checks, incl. a live
  read-back that the number's `voice_url` matches the current base
  URL; no calls placed or received).

Smoke test (no credentials, no network, mock engine):

```bash
python scripts/smoke_test.py
```

## What's real vs stubbed (honest status, Oct 28 2026)

**Verified working** (compile + import checks; smoke test 16/16; local HTTP
boot test of /health, /voice, /calls):
- Router order, error benching, and failover selection.
- Credit attribution incl. the Deepgram balance edge split, and usage-log
  rows in the ledger's exact format.
- Prompt assembly — the smoke test asserts the transcript contains the
  approved opener and booking-confirmation lines **verbatim**.
- Full session plumbing via a scripted fake Twilio websocket and the mock
  engine: opener → discovery → offer → `book_meeting` tool call → stub
  booking → transcript + usage row written.
- Context-packet validation (track enum; attempt ≤ 3 per the blueprint).
- `no_proxy` workaround: this environment's bracketed-IPv6 `no_proxy`
  crashes the Deepgram SDK's httpx client construction; `vani/config.py`
  sanitizes it at import (verified: client constructs with it present).

**Implemented but NOT live-verified** (no credentials exist yet — by design,
nothing here has placed a call or opened a paid API session):
- The three engine adapters, written against the installed SDKs
  (google-genai 2.33.0, deepgram-sdk 7.16.0, openai 3.41.0) and
  import-checked. Expect first-contact fixes when real keys land — most
  likely in session-config field shapes (OpenAI Realtime session update,
  Deepgram Think function declaration) and the Gemini greeting kick-off.
- Twilio REST call placement + AMD flow (httpx), TwiML generation is
  verified; the live dial path is not.
- Voicemail delivery via the engine speaking the script — REPLACED
  Nov 3, 2026: the drop is now the Twilio `<Say>` redirect described
  above (the engine path failed six drops on model dependence; the
  redirect road is the one that demonstrably lands).

**Stubbed**:
- Calendar booking (`LoggingBookingService` — logs intent, sends nothing).
  Since Oct 29 the booking contract is honest: `invite_status` is
  `"sent"` only when the config-gated Google Calendar backend
  (`VANI_BOOKING_BACKEND=google_calendar`, connector must report
  connected) really creates the event; otherwise bookings are held
  with `invite_status: "pending"` and Vani says exactly that.
- Vani has dialed **nobody**. `data/usage_log.md` contains only its header;
  `data/credits_state.json` is seeded from the ledger ($200 / $0 used).

**ASR accuracy (Oct 29, section D)**: spell-back gate on bookings,
typed email capture by SMS (`/sms-inbound` + capture store; built and
wired but gated OFF — `VANI_SMS_CAPTURE_ENABLED` — because US SMS
needs A2P 10DLC registration: the Oct 29 proof text was
carrier-filtered, Twilio error 30034/undelivered), per-call
Deepgram language routing (en-IN when flagged) + keyterms +
`eot_timeout_ms` 2000, post-call field verification against the
contacts index (unverified email holds a real invite for review).
Scorecard: `data/asr_test_scorecard.md`. Phase-2 idea (not built):
Deepgram supports Hindi — an "English or Hindi?" welcome option for
Indian callers is a possible later differentiator.

## Credentials still needed (exact list)

| Env var | Where it comes from | Status |
|---|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio signup (in progress in parallel; Deepak at the payment step) | **missing** |
| `TWILIO_NUMBER` | Twilio purchase: Grapevine TX, area code **817**; CNAM **"Things Alive AI"** via Trust Hub | **missing** |
| `PUBLIC_BASE_URL` | Tunnel/deploy host for the pilot | **missing** |
| `GEMINI_API_KEY` | Google AI Studio key under Deepak's gmail identity | **missing** |
| `DEEPGRAM_API_KEY` | Deepgram console (account exists, $200 credit live) — key just needs creating/copying | **missing** |
| `OPENAI_API_KEY` | OpenAI platform account | **missing** |
| Google Calendar credential | For the real `BookingService` (replaces the stub) | **missing** |

Also outstanding outside this service: A2P 10DLC registration before the
playbook's double-tap follow-up **texts** can send (voice works without it).

## Guardrails baked in (blueprint §2/§4)

- Approved script wording is centralized in `vani/prompts.py` — the
  identity/disclosure lines are verbatim and must not be paraphrased.
- Claims discipline lives in the system prompt: canonical pricing only
  ($150–200/device hardware, $30–50/device/mo SaaS), the cement-plant
  bearing story as the one proof picture, no device-count figure, no
  invented metrics.
- Lane split is enforced upstream (who gets queued via `/calls`): Vani
  never calls hand-worked accounts — Razi Sheikh, AmeriTex contacts,
  Marty Price, Heather Trombley, Ej Carico, Jason Baur stay founder-human.
- Max 3 attempts per contact, ever — validated in the context packet.

## Machine lane (added Nov 3, 2026)

The second lane of the same agent, for REGISTERED CUSTOMERS of the
Things Alive IoT Platform (spec:
`../../ThingsAlive_Vani_MachineLane_Spec_20261103.md`; engine:
`vani/machine_lane.py`). Built and deployed on the hosted service;
pending Deepak's live trial.

- **Customer registry** — `data/customers.json` (hand-registered;
  separate from the auto-rebuilt contacts store). Token-gated
  (VANI_API_TOKEN): `GET/POST /admin/customers`,
  `GET/PUT /admin/customers/{account_id}`. E.164 numbers, unique
  account_id; a number registered to another account is a 422,
  never a silent overwrite.
- **Platform trigger** — `POST /platform/alert-call` under its OWN
  credential (`VANI_PLATFORM_TOKEN` env; operator copy
  `data/platform_token.txt`, chmod 600). `event_id` is the
  idempotency key (duplicate → 200 with the original call_id);
  `account_id` is authoritative, `customer_phone` cross-checked
  (422 on disagreement); severity must be critical|warning|info.
- **Route rules** — `data/machine_rules.json`, token-gated
  `GET/PUT /admin/machine-rules`, seeded with the spec defaults
  (critical → call now; warning → business hours 08:00–20:00
  customer-local, else deferred to the next open window; info →
  never; quiet hours 20:00–08:00 with critical exempt; retry 2
  attempts, 45 min apart, voicemail on the final attempt only;
  storm caps 3/machine/day, 6/account/day; registry opt-out
  suppresses). Deferred triggers and retries ride an in-service
  due-check scheduler (20s loop) that re-evaluates the rules at
  fire time. Every disposition is explicit and logged in the lane's
  own ledger, `data/alert_calls.jsonl`; alert calls never consume
  SDR attempts.
- **The alert call** — placed through the existing outbound
  machinery with a machine packet: six-beat flow (disclosure,
  machine + alert, what it means, recommended action, offer of a
  human bridge or follow-up, close), grounded ONLY in the packet.
  Unanswered → the deterministic Twilio `<Say>` drop with a
  packet-composed alert voicemail (final attempt only, per the
  rules). The §3.4 outcome callback POSTs to the account's
  callback_url (fire-and-forget, one retry, logged).
- **Inbound** — a registered number resolves to its account
  (customer identity wins over SDR-contact identity — spec §8
  proposal, pending Deepak confirmation): greeting by name + the
  named-machine / account-review fork, answered from the registry
  record + the newest pushed snapshot (`POST
  /platform/account-snapshot`, platform token), with the
  snapshot's generated_at stated honestly.
- **Admin status** — `GET /admin/status` (token-gated): Twilio
  (live API: account status, number, webhook URLs + in-sync check
  against PUBLIC_BASE_URL, balance), Deepgram (credit remaining,
  last engine connect ok/at from call history), API (boot marker,
  gate booleans, booking backend, index sizes), machine lane
  (rules version, today's trigger dispositions, alert calls).
