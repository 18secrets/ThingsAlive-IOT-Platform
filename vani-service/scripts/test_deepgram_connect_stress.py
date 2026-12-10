#!/usr/bin/env python3
"""Deepgram Voice Agent CONNECT stress test (production path).

WHY THIS EXISTS: on Mon Nov 2 2026 a production call (Kurt Shea,
call 22bf0040d40f) died at the websocket handshake — 'invalid
Connection header: close' (websockets InvalidUpgrade): a hop on the
proxied path occasionally answers the upgrade with a 101 whose
Connection header is 'close' instead of 'Upgrade'. The settings
harness (scripts/test_deepgram_settings.py) passed minutes later and
a live trial call connected — the failure is intermittent and the
harness's small sample never reproduced it. This script exercises
the PRODUCTION adapter (DeepgramEngine.connect, incl. its built-in
one-shot retry) N times back-to-back and reports every attempt, so
handshake flakiness is measured — and retry absorption is visible —
before a prospect ever hears the fallback line.

Run it after ANY change to the engine/proxy/SDK, and as a periodic
health probe:

  cd vani-service && python3 scripts/test_deepgram_connect_stress.py [N]

NO telephony, NO Twilio, nobody is dialed. Costs a few cents of
Deepgram credit per run at most. Exit 0 iff every connect ultimately
succeeds (a success on attempt 2 means the retry absorbed a bad
handshake — reported, not hidden). Prints no secrets.
"""
from __future__ import annotations

import asyncio
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def _load_env_file() -> None:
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
from vani.engines.base import EngineCallbacks  # noqa: E402
from vani.engines.deepgram import DeepgramEngine  # noqa: E402
from vani.prompts import build_system_prompt, render_opener  # noqa: E402

SETTLE_S = 2.0  # post-connect window for a late engine error to surface


async def one_connect(settings: Settings, packet: ContextPacket, idx: int) -> bool:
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
        EngineCallbacks(
            audio_out=audio_out, transcript=transcript,
            tool_call=tool_call, error=error,
        ),
    )
    t0 = time.monotonic()
    try:
        await engine.connect(
            packet,
            build_system_prompt(
                packet, greeting_pre_delivered=True,
                sms_capture_enabled=settings.sms_capture_enabled,
            ),
            render_opener(packet),
        )
    except Exception as exc:
        print(f"[{idx}] FAILED after {engine.connect_attempts} attempt(s) "
              f"in {time.monotonic() - t0:.1f}s: {type(exc).__name__}: {exc}")
        return False
    await asyncio.sleep(SETTLE_S)
    ok = not errors and engine._sock is not None
    absorbed = " (retry absorbed a failed handshake)" if engine.connect_attempts > 1 else ""
    print(f"[{idx}] {'OK' if ok else 'ERROR-AFTER-CONNECT ' + str(errors)} "
          f"attempts={engine.connect_attempts} "
          f"in {time.monotonic() - t0:.1f}s{absorbed}")
    await engine.close()
    return ok


async def main() -> int:
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 10
    settings = Settings.from_env()
    if not settings.deepgram_api_key:
        print("DEEPGRAM_API_KEY is not set (source the service .env first).")
        return 2
    packet = ContextPacket(
        contact_name="Connect Stress Test",
        company="Things Alive",
        title="",
        track="MI",
        research_note="connect stress probe — production adapter, no prospect involved",
        phone="",
        language="",
    )
    print(f"Production-path connect stress: N={n} "
          f"(attempt 1 of this fresh process is the first-connect case)")
    results = [await one_connect(settings, packet, i) for i in range(1, n + 1)]
    passed = sum(results)
    print(f"RESULT: {passed}/{n} connects succeeded"
          + ("" if passed == n else f"; failed indices: {[i + 1 for i, r in enumerate(results) if not r]}"))
    return 0 if passed == n else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
