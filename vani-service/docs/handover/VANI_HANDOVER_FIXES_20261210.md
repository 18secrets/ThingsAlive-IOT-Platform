# Vani Service: Handover Fixes, Completed

**To:** Deepak Panguluri · **From:** IoT Platform 2.0 team · **Date:** 10 Dec 2026 · **Replies to:** `VANI_CODE_HANDOVER_20261209.md`

All four issues from the 8 Dec test call are fixed in the code, and an offline test proves each one. Two of your instructions could not be followed as written. Both are explained below; the first leaves one gap that needs your decision. We also found and fixed a fifth bug while running your own test suite.

Nothing has been deployed. The package goes back to you with the fixes in it.

---

## Issue 1: "no open alerts" (field names). Fixed

- **`_packet_context_lines()`** (`vani/prompts.py`) now reads both field sets:
    - the guide's: `summary`, `machine_status`, `health_card`, string `prediction`, `key_signals` as strings or objects;
    - the spec's: `health_card_summary`, `{statement, confidence}`, `signals[]` objects, `notes`;
    - `recommended_action`, unchanged.
- **Duplicates are spoken once.** Since its MR !326 (9 Dec), the platform sends both names with the same text: `summary` and `notes`, `health_card` and `health_card_summary`. Without this, the agent would have said each fact twice.
- **The alert is authoritative.** The alert prompt now has a rule called **THE ALERT IS REAL AND OPEN**: the agent never says there are no open alerts or that nothing is wrong. When the packet's detail is thin, it speaks what it does hold and offers the human connection.
- **Empty packets are logged.** `/platform/alert-call` logs a warning, with the field names it received, whenever a packet renders as "no further detail". This is the warning your answers draft promised.
- **Inbound snapshots had the same bug.** `_snapshot_machine_lines()` read only `health_card_summary or state`. When a machine had both, the open-alerts text in `state` was dropped. It now speaks both. It also accepts the guide's `status` and `health_card`, and a string `prediction`.

## Issue 2: "star star". Fixed where Vani holds the text; one gap needs your decision

- **Prompt rule.** A **PLAIN SPOKEN WORDS** rule is now in the alert prompt and in the customer inbound prompt.
- **Sanitiser.** `clean_for_speech()` (`vani/speech.py`) strips:
    - Markdown emphasis, headings, bullets and numbered lists;
    - backticks, links, emoji and symbol runs.

    It keeps numbers, units (°, %, °C) and punctuation. `#3` becomes "number 3", and `3 * 2` becomes "3 times 2". Cleaning text twice changes nothing.

- **Where the sanitiser runs:**
    - the Deepgram greeting;
    - `say_exactly` in all three engines;
    - the alert voicemail `<Say>` text;
    - every `/ask` answer, before the model sees it.

**The gap (your instruction can't be followed as written).** The handover says to clean each utterance "immediately before it is handed to the speak layer in `vani/engines/deepgram.py`". That point does not exist. On the Deepgram Voice Agent, the think model's replies go from the LLM to Deepgram's TTS inside Deepgram. Vani only sees them afterwards, as `ConversationText`. So on the live leg, the prompt rule is the only control over the model's own words.

To make it a real guarantee, Vani would host a think endpoint: Deepgram's `think.endpoint` setting, which deepgram-sdk 7.16 supports. That endpoint would be an OpenAI-compatible proxy that cleans the streamed text before Deepgram speaks it. It is a real piece of work (it adds a hop on every turn, and Deepgram must be able to reach it), so it should be decided, not slipped in. **Your call.** For the re-test, the prompt rule is expected to be enough: the 8 Dec Markdown came from a prompt that had no such rule.

## Issue 3: callbacks rejected with 401. Fixed

- **The header is sent.** `post_outcome_callback()` sends `X-Vani-Secret` from the new `VANI_CALLBACK_SECRET` setting. It is added to `vani/config.py`, `.env.example` and the variable list in `RAILWAY_DEPLOY.md`.
- **401/403 is not retried.** The same secret would get the same answer, so a 401 or 403 is logged as an error naming the secret. A 503 or a network error keeps its one immediate retry. If the secret is unset, an error is logged on every callback.
- **Ledger rows carry `call_id` and `attempt`.** Two attempts with the same outcome can now be told apart.
- **Replaying the 8 Dec outcomes.** `scripts/replay_outcome_callbacks.py --event <event_id>` rebuilds each refused outcome from the alert ledger as the exact §3.4 payload. It is a dry run by default; `--send` posts. Run it in the vani-service container once `VANI_CALLBACK_SECRET` is set. The platform dedupes, so replaying an outcome it already holds is harmless.
- **Not built: the retry-with-backoff queue.** It was optional, and you asked to agree that behaviour change before making it.

## Issue 4: /ask never called. Built

**The tool.** `ask_platform(question)` lives in the new `vani/platform_ask.py`.

- It is offered only on machine-lane calls (outbound alert calls and recognised-customer inbound calls), and only when `PLATFORM_API_BASE_URL` and the secret are both set.
- **It is registered in all three engines, not only Deepgram.** `ENGINE_ORDER` puts Gemini first, so a Deepgram-only tool would vanish if the router picked Gemini or failed over to OpenAI. This is a deliberate departure from the handover text.
- An SDR call can never reach `/ask`, even if the model tries to call the tool.

**The request.** `POST {PLATFORM_API_BASE_URL}/api/v1/vani/ask` with `X-Vani-Secret`. The body follows the platform's live contract:

| Field | What Vani sends |
|---|---|
| `account_id` | the account the call is for |
| `conversation_id` | the call id |
| `caller_phone` | the number, in E.164 |
| `question` | capped at 500 characters |
| `machine_id` | the alert's machine; after an answer, the machine it was about, so "and its fuel?" stays on it |
| `event_id` | sent only when it is a platform UUID; otherwise the platform rejects the whole question |
| `turn_id` | unique per question, so the platform can replay an answer if the request is retried |

The alert packet now carries `event_id`, so a question asked on an alert call is about that alert.

**Timeout and fallback.** One attempt, bounded at 10 s from start to finish. A timeout, a 503 (busy, or `/ask` switched off), or any other error returns a note telling the agent to answer from the packet or promise a follow-up, and never to guess. A refusal from the platform (for example "not your machine") comes back as the words to say.

**Prompt guidance.** The agent uses the tool for what the packet or snapshot doesn't cover, after saying a short line like "Let me check that on the platform". Answers from the platform count as facts on the call and are subject to the same grounding rules.

## A fifth bug: the service froze on any rules save

`RulesStore.save()` held a non-reentrant `threading.Lock` while calling `load()`, which takes the same lock, so every valid save deadlocked. `PUT /admin/machine-rules` is `async`, so the deadlock froze the event loop: the whole service, live calls included, would hang the first time anyone saved the route rules from the Admin tab. Your own `scripts/test_fixes.py` hangs at exactly that check on the code as delivered. The fix is one word, `Lock` to `RLock`.

---

## Tests

| Suite | As delivered | With fixes |
|---|---|---|
| `scripts/test_handover_fixes.py` (new) | n/a | 79 passed, 0 failed |
| `scripts/smoke_test.py` | 16 passed | 16 passed |
| `scripts/test_outbound.py` | 219 passed | 219 passed |
| `scripts/test_fixes.py` | hangs after 340 passed (the rules-save deadlock); with only the `RLock` fix: 373 passed, 5 failed | 373 passed, 5 failed: the same checks as the original |
| `scripts/test_deepgram_settings.py` | needs a real `DEEPGRAM_API_KEY`, not run | not run |

No existing test was changed.

**The 5 `test_fixes.py` failures were already in the code as delivered, and the fixes leave them as they were.** They are section T's dial checks: "critical trigger → 202 queued", "the dial went to the primary number", "duplicate event_id", "info trigger held", and "a due deferred trigger dials". Each one gets `status: dry_run` back instead of a dial.

The cause is in the test script, not the service. Section D sets `VANI_DRY_RUN=1` in the process environment, and `vani/app.py` reads `DRY_RUN` once, at import. Section T then expects real (faked) dials in the same process. The deadlock hid this until now, because the suite never reached those checks. It needs a fix in the test script, which is yours to make; we didn't edit your tests.

## To deploy (Vani side; we have not touched Railway)

1. Set `VANI_CALLBACK_SECRET` (the 19 Nov value) and `PLATFORM_API_BASE_URL` on vani-service.
2. Deploy, then check `/health` for `callback_secret_set: true` and `platform_ask_configured: true`.
3. Replay the 8 Dec outcomes: run `replay_outcome_callbacks.py --event <8 Dec event_id>` once without `--send`, then again with `--send`.
4. Confirm the usa-test-01 callback URL is `https://api-development-154e.up.railway.app/api/v1/vani/outcome-callback`.
5. Fire the next test alert. The pass criteria are the ones agreed in your §5.
