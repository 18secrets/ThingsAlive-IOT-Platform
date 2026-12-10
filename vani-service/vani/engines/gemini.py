"""Gemini Live adapter (google-genai SDK) — router leg #1, standing default.

Audio: Twilio μ-law 8 kHz -> PCM16 16 kHz in; Gemini PCM 24 kHz -> μ-law out.
Transcripts come from the Live API's input/output audio transcription.
Implemented against google-genai 2.33.0; NOT yet exercised against the
live API (no GEMINI_API_KEY exists yet) — see README "What's real".
"""
from __future__ import annotations

import asyncio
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
    mulaw_b64_to_pcm16,
    pcm16_to_mulaw_b64,
)

log = logging.getLogger("vani.engine.gemini")


class GeminiEngine(ConversationEngine):
    name = "gemini"

    def __init__(self, settings, callbacks):
        super().__init__(settings, callbacks)
        self._session = None
        self._cm = None
        self._recv_task: asyncio.Task | None = None
        self._closed = False

    async def connect(self, packet, system_prompt, greeting, mode="live"):
        if not self.settings.gemini_api_key:
            raise EngineError("GEMINI_API_KEY is not set")
        from google import genai
        from google.genai import types

        client = genai.Client(api_key=self.settings.gemini_api_key)
        decl = types.FunctionDeclaration(
            name=BOOK_MEETING_TOOL["name"],
            description=BOOK_MEETING_TOOL["description"],
            parameters=types.Schema(
                type="OBJECT",
                properties={
                    "chosen_time": types.Schema(
                        type="STRING", description="The exact time the prospect chose, as offered."
                    ),
                    "prospect_email": types.Schema(
                        type="STRING", description="Email for the invite."
                    ),
                    "prospect_name": types.Schema(
                        type="STRING", description="The prospect's name as spelled back and confirmed."
                    ),
                    "name_confirmed": types.Schema(
                        type="BOOLEAN", description="True after the name spell-back got an explicit yes."
                    ),
                    "email_confirmed": types.Schema(
                        type="BOOLEAN", description="True after the email spell-back got an explicit yes."
                    ),
                },
                required=["chosen_time", "name_confirmed", "email_confirmed"],
            ),
        )
        typed_request_decl = types.FunctionDeclaration(
            name=REQUEST_TYPED_EMAIL_TOOL["name"],
            description=REQUEST_TYPED_EMAIL_TOOL["description"],
            parameters=types.Schema(type="OBJECT", properties={}),
        )
        typed_check_decl = types.FunctionDeclaration(
            name=CHECK_TYPED_CAPTURE_TOOL["name"],
            description=CHECK_TYPED_CAPTURE_TOOL["description"],
            parameters=types.Schema(type="OBJECT", properties={}),
        )
        escalate_decl = types.FunctionDeclaration(
            name=ESCALATE_TOOL["name"],
            description=ESCALATE_TOOL["description"],
            parameters=types.Schema(
                type="OBJECT",
                properties={
                    "reason": types.Schema(
                        type="STRING", description="Why the escalation is happening, in a few words."
                    ),
                },
                required=["reason"],
            ),
        )
        declarations = [decl, escalate_decl, typed_request_decl, typed_check_decl]
        if ask_available(packet, self.settings):
            declarations.append(
                types.FunctionDeclaration(
                    name=ASK_PLATFORM_TOOL["name"],
                    description=ASK_PLATFORM_TOOL["description"],
                    parameters=types.Schema(
                        type="OBJECT",
                        properties={
                            "question": types.Schema(
                                type="STRING",
                                description="The customer's question, in their own words.",
                            ),
                        },
                        required=["question"],
                    ),
                )
            )
        config = types.LiveConnectConfig(
            response_modalities=["AUDIO"],
            system_instruction=system_prompt,
            speech_config=types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(
                        voice_name=self.settings.gemini_voice
                    )
                )
            ),
            tools=[types.Tool(function_declarations=declarations)],
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
        )
        self._cm = client.aio.live.connect(model=self.settings.gemini_model, config=config)
        try:
            self._session = await self._cm.__aenter__()
        except Exception as exc:  # connection/auth failure -> router benches us
            raise EngineError(f"Gemini Live connect failed: {exc}") from exc
        self._recv_task = asyncio.create_task(self._receive_loop())
        # Kick off the call: the model opens with the approved greeting, verbatim.
        await self.say_exactly(greeting)

    async def _receive_loop(self) -> None:
        from google.genai import types

        try:
            while not self._closed:
                async for response in self._session.receive():
                    if self._closed:
                        break
                    sc = getattr(response, "server_content", None)
                    if sc is not None:
                        it = getattr(sc, "input_transcription", None)
                        if it is not None and getattr(it, "text", None):
                            await self.cb.transcript(
                                "prospect", it.text, bool(getattr(sc, "turn_complete", False))
                            )
                        ot = getattr(sc, "output_transcription", None)
                        if ot is not None and getattr(ot, "text", None):
                            await self.cb.transcript(
                                "vani", ot.text, bool(getattr(sc, "turn_complete", False))
                            )
                        turn = getattr(sc, "model_turn", None)
                        if turn is not None:
                            for part in turn.parts or []:
                                data = getattr(part, "inline_data", None)
                                if data is not None and data.data:
                                    await self.cb.audio_out(
                                        pcm16_to_mulaw_b64(data.data, in_rate=24000)
                                    )
                    tc = getattr(response, "tool_call", None)
                    if tc is not None and tc.function_calls:
                        responses = []
                        for fc in tc.function_calls:
                            result = await self.cb.tool_call(
                                fc.name, dict(fc.args or {}), fc.id or fc.name
                            )
                            responses.append(
                                types.FunctionResponse(
                                    id=fc.id, name=fc.name, response=result
                                )
                            )
                        await self._session.send_tool_response(
                            function_responses=responses
                        )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._closed:
                await self.cb.error(EngineError(f"Gemini receive loop: {exc}"))

    async def send_audio(self, frame_b64: str) -> None:
        if self._session is None:
            return
        from google.genai import types

        pcm = mulaw_b64_to_pcm16(frame_b64, out_rate=16000)
        await self._session.send_realtime_input(
            audio=types.Blob(data=pcm, mime_type="audio/pcm;rate=16000")
        )

    async def say_exactly(self, text: str) -> None:
        text = clean_for_speech(text)
        if self._session is None:
            return
        from google.genai import types

        await self._session.send_client_content(
            turns=types.Content(
                role="user",
                parts=[
                    types.Part(
                        text=(
                            "Begin now. Say the following exactly, word for word, "
                            f"and nothing else:\n\"{text}\""
                        )
                    )
                ],
            ),
            turn_complete=True,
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
        self._session = None
