# Vani Service — Code Handover & Fix Instructions

**From:** Deepak Panguluri, Things Alive
**To:** IoT Platform 2.0 team
**Date:** 9 Dec 2026
**Companion document:** `VANI_E2E_ANSWERS_DRAFT_20261208.md` — the question-by-question answers to your end-to-end test questions of 8 Dec. This note covers the code package itself: what is in it, how to run it, and exactly how to fix the four issues from the test call.

---

## 1. What is in this package

The complete Vani service source, as it runs today:

- `vani/` — the service package (app, machine lane, prompts, engines, telephony)
- `scripts/` — smoke tests, status and seed utilities
- `run.py`, `requirements.txt`, `Procfile`, `railway.json` — entry point and deployment config
- `RAILWAY_DEPLOY.md` — how the service is deployed on Railway (production service: **vani-service**)
- `.env.example` — every environment variable the service reads, names only

**Deliberately excluded, and why:** the real `.env` file and the `data/` directory. The data directory holds live API tokens, the panel password, and customer/prospect contact and call records — none of that is needed to fix these issues and none of it should travel. To run the service you will need your own values for the variables in `.env.example` (Twilio, Deepgram/Gemini/OpenAI keys, public base URL). Ask Deepak if any value is unclear — do not expect them in this package.

**One warning before anyone deploys this as-is:** this is the same code that ran the 8 Dec test call. It deploys, but it deploys *with* the four issues below still in it. The fixes are the point of this handover.

## 2. Running it

- Python 3.12. Install with `pip install -r requirements.txt`.
- Copy `.env.example` to `.env` and fill in values; load it into the process environment (see the header comment in the file).
- Start locally with `python run.py`. State (accounts, snapshots, alert ledger, transcripts) lives in the data directory — `VANI_DATA_DIR` overrides its location; a fresh directory is fine for development.
- `scripts/smoke_test.py` and `scripts/test_fixes.py` exercise the service without live calls.
- Production deployment is Railway, per `RAILWAY_DEPLOY.md`. Note the sandbox/proxy behaviour described in `vani/proxy_transport.py` — outbound HTTP and the Deepgram websocket go through the configured proxy transport; do not simplify that away.

## 3. The four issues and how to fix them

### Issue 1 — Agent said "no open alerts" on an alert call (field-name mismatch)

**Root cause.** The agent's alert context is rendered by `_packet_context_lines()` in `vani/prompts.py`. It reads the Machine Lane Spec field names:

- `health_card_summary` (string)
- `prediction` as an object `{statement, confidence}`
- `signals[]` as objects `{name, value, unit, threshold}`
- `recommended_action`, `notes`

The platform sends the Integration Guide §6.2 "proven payload" names instead: `summary`, `machine_status`, `prediction` as a **string**, `key_signals`, `health_card`. The renderer reads almost none of those, so the context block collapses to `- (the packet carries no further detail)` and the agent, grounded to packet-only speech, concludes there is nothing to report. (The outbound agent never sees the account snapshot — snapshots are used on the inbound lane only — so the packet is all it has.)

**Fix.** Make `_packet_context_lines()` accept **both** field sets, so either sender works:

- Summary line: `context.get("summary")` — render it as a spoken fact.
- Health card: `context.get("health_card_summary") or context.get("health_card")`.
- Prediction: if it is a string, render it directly as the prediction statement; if it is a dict, keep the current behaviour.
- Signals: `context.get("signals") or context.get("key_signals")` — and tolerate `key_signals` entries that are plain strings, not only objects.
- Machine status: render `context.get("machine_status")` when present.
- Keep `recommended_action` as is (both documents use that name; `vani/app.py` also reads `alert_title`/`title`).

Also confirm the machine-lane prompt treats the alert packet as the authoritative truth on an alert call (it is the reason for the call), ahead of any snapshot open-alerts list.

**Longer term:** the Machine Lane Spec and Integration Guide §6.2 contradict each other. One of them should be corrected so the next integration does not repeat this — our suggestion is the guide is updated to the spec names, or the code keeps accepting both permanently. Either way, accepting both in code is the safe fix now.

### Issue 2 — "**" read aloud as "star star" (no speech-text cleaning)

**Root cause.** There is no text sanitisation anywhere in the speech path: whatever the model emits goes to the voice as-is. The asterisks came from the model's own output (Markdown bold) — none of the platform's fields contain Markdown. The machine-lane prompts also carry no plain-spoken-text instruction. (The SDR lane does have one — see `vani/prompts.py` around line 388: *"never use markdown, asterisks, or list formatting in anything you say"* — the machine lane never got the equivalent.)

**Fix — two layers, both on Vani's side:**

1. **Prompt rule:** add the plain-spoken-text rule to the machine-lane system prompt, in the same spirit as the SDR lane's line 388 wording: everything spoken must be plain flowing sentences; no Markdown, asterisks, bullets, headings, or list formatting.
2. **Sanitiser (the guarantee):** add a `clean_for_speech(text)` step applied to every agent utterance immediately before it is handed to the speak layer in `vani/engines/deepgram.py`. It should strip Markdown emphasis (`**`, `*`, `_`, backticks), heading markers and bullet glyphs, collapse symbol runs, and drop emoji — while leaving normal punctuation, numbers, and units (°, %, °C) speakable. The sanitiser is what makes this class of bug impossible rather than unlikely; the prompt rule alone is not sufficient.

The platform does **not** need to strip Markdown from its fields — Vani owns all cleaning, since it applies to every lane.

### Issue 3 — Outcome callbacks rejected with 401 (secret header never implemented)

**Root cause.** `post_outcome_callback()` in `vani/machine_lane.py` (line ~705) posts the payload with **no headers at all**. The `X-Vani-Secret` header agreed on 5 Nov was never implemented — there is no callback-secret variable anywhere in the code or config. So on 8 Dec the header was **missing**, not mismatched. The two callbacks in the same second were one logical callback plus its single immediate retry (the function makes exactly two attempts, then gives up; it does not distinguish 401 from 503).

**Fix.**

1. In `post_outcome_callback()`, send the header `X-Vani-Secret` with the value of a new environment variable, `VANI_CALLBACK_SECRET` (add it to `.env.example` and to `vani/config.py` alongside the other settings).
2. Set `VANI_CALLBACK_SECRET` in the Railway environment for vani-service to the value the platform handed over on 19 Nov. **Do not put the value in code, in this document, or in any email** — environment only, both sides.
3. The callback URL for the test account must be the Development URL: `https://api-development-154e.up.railway.app/api/v1/vani/outcome-callback` — confirm it on the usa-test-01 registration when you run the next test.

**About the 8 Dec outcomes:** they are not lost. Every outcome is written to the alert ledger (`AlertLedger` in `vani/machine_lane.py`) before the callback is attempted, so once the header fix is live the 8 Dec outcomes can be replayed from the ledger — no data needs to be reconstructed.

**Recommended (optional) hardening:** replace the single immediate retry with a bounded retry-with-backoff queue for refused callbacks (e.g. retry on 401/503/network error over several hours, dedupe on `event_id` as today). This is a small change in the same function plus a pending-callback store in the ledger. Flagging it as a recommendation, not a requirement for the re-test.

### Issue 4 — The agent never called /ask (tool not built)

**Root cause.** The ask tool was approved in Phase 6 (D61, 5 Nov) but never built. The live agent's function list is defined in `_functions_for()` in `vani/engines/deepgram.py` and contains exactly four tools — `book_meeting`, `escalate_to_deepak`, `request_typed_email`, `check_typed_capture`. Anything else returns "unknown tool". No base URL, no payload builder, no prompt guidance exists. The platform's /ask being switched off on Development during the test call is therefore not the cause — no request could have been sent either way.

**Fix — build the tool:**

1. **New tool `ask_platform`**, registered in `_functions_for()` for machine-lane packets (outbound alert calls and inbound calls), with one parameter: the customer's question, in their words.
2. **Transport:** `POST {PLATFORM_API_BASE_URL}/api/v1/vani/ask` with the `X-Vani-Secret` header (same secret as Issue 3). Body: `account_id`, `conversation_id`, `caller_phone` (E.164), `question`, plus `machine_id` and `turn_id`; on an alert call also send `event_id` so the answer is about that alert. Make the base URL a config value (`PLATFORM_API_BASE_URL`) — Development and production point at different hosts.
3. **Timeout and fallback:** the platform answers at most 4 questions concurrently per server. Use a timeout of ~10 s; on timeout, 503, or any error, the agent falls back to answering from the packet/snapshot if it can, and otherwise says it will have the team follow up — it must never stall the call waiting on the tool.
4. **Prompt guidance:** instruct the agent to use `ask_platform` when the customer asks something the packet/snapshot does not cover (live readings, history, other machines on the account) instead of guessing — packet-only grounding stays in force for everything else.

## 4. Two open items from your letter, for completeness

- **Machines with no `health_score` (D63):** no change needed. Vani never reads `health_score` anywhere — the agent neither uses it nor mentions it, so a snapshot machine without a score is accepted exactly as before.
- **Outcome types:** all seven are live in code, including `held_for_inbound_review` and `suppressed_by_policy`, each with a human-readable summary. Note the payload carries the reason inside the `summary` text; there is no separate `reason` field today. If the platform wants a machine-readable `reason` field, that is a small payload addition — say the word and it goes in with the Issue 3 fix.

## 5. The next end-to-end run

We accept your proposed pass criteria: the agent names the alert and the machine; no symbols are read aloud; every outcome callback is accepted (200); at least one customer question is answered through /ask.

On logistics: once Issues 1–3 are fixed and the ask tool is connected on our side, and your API has redeployed with /ask on, the platform team can fire the next test alert — call Deepak's test number, +1 201-203-1340, unless he nominates a different one when the run is scheduled.

**Call records:** Vani keeps a full conversation log for every call (`.md` transcript + `.jsonl` including the alert packet and the exact prompt the agent was armed with — see `vani/transcript.py`), and we will share those for each test run so both sides can be checked together. Audio recording is not currently captured from Twilio; if the team wants recordings as well, that is a small addition — confirm and it will be enabled for test runs.

---

*Questions on any of the above: Deepak Panguluri. The one thing not in this package by design is secret values — those move only through environment configuration, never through documents or chat.*
