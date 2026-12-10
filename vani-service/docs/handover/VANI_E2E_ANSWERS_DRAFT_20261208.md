# Vani Integration — Answers to the End-to-End Test Questions

**From:** Deepak / Vani service owners · **To:** IoT Platform 2.0 team
**Re:** Your questions of 8 Dec 2026 on the first live alert call (8 Dec, 07:08 UTC, account usa-test-client / usa-test-01, machine dg-01, alert 94b39496…)
**Date:** 8 Dec 2026

Thank you for the precise write-up — the timestamps and the one-question-per-line format made this straightforward to work through. Short version up front: bugs 2 and 3 are Vani-side faults and we own them; bug 1 traces to a divergence between two of our own Nov 3 documents, which is also ours to fix; and on bug 4, the ask tool is not yet built on the Vani side — also ours. Detail per question below.

---

## Bug 1 — the agent said "no open alerts" on an alert call

**1. Does the alert-call prompt include the alert packet, or only the latest snapshot?**
The alert packet — only the alert packet. On `POST /platform/alert-call`, the handler builds the call's context exclusively from that request: the account registration, the `machine` object, the `trigger` object, and the `context` object (the machine packet). The session for an outbound alert call is then prompted from that packet alone (`build_alert_system_prompt` in `vani/prompts.py`, selected in `vani/session.py` when the packet carries a machine packet). The account snapshot plays no part in an outbound alert call at all: snapshots are attached only to **inbound** calls from a registered customer (the account-review fork). So the agent on the 07:08 call was not reading a stale snapshot — it never sees one on this lane.

**2. Which snapshot did the agent hold, and can Vani log alert_id + snapshot timestamp per call?**
Not applicable to outbound calls, for the reason above — no snapshot is loaded, so there is no snapshot version to report. What Vani does record for every armed call is stronger than a log line: the exact rendered system prompt and opener are persisted per call (`data/armed_scripts.jsonl`, keyed by call_id), the full packet is stored in the call transcript's start event, and the alert ledger records the trigger's `event_id`, account, machine, severity and timestamps at receipt. We will add one logging improvement on our side regardless: at trigger receipt, log the packet's context keys received and, where a snapshot exists for the account, its `generated_at` — so any future "what did the agent hold?" question is answerable from the ledger alone.

**3. Does Vani wait for, or join, the snapshot that contains the alert before dialling?**
No. There is no join and no wait in the code: the handler evaluates the route rules against the trigger and dials (or defers/holds/suppresses) immediately. Since the outbound agent doesn't use the snapshot, ordering between your snapshot push and the alert-call request does not affect what the agent says on an alert call. If we later want snapshot data inside alert calls, a join would have to be built deliberately; it does not exist today.

**4. Which should be the truth on an alert call — the alert packet or the snapshot's open-alerts list?**
We agree with your suggestion: **the alert packet**. It is the reason for the call, it is what the code already treats as the agent's whole world on this lane, and the grounding rule for the lane is packet-only speech. The snapshot remains the source for inbound account reviews, where its freshness is stated to the caller.

**5. Can you share the agent's prompt/context for this call?**
Yes. Per the armed-script record described in (2), we can produce the exact system prompt and packet the 07:08 call ran with, with any secrets removed (the packet contains none). We will pull the record for this call from the deployed service and send it with the transcript (see "Next run", item 3).

**What we believe actually went wrong — a field-name divergence in our own documents.** The agent's packet renderer reads the context field names from the Machine Lane Spec (§3): `health_card_summary`, `prediction` as an object `{statement, confidence}`, `signals` as a list of `{name, value, unit, threshold}`, `recommended_action`, `notes`. Our Integration Guide (§6.2, the "proven payload" example) documents a different set: `summary`, `machine_status`, `prediction` as a plain string, `key_signals` as a plain string, `health_card` as a plain string. The code reads **none** of the guide's names except `alert_title` (as a fallback title) and `recommended_action`; a string `prediction` is silently dropped because the renderer requires the object form. Your Bug 2 note lists the fields you send as "summary, recommended_action, rule name, health_card" — the guide's names. If the 8 Dec packet used those names, the agent's context block rendered as "(the packet carries no further detail)": it held the alert title and the recommended action, and nothing else — no health card, no prediction, no readings. An agent holding a nearly empty packet is exactly how a call drifts into a wrong statement like "no open alerts" (that phrase exists nowhere in the alert prompt or its data — there is no open-alerts list in the outbound packet at all). The armed-script record for the call will confirm which field names arrived; we are treating the divergence itself as confirmed, because the two documents are both ours and they disagree.

**Fix (Vani side, not yet deployed):** (a) the alert-call handler will accept both documented context shapes — the guide's field names will be normalised into the spec shape at receipt (`health_card` → `health_card_summary`, string `prediction` → `{statement}`, string `key_signals` carried as a packet note line) — so a packet built against either document renders fully; (b) the handler will log a warning whenever a received packet renders an empty context block, so an empty-packet call can never again look normal in our records; (c) we will correct the Integration Guide §6.2 example to the spec field names so there is one contract going forward. If your packet in fact used the spec names, tell us — the armed-script record will settle it either way, and the normaliser + guide correction are worth doing regardless.

> **Evidence/status:** ANSWERED FROM CODE (packet-only prompt, no snapshot, no join: `vani/app.py` `_dial_alert` / `platform_alert_call`, `vani/session.py` alert branch, `vani/prompts.py` `build_alert_system_prompt` / `_packet_context_lines`; field-name divergence: Machine Lane Spec §3 vs Integration Guide §6.2). NEEDS LIVE CHECK: which field names the 8 Dec packet actually carried — from the deployed service's armed-script record + transcript for the call.

---

## Bug 2 — "**" read aloud as "star star"

**1. Did the asterisks come from the agent's own LLM output?**
Almost certainly yes. Your check matches ours: none of Vani's deterministic text for this call (the rendered opener, the packet-composed voicemail) contains asterisks, and if your fields contain no Markdown, the remaining source is the model's own generated speech — Markdown bold in LLM output is a known habit of the think model. The call transcript stored on our side records the agent's final spoken lines verbatim, so we can confirm the exact line from the deployed service's transcript.

**2. Does Vani clean text before TTS?**
No — and that is a plain gap on our side. There is no sanitisation anywhere in the speech path: the model's text passes to the speech engine as generated. The only "never use markdown, asterisks, or list formatting" instruction in our entire prompt library sits in the SDR lane's demonstration block; the machine-lane prompts (alert and inbound review) carry no plain-spoken-text rule at all. Both halves were missing: no instruction, and no enforcement.

**Fix (Vani side, not yet deployed):** (a) a speech-text sanitiser at the engine boundary, applied to every lane — strip Markdown emphasis (`**`, `*`, `_`), heading and bullet markers, and other non-speakable symbols before any text reaches TTS; (b) add the plain-spoken-text rule to the machine-lane prompts so the model is instructed as well as cleaned. Because the sanitiser sits at the engine boundary, it will cover the SDR lane and future lanes identically.

**3. Should you also strip Markdown from your fields?**
No need. Vani will own all cleaning of speech text, as you suggest — it applies to every lane and shouldn't be duplicated per sender. Keep sending plain text as you do now; if a field ever does arrive with markup, the sanitiser will handle it.

> **Evidence/status:** ANSWERED FROM CODE (no sanitiser in `vani/session.py` / `vani/engines/*`; no plain-speech rule in `build_alert_system_prompt` / `build_customer_inbound_system_prompt`; the only such rule is `vani/prompts.py` line 388, SDR lane). NEEDS LIVE CHECK: the exact spoken line, from the deployed transcript.

---

## Bug 3 — outcome callbacks rejected with 401

**1. Is the callback secret set on vani-service, and is it sent as `X-Vani-Secret`?**
No on both counts, and this one is entirely ours. The outcome callback sender (`post_outcome_callback` in `vani/machine_lane.py`) posts the payload with **no headers at all** — there is no secret configured on the service, no `VANI_CALLBACK_SECRET` read anywhere in the code, and no header attached. Your logs therefore saw a **missing** header, not a mismatched value; there is nothing on our side that could have matched the value you handed over on 19 Nov. You will recall our Phase 0 answers (§3, 5 Nov) named this exact gap — "today Vani's outcome callback sends no header… we will add the secret — read from a `VANI_CALLBACK_SECRET` variable on vani-service — as the `X-Vani-Secret` header on every outcome callback before the live test." That accepted change was not implemented before the 8 Dec test. We own that.

**Fix (Vani side, not yet deployed):** read `VANI_CALLBACK_SECRET` from the service environment and send it as the `X-Vani-Secret` header on every outcome callback; the value will be set on the deployed service from the 19 Nov handover, out-of-band — we will confirm once it is set and the first callback lands 200, without ever putting the value in writing.

**2. Both callbacks arrived in the same second the call began — which outcomes were they? Was there a later callback that never reached you?**
One clarification from the code that explains the shape of what you saw: each logical callback is attempted **twice, back-to-back** — the initial POST plus exactly one immediate retry — so a single failing callback produces precisely two requests in the same second. Your two 07:08:59 requests are most plausibly one logical callback and its retry, not two different outcomes. Callbacks fire at exactly four moments in the code: (i) at trigger evaluation, for a terminal no-dial decision (held / suppressed); (ii) at placement, if the call cannot be placed (missing telephony config / carrier error); (iii) if a queued alert call is stopped before its session attaches; and (iv) at session end, when the attempt settles. Nothing fires merely because a call was placed. Which of these the 07:08:59 callback was — and whether a further session-end callback was attempted after the call — is recorded on the deployed service: every callback attempt writes an alert-ledger row (`state: "callback"`, with the outcome, the URL, and `callback_ok`). We will read the ledger rows for event 94b39496… and report exactly which outcomes were attempted and when. If a session-end callback was attempted, your API would have logged it as a further 401; if it wasn't attempted, that is a second defect we will name as such.

**3. Does Vani keep refused outcomes and retry them later? Will the 8 Dec outcomes come through once the header is fixed?**
No automatic retry beyond the one immediate retry described above: there is no callback queue, no backoff, and no scheduled resend, for 401s or any other refusal. The outcomes are **not lost**, though — every settled outcome is written to the alert ledger on our side (outcome, summary, attempt, duration), including the 8 Dec ones. They will not arrive on their own once the header is fixed; we can replay the stored outcomes for the 8 Dec event to your endpoint on request once the header is live, and we are happy to do that as part of the re-test. If you would like refused callbacks to be retried automatically with backoff as a standing behaviour, we can build that — it is a small change, but it is a behaviour change, so we would rather agree it explicitly than slip it in.

**4. Which callback URL is set for usa-test-01?**
The code resolves the URL per trigger: a `callback_url` passed on the alert-call request wins; otherwise the account registration's stored `callback_url` is used. The two attempts you logged arrived at your Development URL, so the effective URL for this trigger was that host. Which of the two sources supplied it — the request body or the registration on the deployed service — we will confirm from the deployed registration record rather than guess; our local code copy's data store does not carry the live usa-test-01 registration. (For reference, our Phase 0 answers recorded the registration's `callback_url` as blank at 5 Nov, to be set before the live test — so if it is set now, it was set on the deployed service since.)

**5. Do we treat 503 and 401 differently?**
No. Today any non-2xx response is handled identically: logged, retried once immediately, then given up. That is not the right behaviour and the fix will distinguish them: **401** (wrong/missing secret) is a configuration fault — retrying cannot help, so it should fail fast and be surfaced loudly on our side; **503** (your secret unset / transient) should be retried with backoff, since it can clear on its own. We will implement that distinction together with the header fix.

> **Evidence/status:** ANSWERED FROM CODE (`vani/machine_lane.py` `post_outcome_callback` — no headers, two attempts, no queue; `vani/app.py` `_fire_alert_callback` / `_settle_alert_outcome` — the four firing points and the ledger rows; no `VANI_CALLBACK_SECRET` anywhere in `vani/config.py` or the codebase; Phase 0 answers §3 recorded the accepted-but-unimplemented change). NEEDS LIVE CHECK: the deployed ledger rows for event 94b39496… (which outcome(s) the 07:08:59 attempts carried, and whether a session-end callback was attempted), and the deployed usa-test-01 registration (which source supplied the callback URL). DEEPAK DECISION: whether to build standing retry-with-backoff for refused callbacks, or keep manual replay.

---

## Bug 4 — the agent never called /ask

**1. Is the ask tool connected to the live agent yet — outbound, inbound, or both?**
No — on neither. Plainly: the Phase 6 ask tool has not been built on the Vani side. The live agent's complete function set today is four tools — `book_meeting`, `escalate_to_deepak`, `request_typed_email`, `check_typed_capture` — registered identically across engines (see `_functions_for` in `vani/engines/deepgram.py` and the Gemini engine's declarations). There is no ask function, no `/ask` client code, no ask base-URL configuration, and nothing in the prompts that references the tool; a model request for any other tool name is answered "unknown tool" by the session layer. So no request could have reached your `/ask` endpoint from this call regardless of its 503 state — the absence in your logs is fully explained on our side. The Phase 6 approval (D61, 5 Nov) stands; the build is ours and outstanding.

**2. Base URL and payload fields?**
Nothing is set, because the tool doesn't exist yet. For the build, we will follow the agreed contract: `POST /api/v1/vani/ask` on your API host, `X-Vani-Secret` authentication (the same secret as the callback once item Bug 3.1 lands), and — as recorded in our Phase 0 answers — Vani can pass the caller's number in E.164 and a `conversation_id` with each question, plus `account_id` and the question text. Sending `machine_id` and the alert's `event_id` on an alert call is the right design so the answer is about that alert, and we will include both in the build; `turn_id` we can generate per question. We will confirm the exact field set against your contract before the next run rather than improvise it.

**3. What makes the agent use the tool rather than answer from the snapshot/packet?**
Today, nothing — there is no tool to choose. The current prompts handle an unanswerable question by offering the human connection (alert prompt, beat 5: one honest "I don't have that here", then escalate). The ask tool belongs exactly in that slot: packet first (it is the grounded source for the call's own facts), ask the platform when the customer asks something beyond the packet, escalate to a human if the platform can't answer either. That ordering is what we will build. Whether the customer on the 8 Dec call asked anything that should have triggered it, we can only judge from the transcript — we will check the deployed transcript for this call and tell you what we find.

**4. Is there a timeout on the tool call?**
There is no tool call yet, so no timeout exists. Noted for the build: your endpoint answers at most 4 questions at once per server, and our other platform calls use a 10-second HTTP timeout; we will set the ask timeout deliberately (and say what it is) when the tool is built, and the agent will degrade to the human offer on a timeout rather than hold the customer in silence.

> **Evidence/status:** ANSWERED FROM CODE (tool absent: `_functions_for` in `vani/engines/deepgram.py`, `vani/engines/gemini.py` declarations, `vani/session.py` `tool_call` handler; no ask configuration in `vani/config.py` / `.env.example`; Phase 0 answers §6 recorded the D61 approval). NEEDS LIVE CHECK: whether anything on the 8 Dec call should have triggered an ask — from the deployed transcript. DEEPAK DECISION: scheduling of the Phase 6 build relative to the re-test.

---

## Still open from Phase 0 and the spec

**1. Machines with no `health_score`.**
Fully accepted — in fact, Vani never reads a numeric `health_score` at all. The field name appears nowhere in the service code. Snapshot machines are spoken from `health_card_summary` (or `state`), the prediction, and recent alerts; a machine that carries none of those renders as its name and site only, with nothing invented to fill the gap. So a snapshot machine with no score (D63) changes nothing on our side, and no snapshot is rejected for lacking one. What the agent says in the account review is the health-card text you send; if you want the score spoken when it exists, put it in the `health_card_summary` text (e.g. "Health score 71 of 100; …") and it will be spoken as part of the card.

**2. Does the agent use `recommended_action` and `health_card` yet?**
`recommended_action` — yes, in both places it matters: the alert prompt carries it as beat 4, "the packet's recommendation, in substance verbatim", and the deterministic voicemail text includes it as "The platform's recommendation: …". `health_card` — the code reads the field under the spec's name, `health_card_summary`, in both the alert packet and snapshot machines. Under the guide's name, `health_card`, it is **not** read today — the same divergence as Bug 1, and the same normalisation fix covers it: after the fix, either name will be honoured in both the packet and the snapshot.

**3. Prediction window and machine status are not sent — is that acceptable?**
Yes, acceptable for now. Both are optional in the code: a packet or snapshot machine with no prediction simply has no prediction line, and the agent will not invent a window. `machine_status` is not a field the code reads at all under either document's schema; if you want running/load status spoken, send it as an entry in `signals` (name + value + unit) or fold it into the `health_card_summary` text, and it will be spoken from there.

**4. Policy outcomes — confirm all seven types are still sent, with a reason.**
Confirmed in the code. The seven outcomes are: `completed_spoke_with_customer`, `voicemail_dropped`, `voicemail_not_delivered`, `no_answer`, `failed` (the five session outcomes), plus the two policy outcomes `held_for_inbound_review` and `suppressed_by_policy`, which fire at trigger evaluation for no-dial decisions (info severity / route rules, and opt-out / storm-cap / account-off respectively). One precision: the callback payload has no separate `reason` field — for policy outcomes the reason is carried inside the deterministic `summary` line. If you would prefer `reason` as its own field on the payload, that is a small contract addition we can make with the Bug 3 fix; say the word.

> **Evidence/status:** ANSWERED FROM CODE (`health_score`: zero occurrences in the codebase; `vani/prompts.py` `_packet_context_lines` / `_snapshot_machine_lines`; outcome enum: `vani/machine_lane.py` `map_session_outcome` + `evaluate_trigger`; payload shape: `vani/app.py` `_alert_callback_payload`). DEEPAK DECISION: whether to add a separate `reason` field to the callback payload.

---

## Next end-to-end run

**1. Who fires the next test alert, and which number is called?**
Our proposal: once the Vani-side fixes below are deployed and your API has redeployed with /ask live, you fire the test alert from the platform exactly as on 8 Dec (that is what makes it end-to-end), against the usa-test-01 test account and its registered number as on this run. If you'd rather we trigger it from our side against a number you nominate, we can — but platform-fired is the honest test of the path that failed.

**2. What counts as a pass?**
We accept your four criteria as the pass bar: the agent names the alert and the machine; no symbols are read aloud; every outcome callback is accepted (200); at least one customer question is answered through /ask. We would add one more, from Bug 1: the agent states the packet's recommended action — that is the proof the packet rendered fully, which is the thing that silently failed this time.

**3. Call recording / conversation log per run?**
The conversation log, yes — that exists today and we will send it for every test run: Vani keeps a full per-call transcript on the service (a human-readable `.md` and a machine-readable `.jsonl` event stream that includes the packet the call started with, every spoken line, tool calls, and the outcome), plus the armed-script record of the exact prompt. Audio recording is a different matter: Vani does not record call audio today (no recording is requested from the carrier when the call is placed). If you want audio as well as the log, that is a small build on our side (carrier recording on the alert lane) — tell us and we will add it for the test account; until then, the transcript is word-for-word what was said, which is what both sides need to check the four pass criteria.

**Vani-side fix list before the next run (ours, in order):**
1. `X-Vani-Secret` header on outcome callbacks, from `VANI_CALLBACK_SECRET` (Bug 3.1), with 401 fail-fast vs 503 retry-with-backoff (Bug 3.5).
2. Speech-text sanitiser at the engine boundary + plain-spoken-text rule in the machine-lane prompts (Bug 2).
3. Context field-name normalisation (both documented shapes) + empty-packet warning log + Integration Guide §6.2 correction (Bug 1).
4. Phase 6 ask tool, per the agreed contract (Bug 4) — sequencing to agree with you: the re-test's /ask pass criterion depends on it.

None of these is deployed yet; we will confirm each as it lands, and propose a slot for the next run once 1–3 are live.

> **Evidence/status:** ANSWERED FROM CODE (transcripts: `vani/transcript.py`; no carrier recording requested: `vani/telephony.py` `place_outbound_call`). DEEPAK DECISION: who fires the next test and on which number if not the platform/registered-number route; whether to add carrier audio recording for test runs.
