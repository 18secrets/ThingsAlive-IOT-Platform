"""Deepgram Voice Agent adapter — router leg #2 (credit bank leg).

One API runs STT + LLM(think) + TTS; audio is μ-law 8 kHz both ways,
so Twilio frames pass through as raw bytes. Implemented against
deepgram-sdk 7.16.0 (AsyncDeepgramClient.agent.v1.connect).

First exercised against the live API Oct 29, 2026: the plain SDK
connect died with [SSL: WRONG_VERSION_NUMBER] because the SDK's
generated client uses websockets' legacy client (no proxy support)
and this sandbox sinkholes direct egress (see vani/proxy_transport).
The adapter therefore always passes
transport_factory=proxied_async_transport_factory: it routes the
agent websocket through the env proxy where one is configured and
connects directly elsewhere. Verified live the same day: Welcome +
SettingsApplied received from the real API.

Note: vani.config sanitizes no_proxy at import; without that, this
SDK's httpx client construction raises InvalidURL on bracketed IPv6
no_proxy entries (observed in this environment, Oct 28 2026).
"""
from __future__ import annotations

import asyncio
import json
import logging
import re

from ..context import ContextPacket
from ..platform_ask import ASK_PLATFORM_TOOL, ask_available
from ..speech import clean_for_speech
from .base import (
    BOOK_MEETING_TOOL,
    CHECK_TYPED_CAPTURE_TOOL,
    ESCALATE_TOOL,
    REQUEST_TYPED_EMAIL_TOOL,
    ConversationEngine,
    EngineError,
    bytes_to_mulaw_b64,
    mulaw_b64_to_bytes,
)

log = logging.getLogger("vani.engine.deepgram")

# Script-override (white-label) calls: the think model must never see
# a company name anywhere in the settings payload, so the book_meeting
# description falls back to this company-free wording. The escalation
# description is already company-free. Standard calls keep the
# original descriptions, byte-identical.
_SCRIPT_BOOK_MEETING_DESCRIPTION = (
    "Book the 20-minute meeting between the prospect and Deepak "
    "Panguluri. Call this when the prospect picks one of the two "
    "offered times — only after spelling their name and email back "
    "letter-by-letter and getting an explicit yes (pass "
    "name_confirmed and email_confirmed as true)."
)

_SCRIPT_REQUEST_TYPED_EMAIL_DESCRIPTION = (
    "Text the caller from this number so they can reply with their "
    "email address typed instead of spelling it aloud. Call this when "
    "the caller accepts the typed option or voice spelling is failing."
)

_SCRIPT_CHECK_TYPED_CAPTURE_DESCRIPTION = (
    "Check whether the caller has replied to the text with their "
    "typed email address. A typed address replaces anything heard by "
    "voice — use it for the invite."
)


def _functions_for(packet, settings=None) -> list[dict]:
    book_description = BOOK_MEETING_TOOL["description"]
    request_description = REQUEST_TYPED_EMAIL_TOOL["description"]
    check_description = CHECK_TYPED_CAPTURE_TOOL["description"]
    if getattr(packet, "script", None):
        book_description = _SCRIPT_BOOK_MEETING_DESCRIPTION
        request_description = _SCRIPT_REQUEST_TYPED_EMAIL_DESCRIPTION
        check_description = _SCRIPT_CHECK_TYPED_CAPTURE_DESCRIPTION
    functions = [
        {
            "name": BOOK_MEETING_TOOL["name"],
            "description": book_description,
            "parameters": BOOK_MEETING_TOOL["parameters"],
        },
        {
            "name": ESCALATE_TOOL["name"],
            "description": ESCALATE_TOOL["description"],
            "parameters": ESCALATE_TOOL["parameters"],
        },
        {
            "name": REQUEST_TYPED_EMAIL_TOOL["name"],
            "description": request_description,
            "parameters": REQUEST_TYPED_EMAIL_TOOL["parameters"],
        },
        {
            "name": CHECK_TYPED_CAPTURE_TOOL["name"],
            "description": check_description,
            "parameters": CHECK_TYPED_CAPTURE_TOOL["parameters"],
        },
    ]
    # Machine-lane calls only, and only when the platform is reachable
    # (handover Issue 4): the 8 Dec call had no way to reach /ask.
    if settings is not None and ask_available(packet, settings):
        functions.append(
            {
                "name": ASK_PLATFORM_TOOL["name"],
                "description": ASK_PLATFORM_TOOL["description"],
                "parameters": ASK_PLATFORM_TOOL["parameters"],
            }
        )
    return functions


# --- ASR tuning (section D3/D4; latency retune Nov 2) ------------------------
# eot_timeout_ms: with the v2 listen provider, this is the silence the
# recogniser tolerates before finalising a turn — the hard backstop,
# hit only when Flux's confidence-based end-of-turn never fires.
# History: 2000 -> 4000 (mock-test fix, Oct 30) bought patience — the
# receiver-seat simulation showed Vani filling every silence, and a
# thinking pause must never be talked over. But the Nov 2 live trials
# priced the other side: measured prospect-final -> Vani-response gaps
# on the 4000 ms configuration ran 4-7 s on substantive turns (vs
# 0-2 s across the Oct 29 calls), and Deepak reported the lag live
# ("there are some lag... when i interrupt is little delayed").
# The retune keeps the patience and removes the dead air:
# - EAGER_EOT_THRESHOLD (SDK DeepgramListenProviderV2 field, range
#   0.3-0.9: "End-of-turn confidence required to fire an eager
#   end-of-turn event. When set, enables EagerEndOfTurn and
#   TurnResumed events."). At 0.6, once Flux is moderately confident
#   the turn has ended, the think layer starts generating
#   immediately; if the prospect resumes mid-thought, TurnResumed
#   discards that generation and she keeps listening — an eager start
#   is never spoken early. Generation time hides behind the final
#   end-of-turn instead of adding to it.
# - eot_timeout_ms 4000 -> 3000 caps the worst case (a turn ending
#   the confidence model never calls) while still waiting out a full
#   thinking pause.
# - eot_threshold (the FINAL end-of-turn confidence) stays at
#   Deepgram's default 0.7, unset here on purpose: lowering it would
#   cut prospects off mid-thought — the original defect the patience
#   work fixed. The PATIENCE prompt rule is untouched.
EOT_TIMEOUT_MS = 3000
EAGER_EOT_THRESHOLD = 0.6

_KEYTERM_STOP = {
    "the", "and", "for", "with", "your", "our", "this", "that", "from",
    "about", "into", "over", "per", "a", "an", "of", "to", "in", "on",
}


def agent_language_for(packet) -> str:
    """Per-call ASR locale (D3b): explicit packet flag wins, then the
    contacts record's language hint, then en-US. Since the Flux
    migration (Oct 30) this value rides in the listen provider's
    `language_hints` — the deprecated top-level `agent.language`
    field must never be emitted (Deepgram rejects it with
    INVALID_SETTINGS on the V2/Flux listen API)."""
    lang = (getattr(packet, "language", "") or "").strip()
    if not lang and getattr(packet, "contact", None):
        lang = (packet.contact.get("language") or "").strip()
    return lang or "en-US"


# Flux listen models (Deepgram V2 API). The model name must be a
# 3-part hyphenated Flux name — the pre-Flux "nova-3" is rejected
# live: 'Model must have exactly 3 parts separated by hyphens, such
# as "flux-general-en". Got: nova-3' (INVALID_SETTINGS, live calls
# Oct 30 2026 — the first Flux fix removed agent.language but kept
# nova-3, and every real call died on this instead). Per the SDK's
# own ListenV2Configure docs, `language_hints` is "Only valid when
# the model is flux-general-multi" — so English calls use the
# English Flux model with NO hints, and any other locale (en-IN)
# uses the multilingual Flux model carrying the locale as hints.
FLUX_MODEL_EN = "flux-general-en"
FLUX_MODEL_MULTI = "flux-general-multi"


def listen_settings_for(settings, packet) -> tuple[str, list[str] | None]:
    """(model, language_hints) for this call's locale. The settings'
    configured model is the English default; a non-US locale swaps
    an English Flux model for the multilingual one so the hints are
    valid. An operator-configured non-English model is respected."""
    locale = agent_language_for(packet)
    model = settings.deepgram_listen_model or FLUX_MODEL_EN
    if locale.lower() in ("en-us", "en"):
        return model, None
    if model == FLUX_MODEL_EN:
        model = FLUX_MODEL_MULTI
    return model, [locale]


def keyterms_for(packet) -> list[str]:
    """Per-call recogniser vocabulary (D3c): the names and terms ASR
    must not fumble on THIS call — prospect name, company, Deepak,
    and (non-script calls only) Things Alive, plus capitalised terms
    from the research note. Placeholders never become keyterms."""
    terms: list[str] = []

    def add(term: str) -> None:
        t = " ".join((term or "").split()).strip(" .,;")
        if t and t.lower() not in _KEYTERM_STOP and t not in terms:
            terms.append(t)

    scripted = bool(getattr(packet, "script", None))
    name = packet.contact_name or ""
    company = packet.company or ""
    if packet.contact:
        name = packet.contact.get("name") or name
        company = packet.contact.get("company") or company
    if name.lower() not in ("inbound caller", "caller", "unknown"):
        add(name)
        add(name.split()[0] if name.split() else "")
    if company.lower() not in ("unknown", "unknown company", ""):
        add(company)
    add("Deepak Panguluri")
    if not scripted:
        add("Things Alive")
    note = f"{packet.research_note} {packet.hook_detail}"
    for m in re.findall(r"\b[A-Z][a-z]+(?:\s[A-Z][a-z]+){0,2}\b", note):
        add(m)
    return terms[:20]


def build_settings_dict(settings, packet, system_prompt, greeting) -> dict:
    """The exact Voice Agent settings payload (pre-validation), kept
    pure so tests can assert the ASR tuning without a network call."""
    model, language_hints = listen_settings_for(settings, packet)
    provider = {
        "type": "deepgram",
        "model": model,  # Flux listen model for the call's locale (D3a)
        "eot_timeout_ms": EOT_TIMEOUT_MS,
        # Eager end-of-turn (Nov 2 latency retune): generation starts
        # at this confidence that the turn ended; a resumed turn
        # discards it (TurnResumed), so patience is preserved while
        # think latency stops stacking on top of endpointing.
        "eager_eot_threshold": EAGER_EOT_THRESHOLD,
        # Flux (V2 listen API) takes a non-English locale as provider
        # language_hints on flux-general-multi ONLY. The old top-level
        # agent.language field is deprecated and Deepgram hard-rejects
        # settings carrying it (INVALID_SETTINGS, live call
        # 3a24b8dc31c4, Oct 30 2026) — it must not appear anywhere in
        # this payload. English calls carry no hints: they are
        # invalid on flux-general-en.
    }
    if language_hints:
        provider["language_hints"] = language_hints
    keyterms = keyterms_for(packet)
    if keyterms:
        provider["keyterms"] = keyterms
    return {
        "type": "Settings",
        "audio": {
            "input": {"encoding": "mulaw", "sample_rate": 8000},
            "output": {
                "encoding": "mulaw",
                "sample_rate": 8000,
                "container": "none",
            },
        },
        "agent": {
            # The greeting is the one line of the conversation Vani
            # hands to Deepgram's TTS as text, so it is cleaned here;
            # the think model's own replies never pass through Vani.
            "greeting": clean_for_speech(greeting),
            "listen": {"provider": provider},
            "think": {
                "provider": {
                    "type": "open_ai",
                    "model": settings.deepgram_think_model,
                },
                "prompt": system_prompt,
                "functions": _functions_for(packet, settings),
            },
            "speak": {
                "provider": {
                    "type": "deepgram",
                    "model": settings.deepgram_speak_model,
                }
            },
        },
    }


# --- Connect retry (Nov 2, 2026) ---------------------------------------------
# The Nov 2 Kurt Shea call died before Vani spoke a word: the
# websocket handshake itself was rejected — 'invalid Connection
# header: close' (websockets InvalidUpgrade). A hop on the proxied
# path (the sandbox egress proxy or Deepgram's edge) occasionally
# answers the upgrade with a 101 whose Connection header is 'close'
# instead of 'Upgrade'; websockets' validator is right to reject it.
# It is intermittent per-connection — the settings harness and a live
# trial call connected cleanly minutes later, on the identical code
# path — and NOT first-connect-after-boot (Oct 30 boots handshook
# fine on their first calls; the post-restart boot on Nov 2 did too).
# The production flaw was having NO retry: one bad handshake benched
# the only keyed engine for the whole session and the caller got the
# fallback line. So: one immediate retry with a FRESH client +
# transport (a poisoned transport is never reused). An absorbed
# failure never reaches the session layer — no bench, no fallback,
# invisible to the caller. Only when the retry also fails does
# connect() raise, and only then does the session bench + fall back,
# exactly as before.
CONNECT_MAX_ATTEMPTS = 2
CONNECT_RETRY_DELAY_S = 0.75


class DeepgramEngine(ConversationEngine):
    name = "deepgram"

    def __init__(self, settings, callbacks):
        super().__init__(settings, callbacks)
        self._sock = None
        self._cm = None
        self._recv_task: asyncio.Task | None = None
        self._closed = False
        # Observability: how many connect attempts the last connect()
        # needed (1 = clean, 2 = a failure was absorbed by the retry).
        self.connect_attempts = 0
        # --- Voicemail frame attribution (Nov 2 — frame tagging) ---
        # On this shared socket, conversational audio and a
        # say_exactly injection's audio arrive as one undifferentiated
        # frame stream. While voicemail-armed (connect(mode=
        # "voicemail") or the session's mute()), an injection is
        # outstanding: the adapter segments the agent stream into
        # utterances (AgentStartedSpeaking / AgentAudioDone spans),
        # pairs CLOSED utterances FIFO with their ConversationText
        # events (the wire is strictly sequential — utterances and
        # their texts arrive in the same order), and routes the
        # frames of the utterance whose text IS the injected message
        # through cb.audio_out_injected. Every other utterance goes
        # through cb.audio_out. Attribution is fail-closed: an
        # utterance is tagged only on a text match against the
        # outstanding injection — never on timing.
        self._vm_armed = False
        self._inject_pending: list[str] = []  # injected texts awaiting attribution
        self._inject_covered = ""  # classified chunks of the head injection
        self._cap_open: dict | None = None  # utterance in progress: {frames, pre}
        self._cap_queue: list[list[str]] = []  # closed utterances awaiting a text
        self._cap_texts: list[str] = []  # assistant texts awaiting an utterance
        self._cap_boundary_seen = False  # a speaking boundary since capture began

    async def connect(self, packet, system_prompt, greeting, mode="live"):
        if mode == "voicemail":
            self._vm_armed = True
        if not self.settings.deepgram_api_key:
            raise EngineError("DEEPGRAM_API_KEY is not set")
        from deepgram import AsyncDeepgramClient
        from deepgram.agent.v1.types.agent_v1settings import AgentV1Settings

        from ..proxy_transport import proxied_async_transport_factory

        settings_msg = AgentV1Settings.model_validate(
            build_settings_dict(self.settings, packet, system_prompt, greeting)
        )
        last_exc: Exception | None = None
        for attempt in range(1, CONNECT_MAX_ATTEMPTS + 1):
            self.connect_attempts = attempt
            client = AsyncDeepgramClient(
                api_key=self.settings.deepgram_api_key,
                transport_factory=proxied_async_transport_factory,
            )
            cm = client.agent.v1.connect()
            try:
                sock = await self._enter(cm)
                await sock.send_settings(settings_msg)
            except Exception as exc:
                last_exc = exc
                try:
                    if hasattr(cm, "__aexit__"):
                        await cm.__aexit__(None, None, None)
                except Exception:
                    pass
                if attempt < CONNECT_MAX_ATTEMPTS:
                    log.warning(
                        "Deepgram connect attempt %d failed (%s) — "
                        "retrying once with a fresh transport",
                        attempt, exc,
                    )
                    await asyncio.sleep(CONNECT_RETRY_DELAY_S)
                continue
            self._cm = cm
            self._sock = sock
            self._recv_task = asyncio.create_task(self._receive_loop())
            return
        raise EngineError(
            f"Deepgram Voice Agent connect failed: {last_exc}"
        ) from last_exc

    @staticmethod
    async def _enter(cm):
        """Fern websocket connects are async context managers in some
        SDK builds and async iterators in others; support both."""
        if hasattr(cm, "__aenter__"):
            return await cm.__aenter__()
        return await anext(aiter(cm))

    async def _receive_loop(self) -> None:
        try:
            while not self._closed:
                msg = await self._sock.recv()
                if isinstance(msg, (bytes, bytearray)):
                    await self._agent_audio(bytes_to_mulaw_b64(bytes(msg)))
                    continue
                mtype = type(msg).__name__
                if mtype in (
                    "AgentV1AgentStartedSpeaking",
                    "AgentV1AgentAudioDone",
                ):
                    # Utterance boundaries for injection attribution.
                    await self._on_speaking_boundary()
                elif mtype == "AgentV1InjectionRefused":
                    # The platform would not speak the injected
                    # message: drop it from attribution (the session's
                    # confirm wait settles the outcome honestly as
                    # unconfirmed) and release anything buffered.
                    log.warning("Deepgram refused an injected message: %s", msg)
                    if self._inject_pending:
                        self._inject_pending.pop(0)
                        self._inject_covered = ""
                        if not self._inject_pending:
                            await self._flush_capture_leftovers()
                elif mtype == "AgentV1ConversationText":
                    role = "vani" if getattr(msg, "role", "") == "assistant" else "prospect"
                    content = getattr(msg, "content", "") or ""
                    # D4 confidence hook: AgentV1ConversationText in
                    # SDK 7.16 exposes content/role/languages only —
                    # NO per-line confidence. The probe stays so that
                    # if Deepgram ever adds it, low-confidence caller
                    # lines land in the service log against the call.
                    conf = getattr(msg, "confidence", None)
                    if conf is not None and role == "prospect" and conf < 0.7:
                        log.warning(
                            "low-confidence ASR line (%.2f): %s", conf, content[:120]
                        )
                    if content:
                        if role == "vani":
                            # Attribute BEFORE the session sees the
                            # line, so its frame counters describe
                            # this utterance when it judges the line.
                            await self._attribute_text(content)
                        await self.cb.transcript(role, content, True)
                elif mtype == "AgentV1FunctionCallRequest":
                    for fn in getattr(msg, "functions", []) or []:
                        args_raw = getattr(fn, "arguments", {}) or {}
                        args = (
                            json.loads(args_raw)
                            if isinstance(args_raw, str)
                            else dict(args_raw)
                        )
                        result = await self.cb.tool_call(
                            getattr(fn, "name", "book_meeting"),
                            args,
                            getattr(fn, "id", "") or "deepgram-fc",
                        )
                        await self._send_function_result(fn, result)
                elif mtype == "AgentV1UserStartedSpeaking":
                    # Barge-in (Nov 2): the caller started speaking.
                    # Deepgram stops generating on its side, but agent
                    # audio already streamed onward to Twilio keeps
                    # playing out of Twilio's buffer — the session's
                    # hook flushes that buffer so she actually yields
                    # instead of talking over the caller.
                    hook = getattr(self.cb, "user_started_speaking", None)
                    if hook is not None:
                        try:
                            await hook()
                        except Exception as exc:
                            log.warning("barge-in hook failed: %s", exc)
                elif mtype == "AgentV1LatencyReport":
                    # Server-measured per-turn latency (user utterance
                    # end -> first audio byte, and its components).
                    # Logged so trial-call latency is provable from
                    # the service log rather than anecdote.
                    log.info(
                        "Deepgram latency: total=%ss stt=%ss ttt_text=%ss tts=%ss",
                        getattr(msg, "total_latency", None),
                        getattr(msg, "stt_latency", None),
                        getattr(msg, "ttt_text_latency", None),
                        getattr(msg, "tts_latency", None),
                    )
                elif mtype == "AgentV1Error":
                    await self.cb.error(EngineError(f"Deepgram agent error: {msg}"))
                # Welcome / SettingsApplied / speaking-state events: no-op.
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._closed:
                await self.cb.error(EngineError(f"Deepgram receive loop: {exc}"))

    async def _send_function_result(self, fn, result: dict) -> None:
        from deepgram.agent.v1.types.agent_v1send_function_call_response import (
            AgentV1SendFunctionCallResponse,
        )

        await self._sock.send_function_call_response(
            AgentV1SendFunctionCallResponse(
                id=getattr(fn, "id", "") or "deepgram-fc",
                name=getattr(fn, "name", "book_meeting"),
                content=json.dumps(result),
            )
        )

    async def send_audio(self, frame_b64: str) -> None:
        if self._sock is not None:
            await self._sock.send_media(mulaw_b64_to_bytes(frame_b64))

    async def mute(self) -> None:
        """Voicemail hard-stop: replace the think prompt with the
        mute prompt mid-call, so the model stops generating
        conversational lines the moment an AMD machine verdict
        lands. (The pre-connect voicemail path connects with this
        prompt from the start; this is the same muzzle applied to a
        live conversation.) The session's audio gate + drain remain
        the enforcement — this removes the source."""
        # Voicemail-armed from here: any say_exactly injection gets
        # frame attribution (see __init__).
        self._vm_armed = True
        if self._sock is not None:
            from deepgram.agent.v1.types.agent_v1update_prompt import (
                AgentV1UpdatePrompt,
            )

            from ..prompts import VM_MUTE_PROMPT

            await self._sock.send_update_prompt(
                AgentV1UpdatePrompt(prompt=VM_MUTE_PROMPT)
            )

    async def say_exactly(self, text: str) -> None:
        # Cleaned before registration, so voicemail attribution
        # matches the words Deepgram actually speaks back.
        text = clean_for_speech(text)
        if self._sock is not None:
            # The SDK socket client sends a Pydantic model — its
            # _send_model calls message.dict(). Passing the raw str
            # here crashed EVERY voicemail delivery with
            # "'str' object has no attribute 'dict'" (Rich Remmes,
            # Nov 2, call 37a5637ef86a): the armed text was never
            # spoken. Construct the typed message object, the same
            # proven shape _send_function_result uses.
            from deepgram.agent.v1.types.agent_v1inject_agent_message import (
                AgentV1InjectAgentMessage,
            )

            # Frame attribution (voicemail-armed only): register the
            # text BEFORE the send so the receive loop starts
            # capturing with the inject; unregister if the send
            # itself fails.
            if self._vm_armed:
                if not self._inject_pending:
                    self._cap_boundary_seen = False
                self._inject_pending.append(text)
            try:
                await self._sock.send_inject_agent_message(
                    AgentV1InjectAgentMessage(message=text)
                )
            except Exception:
                if self._vm_armed and text in self._inject_pending:
                    self._inject_pending.remove(text)
                raise

    # -- voicemail frame attribution --------------------------------
    # While an injection is outstanding on a voicemail-armed
    # connection, agent audio is segmented into utterances and held
    # until each CLOSED utterance is paired FIFO with its
    # ConversationText; only the utterance(s) whose text is the
    # injected message are released through the tagged channel.
    # Everything else exits through the plain channel (where the
    # session's VM writer drops it). If attribution never completes
    # (a text never arrives), the frames stay buffered and the drop
    # fails closed — the session's confirm wait settles the outcome
    # as unconfirmed and the call ends; nothing is ever mis-tagged
    # on a guess.

    def _capture_active(self) -> bool:
        return self._vm_armed and bool(self._inject_pending)

    async def _agent_audio(self, frame_b64: str) -> None:
        if self._capture_active():
            if self._cap_open is None:
                # A buffer opened before the first speaking
                # boundary of this capture belongs to the utterance
                # in progress when the injection was armed (its
                # head already went out untagged) — the "pre"
                # buffer, flushed untagged when it closes; the
                # injection is a later utterance by construction of
                # the queue. Buffers opened after a boundary are
                # fresh utterances and pair with their texts.
                self._cap_open = {
                    "frames": [],
                    "pre": not self._cap_boundary_seen,
                }
            self._cap_open["frames"].append(frame_b64)
            return
        await self.cb.audio_out(frame_b64)

    async def _close_utterance(self) -> None:
        """Close the utterance in progress (a speaking boundary).
        A "pre" buffer's own ConversationText already passed before
        capture began, so it flushes untagged without consuming a
        text. Later utterances queue for FIFO text pairing. Empty
        buffers are discarded — a boundary pair with no audio
        between them is not an utterance and must not consume a
        text."""
        buf, self._cap_open = self._cap_open, None
        if buf is None or not buf["frames"]:
            return
        if buf["pre"]:
            for f in buf["frames"]:
                await self.cb.audio_out(f)
            return
        self._cap_queue.append(buf["frames"])

    async def _on_speaking_boundary(self) -> None:
        if not self._capture_active():
            return
        await self._close_utterance()
        self._cap_boundary_seen = True
        await self._drain_attribution()

    async def _attribute_text(self, content: str) -> None:
        if not self._capture_active():
            return
        self._cap_texts.append(content)
        await self._drain_attribution()

    def _inject_match(self, text: str) -> tuple[bool, bool]:
        """(is_chunk, completes) of an assistant text against the
        outstanding injection — the session's containment tolerance:
        exact, contained (a chunk of the injection), or containing
        (the whole injection in one line). Chunk coverage is tracked
        across consecutive chunks of the same injection."""
        if not self._inject_pending:
            return False, False
        t = " ".join(text.split())
        p = " ".join(self._inject_pending[0].split())
        if not t:
            return False, False
        if t == p or p in t:
            return True, True
        covered = " ".join(self._inject_covered.split())
        joined = (covered + " " + t).strip() if covered else t
        if joined == p:
            return True, True
        if t in p or joined in p:
            return True, False
        return False, False

    async def _drain_attribution(self) -> None:
        """Pair closed utterances with assistant texts, FIFO, and
        flush each utterance's frames through the channel its text
        earns."""
        while self._cap_queue and self._cap_texts and self._inject_pending:
            frames = self._cap_queue.pop(0)
            text = self._cap_texts.pop(0)
            is_chunk, completes = self._inject_match(text)
            if is_chunk:
                out = self.cb.audio_out_injected or self.cb.audio_out
                for f in frames:
                    await out(f)
                if completes:
                    self._inject_pending.pop(0)
                    self._inject_covered = ""
                else:
                    t = " ".join(text.split())
                    self._inject_covered = (
                        self._inject_covered + " " + t
                    ).strip()
            else:
                for f in frames:
                    await self.cb.audio_out(f)
        if not self._inject_pending:
            await self._flush_capture_leftovers()

    async def _flush_capture_leftovers(self) -> None:
        """Attribution is over (the injection was classified and
        flushed): anything still buffered belongs to later
        utterances — release it untagged, in wire order."""
        frames: list[str] = []
        for queued in self._cap_queue:
            frames.extend(queued)
        if self._cap_open is not None:
            frames.extend(self._cap_open["frames"])
        self._cap_queue = []
        self._cap_open = None
        self._cap_texts = []
        for f in frames:
            await self.cb.audio_out(f)

    async def close(self) -> None:
        self._closed = True
        # Any frames still held for attribution die with the call —
        # they are never flushed late into a closing session.
        self._cap_queue = []
        self._cap_open = None
        self._cap_texts = []
        self._inject_pending = []
        if self._recv_task:
            self._recv_task.cancel()
        if self._cm is not None and hasattr(self._cm, "__aexit__"):
            try:
                await self._cm.__aexit__(None, None, None)
            except Exception:
                pass
        self._sock = None
