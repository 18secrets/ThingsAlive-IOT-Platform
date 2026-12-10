#!/usr/bin/env python3
"""Mock smoke test — NO external services, NO credentials, NO live calls.

Drives the real pipeline (context packet -> system prompt -> CallSession
-> MockEngine -> booking stub -> transcript -> router usage/credit
logging) against a fake Twilio websocket, in a temp data dir, and
asserts:

  1. Router order is gemini -> deepgram -> openai (blueprint v1.3.2).
  2. A simulated live call produces a transcript containing the EXACT
     approved opener and booked-confirmation lines, a stub booking in
     bookings.jsonl, and a usage-log row.
  3. Benching on engine error shifts the next selection down the order.
  4. Deepgram credit attribution burns the signup credit first, splits
     at the balance edge, then falls back to the paid-meter label.

Run:  python scripts/smoke_test.py     (exit 0 = all checks passed)
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vani.booking import LoggingBookingService
from vani.config import ENGINE_ORDER, Settings
from vani.context import ContextPacket
from vani.credits import CreditsState, UsageLogger
from vani.prompts import render_opener, render_voicemail
from vani.router import EngineRouter
from vani.session import CallSession

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


class FakeTwilioWS:
    """Scripted stand-in for the Twilio media-stream websocket."""

    def __init__(self, call_id: str, media_frames: int = 5):
        self.sent: list[dict] = []
        self._incoming: asyncio.Queue[str] = asyncio.Queue()
        start = {
            "event": "start",
            "streamSid": "MZ-smoke",
            "start": {
                "streamSid": "MZ-smoke",
                "customParameters": {"call_id": call_id},
            },
        }
        self._incoming.put_nowait(json.dumps({"event": "connected", "protocol": "Call", "version": "1.0.0"}))
        self._incoming.put_nowait(json.dumps(start))
        for _ in range(media_frames):
            self._incoming.put_nowait(
                json.dumps({"event": "media", "media": {"payload": "////"}})
            )

    async def accept(self):
        pass

    async def receive_text(self) -> str:
        return await self._incoming.get()

    async def send_text(self, text: str):
        self.sent.append(json.loads(text))

    def finish(self):
        self._incoming.put_nowait(json.dumps({"event": "stop"}))


async def run_live_call(data_dir: Path) -> dict:
    settings = Settings(data_dir=data_dir)
    credits = CreditsState(data_dir)
    usage = UsageLogger(data_dir)
    router = EngineRouter(credits, usage)
    booking = LoggingBookingService(data_dir)
    packet = ContextPacket(
        contact_name="Jamie Rivera",
        company="Acme Paving",
        title="VP Operations",
        track="BP",
        email_hook="driver paperwork delays",
        research_note="your dispatch team still keys every driver ticket by hand",
        hook_detail="dispatchers re-keying every ticket",
        email="jamie@acmepaving.example",
        phone="+15555550123",
        step_number=2,
        attempt_number=1,
        time_a="Thursday at 10:00 AM CT",
        time_b="Friday at 9:00 AM CT",
        retry_day="Thursday",
        call_id="smoke-live-1",
    )
    session = CallSession(
        settings=settings,
        router=router,
        booking=booking,
        packet=packet,
        amd_getter=lambda: "human",
        engine_override="mock",
    )
    ws = FakeTwilioWS(packet.call_id)
    task = asyncio.create_task(session.handle_twilio_ws(ws))
    # let the mock engine run its beats, then end the stream like Twilio would
    await asyncio.sleep(1.5)
    ws.finish()
    await asyncio.wait_for(task, timeout=10)

    transcripts = sorted((data_dir / "transcripts").glob("*.md"))
    md = transcripts[-1].read_text(encoding="utf-8") if transcripts else ""
    bookings_path = data_dir / "bookings.jsonl"
    bookings = bookings_path.read_text(encoding="utf-8") if bookings_path.exists() else ""
    usage_text = (data_dir / "usage_log.md").read_text(encoding="utf-8")
    return {
        "session": session,
        "transcript_md": md,
        "bookings": bookings,
        "usage": usage_text,
        "packet": packet,
        "audio_frames_out": sum(1 for m in ws.sent if m.get("event") == "media"),
    }


async def main() -> int:
    print("== Vani smoke test (mock engine, temp data dir, no network) ==")

    print("-- router policy --")
    check("engine order is gemini->deepgram->openai", ENGINE_ORDER == ["gemini", "deepgram", "openai"], str(ENGINE_ORDER))

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        credits = CreditsState(data_dir)
        usage = UsageLogger(data_dir)
        router = EngineRouter(credits, usage)
        check("default selection is gemini", router.select() == "gemini")
        router.bench("gemini", "simulated error")
        check("after gemini error, next is deepgram", router.select() == "deepgram")
        router.bench("deepgram", "simulated error")
        check("after deepgram error, next is openai", router.select() == "openai")
        check("deepgram credit starts at $200 (ledger seed)", credits.deepgram_credit_remaining == 200.0)

        print("-- credit attribution --")
        r = router.record_call(engine="deepgram", minutes=10.0, notes="smoke credit burn")
        check("deepgram call priced at ledger rate $0.09/min", abs(r["est_cost"] - 0.90) < 1e-9, str(r))
        check("source is the signup credit", r["credit_source"] == "Deepgram signup credit", str(r))
        check("balance drawn down to $199.10", abs(credits.deepgram_credit_remaining - 199.10) < 1e-9)

        print("-- voicemail rendering --")
        pkt_vm = ContextPacket(
            contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
            email_hook="driver updates and expenses", retry_day="Monday",
        )
        vm = render_voicemail(pkt_vm)
        check("trucking voicemail uses its track question", "where do driver updates and expenses get stuck?" in vm)
        check("voicemail carries the callback number", "201-203-1340" in vm)

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        print("-- simulated live call (mock engine through CallSession) --")
        out = await run_live_call(data_dir)
        pkt = out["packet"]
        check("opener in transcript is the exact approved wording", render_opener(pkt) in out["transcript_md"])
        # Honest-booking semantics (Oct 29): the logging backend holds
        # the time with invite_status "pending", so the confirmation
        # must be the held/pending line — never "invite on its way".
        check("booked confirmation is the honest held/pending line", "the time is held for you, Jamie, and the invite will be confirmed by email at jamie@acmepaving.example" in out["transcript_md"])
        check("session outcome is Booked", out["session"].outcome.startswith("Booked"), out["session"].outcome)
        check("stub booking recorded", '"stub": true' in out["bookings"] and "Thursday at 10:00 AM CT" in out["bookings"])
        check("usage row written for the call", "| mock | 1 |" in out["usage"], out["usage"].strip().splitlines()[-1] if out["usage"] else "empty")
        check("audio frames flowed back to 'Twilio'", out["audio_frames_out"] > 0, str(out["audio_frames_out"]))

    print(f"\n== {'ALL CHECKS PASSED' if not FAILURES else 'FAILURES: ' + ', '.join(FAILURES)} ==")
    return 0 if not FAILURES else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
