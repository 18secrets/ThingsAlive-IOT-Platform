"""CallSession — bridges one Twilio Media Stream to one engine.

Lifecycle:
  Twilio WS connects -> 'start' event (streamSid, call_id) ->
  router selects engine -> engine connects with the packet's system
  prompt + approved greeting -> media frames flow both ways ->
  'stop'/disconnect -> usage recorded, transcript closed.

Voicemail: if Twilio AMD reported a machine, the session switches
to voicemail mode (engine muted, far-end audio held/discarded per
the audio hold, every conversational frame dropped at the writer)
— but the DROP ITSELF no longer runs through the engine at all
(Nov 3): once the mailbox greeting ends, the session redirects the
live Twilio call to /voice-vm, where Twilio's own <Say>
(Polly.Joanna-Neural) speaks the armed text and hangs up. Six
Nov 2–3 drops died on model dependence (a muted model generating
around the delivery; the final one spoke a wrapped blob of the
greeting instead of the message), while the one audio that ever
reliably reached a mailbox was Twilio speaking a redirect line.
The outcome claims a drop only on carrier evidence: Twilio
accepted the redirect AND the completed call outlasted the
message's estimated speak time. Live conversations are untouched —
they stay on the conversation engine exactly as before.

Inbound (two-way calling): the packet's direction is "inbound" — the
caller dialed the 817 number. The prompt/greeting come from the
caller-recognition record merged into the packet (recognized callers
get continuity from their history; unknown callers get the generic
mode). Escalation: the escalate_to_deepak tool — or the hard
triggers in the transcript callback (caller asks for a human/Deepak;
the same question defeats her twice) — fires the app-supplied
on_escalate callback, which logs the event and redirects the live
call to the <Dial> bridge to Deepak.

A live call never migrates engines: an engine error benches that
engine for the NEXT call (router policy) and ends this one cleanly.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
from typing import Awaitable, Callable, Optional

from .booking import BookingService
from .config import Settings
from .contacts import normalize_phone
from .context import ContextPacket
from .engines.base import EngineCallbacks
from .engines.deepgram import DeepgramEngine
from .engines.gemini import GeminiEngine
from .engines.mock import MockEngine
from .engines.openai import OpenAIEngine
from .platform_ask import ask_available, ask_platform, build_ask_body, new_turn_id
from .prompts import (
    ESCALATION_BRIDGE_LINE,
    ESCALATION_RESUME_LINE,
    INBOUND_GREETING_UNKNOWN,
    VM_MUTE_PROMPT,
    build_alert_system_prompt,
    build_customer_inbound_system_prompt,
    build_inbound_system_prompt,
    build_system_prompt,
    render_alert_opener,
    render_alert_voicemail,
    render_customer_inbound_greeting,
    render_escalation_fallback,
    render_inbound_greeting,
    render_voicemail,
)
from .router import EngineRouter, NoEngineAvailable
from .telephony import VM_DROP_VOICE
from .transcript import TranscriptRecorder
from .typed_capture import build_capture_sms_body, get_capture

log = logging.getLogger("vani.session")

ENGINE_CLASSES = {
    "gemini": GeminiEngine,
    "deepgram": DeepgramEngine,
    "openai": OpenAIEngine,
    "mock": MockEngine,
}

MACHINE_ANSWERS = {
    "machine_start",
    "machine_end_beep",
    "machine_end_silence",
    "machine_end_other",
    "fax",
}

# Panel stop (Nov 2): Deepak pressed "Stop call" on the live console
# — the call was terminated from the Command Center, and the record
# says exactly that.
OUTCOME_PANEL_STOP = "Stopped from the panel by Deepak"

# --- Voicemail delivery: the deterministic Twilio drop (Nov 3) -------------
# The drop used to run through the conversation engine: muted
# connect, wait out the greeting, engine.say_exactly the armed text,
# claim the drop on the transcript echo. Six Nov 2–3 landings each
# failed on a different stage of that dependence — the last (hosted
# trial be03f774a0f0) had the muted model generate a wrapped blob,
# `{voicemail message: "<the greeting>"}`, instead of the message:
# every chunk was suppressed correctly and the mailbox got silence.
# Meanwhile the ONE audio that ever reliably reached a mailbox —
# Jeremy Winterrowd's, Nov 3 — was Twilio's own fallback line,
# delivered by a telephony redirect. So the drop now leaves the
# generative path entirely:
#
#   1. VM mode engages exactly as before (verdict, audio hold, hard
#      stop, muted engine, frame-tagged writer) — nothing the model
#      generates can be heard, and the far-end greeting is watched
#      for a full mailbox.
#   2. When the greeting ENDS, the session asks the app layer to
#      redirect the LIVE Twilio call to /voice-vm; Twilio fetches
#      TwiML there and speaks the armed text itself
#      (<Say voice="Polly.Joanna-Neural">), then hangs up. The
#      engine session is closed quietly at the redirect — no
#      farewell, nothing further to suppress.
#   3. The outcome claims "Voicemail dropped" only on carrier
#      evidence: the redirect was accepted AND the /status
#      completed callback shows the call outlasted the message's
#      estimated speak time after the redirect. Anything less is
#      the honest unconfirmed label. (Known residual: a mailbox
#      that announces "full" only in its recording window, after
#      the redirect, can still read as a drop — the pre-redirect
#      full-mailbox watch covers the greetings that say it early,
#      and no in-band signal exists after the handover. Accepted,
#      documented, not engineered around.)
#
# Trigger timing — the crux. The mailbox greeting must be OVER
# before <Say> starts or the recording overwrites the message head:
#   * AMD end-of-greeting event (machine_end_beep / _silence /
#     _other): redirect IMMEDIATELY — the REST round-trip plus
#     Twilio's TwiML fetch (~1–2 s) covers the beep itself.
#   * Only machine_start ever arrives: wait for the end event up
#     to VM_DROP_END_WAIT_S. Carrier greetings run ~10–30 s and
#     Twilio's end events land within that for the great majority;
#     the audio hold discards the greeting throughout, so waiting
#     costs nothing but clock. Past the bound, the remaining
#     recording window matters more than greeting-tail risk:
#     redirect anyway, with a <Pause> (VM_DROP_PAUSE_S) in the
#     TwiML so a tail cannot eat the message head.
VM_DROP_END_WAIT_S = 25.0  # bounded wait for the AMD end-of-greeting event
VM_DROP_PAUSE_S = 2.0  # <Pause> before <Say> on the bounded-wait path only
VM_TTS_CHARS_PER_S = 15.0  # Polly speak-rate estimate (~150 wpm) for the duration rule
VM_DROP_CONFIRM_MARGIN_S = 20.0  # wait this far past the estimate for /status

# AMD verdicts that mean the mailbox greeting has ENDED (the beep /
# the recording window): the drop redirects on these, via amd_getter.
AMD_END_ANSWERS = {
    "machine_end_beep",
    "machine_end_silence",
    "machine_end_other",
}

# --- AMD audio hold (Nov 2 restructure — the Mike Scorzelli failure) ---------
# Far-end audio is BUFFERED from media start and reaches the engine
# only once the AMD verdict is known. On the previous shape the far
# end streamed into a live, already-connected engine from the first
# frame: the carrier's "your call has been forwarded to voice mail"
# announcement reached the model seconds before the verdict (and
# while the proxied engine connect was still completing), it
# generated a reply — "It seems I've been forwarded to voice mail."
# — and every downstream defense (mute, gate, drain, latch) was
# fighting a turn that already existed. Now the engine hears
# NOTHING until the verdict exists:
#   machine_*          -> the buffer is DISCARDED unseen; the call
#                         proceeds in voicemail mode.
#   any other verdict  -> the buffer is released in order and the
#   (human/unknown/fax)   call converses normally.
#   no verdict in time -> released as unknown (AMD is a carrier
#                         courtesy, not a guarantee — a human must
#                         never sit in a dead call); a machine
#                         verdict that arrives after that release
#                         still engages voicemail mode via the
#                         watcher fallback.
AMD_HOLD_TIMEOUT_S = 6.0  # from media start; then release as unknown
AMD_HOLD_MACHINE = {
    "machine_start",
    "machine_end_beep",
    "machine_end_silence",
    "machine_end_other",
}

OUTCOME_VM_DROPPED = "Voicemail dropped"
OUTCOME_VM_MAILBOX_FULL = "Voicemail unavailable — mailbox full"
OUTCOME_VM_UNCONFIRMED = "Voicemail not delivered — unconfirmed"

# Far-end (carrier / mailbox system) phrases that mean NO message can
# be recorded — matched against prospect transcript lines in VM mode.
MAILBOX_FULL_PATTERNS = (
    "mailbox is full",
    "mail box is full",
    "cannot accept any messages",
    "can not accept any messages",
    "cannot accept messages",
    "can not accept messages",
    "not accepting messages",
    "unable to accept messages",
    "mailbox is unable to accept",
)

# Greeting pacing (Oct 29 fix): after the engine connects, hold this
# long before releasing buffered caller audio to the agent, so the
# media path and the (single-source) greeting settle first.
STREAM_SETTLE_S = 0.4
# Caller media frames buffered while the engine connects (~20 ms per
# frame; 600 ≈ 12 s — beyond that, drop rather than burst stale audio).
MEDIA_BUFFER_MAX = 600
# Barge-in (Nov 2): only flush Twilio's outbound buffer when at least
# this much agent audio is still queued to play — below it, the tail
# is a syllable and a clear would cost more than it saves.
BARGE_IN_MIN_QUEUED_S = 0.15
# Packet placeholder names that a confirmed on-call name replaces.
_PLACEHOLDER_NAMES = {"inbound caller", "caller", "unknown caller", "unknown"}

# Hard escalation triggers (inbound): the caller explicitly asks for
# a human / for Deepak. Matched against prospect transcript lines.
HUMAN_REQUEST_PATTERNS = [
    r"talk to deepak",
    r"speak (to|with) deepak",
    r"get deepak",
    r"connect me",
    r"transfer me",
    r"let me talk",
    r"can i (talk|speak)",
    r"real person",
    r"a human",
    r"human being",
    r"speak to (someone|somebody)",
    r"talk to (someone|somebody)",
    r"your (manager|boss|supervisor)",
    r"representative",
]
_HUMAN_RE = re.compile("|".join(HUMAN_REQUEST_PATTERNS), re.IGNORECASE)

# Phrases that mark Vani admitting she cannot answer — used by the
# "same question defeats her twice" trigger.
UNKNOWN_MARKERS = (
    "don't know",
    "do not know",
    "not sure",
    "can't answer",
    "cannot answer",
    "don't have that",
    "do not have that",
    "not able to",
    "beyond what i",
    "no information",
)


def _question_signature(text: str) -> str:
    words = re.findall(r"[a-z0-9]+", text.lower())
    stop = {"what", "is", "the", "a", "an", "do", "does", "you", "your", "can", "could", "i", "me", "to", "of", "for", "how", "why", "when", "which"}
    return " ".join(w for w in words if w not in stop)[:80]


class CallSession:
    def __init__(
        self,
        *,
        settings: Settings,
        router: EngineRouter,
        booking: BookingService,
        packet: ContextPacket,
        amd_getter: Optional[Callable[[], Optional[str]]] = None,
        engine_override: Optional[str] = None,
        hangup: Optional[Callable[[], "asyncio.Future"]] = None,
        on_escalate: Optional[Callable[[str, str], Awaitable[bool]]] = None,
        on_fatal: Optional[Callable[[str], Awaitable[None]]] = None,
        on_vm_drop: Optional[Callable[[float], Awaitable[bool]]] = None,
        field_verifier: Optional[Callable[..., dict]] = None,
    ):
        self.settings = settings
        self.router = router
        self.booking = booking
        self.packet = packet
        # The machine the platform's last /ask answer was about, so a
        # follow-up on an inbound call ("and its fuel?") stays on it.
        self._ask_machine_id: Optional[str] = None
        # Section D5: app-supplied fuzzy verifier for captured fields
        # (name/company/email vs the contacts index). None in tests /
        # campaign paths that don't wire one — booking then records
        # no verification block rather than a fabricated one.
        self.field_verifier = field_verifier
        self.amd_getter = amd_getter
        self.engine_override = engine_override
        self._hangup_cb = hangup
        self._on_escalate = on_escalate
        # App-supplied rescue for "no engine could start": redirects the
        # live Twilio call to the <Say> fallback so the caller hears an
        # honest line instead of dead air (Oct 29 silence guard).
        self._on_fatal = on_fatal
        # App-supplied deterministic voicemail drop (Nov 3): called
        # with the TwiML <Pause> length (0 on the AMD end-event path)
        # once the mailbox greeting has ended; the app redirects the
        # live Twilio call to /voice-vm and Twilio's own <Say> speaks
        # the armed text. Returns True when Twilio accepted the
        # redirect. The drop never runs through the engine.
        self._on_vm_drop = on_vm_drop

        self.engine_name: str = engine_override or "gemini"
        self.engine = None
        self.recorder: TranscriptRecorder | None = None
        self.outcome = "Completed — no booking"
        self.engine_failed = False
        self._stream_sid: str | None = None
        self._started_at: float | None = None
        # Wall-clock twin of _started_at (epoch seconds) for
        # status rendering — _started_at itself is monotonic
        # and only ever feeds duration math.
        self._started_wall: float | None = None
        self._finalized = False
        # Greeting pacing: engine connect runs as a task so the Twilio
        # media loop keeps draining; frames arriving before the engine
        # is ready are buffered and replayed in order after a settle.
        self._begin_task: asyncio.Task | None = None
        self._media_buffer: list[str] = []
        self._engine_ready = False
        self._flushing_media = False
        # AMD audio hold (see AMD_HOLD_* above): while unresolved,
        # far-end frames accumulate in _media_buffer and the engine
        # hears nothing. Eligible sessions: outbound with an AMD
        # source. Resolved exactly once by _resolve_audio_hold;
        # ineligible sessions start "resolved" so the one-shot
        # guard stays honest.
        _hold_eligible = amd_getter is not None and packet.direction != "inbound"
        self._hold_active = _hold_eligible
        self._hold_resolved = not _hold_eligible
        self._hold_disposition: str | None = None if _hold_eligible else "not_applicable"
        self._hold_started_at: float | None = None
        self._hold_event_pending: dict | None = None
        self._hold_watchdog_task: asyncio.Task | None = None
        # Barge-in playout clock (monotonic): the estimated moment
        # her already-forwarded voice finishes playing at Twilio.
        self._agent_audible_until: float = 0.0
        self._vm_mode = False
        # Voicemail state (see the VM constants above)
        self._vm_text: str = ""  # the armed message for this call
        self._vm_delivered = False  # the drop LANDED (duration-rule proof)
        self._vm_mailbox_full = False  # far end said it cannot take messages
        self._vm_delivery_open = False  # the drop is going out (Twilio <Say>)
        self._vm_aborted = False  # delivery path failed -> quiet hangup
        self._vm_connected_at: float | None = None
        self._vm_last_far_line_at: float | None = None
        self._vm_driver_task: asyncio.Task | None = None
        self._vm_driver_started = False
        # Hard-stop clocks (Nov 2, the Heather Trombley race; kept
        # as the transcript's timing record after the Nov 3 drop
        # rework): when the verdict landed, when the far end was
        # last heard, when the AMD end-of-greeting event arrived.
        # The drop's trigger reads the AMD end event (see
        # _poll_amd_end / _vm_driver); these clocks are its audit
        # trail, not a delivery gate any more.
        self._last_far_line_at: float | None = None  # any prospect final, any mode
        self._vm_verdict_at: float | None = None  # when the machine verdict landed
        self._vm_last_agent_frame_at: float | None = None  # last engine audio frame (VM)
        self._vm_last_own_line_at: float | None = None  # last vani final line (VM)
        self._vm_amd_end_seen: str | None = None  # machine_end_* verdict observed
        self._vm_amd_end_at: float | None = None
        self._vm_mute_applied = False  # think layer muzzled (or connected muted)
        self._vm_switch_amd: str | None = None  # switch beat the recorder — event owed
        # Deterministic drop bookkeeping (Nov 3): the redirect facts
        # the outcome rule and the transcript's vm_audio event read.
        self._vm_redirect_accepted = False  # Twilio took the /voice-vm redirect
        self._vm_redirect_wall: float | None = None  # epoch s, redirect accepted
        self._vm_redirect_mono: float | None = None  # monotonic twin
        self._vm_speak_estimate_s: float = 0.0  # pause + chars / VM_TTS_CHARS_PER_S
        self._vm_drop_trigger: str | None = None  # amd end verdict | "bounded_wait"
        self._vm_drop_facts: dict = {}  # merged into the vm_audio event at finalize
        self._vm_drop_settled = False  # the duration rule has been applied
        self._twilio_completed_wall: float | None = None  # /status completed stamp
        self._call_ended_event = asyncio.Event()  # set by note_twilio_completed
        # _begin completion (the guarded wrapper sets it on EVERY
        # exit path): the voicemail driver starts only once _begin
        # has run, because _begin renders _vm_text and creates the
        # recorder on the pre-connect path. The drop itself does
        # not need the engine — an engine-dead VM call still drops.
        self._begin_done = False
        # Frame-tagged voicemail accounting (Nov 2): in VM mode the
        # Twilio writer forwards ONLY frames that arrive tagged as
        # a say_exactly injection (the engine's audio_out_injected
        # channel); every untagged frame is dropped unconditionally
        # and counted here. Since the Nov 3 drop rework nothing is
        # injected on a voicemail call at all — Twilio speaks the
        # drop off-stream — so the ledger now covers the
        # pre-verdict window and stands as the leak record: the
        # derived leak count (forwarded - injected, see the
        # _vm_leaked_frames property) is zero by construction and
        # exists as the intrusion latch's tripwire — if a future
        # change ever lets an untagged frame through the writer,
        # the latch sees it and treats it as the code defect it is.
        self._vm_forwarded_frame_at: float | None = None  # last forwarded frame (VM)
        self._vm_forwarded_frames = 0  # forwarded in VM mode, total
        self._vm_injected_frames = 0  # forwarded via the tagged channel
        self._vm_dropped_frames = 0  # untagged frames dropped in VM mode
        self._vm_suppressed_lines: list[str] = []
        # Late-AMD watcher (Nov 2, the Marty Price race): the AMD
        # verdict can land AFTER _begin's short pre-connect poll —
        # the watcher keeps reading amd_getter for the whole call and
        # switches the session to voicemail mode the moment a machine
        # verdict appears, even mid-conversation.
        self._amd_watcher_task: asyncio.Task | None = None
        self._vm_start_task: asyncio.Task | None = None
        self._ws = None  # the Twilio-side socket (panel-stop clear)
        # Recent final far-end lines — scanned for a full mailbox
        # when VM mode engages mid-call (the greeting may already
        # have been heard by then).
        self._far_lines: list[str] = []
        # Panel stop: set by the service endpoint (Deepak pressed
        # Stop on the live console); _finalize records the truth.
        self._panel_stop = False
        # Escalation state (inbound)
        self.escalated = False
        self.escalation_reason: str = ""
        self._last_question_sig: str = ""
        self._unknown_counts: dict[str, int] = {}
        self._unknown_total = 0

    @property
    def _inbound(self) -> bool:
        return self.packet.direction == "inbound"

    @property
    def _vm_leaked_frames(self) -> int:
        """Frames forwarded in VM mode that were NOT the tagged
        injection. The writer forwards only tagged frames in VM
        mode, so this is zero by construction; it is DERIVED
        (forwarded - injected) rather than counted at a gate, so
        the intrusion latch's tripwire stays live against any
        future writer change that lets an untagged frame through."""
        return self._vm_forwarded_frames - self._vm_injected_frames

    # -- engine callbacks -----------------------------------------------------

    async def _emit_agent_frame(self, ws, frame_b64: str, *, injected: bool) -> None:
        """The single Twilio writer for agent audio — every media
        frame Vani sends crosses here, tagged or not.

        FRAME TAGGING (Nov 2, the Razi Sheikh failure): in
        voicemail mode the writer forwards ONLY frames that arrive
        tagged as a say_exactly injection itself
        (callbacks.audio_out_injected). Every untagged frame in VM
        mode is dropped unconditionally — before the drop fires,
        while it is in flight, after it settles, whenever it was
        generated — so a conversational frame cannot reach a
        mailbox BY CONSTRUCTION. Since the Nov 3 drop rework the
        message itself never crosses this writer at all (Twilio
        speaks it after the redirect, off-stream); the tagging
        rule remains as the guarantee that nothing the model
        generates can be heard on a voicemail call, at any stage.

        Dropped frames are counted (_vm_dropped_frames) and the
        lines behind them are recorded as suppressed lines — a
        generated line has zero effect on the delivery. Outside VM
        mode both channels forward identically (live conversation
        and the escalation say_exactly lines are unaffected)."""
        if self._vm_mode:
            # Arrival clock: every engine frame that arrives in VM
            # mode, forwarded or dropped — the drain reads this
            # (the engine has gone quiet) — never transcript lines.
            self._vm_last_agent_frame_at = time.monotonic()
            if not injected:
                self._vm_dropped_frames += 1
                return
        if not self._stream_sid:
            return
        # Playout clock (barge-in support): μ-law 8 kHz is one byte
        # per sample, so a frame's byte count is its play duration
        # in 1/8000 s units. Twilio plays what it receives
        # sequentially, so her voice is audible until this
        # estimate — the barge-in hook compares against it before
        # flushing.
        try:
            n_bytes = len(base64.b64decode(frame_b64))
        except Exception:
            n_bytes = 0
        now = time.monotonic()
        self._agent_audible_until = (
            max(now, self._agent_audible_until) + n_bytes / 8000.0
        )
        await ws.send_text(
            json.dumps(
                {
                    "event": "media",
                    "streamSid": self._stream_sid,
                    "media": {"payload": frame_b64},
                }
            )
        )
        if self._vm_mode:
            # Frame accounting: this frame ACTUALLY crossed to
            # Twilio in voicemail mode, and it arrived tagged — so
            # the forwarded and injected counters move together and
            # the derived leak count (their difference) stays zero.
            self._vm_forwarded_frame_at = time.monotonic()
            self._vm_forwarded_frames += 1
            self._vm_injected_frames += 1

    def _callbacks(self, ws) -> EngineCallbacks:
        async def audio_out(frame_b64: str) -> None:
            # Conversational channel: everything the agent says
            # EXCEPT the frames of a say_exactly injection (those
            # arrive tagged, via audio_out_injected below).
            await self._emit_agent_frame(ws, frame_b64, injected=False)

        async def audio_out_injected(frame_b64: str) -> None:
            # Marked channel: the frames OF a say_exactly utterance,
            # tagged at their source by the engine. In voicemail
            # mode these are the ONLY frames the writer forwards.
            await self._emit_agent_frame(ws, frame_b64, injected=True)

        async def user_started_speaking() -> None:
            # Barge-in: the caller started talking while her voice is
            # still audibly queued at Twilio (TTS generates faster
            # than real time, so whole seconds can be buffered).
            # Twilio's "clear" drops all pending outbound audio for
            # the stream — she yields within a frame instead of
            # talking over him. Voicemail mode never clears: the far
            # end is a mailbox, and the armed delivery must not be
            # chopped by greeting noise.
            if self._vm_mode or not self._stream_sid:
                return
            now = time.monotonic()
            remaining = self._agent_audible_until - now
            if remaining <= BARGE_IN_MIN_QUEUED_S:
                return
            self._agent_audible_until = now
            log.info(
                "Barge-in on call %s: cleared ~%.1fs of queued agent audio",
                self.packet.call_id, remaining,
            )
            await ws.send_text(
                json.dumps({"event": "clear", "streamSid": self._stream_sid})
            )

        async def transcript(role: str, text: str, final: bool) -> None:
            if self.recorder:
                self.recorder.record_line(role, text, final)
            if not final:
                return
            if role == "prospect":
                # Keep the last few far-end lines: if AMD engages VM
                # mode mid-call, the mailbox greeting may already
                # have been heard — its words (e.g. a full mailbox)
                # still count. Its TIMING counts too: the moment of
                # the last far-end line seeds the driver's
                # greeting-end clock when the switch lands.
                self._last_far_line_at = time.monotonic()
                self._far_lines.append(text)
                if len(self._far_lines) > 10:
                    del self._far_lines[:-10]
            if self._vm_mode:
                if role == "prospect":
                    self._note_vm_far_line(text)
                elif role == "vani":
                    self._note_vm_own_line(text)
                return
            if not self.escalated:
                if role == "prospect":
                    # Human-request hard trigger — all live modes
                    # (inbound, script-override, and standard outbound:
                    # the outbound prompt offers the live forward, so
                    # a spoken ask for a human must actually bridge).
                    self._note_prospect_line(text)
                elif role == "vani" and self._inbound:
                    self._note_vani_line(text)

        async def tool_call(name: str, args: dict, call_id: str) -> dict:
            if self._vm_mode:
                # A muted voicemail session has no business booking,
                # escalating, or texting — refuse every tool so even a
                # disobedient model cannot act on a machine's greeting.
                result = {
                    "booked": False,
                    "error": "voicemail mode — no tools are available on a voicemail call",
                }
                if self.recorder:
                    self.recorder.record_tool(name, args, result)
                return result
            if name == "escalate_to_deepak":
                reason = str(args.get("reason") or "question I cannot answer")
                ok = await self._trigger_escalation(reason, "tool_call")
                result = {
                    "connecting": ok,
                    "note": (
                        "Transfer initiated — stop speaking; the caller is being connected."
                        if ok
                        else "Transfer could not be placed — apologize and offer the booking or a message."
                    ),
                }
            elif name == "request_typed_email":
                result = await self._request_typed_email()
            elif name == "check_typed_capture":
                cap = get_capture(self.settings.data_dir, self.packet.phone)
                result = {
                    "found": bool(cap),
                    "email": cap["email"] if cap else None,
                    "note": (
                        "Use this typed address for the invite — it "
                        "replaces anything heard by voice."
                        if cap
                        else "No typed reply yet. Give them a moment, "
                        "ask once more, or fall back to the spell-back."
                    ),
                }
            elif name == "ask_platform":
                if not ask_available(self.packet, self.settings):
                    result = {"answered": False, "error": "ask_platform is not available on this call"}
                else:
                    body = build_ask_body(
                        self.packet, str(args.get("question") or ""),
                        turn_id=new_turn_id(), machine_id=self._ask_machine_id,
                    )
                    result = await ask_platform(self.settings, body)
                    if result.get("machine"):
                        self._ask_machine_id = result["machine"]["machine_id"]
            elif name != "book_meeting":
                result = {"booked": False, "error": f"unknown tool {name}"}
            else:
                # Name propagation (Oct 29): a name captured AND
                # spell-back-confirmed on this call replaces the packet
                # placeholder ("Inbound caller") in every downstream
                # record — bookings.jsonl, call history, outcome.
                raw_name = str(args.get("prospect_name") or "").strip()
                if raw_name and raw_name.lower() not in _PLACEHOLDER_NAMES:
                    self.packet.contact_name = raw_name
                email = str(args.get("prospect_email") or "").strip() or self.packet.email
                name_confirmed = bool(args.get("name_confirmed"))
                email_confirmed = bool(args.get("email_confirmed"))
                notes = f"Booked by Vani ({self.engine_name}) on call {self.packet.call_id}"
                # D1: a TYPED capture is the primary email source —
                # the caller typed it, which beats anything ASR heard,
                # and it counts as confirmed (in writing, by them).
                typed = get_capture(self.settings.data_dir, self.packet.phone)
                typed_email = typed["email"] if typed else None
                if typed_email:
                    email = typed_email
                    email_confirmed = True
                    notes += "; email from typed SMS reply (primary capture)"
                if email:
                    self.packet.email = email
                # D5: verify the captured fields against the contacts
                # index before the booking writes them down.
                verification = None
                if self.field_verifier is not None:
                    try:
                        verification = self.field_verifier(
                            name=self.packet.contact_name,
                            company=self.packet.company,
                            email=email,
                            phone=self.packet.phone,
                            typed_email=typed_email,
                        )
                    except Exception as exc:
                        log.warning("field verification failed on %s: %s", self.packet.call_id, exc)
                result = await self.booking.book_meeting(
                    prospect_name=self.packet.contact_name,
                    prospect_email=email,
                    company=self.packet.company,
                    chosen_time=str(args.get("chosen_time") or self.packet.time_a),
                    duration_minutes=20,
                    notes=notes,
                    name_confirmed=name_confirmed,
                    email_confirmed=email_confirmed,
                    field_verification=verification,
                )
                if result.get("booked"):
                    # Honest label: "invite sent" ONLY when a real
                    # calendar invite went out (see vani.booking).
                    self.outcome = (
                        "Booked — invite sent"
                        if result.get("invite_status") == "sent"
                        else "Booked — invite pending"
                    )
            if self.recorder:
                self.recorder.record_tool(name, args, result)
            return result

        async def error(exc: Exception) -> None:
            self.engine_failed = True
            self.outcome = "Engine error — call ended"
            if self.recorder:
                self.recorder.record_event("engine_error", {"error": str(exc)})
            self.router.bench(self.engine_name, str(exc))
            log.error("Engine %s error on call %s: %s", self.engine_name, self.packet.call_id, exc)

        return EngineCallbacks(
            audio_out=audio_out,
            transcript=transcript,
            tool_call=tool_call,
            error=error,
            user_started_speaking=user_started_speaking,
            audio_out_injected=audio_out_injected,
        )

    # -- voicemail state machine ------------------------------------------------

    def _note_vm_far_line(self, text: str) -> None:
        """Far-end (mailbox system) transcript line in VM mode: feed
        the greeting-end timing and watch for a full mailbox."""
        self._vm_last_far_line_at = time.monotonic()
        low = text.lower()
        if any(p in low for p in MAILBOX_FULL_PATTERNS):
            self._vm_mailbox_full = True
            if not self._vm_delivered:
                self.outcome = OUTCOME_VM_MAILBOX_FULL
            log.info(
                "Mailbox cannot accept messages on call %s: %s",
                self.packet.call_id, text[:120],
            )

    def _note_vm_own_line(self, text: str) -> None:
        """Vani-side transcript line in VM mode. Since the Nov 3
        drop rework, NO line the muted engine generates proves
        anything about the mailbox: the drop is spoken by Twilio
        off-stream, and the engine's audio cannot cross the writer
        (frame tagging), so every line here — even one that repeats
        the armed text verbatim, like the greeting blob of trial
        be03f774a0f0 — is a line nobody heard. Each is recorded as
        a suppressed line with zero effect on the drop, whose
        outcome settles on the carrier evidence in _vm_driver.
        (The pre-Nov 3 rule confirmed the drop on the engine's
        exact echo of an injection; that proof died with the
        injection path.)

        The intrusion latch survives as a TRIPWIRE: it fires only
        if the derived leak count is nonzero — a non-injection
        frame actually forwarded in VM mode. The writer forwards
        only tagged frames, so a nonzero leak is not a call event,
        it is a CODE DEFECT: logged as one and recorded in the
        transcript facts. Before a redirect it also aborts the
        drop to a quiet hangup (the audio path cannot be trusted);
        after a redirect it records ONLY — Twilio owns the call by
        then, and hanging up would cut the <Say> mid-message."""
        self._vm_last_own_line_at = time.monotonic()
        line = text.strip()
        if not line:
            return
        if (
            self._vm_delivery_open
            and not self._vm_aborted
            and self._vm_leaked_frames > 0
        ):
            log.error(
                "CODE DEFECT on %s: %d non-injection frame(s) were "
                "forwarded in voicemail mode (the frame-tagged "
                "writer should make this impossible) — line %r",
                self.packet.call_id, self._vm_leaked_frames, line[:80],
            )
            if self.recorder:
                self.recorder.record_event(
                    "vm_audio_defect",
                    {
                        "text": line[:200],
                        "leaked_frames": self._vm_leaked_frames,
                        "forwarded_frames": self._vm_forwarded_frames,
                        "injected_frames": self._vm_injected_frames,
                    },
                )
            self._vm_abort_delivery(
                "non-injection audio forwarded in voicemail mode (code defect)"
            )
            return
        self._record_vm_suppressed(text)

    def _record_vm_suppressed(self, text: str) -> None:
        """A model line in VM mode that never reached the callee —
        its frames were all gated, or it merely generated behind
        the mute. Recorded in the transcript facts as a suppressed
        line: visible in review, harmless to the delivery."""
        line = text.strip()
        self._vm_suppressed_lines.append(line)
        if self.recorder:
            self.recorder.record_event(
                "vm_line_suppressed",
                {
                    "text": line[:200],
                    "leaked_frames": self._vm_leaked_frames,
                    "dropped_frames": self._vm_dropped_frames,
                },
            )
        log.info(
            "voicemail on %s: suppressed model line (never reached "
            "the callee): %r",
            self.packet.call_id, line[:80],
        )

    def _vm_abort_delivery(self, reason: str) -> None:
        """The drop can no longer be trusted — the Twilio redirect
        was refused, or the code-defect tripwire fired before one
        (a non-injection frame actually forwarded in VM mode; with
        the frame-tagged writer a merely generated line can no
        longer reach this path). Close the delivery for good and
        end the call QUIETLY: flush whatever is queued at Twilio,
        then hang up. A failed drop must never become an improvised
        conversation with a mailbox (Rich Remmes, Nov 2). The
        outcome stays UNCONFIRMED — _finalize settles it honestly.

        POST-REDIRECT this only RECORDS: once Twilio has taken the
        call, the <Say> is the mailbox's business — the media
        stream is already replaced, the leaked frames went nowhere
        audible, and a hangup from here would cut the message
        mid-sentence. The duration rule settles the outcome."""
        self._vm_delivery_open = False
        self._vm_aborted = True
        if self.recorder:
            self.recorder.record_event("vm_delivery_aborted", {"reason": reason})
        if self._vm_redirect_accepted:
            log.warning(
                "voicemail abort recorded but NOT acted on for %s "
                "(redirect already accepted; Twilio owns the call): %s",
                self.packet.call_id, reason,
            )
            return
        asyncio.create_task(self._flush_and_hangup())

    async def _flush_and_hangup(self) -> None:
        if self._ws is not None and self._stream_sid:
            try:
                await self._ws.send_text(
                    json.dumps({"event": "clear", "streamSid": self._stream_sid})
                )
            except Exception:
                pass
            self._agent_audible_until = time.monotonic()
        await self._hangup_after(0.5)

    def _poll_amd_end(self) -> None:
        """Watch the AMD getter for an END-OF-GREETING verdict
        (machine_end_beep / machine_end_silence / machine_end_other).
        Twilio's async AMD reports machine_start first and the end
        event when the greeting finishes — that event, not a timer,
        is what arms the delivery, so the drop lands in the
        recording window instead of on top of the greeting."""
        if self._vm_amd_end_at is not None or self.amd_getter is None:
            return
        amd = self.amd_getter()
        if amd in AMD_END_ANSWERS:
            self._vm_amd_end_seen = amd
            self._vm_amd_end_at = time.monotonic()
            if self.recorder:
                self.recorder.record_event("amd", {"answered_by": amd})
            log.info(
                "AMD end-of-greeting on %s: %s — drop trigger",
                self.packet.call_id, amd,
            )

    def note_twilio_completed(self, wall_ts: float) -> None:
        """The app layer's /status handler stamps the moment
        Twilio reported this call completed (epoch seconds). The
        voicemail driver is waiting on exactly this evidence: the
        drop's duration rule is measured from the redirect to this
        stamp. Idempotent — the first stamp is the call's end."""
        if self._twilio_completed_wall is None:
            self._twilio_completed_wall = wall_ts
            self._call_ended_event.set()

    async def _vm_driver(self) -> None:
        """Owns the deterministic voicemail drop: wait for the
        mailbox greeting to END, redirect the live call to Twilio's
        own <Say> (/voice-vm), close the engine quietly, and settle
        the outcome on the carrier's duration evidence. The engine
        is never asked to speak the message (see the VM constants
        block for why, and for the trigger-timing design)."""
        try:
            verdict_at = (
                self._vm_verdict_at or self._vm_connected_at or time.monotonic()
            )
            # -- Phase 1: the greeting must END before <Say> starts.
            self._poll_amd_end()
            while not self._finalized:
                self._poll_amd_end()
                if self._vm_mailbox_full:
                    # The greeting itself said no message can be
                    # recorded — nothing to redirect to. End quietly
                    # with the honest unavailable label.
                    self.outcome = OUTCOME_VM_MAILBOX_FULL
                    asyncio.create_task(self._hangup_after(1.0))
                    return
                if self._vm_amd_end_at is not None:
                    break  # end-of-greeting event: redirect now
                if (time.monotonic() - verdict_at) >= VM_DROP_END_WAIT_S:
                    break  # bounded wait expired: redirect with a pause
                await asyncio.sleep(0.1)
            if self._finalized:
                return
            if self._vm_amd_end_at is not None:
                trigger = self._vm_amd_end_seen or "machine_end"
                pause_s = 0.0
            else:
                trigger = "bounded_wait"
                pause_s = VM_DROP_PAUSE_S
            self._vm_drop_trigger = trigger

            # -- Phase 2: hand the call to Twilio.
            text = self._vm_text or render_voicemail(self.packet)
            estimate_s = pause_s + len(text) / VM_TTS_CHARS_PER_S
            self._vm_speak_estimate_s = estimate_s
            self._vm_drop_facts = {
                "delivered_via": "twilio_say",
                "voice": VM_DROP_VOICE,
                "trigger": trigger,
                "pause_s": pause_s,
                "text_chars": len(text),
                "estimate_s": round(estimate_s, 1),
                "redirect_accepted": False,
            }
            accepted = False
            if self._on_vm_drop is None:
                log.error(
                    "voicemail drop on %s: no redirect channel wired "
                    "— the app layer must supply on_vm_drop",
                    self.packet.call_id,
                )
            else:
                try:
                    accepted = bool(await self._on_vm_drop(pause_s))
                except Exception as exc:
                    log.warning(
                        "voicemail drop redirect raised on %s: %s",
                        self.packet.call_id, exc,
                    )
            if not accepted:
                if self.recorder:
                    self.recorder.record_event("vm_drop", dict(self._vm_drop_facts))
                self._vm_abort_delivery("twilio redirect not accepted")
                return
            self._vm_redirect_accepted = True
            self._vm_redirect_wall = time.time()
            self._vm_redirect_mono = time.monotonic()
            self._vm_drop_facts["redirect_accepted"] = True
            self._vm_delivery_open = True  # the message is going out
            if self.recorder:
                self.recorder.record_event("vm_drop", dict(self._vm_drop_facts))
            log.info(
                "voicemail drop on %s: redirected to Twilio <Say> "
                "(trigger=%s, pause=%.0fs, text=%d chars, estimate=%.1fs)",
                self.packet.call_id, trigger, pause_s, len(text), estimate_s,
            )
            # TEARDOWN: the Deepgram session ends QUIETLY, now —
            # Twilio owns the call, the media stream is being
            # replaced, and there must be no farewell audio, no
            # late generation, nothing left to suppress. (close()
            # is idempotent; _finalize closes again harmlessly.)
            if self.engine is not None:
                try:
                    await self.engine.close()
                except Exception:
                    pass

            # -- Phase 3: the duration rule. "Dropped" requires the
            # /status completed stamp to land at least the estimated
            # speak time after the redirect; a call that ended
            # sooner hung up mid-message, and a callback that never
            # arrives proves nothing — both stay unconfirmed.
            try:
                await asyncio.wait_for(
                    self._call_ended_event.wait(),
                    timeout=estimate_s + VM_DROP_CONFIRM_MARGIN_S,
                )
                ended_wall = self._twilio_completed_wall or time.time()
                callback_seen = self._twilio_completed_wall is not None
            except asyncio.TimeoutError:
                ended_wall = time.time()
                callback_seen = False
            actual_s = max(0.0, ended_wall - (self._vm_redirect_wall or ended_wall))
            self._vm_drop_facts["post_redirect_s"] = round(actual_s, 1)
            self._vm_drop_facts["completed_callback_seen"] = callback_seen
            self._vm_delivery_open = False
            if self._vm_mailbox_full:
                # The full-mailbox announcement was heard while the
                # drop was in flight (it can arrive in the recording
                # window on some carriers): the honest label wins
                # over the duration arithmetic.
                self.outcome = OUTCOME_VM_MAILBOX_FULL
            elif callback_seen and actual_s >= estimate_s:
                self._vm_delivered = True
                self.outcome = OUTCOME_VM_DROPPED
            else:
                self.outcome = OUTCOME_VM_UNCONFIRMED
            self._vm_drop_settled = True
            if not callback_seen:
                # No completion evidence within the window: the
                # TwiML <Hangup/> should have ended the call — end
                # it ourselves rather than leave a line open on a
                # lost callback.
                asyncio.create_task(self._hangup_after(0.5))
        except asyncio.CancelledError:
            raise

    # -- AMD audio hold: the engine hears nothing until the verdict ---------

    def _resolve_audio_hold(self, disposition: str, verdict: Optional[str]) -> None:
        """Decide the fate of the far-end audio buffered since
        media start — exactly once. "discarded_machine": the
        buffer drops unseen (the engine never hears the mailbox
        greeting). "released_verdict" / "released_timeout": the
        buffered frames are released to the engine in order and
        the call converses normally. The decision is recorded in
        the transcript facts; if the recorder does not exist yet
        (verdict during the connect), _begin flushes the owed
        event when it creates it."""
        if self._hold_resolved:
            return
        self._hold_resolved = True
        self._hold_disposition = disposition
        self._hold_active = False
        frames = len(self._media_buffer)
        if disposition == "discarded_machine":
            self._media_buffer.clear()
        held_s = (
            round(time.monotonic() - self._hold_started_at, 2)
            if self._hold_started_at is not None
            else 0.0
        )
        event = {
            "disposition": disposition,
            "verdict": verdict,
            "frames": frames,
            "held_s": held_s,
            "audio_held_until_verdict": disposition != "released_timeout",
        }
        if self.recorder is not None:
            self.recorder.record_event("audio_hold", event)
        else:
            self._hold_event_pending = event
        log.info(
            "AMD audio hold on %s: %s (verdict=%s, %d frames, held %.2fs)",
            self.packet.call_id, disposition, verdict, frames, held_s,
        )
        if (
            disposition != "discarded_machine"
            and frames
            and self._engine_ready
            and self.engine is not None
        ):
            asyncio.create_task(self._flush_media_buffer())

    async def _audio_hold_watchdog(self) -> None:
        """No AMD verdict within AMD_HOLD_TIMEOUT_S of media
        start: release the held audio as unknown. AMD is a carrier
        courtesy, not a guarantee — a human caller must never be
        stuck in a dead call because it went missing. The watcher
        keeps polling afterwards: a machine verdict that arrives
        late still engages voicemail mode (the fallback line)."""
        try:
            await asyncio.sleep(AMD_HOLD_TIMEOUT_S)
            if self._finalized or self._vm_mode or self._hold_resolved:
                return
            log.info(
                "AMD audio hold on %s: no verdict in %.1fs — "
                "releasing buffered audio as unknown",
                self.packet.call_id, AMD_HOLD_TIMEOUT_S,
            )
            self._resolve_audio_hold("released_timeout", None)
        except asyncio.CancelledError:
            raise

    # -- late AMD: mid-session voicemail switch (Nov 2) -------------------------

    async def _amd_watcher(self) -> None:
        """Poll the AMD verdict for the life of the call. The
        watcher is the audio hold's verdict consumer: the FIRST
        verdict resolves the hold — machine_* discards the
        buffered audio unseen and engages voicemail mode (see
        _enter_voicemail_mode); any other verdict releases the
        buffer into the engine and is final. If the hold was
        already released by the timeout, the watcher keeps
        polling: a machine verdict that arrives late still
        switches the session to voicemail mode (the fallback
        line). _begin's pre-connect poll may consume the verdict
        first; every path is one-shot guarded."""
        try:
            while not self._finalized and not self._vm_mode:
                amd = self.amd_getter() if self.amd_getter else None
                if amd:
                    if not self._hold_resolved:
                        if amd in AMD_HOLD_MACHINE:
                            await self._enter_voicemail_mode(amd)
                            return
                        self._resolve_audio_hold("released_verdict", amd)
                        return  # verdict final — nothing more to watch
                    if self._hold_disposition == "released_timeout":
                        # Late verdict after a timeout release: a
                        # machine verdict still engages voicemail
                        # mode; anything else is the final word.
                        if amd in MACHINE_ANSWERS:
                            await self._enter_voicemail_mode(amd)
                        return
                    return  # the verdict was already consumed elsewhere
                await asyncio.sleep(0.25)
        except asyncio.CancelledError:
            raise

    async def _apply_vm_mute(self) -> None:
        """Muzzle the think layer (the hard-stop's source side):
        swap in the mute prompt so the model stops generating
        conversational lines. One attempt — the audio gate and the
        drain precondition are the enforcement and do not depend on
        the model obeying."""
        if self._vm_mute_applied or self.engine is None:
            return
        self._vm_mute_applied = True
        try:
            await self.engine.mute()
        except Exception as exc:
            log.warning(
                "engine mute failed on %s (gate + drain still enforce): %s",
                self.packet.call_id, exc,
            )

    def _ensure_vm_driver(self) -> None:
        """Single starter for the voicemail driver (readiness-gated
        helper task) — called from the AMD switch and from _begin;
        whichever gets there first wins, the other is a no-op."""
        if self._vm_start_task is None and not self._finalized:
            self._vm_start_task = asyncio.create_task(
                self._start_vm_driver_when_ready()
            )

    async def _enter_voicemail_mode(self, amd: str) -> None:
        """Switch a LIVE session to voicemail mode — the HARD STOP:
        from this moment the Twilio writer forwards ONLY frames
        tagged as a say_exactly injection (every conversational
        frame is dropped unconditionally, counted, and recorded if
        its line surfaces), the think layer is muzzled (mute
        prompt), tools refuse, transcript routing switches to the
        VM handlers, queued agent audio at Twilio is flushed, and
        the driver hands the call to Twilio's own <Say> for the
        drop once the mailbox greeting ENDS. The outcome starts
        UNCONFIRMED and settles on the carrier duration evidence
        (see _vm_driver)."""
        if self._vm_mode or self._finalized or self.escalated:
            return
        self._vm_mode = True
        # Audio hold: a machine verdict discards whatever far-end
        # audio is still buffered, unseen — on the primary path it
        # never reached the engine; on this fallback path (verdict
        # after a timeout release) the un-released remainder goes
        # the same way.
        if not self._hold_resolved:
            self._resolve_audio_hold("discarded_machine", amd)
        self.outcome = OUTCOME_VM_UNCONFIRMED
        if self.packet.script and self.packet.script.get("voicemail"):
            self._vm_text = self.packet.script["voicemail"]
        else:
            self._vm_text = render_voicemail(self.packet)
        now = time.monotonic()
        if self._vm_verdict_at is None:
            self._vm_verdict_at = now
        if amd in AMD_END_ANSWERS and self._vm_amd_end_at is None:
            # The first verdict seen is already an end-of-greeting.
            self._vm_amd_end_seen = amd
            self._vm_amd_end_at = now
        if self._vm_connected_at is None:
            self._vm_connected_at = now
        if self._vm_last_far_line_at is None:
            # Seed the greeting-end clock with the moment the far
            # end was last actually heard (the greeting may have
            # started — or finished — before the switch).
            self._vm_last_far_line_at = self._last_far_line_at
        # The greeting may already have played before the switch —
        # its lines still count for a full mailbox.
        for line in self._far_lines:
            low = line.lower()
            if any(p in low for p in MAILBOX_FULL_PATTERNS):
                self._vm_mailbox_full = True
        if self.recorder:
            self.recorder.record_event("amd_voicemail_switch", {"answered_by": amd})
        else:
            # The watcher can beat _begin (verdict during the engine
            # connect): the recorder does not exist yet — _begin
            # records the switch event when it creates it.
            self._vm_switch_amd = amd
        log.info(
            "AMD %s arrived mid-call on %s — switching to voicemail mode",
            amd, self.packet.call_id,
        )
        # Flush conversational audio still queued at Twilio FIRST
        # (the instantaneous stop — the callee hears the switch, not
        # the tail of a sentence), then muzzle the think layer so
        # nothing new is generated behind the gate.
        if self._ws is not None and self._stream_sid:
            try:
                await self._ws.send_text(
                    json.dumps({"event": "clear", "streamSid": self._stream_sid})
                )
            except Exception:
                pass
            self._agent_audible_until = time.monotonic()
        await self._apply_vm_mute()
        self._ensure_vm_driver()

    async def _start_vm_driver_when_ready(self) -> None:
        """The driver needs _begin to have run (it renders the
        armed text and creates the recorder on the pre-connect
        path; the AMD verdict can beat the engine connect, so the
        switch can land first). It does NOT need the engine: the
        drop is a Twilio redirect, so a VM call whose engine failed
        still drops — the mute itself (the _vm_mode flag + frame
        gate) is already in force from the switch."""
        try:
            for _ in range(300):
                if self._finalized or self._begin_done:
                    break
                await asyncio.sleep(0.1)
            if self._finalized or self._vm_driver_started:
                return
            self._vm_driver_started = True
            self._vm_driver_task = asyncio.create_task(self._vm_driver())
        except asyncio.CancelledError:
            raise

    # -- live-console state + panel controls (Nov 2) ----------------------------

    def receiver_state(self) -> str:
        """What the far end IS right now, for the live console:
        ringing (no engine yet) / talking / voicemail /
        voicemail_delivering (the armed text is going out) /
        escalating (bridge to Deepak being placed). The app layer
        upgrades escalating → bridged when the dial result lands."""
        if self._vm_mode:
            return "voicemail_delivering" if self._vm_delivery_open else "voicemail"
        if self.escalated:
            return "escalating"
        if self._engine_ready:
            return "talking"
        return "ringing"

    def request_panel_stop(self) -> bool:
        """Deepak pressed Stop on the live console. The service
        endpoint terminates the Twilio call; this flag makes
        _finalize record WHY it ended."""
        if self._finalized:
            return False
        self._panel_stop = True
        return True

    async def request_panel_takeover(self) -> tuple[bool, str]:
        """Deepak pressed "Take over" on the live console: speak the
        bridge line and run the EXISTING escalation machinery with
        the panel_takeover trigger (same logs, same /dial-bridge
        path, same resume behaviour as a tool-triggered bridge)."""
        if self._finalized:
            return False, "the call has already ended"
        if self._vm_mode:
            return False, "the receiver is a voicemail — there is no one to take over from"
        if self.escalated:
            return False, "a connection to Deepak is already in progress for this call"
        if not self._engine_ready or self.engine is None:
            return False, "the call has not connected yet — there is nothing to take over"
        ok = await self._trigger_escalation(
            "Deepak took over from the Command Center",
            "panel_takeover",
            speak_bridge=True,
        )
        return ok, "" if ok else "the bridge to Deepak could not be placed"

    async def _request_typed_email(self) -> dict:
        """D1: text the caller so they can type their email back.
        The result reports Twilio's own verdict — a carrier-filtered
        or failed send is a failure here, never a success story."""
        from .telephony import send_sms

        if not self.packet.phone:
            return {"sent": False, "error": "no phone number on this call"}
        body = build_capture_sms_body(company_named=not bool(self.packet.script))
        if not self.settings.sms_capture_enabled:
            # Config gate (A2P): the offer is not even in the prompts
            # while disabled; if a model calls the tool anyway, the
            # answer is an honest no, never a fake send.
            return {
                "sent": False,
                "error": "typed capture is not enabled on this line yet",
                "note": "Apologize briefly and use the spell-back instead.",
            }
        try:
            res = await send_sms(self.settings, self.packet.phone, body)
        except Exception as exc:
            log.warning("typed-email SMS failed on %s: %s", self.packet.call_id, exc)
            return {
                "sent": False,
                "error": f"text could not be sent ({exc})",
                "note": "Apologize briefly and use the spell-back instead.",
            }
        sent = bool(res.get("sid")) and res.get("status") not in ("failed", "undelivered")
        if self.recorder:
            self.recorder.record_event(
                "typed_email_requested",
                {"sid": res.get("sid"), "status": res.get("status"), "sent": sent},
            )
        return {
            "sent": sent,
            "message_sid": res.get("sid"),
            "status": res.get("status"),
            "error_code": res.get("error_code"),
            "note": (
                "Text sent. Ask them to reply with their email typed, "
                "then call check_typed_capture."
                if sent
                else "The text did not go out. Apologize briefly and "
                "use the spell-back instead."
            ),
        }

    async def _fire_fatal(self, reason: str) -> None:
        """Best-effort rescue when no engine could start: hand the
        live call to the app layer, which redirects it to the
        engine-independent <Say> fallback. Never raises — the caller
        hearing the line is the whole point, and a rescue failure
        must not take the session loop down with it."""
        if self._on_fatal is None:
            return
        try:
            await self._on_fatal(reason)
        except Exception as exc:
            log.error("fatal fallback failed on call %s: %s", self.packet.call_id, exc)

    async def _hangup_after(self, delay: float) -> None:
        await asyncio.sleep(delay)
        if self._hangup_cb is not None:
            try:
                await self._hangup_cb()
            except Exception as exc:  # hangup is best-effort
                log.warning("hangup callback failed: %s", exc)

    # -- escalation (inbound) ---------------------------------------------------

    def _note_prospect_line(self, text: str) -> None:
        """Hard triggers watched on the caller's words."""
        if _HUMAN_RE.search(text):
            asyncio.create_task(
                self._trigger_escalation(
                    "caller asked for a human / Deepak",
                    "hard_trigger:human_request",
                    speak_bridge=True,
                )
            )
            return
        stripped = text.strip()
        if stripped.endswith("?") or re.match(
            r"(?i)^(what|why|how|when|which|who|can|could|do|does|is|are)\b", stripped
        ):
            self._last_question_sig = _question_signature(stripped)

    def _note_vani_line(self, text: str) -> None:
        """'Defeated twice' detection: Vani admits she cannot answer.
        The second admission on the same question — or the second
        admission overall — escalates to Deepak."""
        low = text.lower()
        if not any(marker in low for marker in UNKNOWN_MARKERS):
            return
        self._unknown_total += 1
        sig = self._last_question_sig
        if sig:
            self._unknown_counts[sig] = self._unknown_counts.get(sig, 0) + 1
        if (sig and self._unknown_counts.get(sig, 0) >= 2) or self._unknown_total >= 2:
            asyncio.create_task(
                self._trigger_escalation(
                    "question Vani could not answer (twice)",
                    "hard_trigger:unanswered_twice",
                    speak_bridge=True,
                )
            )

    async def _trigger_escalation(
        self, reason: str, trigger: str, *, speak_bridge: bool = False
    ) -> bool:
        """Fire the app-level escalation (log + Twilio redirect).
        Returns True when the transfer was initiated. When the tool
        path is used, the model has already spoken the bridge line;
        for hard triggers the session speaks it here."""
        if self.escalated or self._on_escalate is None:
            return False
        self.escalated = True
        self.escalation_reason = reason
        self.outcome = "Escalated to Deepak"
        if self.recorder:
            self.recorder.record_event(
                "escalation_requested", {"reason": reason, "trigger": trigger}
            )
        log.info("Escalation on call %s: %s (%s)", self.packet.call_id, reason, trigger)
        if speak_bridge and self.engine is not None:
            try:
                await self.engine.say_exactly(ESCALATION_BRIDGE_LINE)
                await asyncio.sleep(1.2)  # let the line flush before redirect
            except Exception as exc:
                log.warning("bridge line failed on %s: %s", self.packet.call_id, exc)
        try:
            ok = await self._on_escalate(reason, trigger)
        except Exception as exc:
            log.error("escalation callback failed on %s: %s", self.packet.call_id, exc)
            ok = False
        if not ok and self.engine is not None:
            # Redirect could not be placed: fall back gracefully in-call.
            try:
                await self.engine.say_exactly(render_escalation_fallback(self.packet))
            except Exception:
                pass
        return ok

    # -- main loop --------------------------------------------------------------

    async def handle_twilio_ws(self, ws) -> None:
        self._ws = ws
        await ws.accept()
        try:
            while True:
                raw = await ws.receive_text()
                msg = json.loads(raw)
                event = msg.get("event")
                if event == "start":
                    start = msg.get("start", {})
                    self._stream_sid = start.get("streamSid")
                    params = start.get("customParameters", {}) or {}
                    if params.get("call_id"):
                        self.packet.call_id = params["call_id"]
                    # Engine connect runs as a TASK, not inline: the
                    # media loop must keep draining Twilio frames
                    # while the (proxied, multi-second) engine connect
                    # completes. Awaiting it inline stalled the loop,
                    # and the caller's first words then burst into the
                    # agent the moment the greeting started — the
                    # Oct 29 "runs too fast, break, readjust" glitch.
                    # The guarded wrapper stamps _begin_done on EVERY
                    # exit (return, exception, cancel): the voicemail
                    # driver starts only after _begin has run.
                    self._begin_task = asyncio.create_task(self._begin_guarded(ws))
                    # The AMD watcher starts NOW, with the stream —
                    # not after the engine connects. A machine
                    # verdict landing during the multi-second
                    # (proxied) connect engages the hard stop while
                    # the greeting is still streaming, instead of
                    # after it has played into the mailbox greeting
                    # (Heather Trombley, Nov 2). Outbound only.
                    if (
                        not self._inbound
                        and self.amd_getter is not None
                        and self._amd_watcher_task is None
                    ):
                        self._amd_watcher_task = asyncio.create_task(
                            self._amd_watcher()
                        )
                    # The audio-hold clock and its watchdog start
                    # with the stream too: far-end audio is buffered
                    # (see the media branch) until the verdict
                    # resolves the hold, and the watchdog guarantees
                    # a release even if AMD never answers.
                    if self._hold_started_at is None:
                        self._hold_started_at = time.monotonic()
                    if (
                        not self._inbound
                        and self.amd_getter is not None
                        and not self._hold_resolved
                        and self._hold_watchdog_task is None
                    ):
                        self._hold_watchdog_task = asyncio.create_task(
                            self._audio_hold_watchdog()
                        )
                elif event == "media":
                    payload = msg["media"]["payload"]
                    if self._hold_active:
                        # Verdict still pending: the engine hears
                        # NOTHING. Buffer (bounded — drop rather
                        # than burst stale audio past the cap).
                        if len(self._media_buffer) < MEDIA_BUFFER_MAX:
                            self._media_buffer.append(payload)
                    elif self.engine is not None and self._engine_ready:
                        if self._media_buffer or self._flushing_media:
                            # Route through the buffer so a release
                            # flush in progress is never overtaken —
                            # frame order is strict.
                            if len(self._media_buffer) < MEDIA_BUFFER_MAX:
                                self._media_buffer.append(payload)
                            await self._flush_media_buffer()
                        else:
                            await self.engine.send_audio(payload)
                    elif len(self._media_buffer) < MEDIA_BUFFER_MAX:
                        self._media_buffer.append(payload)
                elif event == "stop":
                    break
        except Exception as exc:  # WS disconnect etc.
            log.info("Twilio WS ended for call %s: %s", self.packet.call_id, exc)
        finally:
            if self._begin_task is not None:
                if not self._begin_task.done():
                    self._begin_task.cancel()
                try:
                    await self._begin_task
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    log.error(
                        "session begin failed for call %s: %s",
                        self.packet.call_id, exc,
                    )
            for task in (
                self._amd_watcher_task,
                self._vm_start_task,
                self._hold_watchdog_task,
            ):
                if task is not None and not task.done():
                    task.cancel()
            if self._vm_driver_task is not None:
                if self._vm_redirect_accepted and not self._vm_drop_settled:
                    # The stream closing here is EXPECTED: Twilio
                    # replaced it when it took the redirect, and the
                    # <Say> is still playing into the mailbox. Let
                    # the driver finish its duration-rule wait
                    # (bounded by its own deadline) so the outcome
                    # settles on the /status evidence, not on the
                    # stream's death.
                    remaining = (
                        (self._vm_redirect_mono or time.monotonic())
                        + self._vm_speak_estimate_s
                        + VM_DROP_CONFIRM_MARGIN_S
                        - time.monotonic()
                        + 5.0
                    )
                    try:
                        await asyncio.wait_for(
                            asyncio.shield(self._vm_driver_task),
                            timeout=max(1.0, remaining),
                        )
                    except (asyncio.TimeoutError, asyncio.CancelledError):
                        self._vm_driver_task.cancel()
                    except Exception as exc:  # a driver error must not block finalize
                        log.error(
                            "voicemail driver failed on %s: %s",
                            self.packet.call_id, exc,
                        )
                if not self._vm_driver_task.done():
                    self._vm_driver_task.cancel()
                try:
                    await self._vm_driver_task
                except (asyncio.CancelledError, Exception):
                    pass
            await self._finalize()

    async def _begin_guarded(self, ws) -> None:
        """_begin with the completion stamp the voicemail driver
        waits on — set on every exit path, including cancellation
        (the media loop may cancel _begin when the stream dies)."""
        try:
            await self._begin(ws)
        finally:
            self._begin_done = True

    async def _flush_media_buffer(self) -> None:
        """Replay, in order, the caller audio buffered while the
        engine was connecting or the AMD hold was unresolved.
        Serialized: concurrent callers (the media loop, the hold
        resolver, _begin) share one drain, popping from the head,
        so frame order is never violated."""
        if self._flushing_media:
            return
        self._flushing_media = True
        try:
            while self._media_buffer and self.engine is not None:
                frame = self._media_buffer.pop(0)
                await self.engine.send_audio(frame)
        finally:
            self._flushing_media = False

    async def _begin(self, ws) -> None:
        # Wait briefly for the AMD verdict before choosing the mode —
        # OUTBOUND only. AMD verdicts exist solely for outbound calls
        # placed with async AMD; polling for one on an inbound call
        # burned up to 2 s of dead air before the engine even started
        # connecting (part of the Oct 29 inbound pacing glitch).
        amd = None
        if self.amd_getter is not None and not self._inbound:
            for _ in range(10):
                amd = self.amd_getter()
                if amd is not None:
                    break
                await asyncio.sleep(0.2)
            # A verdict seen here also resolves the audio hold:
            # machine_* discards the buffered far-end audio (the
            # engine connects in voicemail mode and never hears the
            # mailbox greeting); any other verdict releases it.
            if amd is not None and not self._hold_resolved:
                if amd in AMD_HOLD_MACHINE:
                    self._resolve_audio_hold("discarded_machine", amd)
                else:
                    self._resolve_audio_hold("released_verdict", amd)
        # The watcher (started with the media stream) may already
        # have engaged VM mode during this poll — never clobber it.
        # (machine_* decides the pre-connect VM shape; a fax verdict
        # releases the hold above and the call converses normally.)
        self._vm_mode = self._vm_mode or (amd in AMD_HOLD_MACHINE)
        if self._vm_mode and self._vm_verdict_at is None:
            self._vm_verdict_at = time.monotonic()
            if amd in AMD_END_ANSWERS:
                self._vm_amd_end_seen = amd
                self._vm_amd_end_at = self._vm_verdict_at

        if self.engine_override:
            self.engine_name = self.engine_override
        else:
            try:
                self.engine_name = self.router.select()
            except NoEngineAvailable as exc:
                # Every leg is benched (e.g. the one keyed engine died
                # earlier in this process). Record the failure like a
                # connect failure and rescue the caller from silence.
                self.engine_name = "none"
                self.recorder = TranscriptRecorder(
                    self.settings.data_dir, self.packet.call_id, self.packet, self.engine_name
                )
                if amd:
                    self.recorder.record_event("amd", {"answered_by": amd})
                if self._hold_event_pending is not None:
                    self.recorder.record_event("audio_hold", self._hold_event_pending)
                    self._hold_event_pending = None
                self.engine_failed = True
                self.outcome = "No engine available"
                self.recorder.record_event("engine_error", {"error": str(exc)})
                log.error("No engine available for call %s: %s", self.packet.call_id, exc)
                self._started_at = time.monotonic()
                self._started_wall = time.time()
                if self._vm_mode and self._on_vm_drop is not None:
                    # A machine answered and the deterministic drop
                    # is wired: the drop is a Twilio redirect and
                    # needs no engine — the driver (started below)
                    # owns this call's ending. Playing the fallback
                    # line here would speak the apology INTO the
                    # mailbox ahead of the message.
                    self._ensure_vm_driver()
                else:
                    await self._fire_fatal(str(exc))
                return

        self.recorder = TranscriptRecorder(
            self.settings.data_dir, self.packet.call_id, self.packet, self.engine_name
        )
        if amd:
            self.recorder.record_event("amd", {"answered_by": amd})
        if self._vm_switch_amd:
            # The watcher engaged VM mode before this recorder
            # existed (verdict during the connect) — record the
            # switch now so the transcript facts stay complete.
            self.recorder.record_event(
                "amd_voicemail_switch", {"answered_by": self._vm_switch_amd}
            )
            self._vm_switch_amd = None
        if self._hold_event_pending is not None:
            # The audio hold resolved before this recorder existed
            # (verdict during the poll / the watcher) — record the
            # decision now so the transcript facts stay complete.
            self.recorder.record_event("audio_hold", self._hold_event_pending)
            self._hold_event_pending = None

        # Single greeting source: on the Deepgram leg the platform
        # speaks the greeting natively from the agent settings, so
        # the prompt builders are told it is pre-delivered and must
        # not arm the model to speak it a second time. (Script-
        # override prompts stay verbatim — untouched by design.)
        pre_delivered = self.engine_name == "deepgram"

        if self._vm_mode:
            # VOICEMAIL: the armed text is rendered here (standard
            # Section-6 script, or the script override's own
            # voicemail text for custom calls) and the engine
            # connects with an EMPTY greeting + the mute prompt —
            # it is never asked to speak the message. The _vm_driver
            # hands the call to Twilio's own <Say> once the mailbox
            # greeting ends (see the VM constants block). The
            # outcome starts UNCONFIRMED — a drop is claimed only on
            # the carrier duration evidence (see _vm_driver).
            self.outcome = OUTCOME_VM_UNCONFIRMED
            if self.packet.script and self.packet.script.get("voicemail"):
                self._vm_text = self.packet.script["voicemail"]
            elif self.packet.machine_packet:
                # Machine lane: the drop speaks the packet-composed
                # ALERT text (spec §3.5) — the same text /voice-vm
                # renders for this call.
                self._vm_text = render_alert_voicemail(
                    self.packet.machine_packet, self.settings.twilio_number
                )
            else:
                self._vm_text = render_voicemail(self.packet)
            system_prompt = VM_MUTE_PROMPT
            greeting = ""
        elif self._inbound:
            system_prompt, greeting = self._inbound_prompt_and_greeting(pre_delivered)
        elif self.packet.machine_packet:
            # MACHINE LANE, outbound alert call (Nov 3, 2026): the
            # six-beat alert flow from the machine packet — never the
            # SDR campaign script (see prompts.build_alert_system_
            # prompt and the machine-lane spec §3.5).
            system_prompt = build_alert_system_prompt(
                self.packet.machine_packet,
                ask_platform=ask_available(self.packet, self.settings),
            )
            greeting = render_alert_opener(self.packet.machine_packet)
        elif self.packet.script:
            # Per-call script override: use the armed prompt + greeting
            # VERBATIM. On a post-escalation resume segment, open with
            # the standard (company-neutral) resume/fallback lines.
            system_prompt = self.packet.script.get("system_prompt", "")
            if self.packet.inbound_resume == "connected":
                greeting = ESCALATION_RESUME_LINE
            elif self.packet.inbound_resume == "no_answer":
                greeting = render_escalation_fallback(self.packet)
            else:
                greeting = self.packet.script.get("greeting", "")
        else:
            system_prompt = build_system_prompt(
                self.packet,
                greeting_pre_delivered=pre_delivered,
                sms_capture_enabled=self.settings.sms_capture_enabled,
            )
            if self.packet.inbound_resume == "connected":
                # Post-bridge segment of a standard outbound call:
                # Deepak just spoke with the prospect — wrap up, do
                # not re-deliver the opener.
                greeting = ESCALATION_RESUME_LINE
            elif self.packet.inbound_resume == "no_answer":
                greeting = render_escalation_fallback(self.packet)
            else:
                from .prompts import render_opener

                greeting = render_opener(self.packet)

        engine_cls = ENGINE_CLASSES[self.engine_name]
        self.engine = engine_cls(self.settings, self._callbacks(ws))
        connected_voicemail = self._vm_mode
        try:
            await self.engine.connect(
                self.packet,
                system_prompt,
                greeting,
                mode="voicemail" if connected_voicemail else "live",
            )
            if self._vm_mode and connected_voicemail:
                # Connected already muted (empty greeting + mute
                # prompt) — no UpdatePrompt needed.
                self._vm_mute_applied = True
            elif self._vm_mode:
                # The verdict landed DURING the connect: the engine
                # came up live. Muzzle it BEFORE any buffered caller
                # audio is released into it below.
                await self._apply_vm_mute()
            # Settle, then release the caller's buffered audio in
            # order: the media path and the greeting establish first,
            # so the conversation starts stable instead of colliding
            # with the greeting (Oct 29 pacing fix). UNLESS the AMD
            # hold is still unresolved — then the engine keeps
            # hearing nothing until the verdict lands (the hold
            # resolver flushes on a release; a machine verdict
            # discards the buffer unseen).
            try:
                await asyncio.sleep(STREAM_SETTLE_S)
                if not self._hold_active:
                    await self._flush_media_buffer()
            except Exception as exc:  # a flush hiccup must not kill a live call
                log.warning("media flush after connect failed on %s: %s", self.packet.call_id, exc)
            self._engine_ready = True
            if self._vm_mode:
                if self._vm_connected_at is None:
                    self._vm_connected_at = time.monotonic()
                self._ensure_vm_driver()
        except Exception as exc:
            self.engine_failed = True
            self.outcome = "Engine connect failed"
            self.router.bench(self.engine_name, str(exc))
            self.recorder.record_event("engine_error", {"error": str(exc)})
            log.error("Engine %s connect failed: %s", self.engine_name, exc)
            if self._vm_mode and self._on_vm_drop is not None:
                # Same rule as the no-engine path: a machine
                # answered and the drop needs no engine — let the
                # driver redirect instead of playing the fallback
                # apology into the mailbox.
                log.info(
                    "voicemail call %s: engine connect failed — the "
                    "Twilio drop proceeds without it",
                    self.packet.call_id,
                )
                self._ensure_vm_driver()
            else:
                await self._fire_fatal(str(exc))
        self._started_at = time.monotonic()
        self._started_wall = time.time()
        # Late-AMD watcher: verdicts that arrive after the
        # pre-connect poll (or during the multi-second engine
        # connect) must still engage voicemail mode — the Marty
        # Price race. Outbound only; inbound calls have no AMD.
        # (The watcher is normally started with the media stream in
        # handle_twilio_ws; this is the backstop.)
        if (
            not self._inbound
            and self.amd_getter is not None
            and not self._vm_mode
            and self._amd_watcher_task is None
        ):
            self._amd_watcher_task = asyncio.create_task(self._amd_watcher())

    def _inbound_prompt_and_greeting(
        self, greeting_pre_delivered: bool = False
    ) -> tuple[str, str]:
        """Inbound: build the prompt from the recognition record merged
        into the packet, and pick the opening line for this segment
        (fresh answer vs. resume after an escalation attempt)."""
        if self.packet.customer:
            # MACHINE LANE, inbound (Nov 3, 2026): the caller is a
            # REGISTERED CUSTOMER — the recognized-account fork
            # (spec §4), answered from the registry record + the
            # newest pushed snapshot, never the SDR callback flow.
            resume = self.packet.inbound_resume
            system_prompt = build_customer_inbound_system_prompt(
                self.packet.customer,
                self.packet.account_snapshot,
                time_a=self.packet.time_a,
                time_b=self.packet.time_b,
                greeting_pre_delivered=greeting_pre_delivered,
                sms_capture_enabled=self.settings.sms_capture_enabled,
                ask_platform=ask_available(self.packet, self.settings),
            )
            if resume == "no_answer":
                greeting = render_escalation_fallback(self.packet)
            elif resume == "connected":
                greeting = ESCALATION_RESUME_LINE
            else:
                greeting = render_customer_inbound_greeting(self.packet.customer)
            return system_prompt, greeting
        from .contacts import ContactRecord, HistoryEntry

        rec = None
        if self.packet.contact:
            raw = dict(self.packet.contact)
            hist = [HistoryEntry(**h) for h in raw.pop("history", [])]
            rec = ContactRecord(**raw)
            rec.history = hist
        resume = self.packet.inbound_resume
        system_prompt = build_inbound_system_prompt(
            rec,
            time_a=self.packet.time_a,
            time_b=self.packet.time_b,
            resume_mode=resume,
            greeting_pre_delivered=greeting_pre_delivered,
            sms_capture_enabled=self.settings.sms_capture_enabled,
        )
        if resume == "no_answer":
            greeting = render_escalation_fallback(self.packet)
        elif resume == "connected":
            greeting = ESCALATION_RESUME_LINE
        elif rec is not None:
            greeting = render_inbound_greeting(rec)
        else:
            greeting = INBOUND_GREETING_UNKNOWN
        return system_prompt, greeting

    async def _finalize(self) -> None:
        if self._finalized:
            return
        self._finalized = True
        if self.engine is not None:
            try:
                await self.engine.close()
            except Exception:
                pass
        if self._vm_mode:
            # Settle the voicemail outcome honestly: the drop's
            # carrier proof (redirect accepted + the call outlasted
            # the message) beats everything; a full mailbox heard
            # before any redirect proof beats the unconfirmed label;
            # a redirect that was accepted but never proven stays
            # unconfirmed — never a drop. An engine failure does NOT
            # mask a settled drop outcome: since Nov 3 the drop is a
            # Twilio redirect and never depended on the engine. It
            # masks only the case where no drop was attempted at all
            # (the engine outcome then stands, as before).
            if self._vm_delivered:
                self.outcome = OUTCOME_VM_DROPPED
            elif self._vm_mailbox_full:
                self.outcome = OUTCOME_VM_MAILBOX_FULL
            elif self._vm_redirect_accepted:
                self.outcome = OUTCOME_VM_UNCONFIRMED
            elif not self.engine_failed:
                self.outcome = OUTCOME_VM_UNCONFIRMED
        if self._panel_stop and not self._vm_delivered and not self.outcome.startswith("Booked"):
            # Panel stop (Deepak, live console): the call ended
            # because he ended it — unless the voicemail had already
            # truly dropped or a booking had already landed, in
            # which case those facts stand.
            self.outcome = OUTCOME_PANEL_STOP
        if self.recorder is None or self._started_at is None:
            return
        minutes = max(0.0, (time.monotonic() - self._started_at) / 60.0)
        # A connect-failed (or never-selected) call consumed no engine
        # minutes; still log it at 0 minutes so the failure is visible
        # in the usage record.
        billable = (
            0.0
            if self.outcome in ("Engine connect failed", "No engine available")
            else minutes
        )
        result = self.router.record_call(
            engine=self.engine_name,
            minutes=billable,
            notes=f"call {self.packet.call_id} outcome={self.outcome}",
        )
        if self._vm_mode:
            # The voicemail ledger for this call, in the transcript
            # facts: the frame-tagging counts (forwarded / injected
            # / dropped / leaked — the leak tripwire; any nonzero
            # leak is a code defect, see _note_vm_own_line) merged
            # with the drop facts (delivered_via / voice / trigger /
            # estimate + actuals) the driver recorded.
            self.recorder.record_event(
                "vm_audio",
                {
                    "forwarded_frames": self._vm_forwarded_frames,
                    "injected_frames": self._vm_injected_frames,
                    "dropped_frames": self._vm_dropped_frames,
                    "leaked_frames": self._vm_leaked_frames,
                    **self._vm_drop_facts,
                },
            )
        self.recorder.close(
            self.outcome, billable, result["est_cost"], result["credit_source"]
        )
        # Auto-draft on voicemail failure (Deepak, Nov 2: "auto-draft
        # on voicemail failure, I approve each send"): when this
        # outbound call ends with no voicemail landed, compose ONE
        # follow-up email draft for the contact (vani/email_drafts).
        # The drafting is automatic; the send never is — the draft
        # waits for Deepak's approval in the Command Center. Every
        # guard (outbound only, failure outcomes only, never trials,
        # never dry-run, dedupe) lives in maybe_create_for_session.
        # A failure here must never break call finalization.
        # MACHINE LANE calls never spawn SDR drafts (Nov 3, 2026):
        # a customer's failed alert call is reported to the PLATFORM
        # via the outcome callback, not drafted into the SDR email
        # queue.
        if self.packet.machine_packet or self.packet.customer:
            return
        try:
            from . import email_drafts

            email_drafts.maybe_create_for_session(
                self.settings.data_dir,
                pkt=self.packet,
                call_id=self.packet.call_id,
                outcome=self.outcome,
                vm_text=self._vm_text,
                is_trial=normalize_phone(self.packet.phone)
                == normalize_phone(self.settings.test_contact_phone),
            )
        except Exception:
            log.exception(
                "email-draft auto-create failed for call %s", self.packet.call_id
            )
