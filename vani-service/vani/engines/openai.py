"""OpenAI Realtime adapter — router leg #3, final failover.

Audio: Realtime supports g711_ulaw natively, so Twilio frames pass
through untouched. Implemented against openai 3.41.0
(client.realtime.connect); NOT yet exercised against the live API
(no OPENAI_API_KEY exists yet) — see README "What's real".
"""
from __future__ import annotations

import asyncio
import json
import logging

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
)

log = logging.getLogger("vani.engine.openai")


class OpenAIEngine(ConversationEngine):
    name = "openai"

    def __init__(self, settings, callbacks):
        super().__init__(settings, callbacks)
        self._conn = None
        self._cm = None
        self._recv_task: asyncio.Task | None = None
        self._closed = False

    async def connect(self, packet, system_prompt, greeting, mode="live"):
        if not self.settings.openai_api_key:
            raise EngineError("OPENAI_API_KEY is not set")
        from openai import AsyncOpenAI

        client = AsyncOpenAI(api_key=self.settings.openai_api_key)
        self._cm = client.realtime.connect(model=self.settings.openai_model)
        try:
            self._conn = await self._cm.__aenter__()
        except Exception as exc:
            raise EngineError(f"OpenAI Realtime connect failed: {exc}") from exc
        await self._conn.session.update(
            session={
                "instructions": system_prompt,
                "voice": self.settings.openai_voice,
                "input_audio_format": "g711_ulaw",
                "output_audio_format": "g711_ulaw",
                "input_audio_transcription": {"model": "whisper-1"},
                "turn_detection": {"type": "server_vad"},
                "tools": [
                    {
                        "type": "function",
                        "name": BOOK_MEETING_TOOL["name"],
                        "description": BOOK_MEETING_TOOL["description"],
                        "parameters": BOOK_MEETING_TOOL["parameters"],
                    },
                    {
                        "type": "function",
                        "name": ESCALATE_TOOL["name"],
                        "description": ESCALATE_TOOL["description"],
                        "parameters": ESCALATE_TOOL["parameters"],
                    },
                    {
                        "type": "function",
                        "name": REQUEST_TYPED_EMAIL_TOOL["name"],
                        "description": REQUEST_TYPED_EMAIL_TOOL["description"],
                        "parameters": REQUEST_TYPED_EMAIL_TOOL["parameters"],
                    },
                    {
                        "type": "function",
                        "name": CHECK_TYPED_CAPTURE_TOOL["name"],
                        "description": CHECK_TYPED_CAPTURE_TOOL["description"],
                        "parameters": CHECK_TYPED_CAPTURE_TOOL["parameters"],
                    },
                ] + (
                    [
                        {
                            "type": "function",
                            "name": ASK_PLATFORM_TOOL["name"],
                            "description": ASK_PLATFORM_TOOL["description"],
                            "parameters": ASK_PLATFORM_TOOL["parameters"],
                        }
                    ]
                    if ask_available(packet, self.settings)
                    else []
                ),
                "tool_choice": "auto",
            }
        )
        self._recv_task = asyncio.create_task(self._receive_loop())
        await self.say_exactly(greeting)

    async def _receive_loop(self) -> None:
        try:
            async for event in self._conn:
                if self._closed:
                    break
                etype = getattr(event, "type", "")
                if etype == "response.output_audio.delta":
                    await self.cb.audio_out(event.delta)
                elif etype == "response.output_audio_transcript.done":
                    await self.cb.transcript("vani", event.transcript, True)
                elif etype == "conversation.item.input_audio_transcription.completed":
                    await self.cb.transcript("prospect", event.transcript, True)
                elif etype == "response.function_call_arguments.done":
                    try:
                        args = json.loads(event.arguments or "{}")
                    except json.JSONDecodeError:
                        args = {}
                    result = await self.cb.tool_call(event.name, args, event.call_id)
                    await self._conn.conversation.item.create(
                        item={
                            "type": "function_call_output",
                            "call_id": event.call_id,
                            "output": json.dumps(result),
                        }
                    )
                    await self._conn.response.create()
                elif etype == "error":
                    await self.cb.error(
                        EngineError(f"OpenAI Realtime error event: {event}")
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._closed:
                await self.cb.error(EngineError(f"OpenAI receive loop: {exc}"))

    async def send_audio(self, frame_b64: str) -> None:
        if self._conn is not None:
            await self._conn.input_audio_buffer.append(audio=frame_b64)

    async def say_exactly(self, text: str) -> None:
        text = clean_for_speech(text)
        if self._conn is not None:
            await self._conn.response.create(
                response={
                    "instructions": (
                        "Say the following exactly, word for word, and nothing "
                        f"else:\n\"{text}\""
                    )
                }
            )

    async def close(self) -> None:
        self._closed = True
        if self._recv_task:
            self._recv_task.cancel()
        if self._cm is not None:
            try:
                await self._cm.__aexit__(None, None, None)
            except Exception:
                pass
        self._conn = None
