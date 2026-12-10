#!/usr/bin/env python3
"""Inbound (two-way calling) smoke test — NO live calls, NO real
Twilio traffic. The only network touch is a READ-ONLY fetch of the
number resource (config read-back, check a).

Sets up the real app in-process against a TEMP data dir (fake
credentials, seeded attempt-1-style history), then asserts:

  a. The Twilio number's voice_url == PUBLIC_BASE_URL + /voice-inbound
     (child process, real .env, read-only API fetch).
  b. A simulated inbound webhook POST from +12012031340 (Deepak,
     attempt-1 record) is RECOGNIZED: the inbound prompt/greeting
     carry his name and the attempt-1 context/hook.
  c. An unknown number gets the generic inbound prompt + greeting.
  d. Escalation: the escalate_to_deepak tool path fires the app
     callback; the hard triggers (human request; same question
     unanswered twice) fire it too; build_dial_twiml targets
     +12012031340 with the 817 caller-ID; a simulated /dial-result
     no-answer POST logs the outcome and returns resume TwiML with
     the packet flagged so the next segment opens on the fallback
     line.
  e. /health stays truthful (inbound block present, contacts count).
  f. A full inbound session over fake media-stream frames (mock
     engine) writes an inbound transcript + usage row.

Run:  python scripts/smoke_inbound.py    (exit 0 = all checks passed)
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


# --- (a) live read-back, in a child process with the REAL .env ---------------


def check_webhook_readback() -> None:
    code = r"""
import asyncio, os, sys
sys.path.insert(0, r"ROOTHERE")
for line in open(r"ROOTHERE/.env"):
    line = line.strip()
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1)
        os.environ[k.strip()] = v.strip()
from vani.config import Settings
from vani.telephony import fetch_own_number

async def main():
    s = Settings.from_env()
    last = None
    for _ in range(3):
        try:
            n = await fetch_own_number(s)
            print("VOICE_URL_MATCH" if n["voice_url"] == s.public_base_url + "/voice-inbound" else "MISMATCH:" + str(n["voice_url"]))
            return
        except Exception as e:
            last = e
            await asyncio.sleep(3)
    print("ERROR:" + str(last))

asyncio.run(main())
""".replace("ROOTHERE", str(ROOT))
    out = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, timeout=240
    )
    result = (out.stdout or "").strip().splitlines()
    check(
        "number voice_url == PUBLIC_BASE_URL + /voice-inbound (read-back)",
        bool(result) and result[-1] == "VOICE_URL_MATCH",
        (result[-1] if result else out.stderr[-300:]),
    )


async def main() -> int:
    print("== Vani inbound smoke test (simulated, temp data dir) ==")
    check_webhook_readback()

    tmp = tempfile.TemporaryDirectory()
    data_dir = Path(tmp.name) / "data"
    data_dir.mkdir(parents=True)
    # Seed the attempt-1-style service history for Deepak's number.
    (data_dir / "call_history.jsonl").write_text(
        json.dumps(
            {
                "ts": "2026-10-29T17:25:00Z",
                "call_id": "attempt1-seed",
                "direction": "outbound",
                "phone": "+12012031340",
                "contact_name": "Deepak",
                "company": "Things Alive (internal test)",
                "title": "CTO — test call recipient",
                "track": "MI",
                "email_hook": "internal first voice test",
                "step_number": 1,
                "attempt_number": 1,
                "outcome": "Call placed; media stream dropped before conversation (attempt 1).",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    os.environ.update(
        {
            "VANI_DATA_DIR": str(data_dir),
            "TWILIO_ACCOUNT_SID": "ACsmoketest00000000000000000000",
            "TWILIO_AUTH_TOKEN": "smoke-token",
            "TWILIO_NUMBER": "+18178093797",
            "PUBLIC_BASE_URL": "https://example.test",
            "DEEPGRAM_API_KEY": "smoke-key",
            "GEMINI_API_KEY": "",
            "OPENAI_API_KEY": "",
            "VANI_DRY_RUN": "1",
        }
    )

    from fastapi.testclient import TestClient

    import vani.app as appmod
    from vani import prompts
    from vani.contacts import ContactStore
    from vani.escalation import build_dial_twiml
    from vani.session import CallSession

    client = TestClient(appmod.app)

    print("-- (e) health --")
    h = client.get("/health").json()
    check("health ok + inbound block", "inbound" in h and h["config"]["twilio_configured"] is True)
    check("contacts indexed (>= 26)", h["inbound"]["contacts_indexed"] >= 26, str(h["inbound"]))

    print("-- (b) recognized caller: +12012031340 --")
    resp = client.post(
        "/voice-inbound",
        data={"From": "+12012031340", "Called": "+18178093797", "CallSid": "CA-smoke-in-1"},
    )
    check("voice-inbound 200 + stream TwiML", resp.status_code == 200 and "/media-stream" in resp.text)
    call_id = resp.text.split('name="call_id" value="')[1].split('"')[0]
    entry = appmod.pending[call_id]
    check("pending entry is inbound + recognized", entry.packet.direction == "inbound" and entry.packet.contact is not None)
    session = CallSession(
        settings=appmod.settings, router=appmod.router, booking=appmod.booking, packet=entry.packet
    )
    prompt, greeting = session._inbound_prompt_and_greeting()
    check("greeting greets Deepak by name", greeting.startswith("Hi Deepak,"), greeting[:80])
    check("greeting/prompt carry the attempt-1 hook", "internal first voice test" in greeting + prompt)
    check("prompt carries attempt-1 history", "media stream dropped" in prompt)
    check("prompt carries the escalation bridge line", prompts.ESCALATION_BRIDGE_LINE in prompt)
    store = ContactStore(data_dir)
    rec = store.lookup("+1 (201) 203-1340")  # format-tolerant lookup
    check("store lookup normalizes formats", rec is not None and rec.name == "Deepak")

    print("-- (c) unknown caller --")
    resp2 = client.post(
        "/voice-inbound",
        data={"From": "+19995550100", "Called": "+18178093797", "CallSid": "CA-smoke-in-2"},
    )
    call_id2 = resp2.text.split('name="call_id" value="')[1].split('"')[0]
    entry2 = appmod.pending[call_id2]
    session2 = CallSession(
        settings=appmod.settings, router=appmod.router, booking=appmod.booking, packet=entry2.packet
    )
    prompt2, greeting2 = session2._inbound_prompt_and_greeting()
    check("unknown caller gets the generic greeting", greeting2 == prompts.INBOUND_GREETING_UNKNOWN)
    check("generic prompt says unknown", "unknown number" in prompt2)

    print("-- (d) escalation --")
    twiml = build_dial_twiml("https://example.test", call_id, "+12012031340", "+18178093797")
    check(
        "dial TwiML targets Deepak, caller-ID is the 817 number, 25s timeout",
        "<Dial" in twiml
        and "<Number>+12012031340</Number>" in twiml
        and 'callerId="+18178093797"' in twiml
        and 'timeout="25"' in twiml
        and "/dial-result?call_id=" in twiml,
        twiml,
    )

    fired: list[tuple[str, str]] = []

    async def stub_escalate(reason: str, trigger: str) -> bool:
        fired.append((reason, trigger))
        return True

    async def run_session_checks() -> None:
        # tool-call path
        s = CallSession(
            settings=appmod.settings, router=appmod.router, booking=appmod.booking,
            packet=entry.packet, on_escalate=stub_escalate,
        )

        class WS:
            async def send_text(self, t):
                pass

        cb = s._callbacks(WS())
        result = await cb.tool_call("escalate_to_deepak", {"reason": "caller asked"}, "fc-1")
        check("tool path fires escalation + reports connecting", result.get("connecting") is True and s.escalated)
        check("tool path trigger recorded", fired and fired[-1][1] == "tool_call", str(fired))

        # hard trigger: human request
        fired.clear()
        s2 = CallSession(
            settings=appmod.settings, router=appmod.router, booking=appmod.booking,
            packet=entry.packet, on_escalate=stub_escalate,
        )
        cb2 = s2._callbacks(WS())
        await cb2.transcript("prospect", "Can I just talk to Deepak instead?", True)
        await asyncio.sleep(0.4)
        check(
            "hard trigger: human request escalates",
            any(t == "hard_trigger:human_request" for _, t in fired),
            str(fired),
        )

        # hard trigger: same question defeats her twice
        fired.clear()
        s3 = CallSession(
            settings=appmod.settings, router=appmod.router, booking=appmod.booking,
            packet=entry.packet, on_escalate=stub_escalate,
        )
        cb3 = s3._callbacks(WS())
        await cb3.transcript("prospect", "What is your ISO certification status?", True)
        await cb3.transcript("vani", "I'm not sure about that one.", True)
        await cb3.transcript("prospect", "But what is your ISO certification status?", True)
        await cb3.transcript("vani", "I don't know, I'm afraid.", True)
        await asyncio.sleep(0.4)
        check(
            "hard trigger: unanswered twice escalates",
            any(t == "hard_trigger:unanswered_twice" for _, t in fired),
            str(fired),
        )

    await run_session_checks()

    # no-answer fallback via the Dial action callback
    r = client.post(
        f"/dial-result?call_id={call_id}",
        data={"DialCallStatus": "no-answer", "DialCallDuration": "0"},
    )
    check("dial-result returns resume TwiML", r.status_code == 200 and "/media-stream" in r.text)
    esc_log = (data_dir / "escalations.jsonl").read_text(encoding="utf-8") if (data_dir / "escalations.jsonl").exists() else ""
    check("no-answer escalation logged", '"outcome": "no-answer"' in esc_log, esc_log[-200:])
    check("packet flagged for fallback resume", entry.packet.inbound_resume == "no_answer")
    _, greeting3 = session._inbound_prompt_and_greeting()
    check(
        "resume greeting is the fallback line with the offered times",
        greeting3.startswith("I'm sorry — Deepak didn't pick up") and entry.packet.time_a in greeting3,
        greeting3[:100],
    )

    print("-- (f) full inbound session over fake frames (mock engine) --")
    from scripts.smoke_test import FakeTwilioWS

    pkt = entry2.packet  # unknown-caller packet
    pkt.call_id = "smoke-inbound-frames"
    sess = CallSession(
        settings=appmod.settings, router=appmod.router, booking=appmod.booking,
        packet=pkt, engine_override="mock",
    )
    ws = FakeTwilioWS(pkt.call_id)
    task = asyncio.create_task(sess.handle_twilio_ws(ws))
    await asyncio.sleep(1.5)
    ws.finish()
    await asyncio.wait_for(task, timeout=10)
    transcripts = sorted((data_dir / "transcripts").glob("*.md"))
    md = transcripts[-1].read_text(encoding="utf-8") if transcripts else ""
    check("inbound transcript written with direction", "Direction: inbound" in md)
    check("generic greeting in transcript", prompts.INBOUND_GREETING_UNKNOWN in md)
    usage_text = (data_dir / "usage_log.md").read_text(encoding="utf-8")
    check("usage row written for inbound call", "| mock | 1 |" in usage_text)

    print(f"\n== {'ALL CHECKS PASSED' if not FAILURES else 'FAILURES: ' + ', '.join(FAILURES)} ==")
    tmp.cleanup()
    return 0 if not FAILURES else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
