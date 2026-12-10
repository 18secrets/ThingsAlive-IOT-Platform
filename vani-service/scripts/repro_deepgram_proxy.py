#!/usr/bin/env python3
"""Reproduction / proof script for the Deepgram Voice Agent connect
failure in this sandbox (SSL WRONG_VERSION_NUMBER) and its proxy fix.

Modes:
  adapter   Drive the service's real DeepgramEngine.connect() exactly
            as CallSession does. Pre-fix this fails with
            [SSL: WRONG_VERSION_NUMBER]; post-fix it must succeed.
  manual    Replicate the adapter's SDK calls by hand, twice:
            (a) plain AsyncDeepgramClient (no transport factory) —
                the failing baseline;
            (b) the same client + the proxied async transport
                factory — must open the agent websocket, receive
                Welcome, and get SettingsApplied.

No phone calls. Success bar: agent websocket opens and Settings are
applied. Prints NO secret or proxy-credential values (proxy shown as
host:port only).

Run from the service root with the service env:
    set -a; . ./.env; set +a
    python3 scripts/repro_deepgram_proxy.py manual
    python3 scripts/repro_deepgram_proxy.py adapter
"""
from __future__ import annotations

import asyncio
import os
import sys
from urllib.parse import urlparse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


def _redacted_proxy_note(proxy: str | None) -> str:
    if not proxy:
        return "direct (no proxy)"
    u = urlparse(proxy)
    return f"via proxy {u.hostname}:{u.port}"


# --- the proxied transport (same design as vani/proxy_transport.py) ---------


def _proxy_url_for(url: str) -> str | None:
    host = (urlparse(url).hostname or "").lower()
    no_proxy = os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or ""
    for entry in no_proxy.split(","):
        e = entry.strip().strip("[]").split(":")[0].lower()
        if e and (host == e or host.endswith("." + e)):
            return None
    for var in ("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"):
        val = os.environ.get(var)
        if val:
            return val
    return None


class _LazyProxiedTransport:
    """AsyncTransport: lazily opens websockets' modern asyncio client
    with an explicit proxy (the SDK's factory is called synchronously,
    so the connection is established on first send/recv)."""

    def __init__(self, url: str, headers: dict):
        self._url = url
        self._headers = headers
        self._ws = None

    async def _ensure(self):
        if self._ws is None:
            from websockets.asyncio.client import connect

            proxy = _proxy_url_for(self._url)
            self._ws = await connect(
                self._url,
                additional_headers=self._headers,
                proxy=proxy,
                open_timeout=60,  # Deepgram agent accept measured up to ~13s+
            )
        return self._ws

    async def send(self, data) -> None:
        await (await self._ensure()).send(data)

    async def recv(self):
        return await (await self._ensure()).recv()

    def __aiter__(self):
        return self._aiter()

    async def _aiter(self):
        ws = await self._ensure()
        async for msg in ws:
            yield msg

    async def close(self) -> None:
        if self._ws is not None:
            try:
                await self._ws.close()
            finally:
                self._ws = None


def _factory(url: str, headers: dict) -> _LazyProxiedTransport:
    return _LazyProxiedTransport(url, headers)


# --- shared helpers ----------------------------------------------------------


def _settings_message(prompt: str, greeting: str):
    from deepgram.agent.v1.types.agent_v1settings import AgentV1Settings

    return AgentV1Settings.model_validate(
        {
            "type": "Settings",
            "audio": {
                "input": {"encoding": "mulaw", "sample_rate": 8000},
                "output": {"encoding": "mulaw", "sample_rate": 8000, "container": "none"},
            },
            "agent": {
                "language": "en",
                "greeting": greeting,
                "listen": {"provider": {"type": "deepgram", "model": "nova-3"}},
                "think": {
                    "provider": {"type": "open_ai", "model": "gpt-4o-mini"},
                    "prompt": prompt,
                    "functions": [],
                },
                "speak": {"provider": {"type": "deepgram", "model": "aura-2-thalia-en"}},
            },
        }
    )


async def _manual_once(label: str, **client_kwargs) -> bool:
    from deepgram import AsyncDeepgramClient

    key = os.environ.get("DEEPGRAM_API_KEY", "")
    if not key:
        print(f"[{label}] DEEPGRAM_API_KEY not set in env — cannot run", flush=True)
        return False
    client = AsyncDeepgramClient(api_key=key, **client_kwargs)
    cm = client.agent.v1.connect()
    try:
        sock = await cm.__aenter__()
    except Exception as exc:
        print(f"[{label}] CONNECT FAILED: {type(exc).__name__}: {exc}", flush=True)
        return False
    try:
        await sock.send_settings(_settings_message("You are Vani, a test agent.", "Hello, this is a connection test."))
        print(f"[{label}] connected (websocket open); Settings sent", flush=True)
        applied = False
        for _ in range(8):
            msg = await asyncio.wait_for(sock.recv(), timeout=15)
            print(f"[{label}] received: {type(msg).__name__}", flush=True)
            if type(msg).__name__ == "AgentV1SettingsApplied":
                applied = True
                break
            if type(msg).__name__ == "AgentV1Error":
                print(f"[{label}] agent error message: {msg}", flush=True)
                break
        print(f"[{label}] SettingsApplied: {applied}", flush=True)
        return applied
    except Exception as exc:
        print(f"[{label}] SESSION FAILED: {type(exc).__name__}: {exc}", flush=True)
        return False
    finally:
        try:
            await cm.__aexit__(None, None, None)
        except Exception:
            pass


async def _adapter_once() -> bool:
    from vani.config import Settings
    from vani.engines.base import EngineCallbacks
    from vani.engines.deepgram import DeepgramEngine

    settings = Settings.from_env()
    if not settings.deepgram_api_key:
        print("[adapter] DEEPGRAM_API_KEY not set — cannot run", flush=True)
        return False

    errors: list[str] = []

    async def audio_out(_frame: str) -> None:
        pass

    async def transcript(_role: str, _text: str, _final: bool) -> None:
        pass

    async def tool_call(_name: str, _args: dict, _call_id: str) -> dict:
        return {}

    async def error(exc: Exception) -> None:
        errors.append(str(exc))

    engine = DeepgramEngine(
        settings,
        EngineCallbacks(audio_out=audio_out, transcript=transcript, tool_call=tool_call, error=error),
    )
    try:
        await engine.connect(None, "You are Vani, a test agent.", "Hello, this is a connection test.")
    except Exception as exc:
        print(f"[adapter] CONNECT FAILED: {type(exc).__name__}: {exc}", flush=True)
        return False
    await asyncio.sleep(2.0)
    ok = not errors and engine._sock is not None
    print(f"[adapter] connected; socket open after 2s: {engine._sock is not None}; errors: {errors or 'none'}", flush=True)
    await engine.close()
    return ok


async def _main() -> int:
    import vani.config  # noqa: F401 — sanitizes no_proxy before httpx/SDK import

    mode = sys.argv[1] if len(sys.argv) > 1 else "manual"
    target = "wss://agent.deepgram.com/v1/agent/converse"
    print(f"proxy decision for agent.deepgram.com: {_redacted_proxy_note(_proxy_url_for(target))}", flush=True)
    if mode == "manual":
        a = await _manual_once("plain-sdk")
        b = await _manual_once("proxied-factory", transport_factory=_factory)
        print(f"RESULT plain={a} proxied={b}", flush=True)
        return 0 if (not a and b) or b else 1
    if mode == "adapter":
        ok = await _adapter_once()
        print(f"RESULT adapter={ok}", flush=True)
        return 0 if ok else 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_main()))
