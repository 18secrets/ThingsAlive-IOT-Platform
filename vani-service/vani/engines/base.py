"""Pluggable conversation engines.

Every engine speaks the same contract to the session layer:
- audio in/out is Twilio Media Streams format (base64 μ-law 8 kHz);
  each adapter converts to/from its own native format internally.
- the engine reports transcripts, tool calls, and errors through
  EngineCallbacks; tool calls are awaited and the engine forwards the
  result to its model in its own protocol.
"""
from __future__ import annotations

import audioop
import base64
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Awaitable, Callable

from ..context import ContextPacket

# --- Twilio μ-law helpers ----------------------------------------------------

def mulaw_b64_to_pcm16(data_b64: str, out_rate: int = 16000) -> bytes:
    raw = base64.b64decode(data_b64)
    pcm8 = audioop.ulaw2lin(raw, 2)
    if out_rate == 8000:
        return pcm8
    converted, _ = audioop.ratecv(pcm8, 2, 1, 8000, out_rate, None)
    return converted


def pcm16_to_mulaw_b64(pcm: bytes, in_rate: int = 24000) -> str:
    if in_rate != 8000:
        pcm, _ = audioop.ratecv(pcm, 2, 1, in_rate, 8000, None)
    return base64.b64encode(audioop.lin2ulaw(pcm, 2)).decode("ascii")


def mulaw_b64_to_bytes(data_b64: str) -> bytes:
    return base64.b64decode(data_b64)


def bytes_to_mulaw_b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


# --- Shared booking tool declaration -----------------------------------------

BOOK_MEETING_TOOL = {
    "name": "book_meeting",
    "description": (
        "Book the 20-minute meeting between the prospect and Deepak Panguluri, "
        "CTO of Things Alive. Call this ONLY after you have spelled the "
        "prospect's name and email back to them letter-by-letter and they "
        "have explicitly confirmed both — pass the confirmed name as "
        "prospect_name and name_confirmed/email_confirmed as true; an "
        "unconfirmed booking is refused. Pass chosen_time exactly as the "
        "offered words (e.g. 'tomorrow at 2:30 PM CT'); never convert it "
        "into a date yourself. The result's invite_status is 'sent' only "
        "when a real calendar invite actually went out; when it is "
        "'pending', the time is held and the invite will be confirmed by "
        "email — confirm it to the prospect in those words."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "chosen_time": {
                "type": "string",
                "description": "The exact time the prospect chose, in the exact words offered.",
            },
            "prospect_email": {
                "type": "string",
                "description": (
                    "Email for the invite, as spelled back and confirmed on "
                    "the call. Use the email from the call context only if "
                    "the prospect confirmed it the same way."
                ),
            },
            "prospect_name": {
                "type": "string",
                "description": (
                    "The prospect's name exactly as spelled back and "
                    "confirmed on the call (names are misheard constantly — "
                    "never book under an unconfirmed hearing)."
                ),
            },
            "name_confirmed": {
                "type": "boolean",
                "description": (
                    "True only after you spelled the name back "
                    "letter-by-letter and the prospect explicitly said yes."
                ),
            },
            "email_confirmed": {
                "type": "boolean",
                "description": (
                    "True only after you spelled the email back "
                    "letter-by-letter and the prospect explicitly said yes."
                ),
            },
        },
        "required": ["chosen_time", "name_confirmed", "email_confirmed"],
    },
}


# --- Typed email capture tools (section D1) ---------------------------------
# Voice spelling is the fallback; a typed address is the primary
# capture. The session sends/checks real SMS via the Twilio number.

REQUEST_TYPED_EMAIL_TOOL = {
    "name": "request_typed_email",
    "description": (
        "Text the caller from the Things Alive number so they can reply "
        "with their email address TYPED instead of spelling it aloud. "
        "Call this when the caller accepts the typed option, or when "
        "spelling an email by voice is failing. If the result says the "
        "text could not be sent, fall back to the spell-back without "
        "commenting on the failure beyond a brief apology."
    ),
    "parameters": {"type": "object", "properties": {}, "required": []},
}

CHECK_TYPED_CAPTURE_TOOL = {
    "name": "check_typed_capture",
    "description": (
        "Check whether the caller has replied to the text with their "
        "typed email address. A typed address replaces anything heard "
        "by voice — use it for the invite. Call this after the caller "
        "says they have replied, and once more right before booking."
    ),
    "parameters": {"type": "object", "properties": {}, "required": []},
}


# --- Shared tool declarations -------------------------------------------------

ESCALATE_TOOL = {
    "name": "escalate_to_deepak",
    "description": (
        "Connect the caller LIVE to Deepak Panguluri by phone, right now. "
        "Call this when the caller asks for Deepak or for a human, or when "
        "a question defeats you a second time. Say the bridging line first "
        "(\"Let me connect you to Deepak directly — one moment.\"), then "
        "call this immediately and stop speaking."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "reason": {
                "type": "string",
                "description": "Why the escalation is happening, in a few words.",
            },
        },
        "required": ["reason"],
    },
}


@dataclass
class EngineCallbacks:
    audio_out: Callable[[str], Awaitable[None]]  # base64 μ-law frame -> Twilio
    transcript: Callable[[str, str, bool], Awaitable[None]]  # role, text, final
    tool_call: Callable[[str, dict, str], Awaitable[dict]]  # name, args, call_id
    error: Callable[[Exception], Awaitable[None]]
    # Barge-in hook (Nov 2): fired when the caller starts speaking
    # while agent audio may still be playing out downstream, so the
    # session can flush the playout buffer and the agent yields
    # promptly. Optional — engines that cannot detect caller speech
    # onset simply never fire it.
    user_started_speaking: Callable[[], Awaitable[None]] | None = None
    # Marked injection channel (Nov 2 — frame tagging): an engine
    # that can attribute the audio frames OF a say_exactly utterance
    # emits exactly those frames here, and everything else through
    # audio_out. The session's Twilio writer forwards ONLY frames
    # from this channel while voicemail mode is active, so in VM
    # mode conversational audio cannot reach the far end by
    # construction — no gate timing involved. An engine that cannot
    # attribute injection audio leaves its frames on audio_out; in
    # VM mode those frames are dropped, so its voicemail drops fail
    # closed (unconfirmed) rather than ever leaking.
    audio_out_injected: Callable[[str], Awaitable[None]] | None = None


class EngineError(RuntimeError):
    pass


class ConversationEngine(ABC):
    name: str = "base"

    def __init__(self, settings, callbacks: EngineCallbacks):
        self.settings = settings
        self.cb = callbacks

    @abstractmethod
    async def connect(
        self,
        packet: ContextPacket,
        system_prompt: str,
        greeting: str,
        mode: str = "live",  # "live" | "voicemail"
    ) -> None:
        raise NotImplementedError

    @abstractmethod
    async def send_audio(self, frame_b64: str) -> None:
        raise NotImplementedError

    @abstractmethod
    async def say_exactly(self, text: str) -> None:
        """Speak one exact line (used for injected/scripted lines).

        Frame-tagging contract: the frames OF this utterance must
        be emitted through callbacks.audio_out_injected when that
        callback is set; all other agent audio goes through
        callbacks.audio_out. The session forwards only tagged
        frames in voicemail mode, so an adapter that routes this
        utterance's audio through the plain channel makes its
        voicemail drops fail closed (dropped by the writer) —
        never leaked, never delivered."""
        raise NotImplementedError

    async def mute(self) -> None:
        """Suppress further generation (the voicemail hard-stop: an
        AMD machine verdict landed mid-call and the think layer must
        go silent). Engines that can muzzle their think layer
        override this. The session's audio gate is the enforcement
        and never depends on the model obeying — this is the
        source-side suppressor layered on top of it."""
        return None

    @abstractmethod
    async def close(self) -> None:
        raise NotImplementedError
