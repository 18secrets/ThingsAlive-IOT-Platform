#!/usr/bin/env python3
"""Live Deepgram Voice Agent settings-acceptance harness (Fix A).

WHY THIS EXISTS: on Oct 30 2026 the engine payload passed every
offline suite and still died on the first real call — Deepgram
rejected the listen model live ('Model must have exactly 3 parts
separated by hyphens, such as "flux-general-en". Got: nova-3',
INVALID_SETTINGS) and the contact heard silence. Offline validation
(SDK pydantic) does NOT prove Deepgram's server accepts a payload.
This harness is the pre-call proof: it opens a Deepgram Voice Agent
websocket through the service's own proxied transport, sends the
EXACT settings payload the adapter builds for an en-US packet and an
en-IN packet, and asserts Deepgram answers SettingsApplied with no
Error event.

NO telephony, NO Twilio, nobody is dialed. Costs a few cents of
Deepgram credit per run at most (the greeting may synthesize into
the void). Run it after ANY change to the engine payload, the SDK,
or the Deepgram models:

  cd vani-service && python3 scripts/test_deepgram_settings.py

Exit 0 iff BOTH locales are accepted. Prints no secrets.
"""
from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def _load_env_file() -> None:
    """Populate os.environ from the service .env when the caller
    didn't source it (values are never printed)."""
    env_path = ROOT / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_env_file()

import vani.config  # noqa: E402,F401  (import first: proxy env sanitize)
from vani.config import Settings  # noqa: E402
from vani.context import ContextPacket  # noqa: E402
from vani.engines.deepgram import build_settings_dict  # noqa: E402
from vani.proxy_transport import proxied_async_transport_factory  # noqa: E402

TIMEOUT_S = 30.0


async def _enter(cm):
    """Same Fern connect-shape tolerance as the adapter."""
    if hasattr(cm, "__aenter__"):
        return await cm.__aenter__()
    return await anext(aiter(cm))


async def probe(settings: Settings, packet: ContextPacket, label: str) -> bool:
    payload = build_settings_dict(
        settings,
        packet,
        "You are Vani, running a connection-acceptance test. Say nothing further.",
        "Hello — this is a connection test.",
    )
    provider = payload["agent"]["listen"]["provider"]
    print(f"[{label}] listen provider: model={provider.get('model')!r} "
          f"language_hints={provider.get('language_hints')} "
          f"eot_timeout_ms={provider.get('eot_timeout_ms')} "
          f"eager_eot_threshold={provider.get('eager_eot_threshold')} "
          f"keyterms={len(provider.get('keyterms') or [])}")
    from deepgram import AsyncDeepgramClient
    from deepgram.agent.v1.types.agent_v1settings import AgentV1Settings

    validated = AgentV1Settings.model_validate(payload)
    print(f"[{label}] SDK validation: OK")

    client = AsyncDeepgramClient(
        api_key=settings.deepgram_api_key,
        transport_factory=proxied_async_transport_factory,
    )
    seen: list[str] = []
    errors: list[str] = []
    cm = client.agent.v1.connect()
    sock = await _enter(cm)
    try:
        await sock.send_settings(validated)
        print(f"[{label}] Settings sent; awaiting Deepgram's verdict...")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + TIMEOUT_S
        applied = False
        while loop.time() < deadline:
            try:
                msg = await asyncio.wait_for(
                    sock.recv(), timeout=max(1.0, deadline - loop.time())
                )
            except asyncio.TimeoutError:
                break
            if isinstance(msg, (bytes, bytearray)):
                seen.append(f"<audio {len(msg)}B>")
                continue
            name = type(msg).__name__
            seen.append(name)
            if name == "AgentV1SettingsApplied":
                applied = True
                break
            if name == "AgentV1Error":
                errors.append(str(getattr(msg, "description", None) or msg))
                break
    finally:
        try:
            await cm.__aexit__(None, None, None)
        except Exception:
            pass

    print(f"[{label}] Deepgram messages: {seen}")
    if errors:
        print(f"[{label}] Deepgram errors: {errors}")
    ok = applied and not errors
    print(f"[{label}] {'ACCEPTED — SettingsApplied, no Error' if ok else 'REJECTED / NO SettingsApplied'}")
    return ok


async def main() -> int:
    settings = Settings.from_env()
    if not settings.deepgram_api_key:
        print("DEEPGRAM_API_KEY is not set (source the service .env first).")
        return 2
    base = dict(
        contact_name="Acceptance Test",
        company="Things Alive",
        title="",
        track="BP",
        research_note="connection acceptance harness — no prospect involved",
        phone="",
    )
    results = {}
    for label, lang in (("en-US", ""), ("en-IN", "en-IN")):
        packet = ContextPacket(language=lang, **base)
        try:
            results[label] = await probe(settings, packet, label)
        except Exception as exc:  # connect-level failure is a failure
            print(f"[{label}] EXCEPTION: {type(exc).__name__}: {exc}")
            results[label] = False
    print("RESULT:", results)
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
