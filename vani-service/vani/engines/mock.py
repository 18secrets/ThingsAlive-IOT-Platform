"""MockEngine — a deterministic, network-free engine for smoke tests.

NOT a router leg and never used on a real call. It walks the approved
script beats through the real session plumbing (context packet ->
prompt -> booking tool -> transcript -> usage log) so the pipeline
can be verified end-to-end without credentials:

  vani opener -> prospect consent -> picture -> discovery ->
  prospect agrees -> offer -> prospect picks time A ->
  book_meeting tool call -> booked confirmation.
"""
from __future__ import annotations

import asyncio
import base64

from ..context import ContextPacket
from ..prompts import (
    BOOKED_CONFIRM,
    BOOKED_CONFIRM_PENDING,
    _fmt,
    render_discovery,
    render_offer,
    render_picture,
)
from .base import ConversationEngine

_SILENCE_FRAME = base64.b64encode(b"\xff" * 160).decode("ascii")  # 20 ms μ-law


def _spell_letters(word: str) -> str:
    return "-".join(c.upper() for c in word if c.isalnum())


class MockEngine(ConversationEngine):
    name = "mock"

    def __init__(self, settings, callbacks):
        super().__init__(settings, callbacks)
        self._task: asyncio.Task | None = None
        self._packet: ContextPacket | None = None
        self._mode = "live"
        self.frames_received = 0
        self.muted = False  # mute() called (voicemail hard-stop)
        self.booking_result: dict | None = None
        # Every connect() call's arguments, for test assertions.
        self.connect_calls: list[dict] = []

    async def connect(self, packet, system_prompt, greeting, mode="live"):
        self._packet = packet
        self._mode = mode
        self._greeting = greeting
        self.connect_calls.append(
            {"system_prompt": system_prompt, "greeting": greeting, "mode": mode}
        )
        self._task = asyncio.create_task(self._run())

    async def _speak(self, text: str) -> None:
        await self._speak_tagged(text, injected=False)

    async def _speak_injected(self, text: str) -> None:
        """Speak through the marked injection channel — the frames
        a say_exactly delivery is made of (frame tagging, Nov 2)."""
        await self._speak_tagged(text, injected=True)

    async def _speak_tagged(self, text: str, *, injected: bool) -> None:
        await self.cb.transcript("vani", text, True)
        out = self.cb.audio_out
        if injected and getattr(self.cb, "audio_out_injected", None) is not None:
            out = self.cb.audio_out_injected
        for _ in range(3):
            await out(_SILENCE_FRAME)
            await asyncio.sleep(0.01)

    async def _listen(self, text: str) -> None:
        await self.cb.transcript("prospect", text, True)
        await asyncio.sleep(0.01)

    async def _run(self) -> None:
        pkt = self._packet
        assert pkt is not None
        if self._mode == "voicemail":
            # Deterministic VM path: the mock generates NOTHING. The
            # session driver hands the call to Twilio's <Say> for
            # the drop (tests wire a fake on_vm_drop redirect).
            return
        await self._speak(self._greeting)  # greeting == approved opener
        await self._listen("Yes, that's fine, go ahead.")
        await self._speak(render_picture(pkt))
        await self._speak(render_discovery(pkt))
        await self._listen("Honestly, yes — that side of the operation is a live problem.")
        await self._speak(render_offer(pkt))
        await self._listen("The first time works for me.")
        # Spell-back beat (mandatory since Oct 29): name + email are
        # spelled back letter-by-letter and confirmed before booking.
        await self._speak(
            "Let me spell that back to be sure I have it exactly right: "
            f"{_spell_letters(pkt.first_name)} — and the email, "
            f"{pkt.email.replace('@', ' at ').replace('.', ' dot ')}. "
            "Did I get both exactly right?"
        )
        await self._listen("Yes, that's exactly right.")
        result = await self.cb.tool_call(
            "book_meeting",
            {
                "chosen_time": pkt.time_a,
                "prospect_email": pkt.email,
                "prospect_name": pkt.contact_name,
                "name_confirmed": True,
                "email_confirmed": True,
            },
            "mock-call-1",
        )
        self.booking_result = result
        if result.get("invite_status") == "sent":
            await self._speak(_fmt(BOOKED_CONFIRM, pkt))
        else:
            await self._speak(_fmt(BOOKED_CONFIRM_PENDING, pkt))

    async def send_audio(self, frame_b64: str) -> None:
        self.frames_received += 1

    async def say_exactly(self, text: str) -> None:
        await self._speak_injected(text)

    async def mute(self) -> None:
        self.muted = True

    async def wait_done(self, timeout: float = 10.0) -> None:
        if self._task:
            await asyncio.wait_for(self._task, timeout)

    async def close(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
