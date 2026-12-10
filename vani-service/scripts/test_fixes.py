#!/usr/bin/env python3
"""Automated checks for the Oct 29 fix list (sections A–D).

Offline only: temp data dirs, fake CLI runners, no live calls, no
real Twilio/Deepgram traffic. (The inbound smoke covers the live
number read-back; this suite covers the fix semantics.)

  A  booking honesty: invite_status semantics, Google backend wiring
     (fake runner), Microsoft backend wiring (fake outlook-calendar
     CLI shim via VANI_OUTLOOK_CLI), date resolution + past/stale guards
  B  spell-back gate: unconfirmed bookings refused; confirmed caller
     name propagates from the conversation into the booking record
  C  inbound welcome: new greeting + machine/BP fork lines, consent,
     no experience-center wording; single-source greeting flags
  D  ASR accuracy: typed capture store + webhook, field verification
     flags + unverified-invite hold, Deepgram Nova-3 / language /
     keyterms / EOT settings
  E  Experience strategy: audience-lane derivation in the contacts
     index, per-lane inbound machine walks, the fork lines in both
     tracks, platform maturity framing (WIP standing line present,
     prediction presented as a capability, finished-guarantee
     phrasings and internal defect talk absent)
  F  Namas layer (Oct 30): the Sahasranamam persuasion layer rides
     in the inbound prompt — all nine namas, the inner-compass line,
     nama tags on the routing sections, the Upakara gift line in
     the live offer/booking close

  I  Nov 2 defects (Marty Price call): late-AMD mid-session
     voicemail switch (drop proven by the carrier duration
     evidence -> dropped, early end -> unconfirmed, full mailbox
     -> unavailable; conversational audio gated, tools refused,
     never "Completed — no booking"), the opener's spoken hook
     clause + boundary-clean store clip, the live-console fields
     (amd / receiver state / vm / live transcript), and the panel
     Stop / Take-over endpoints.

  J  IMIG research step (Nov 2): request → ingest (draft, people
     facts force-flagged unverified) → draft visible in the dossier
     while the research gate STAYS closed → verify promotes the
     note + hook clause into manual_contacts and the gate opens →
     re-ingest resets verification. Synthetic data only, temp dirs.

  K  Call-initiation rule (Deepak, Nov 2): NO call proposal is ever
     generated from email activity — a researched contact with email
     context but zero calls gets no Attempt item and no call
     proposals. A call actually made earns a follow-up DUE item at
     +7 days owned by Deepak's decision, never a Vani-owned retry.

  L  Voicemail delivery crash (Rich Remmes, Nov 2, call
     37a5637ef86a): the Deepgram engine's say_exactly passed a raw
     str to the SDK's send_inject_agent_message, whose _send_model
     calls .dict() — every REAL delivery crashed while the mocked
     suites stayed green. L1 exercises the REAL engine + REAL SDK
     socket client with only the websocket transport faked
     (say_exactly now speaks live escalation bridge lines; the
     drop itself no longer uses it). L2/L3 on the Nov 3 path: a
     refused Twilio redirect aborts to a QUIET hangup, and a model
     line generated while the drop is in flight via Twilio is
     suppressed with zero effect — never a live engine free-styling
     into a mailbox.

  M  Voicemail race (Heather Trombley, Nov 2, call 7674f14642ea):
     the delivery crash was fixed, but a line the model generated
     from the mailbox greeting still streamed INTO the delivery
     window (production audio precedes its transcript, so the
     intrusion latch fired only after the audio crossed). The
     verdict now hard-stops the engine (Twilio clear + think-layer
     mute), and the drop fires on the greeting's END — Twilio's
     machine_end_* AMD event, or the bounded wait (with a <Pause>
     in the TwiML) when no end event ever arrives.
     Plus the packet hygiene from the same call: a missing
     retry_day renders the computed follow-up day instead of an
     empty slot, and the /calls gate refuses a holed voicemail
     text (the POST-level check lives in test_outbound section 4).

  Q  Deterministic drop endpoints (Nov 3, trial be03f774a0f0): the
     muted model generated a wrapped blob of the greeting instead
     of the armed message — the sixth model-dependence failure —
     so the drop left the engine entirely: /voice-vm serves the
     armed text via Twilio's own <Say> ONLY for a session-armed
     call (unknown / unarmed / inbound ids get hangup-only), and
     the /status completed stamp is the duration evidence the
     outcome rule reads. Sections I/L/M/N/P prove the session
     side of the same path.

  R  API token gate (Nov 3, Deepak: "Gate the hosted /calls
     endpoint with a token before any prospect use"): with
     VANI_API_TOKEN set, the call-control routes (POST /calls,
     /calls/{id}/end|stop|takeover) refuse a missing or wrong
     Bearer token with 401 and pass a correct one through to the
     normal handlers (an invalid packet earns its usual 422, an
     unknown id its usual 404 — gate passage proven without
     placing a call); Twilio webhooks and /health stay open; with
     the var unset the gate is inert (local-trust mode).

Run:  python scripts/test_fixes.py     (exit 0 = all checks passed)
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


CT = ZoneInfo("America/Chicago")
NOW = datetime(2026, 10, 29, 12, 0, tzinfo=CT)  # Thu Oct 29, 2026


# ---------------------------------------------------------------- A3 dates


def test_dates() -> None:
    print("-- A3: date resolution (today = Thu Oct 29, 2026) --")
    from vani.timeparse import resolve_meeting_time

    dt = resolve_meeting_time("tomorrow at 2:30 PM CT", now=NOW)
    check('"tomorrow at 2:30 PM CT" -> 2026-10-30T14:30:00-05:00',
          dt.isoformat() == "2026-10-30T14:30:00-05:00", dt.isoformat())
    dt = resolve_meeting_time("Friday at 2:30 PM CT", now=NOW)
    check('"Friday at 2:30 PM CT" -> same Friday', dt.isoformat() == "2026-10-30T14:30:00-05:00", dt.isoformat())
    dt = resolve_meeting_time("Friday, October 30 at 2:30 PM CT", now=NOW)
    check('offered label "Friday, October 30 ..." -> same', dt.isoformat() == "2026-10-30T14:30:00-05:00", dt.isoformat())
    for bad, label in [
        ("2023-11-29T14:30:00-06:00", "stale hallucinated ISO (the b5d62efd7423 bug)"),
        ("today at 9:00 AM CT", "a time already past today"),
        ("whenever works", "an unresolvable phrase"),
    ]:
        try:
            resolve_meeting_time(bad, now=NOW)
            check(f"past/stale guard rejects {label}", False, "resolved without error")
        except ValueError:
            check(f"past/stale guard rejects {label}", True)


# ------------------------------------------------------- A1/A2/B booking


async def test_booking() -> None:
    print("-- A1/A2/B: booking honesty, spell-back gate, Google wiring --")
    from vani.booking import GoogleCalendarBookingService, LoggingBookingService

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        svc = LoggingBookingService(data_dir)
        base = dict(
            prospect_name="Punitha",
            prospect_email="punitha.chowdary@gmail.com",
            company="Things Alive",
            chosen_time="tomorrow at 2:30 PM CT",
        )
        r = await svc.book_meeting(**base)
        check("B: unconfirmed booking refused", r["booked"] is False and r.get("action_required") == "spell_back", str(r))
        r = await svc.book_meeting(**base, name_confirmed=True)
        check("B: half-confirmed booking refused", r["booked"] is False, str(r))
        ver = {"name": {"value": "Punitha", "verified": True},
               "company": {"value": "Things Alive", "verified": True},
               "email": {"value": "punitha.chowdary@gmail.com", "verified": True}}
        r = await svc.book_meeting(**base, name_confirmed=True, email_confirmed=True, field_verification=ver)
        check("A1: logging booking succeeds with invite_status pending",
              r["booked"] is True and r["invite_status"] == "pending", str(r))
        check("A1: result time is the resolved ISO, not the phrase",
              r["time"].startswith("20") and "T14:30:00" in r["time"], r["time"])
        rec = json.loads((data_dir / "bookings.jsonl").read_text().strip().splitlines()[-1])
        check("A3: record keeps phrase + resolved ISO",
              rec["chosen_time"] == "tomorrow at 2:30 PM CT" and rec["resolved_time"] == r["time"], str(rec))
        check("D5: field_verification lands on the booking record",
              rec.get("field_verification", {}).get("email", {}).get("verified") is True, str(rec))

    # Google backend behind a fake connector runner
    calls: list[list[str]] = []

    def fake_ok(cli, args):
        calls.append(args)
        return 0, json.dumps({"id": "evt-test-123", "status": "confirmed"}), ""

    def fake_fail(cli, args):
        calls.append(args)
        return 1, "", "simulated CLI failure"

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        g = GoogleCalendarBookingService(data_dir, cli_path="fake", runner=fake_ok)
        r = await g.book_meeting(
            prospect_name="Punitha", prospect_email="punitha.chowdary@gmail.com",
            company="Things Alive", chosen_time="tomorrow at 2:30 PM CT",
            name_confirmed=True, email_confirmed=True,
            field_verification={"email": {"verified": True}},
        )
        check("A2: verified email -> real insert, invite_status sent",
              r["booked"] is True and r["invite_status"] == "sent" and r["event_id"] == "evt-test-123", str(r))
        insert_args = calls[-1]
        params = json.loads(insert_args[insert_args.index("--params") + 1])
        body = json.loads(insert_args[insert_args.index("--json") + 1])
        check("A2: insert uses sendUpdates=all (Google sends the invite)",
              params.get("sendUpdates") == "all", str(params))
        check("A2: attendee + title + tz are correct",
              body["attendees"] == [{"email": "punitha.chowdary@gmail.com"}]
              and "Punitha" in body["summary"] and "Deepak" in body["summary"]
              and body["start"]["timeZone"] == "America/Chicago", str(body))

        calls.clear()
        g2 = GoogleCalendarBookingService(data_dir, cli_path="fake", runner=fake_ok)
        r = await g2.book_meeting(
            prospect_name="Anita", prospect_email="tonita.chaudhry@gmail.com",
            company="Unknown", chosen_time="tomorrow at 2:30 PM CT",
            name_confirmed=True, email_confirmed=True,
            field_verification={"email": {"verified": False}},
        )
        check("D5: unverified email -> invite HELD, no insert attempted",
              r["booked"] is True and r["invite_status"] == "pending" and len(calls) == 0, str(r))
        rec = json.loads((data_dir / "bookings.jsonl").read_text().strip().splitlines()[-1])
        check("D5: hold is recorded as 'pending — needs review'",
              "needs review" in (rec.get("invite_hold") or ""), str(rec))

        g3 = GoogleCalendarBookingService(data_dir, cli_path="fake", runner=fake_fail)
        r = await g3.book_meeting(
            prospect_name="Punitha", prospect_email="punitha.chowdary@gmail.com",
            company="Things Alive", chosen_time="tomorrow at 2:30 PM CT",
            name_confirmed=True, email_confirmed=True,
            field_verification={"email": {"verified": True}},
        )
        check("A2: calendar write failure degrades to honest pending (no fake 'sent')",
              r["booked"] is True and r["invite_status"] == "pending", str(r))


# --------------------------------------------- A1-MS Microsoft wiring


FAKE_OUTLOOK_SHIM = '''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
log_path = os.environ.get("FAKE_OUTLOOK_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(args) + "\\n")
mode = os.environ.get("FAKE_OUTLOOK_MODE", "ok")
if "--status" in args or (args and args[0] == "status"):
    print(json.dumps({"ok": True, "status": "not_connected" if mode == "not_connected" else "connected"}))
    sys.exit(0)
if args and args[0] == "create":
    if mode == "fail":
        print("simulated CLI failure", file=sys.stderr)
        sys.exit(1)
    print(json.dumps({"ok": True, "action": "created", "event_id": "shim-evt-42",
                      "web_link": "https://example.test/events/shim-evt-42"}))
    sys.exit(0)
print(json.dumps({"ok": True}))
'''


async def test_booking_microsoft() -> None:
    print("-- A1-MS: Microsoft (Outlook) Calendar wiring behind a fake CLI shim --")
    import stat
    from datetime import timedelta
    from types import SimpleNamespace

    from vani.booking import (
        LoggingBookingService,
        MicrosoftCalendarBookingService,
        make_booking_service,
        outlook_connector_status,
    )

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        shim = data_dir / "fake-outlook-calendar"
        shim.write_text(FAKE_OUTLOOK_SHIM, encoding="utf-8")
        shim.chmod(shim.stat().st_mode | stat.S_IEXEC)
        calls_log = data_dir / "cli-calls.jsonl"
        old_env = {k: os.environ.get(k) for k in ("FAKE_OUTLOOK_MODE", "FAKE_OUTLOOK_LOG")}
        os.environ["FAKE_OUTLOOK_LOG"] = str(calls_log)
        try:
            def shim_calls() -> list[list[str]]:
                if not calls_log.exists():
                    return []
                return [json.loads(l) for l in calls_log.read_text().splitlines() if l.strip()]

            status, _ = outlook_connector_status(str(shim))
            check("A1-MS: connector probe reads the shim's connected status",
                  status == "connected", status)

            ver = {"email": {"value": "punitha.chowdary@gmail.com", "verified": True}}
            svc = MicrosoftCalendarBookingService(data_dir, cli_path=str(shim))
            r = await svc.book_meeting(
                prospect_name="Punitha", prospect_email="punitha.chowdary@gmail.com",
                company="Things Alive", chosen_time="tomorrow at 2:30 PM CT",
                name_confirmed=True, email_confirmed=True, field_verification=ver,
            )
            check("A1-MS: verified email -> real create, invite_status sent + event id",
                  r["booked"] is True and r["invite_status"] == "sent" and r["event_id"] == "shim-evt-42", str(r))
            creates = [a for a in shim_calls() if a and a[0] == "create"]
            check("A1-MS: exactly one create call was made", len(creates) == 1, str(creates))
            a = creates[-1]

            def flag(name):
                return a[a.index(name) + 1] if name in a else None

            check("A1-MS: create carries attendee + exact title + tz + resolved start/end",
                  flag("--attendee") == "punitha.chowdary@gmail.com"
                  and flag("--summary") == "Call with Punitha — Deepak Panguluri (Things Alive)"
                  and flag("--timezone") == "America/Chicago"
                  and flag("--start") == r["time"]
                  and flag("--end") == (datetime.fromisoformat(r["time"]) + timedelta(minutes=20)).isoformat(),
                  str(a))
            rec = json.loads((data_dir / "bookings.jsonl").read_text().strip().splitlines()[-1])
            check("A1-MS: record keeps the Graph event id + backend + sent status",
                  rec["event_id"] == "shim-evt-42" and rec["backend"] == "microsoft"
                  and rec["invite_status"] == "sent", str(rec))

            # Unverified email -> held for review; the CLI is never invoked.
            before = len(shim_calls())
            svc2 = MicrosoftCalendarBookingService(data_dir, cli_path=str(shim))
            r = await svc2.book_meeting(
                prospect_name="Anita", prospect_email="tonita.chaudhry@gmail.com",
                company="Unknown", chosen_time="tomorrow at 2:30 PM CT",
                name_confirmed=True, email_confirmed=True,
                field_verification={"email": {"verified": False}},
            )
            check("D5-MS: unverified email -> invite HELD, no CLI call",
                  r["booked"] is True and r["invite_status"] == "pending" and len(shim_calls()) == before, str(r))
            rec = json.loads((data_dir / "bookings.jsonl").read_text().strip().splitlines()[-1])
            check("D5-MS: hold is recorded as 'pending — needs review'",
                  "needs review" in (rec.get("invite_hold") or ""), str(rec))

            # CLI failure -> honest pending, never a fake "sent".
            os.environ["FAKE_OUTLOOK_MODE"] = "fail"
            svc3 = MicrosoftCalendarBookingService(data_dir, cli_path=str(shim))
            r = await svc3.book_meeting(
                prospect_name="Punitha", prospect_email="punitha.chowdary@gmail.com",
                company="Things Alive", chosen_time="tomorrow at 2:30 PM CT",
                name_confirmed=True, email_confirmed=True, field_verification=ver,
            )
            check("A1-MS: CLI failure degrades to honest pending (no fake 'sent')",
                  r["booked"] is True and r["invite_status"] == "pending", str(r))

            # Factory selection through the same VANI_OUTLOOK_CLI shim.
            os.environ["FAKE_OUTLOOK_MODE"] = "ok"
            ns = SimpleNamespace(booking_backend="microsoft", outlook_cli_path=str(shim),
                                 gws_cli_path="unused", calendar_id="primary", data_dir=data_dir)
            check("A1-MS: factory selects microsoft when configured + connected",
                  isinstance(make_booking_service(ns), MicrosoftCalendarBookingService))
            os.environ["FAKE_OUTLOOK_MODE"] = "not_connected"
            check("A1-MS: factory falls back to logging when the connector is not connected",
                  isinstance(make_booking_service(ns), LoggingBookingService))
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


# ------------------------------------------- B/A4 session-level behaviour


def _make_session(data_dir: Path, booking, packet, verifier=None):
    from vani.config import Settings
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani.session import CallSession

    settings = Settings(data_dir=data_dir)
    router = EngineRouter(CreditsState(data_dir), UsageLogger(data_dir))
    return CallSession(
        settings=settings, router=router, booking=booking, packet=packet,
        field_verifier=verifier,
    )


class _WS:
    async def send_text(self, t):
        pass


async def test_session() -> None:
    print("-- B/A4/D5: session tool path (name propagation, outcome labels) --")
    from vani.booking import BookingService, LoggingBookingService
    from vani.context import ContextPacket

    class CannedBooking(BookingService):
        def __init__(self, data_dir, invite_status):
            super().__init__(data_dir)
            self._status = invite_status

        async def _create(self, **kw):
            return {"booked": True, "event_id": "x", "time": kw["start"].isoformat(),
                    "email": kw["prospect_email"], "invite_status": self._status}

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        pkt = ContextPacket(contact_name="Inbound caller", company="Unknown",
                            direction="inbound", phone="+16824027912", call_id="t1")
        s = _make_session(data_dir, CannedBooking(data_dir, "pending"), pkt)
        cb = s._callbacks(_WS())
        r = await cb.tool_call("book_meeting", {
            "chosen_time": "tomorrow at 2:30 PM CT",
            "prospect_name": "Punitha",
            "prospect_email": "punitha.chowdary@gmail.com",
            "name_confirmed": True, "email_confirmed": True,
        }, "fc-1")
        check("A4: confirmed name replaces the 'Inbound caller' placeholder",
              pkt.contact_name == "Punitha", pkt.contact_name)
        check("A1: outcome label is honest when invite pending",
              s.outcome == "Booked — invite pending", s.outcome)

        pkt2 = ContextPacket(contact_name="Jamie Rivera", company="Acme",
                             phone="+15555550123", call_id="t2")
        s2 = _make_session(data_dir, CannedBooking(data_dir, "sent"), pkt2)
        cb2 = s2._callbacks(_WS())
        await cb2.tool_call("book_meeting", {
            "chosen_time": "tomorrow at 2:30 PM CT",
            "name_confirmed": True, "email_confirmed": True,
        }, "fc-2")
        check("A1: outcome label says 'invite sent' ONLY for a real sent invite",
              s2.outcome == "Booked — invite sent", s2.outcome)

        # D1: typed capture beats the heard email and satisfies the gate
        from vani.typed_capture import record_capture

        record_capture(data_dir, "+15555550199", "Real email is typed.person@example.com")
        pkt3 = ContextPacket(contact_name="Inbound caller", company="Unknown",
                             direction="inbound", phone="+15555550199", call_id="t3")
        s3 = _make_session(data_dir, LoggingBookingService(data_dir), pkt3)
        cb3 = s3._callbacks(_WS())
        r3 = await cb3.tool_call("book_meeting", {
            "chosen_time": "tomorrow at 2:30 PM CT",
            "prospect_name": "Typed Person",
            "prospect_email": "misheard@wrong.example",
            "name_confirmed": True, "email_confirmed": False,
        }, "fc-3")
        check("D1: typed email becomes primary and satisfies the email gate",
              r3.get("booked") is True and r3.get("email") == "typed.person@example.com", str(r3))
        rec = json.loads((data_dir / "bookings.jsonl").read_text().strip().splitlines()[-1])
        check("A4/D1: booking record carries the confirmed name + typed email",
              rec["prospect_name"] == "Typed Person" and rec["prospect_email"] == "typed.person@example.com", str(rec))

        # D1 config gate: with SMS capture disabled (the A2P default),
        # the send tool refuses honestly without touching the network.
        pkt4 = ContextPacket(contact_name="Inbound caller", company="Unknown",
                             direction="inbound", phone="+15555550198", call_id="t4")
        s4 = _make_session(data_dir, LoggingBookingService(data_dir), pkt4)
        cb4 = s4._callbacks(_WS())
        r4 = await cb4.tool_call("request_typed_email", {}, "fc-4")
        check("D1: request_typed_email is refused while the A2P gate is off",
              r4.get("sent") is False and "not enabled" in (r4.get("error") or ""), str(r4))


# ----------------------------------------------------------------- C/D3


def test_prompts_and_settings() -> None:
    print("-- C: inbound welcome + fork; D3: Deepgram ASR settings --")
    from vani import prompts
    from vani.contacts import ContactRecord
    from vani.context import ContextPacket
    from vani.engines.deepgram import build_settings_dict, keyterms_for
    from vani.config import Settings

    p_unknown = prompts.build_inbound_system_prompt(None, time_a="tomorrow at 10:00 AM CT", time_b="tomorrow at 2:30 PM CT")
    g_unknown = prompts.INBOUND_GREETING_UNKNOWN
    check("C: unknown greeting has welcome + consent + routing question",
          g_unknown.startswith("Hi, welcome to Things Alive")
          and "may be recorded" in g_unknown
          and "machine" in g_unknown and "business process" in g_unknown, g_unknown)
    check("C: machine welcome is Deepak's verbatim line, present in prompt",
          prompts.WELCOME_MACHINE in p_unknown
          and "voice to your Machines" in prompts.WELCOME_MACHINE
          and "what is the machine you want to talk to" in prompts.WELCOME_MACHINE)
    check("C: BP welcome mirror present in prompt",
          prompts.WELCOME_BP in p_unknown and "voice to your Business Processes" in prompts.WELCOME_BP)
    check("C: machine + BP use cases are in the fork",
          "machine-knowledge library" in p_unknown and "health cards" in p_unknown
          and "invoice and accounts-payable automation" in p_unknown
          and "order management" in p_unknown and "procurement" in p_unknown)
    check("C: no experience-center wording anywhere in the welcome path",
          "experience center" not in (g_unknown + p_unknown).lower())
    check("C: spell-back + confidence rule ride along in the inbound prompt",
          "SPELL-BACK BEFORE BOOKING" in p_unknown and "CONFIDENCE RULE" in p_unknown)
    check("D1: typed-SMS offer is GATED OUT of prompts while A2P is unregistered",
          "THE TYPED OPTION" not in p_unknown)
    p_sms = prompts.build_inbound_system_prompt(None, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT", sms_capture_enabled=True)
    check("D1: typed-SMS offer appears when capture is enabled",
          "THE TYPED OPTION" in p_sms and "request_typed_email" in p_sms)

    rec = ContactRecord(phone="+12012031340", name="Deepak", company="Things Alive (internal test)",
                        track="MI", email_hook="internal first voice test")
    g_rec = prompts.render_inbound_greeting(rec)
    check("C: recognized greeting keeps name + welcome frame + fork",
          g_rec.startswith("Hi Deepak,") and "welcome back to Things Alive" in g_rec
          and "internal first voice test" in g_rec and "business process" in g_rec, g_rec)

    # single-source greeting: pre-delivered flag swaps the instruction
    pkt = ContextPacket(contact_name="Jamie Rivera", company="Acme Paving", track="BP",
                        email="jamie@acmepaving.example", time_a="tomorrow at 10:00 AM CT",
                        time_b="tomorrow at 2:30 PM CT", retry_day="Friday")
    p_pre = prompts.build_system_prompt(pkt, greeting_pre_delivered=True)
    p_norm = prompts.build_system_prompt(pkt)
    check("C1: pre-delivered prompt tells the model NOT to re-speak the greeting",
          "ALREADY spoken" in p_pre and "Your first utterance" not in p_pre)
    check("C1: default prompt keeps the first-utterance instruction",
          "Your first utterance" in p_norm)
    vm_pre = prompts.build_voicemail_prompt(pkt, greeting_pre_delivered=True)
    check("C1: voicemail pre-delivered prompt forbids repeating the message",
          "Do NOT repeat it" in vm_pre)

    # Deepgram settings (D3/D4)
    s = Settings()
    pkt2 = ContextPacket(contact_name="Punitha Chowdary", company="Things Alive",
                         track="BP", language="en-IN", research_note="her GCC reporting work")
    d = build_settings_dict(s, pkt2, "prompt", "greeting")
    prov = d["agent"]["listen"]["provider"]
    check("D3a/Flux: en-IN packet uses flux-general-multi (hints are only valid there)",
          prov["model"] == "flux-general-multi", str(prov))
    check("D3b/Flux: NO deprecated agent.language in the payload (INVALID_SETTINGS guard)",
          "language" not in d["agent"], str(sorted(d["agent"].keys())))
    check("D3b/Flux: packet language rides as listen language_hints (en-IN)",
          prov.get("language_hints") == ["en-IN"], str(prov))
    check("D4/Nov 2: eot_timeout_ms is the 3000 ms backstop + eager EOT at 0.6 (latency retune)",
          prov.get("eot_timeout_ms") == 3000 and prov.get("eager_eot_threshold") == 0.6, str(prov))
    check("D3c: keyterms carry the caller's name + company",
          "Punitha Chowdary" in prov.get("keyterms", []) and "Things Alive" in prov.get("keyterms", []), str(prov.get("keyterms")))
    pkt3 = ContextPacket(contact_name="Jamie Rivera", company="Acme Paving", track="BP")
    d3 = build_settings_dict(s, pkt3, "p", "g")
    check("D3a/Flux: default (en-US) packet uses flux-general-en with NO language_hints",
          d3["agent"]["listen"]["provider"].get("model") == "flux-general-en"
          and "language_hints" not in d3["agent"]["listen"]["provider"]
          and "language" not in d3["agent"], str(d3["agent"]["listen"]["provider"]))
    check("D3a/Flux: Settings default listen model is the Flux English model (never nova-3)",
          s.deepgram_listen_model == "flux-general-en", s.deepgram_listen_model)
    pkt4 = ContextPacket(contact_name="Chandra Nayani", company="Southwest Airlines — GCC program",
                         track="BP", script={"greeting": "g", "system_prompt": "s", "voicemail": "v"})
    check("D3c/C3: script (white-label) keyterms never contain the company name",
          "Things Alive" not in keyterms_for(pkt4), str(keyterms_for(pkt4)))

    from deepgram.agent.v1.types.agent_v1settings import AgentV1Settings
    m = AgentV1Settings.model_validate(build_settings_dict(s, pkt2, "prompt", "greeting"))
    dumped_agent = m.model_dump(mode="json", exclude_none=True)["agent"]
    dumped = dumped_agent["listen"]["provider"]
    check("D3/D4: settings survive SDK validation (v2 provider, keyterms + EOT intact)",
          dumped.get("version") == "v2" and dumped.get("keyterms")
          and dumped.get("eot_timeout_ms") == 3000 and dumped.get("eager_eot_threshold") == 0.6,
          json.dumps(dumped))
    check("Flux: SDK-validated payload carries NO agent.language, keeps hints + multi model (en-IN)",
          "language" not in dumped_agent and dumped.get("language_hints") == ["en-IN"]
          and dumped.get("model") == "flux-general-multi",
          json.dumps(dumped_agent)[:200])
    m3 = AgentV1Settings.model_validate(build_settings_dict(s, pkt3, "p", "g"))
    dumped3 = m3.model_dump(mode="json", exclude_none=True)["agent"]["listen"]["provider"]
    check("Flux: SDK-validated en-US payload keeps flux-general-en, no hints key after dump",
          dumped3.get("model") == "flux-general-en" and "language_hints" not in dumped3,
          json.dumps(dumped3))


# -------------------------------------------------------------------- D1/D5


def test_typed_and_verify() -> None:
    print("-- D1/D5: typed capture + field verification --")
    from vani.typed_capture import extract_email, get_capture, record_capture
    from vani.verify import verify_fields

    check("D1: email extraction from a chatty reply",
          extract_email("Hi! My email is Punitha.Chowdary@Gmail.com — thanks") == "punitha.chowdary@gmail.com")
    check("D1: no email in body -> None", extract_email("call me later") is None)
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        record_capture(data_dir, "+1 (201) 203-1340", "typed.person@example.com")
        cap = get_capture(data_dir, "+12012031340")
        check("D1: capture store round-trips across phone formats",
              cap is not None and cap["email"] == "typed.person@example.com", str(cap))

    records = [{"phone": "+16824027912", "name": "Punitha", "company": "Things Alive",
                "email": "punitha.chowdary@gmail.com"}]
    v = verify_fields(records, name="Punitha", company="Things Alive",
                      email="punitha.chowdary@gmail.com", phone="+16824027912")
    check("D5: exact captures verify (name/company/email)",
          v["name"]["verified"] and v["company"]["verified"] and v["email"]["verified"], str(v))
    v2 = verify_fields(records, name="Anita", company="Things are live",
                       email="tonita.chaudhry@gmail.com", phone="+16824027912")
    # Semantics that matter: the invite-critical fields (name, email)
    # must NOT verify for the mishearings. Company is fuzzy by design —
    # "Things are live" mapping back to the index's "Things Alive" is
    # the verifier recovering the intended company, with score+match
    # recorded; it never gates an invite (the email verdict does).
    check("D5: b5d62efd7423 mishearings — name + email UNVERIFIED, company fuzzy-recovered",
          not v2["name"]["verified"] and not v2["email"]["verified"]
          and v2["company"]["verified"] and v2["company"]["matched"] == "Things Alive", str(v2))
    v3 = verify_fields(records, name="Punitha", company="Things Alive",
                       email="typed.person@example.com", typed_email="typed.person@example.com")
    check("D5: a typed email verifies via the typed source",
          v3["email"]["verified"] and v3["email"]["source"] == "typed_sms", str(v3))


# ------------------------------------------------- experience strategy


def test_lanes() -> None:
    print("-- Experience strategy: lane derivation in the contacts index + inbound walks/fork --")
    from vani import prompts
    from vani.contacts import ContactRecord, build_index

    # Contacts index: the lane is derived from the title at build
    # time; an explicit lane on a manual record always wins.
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        (data_dir / "manual_contacts.json").write_text(json.dumps([
            {"phone": "+15555550111", "name": "Eng Person", "company": "Acme",
             "title": "VP Engineering", "track": "MI"},
            {"phone": "+15555550222", "name": "Ops Person", "company": "Acme",
             "title": "Plant Manager", "track": "MI"},
            {"phone": "+15555550333", "name": "Explicit Person", "company": "Acme",
             "title": "Plant Manager", "track": "MI", "audience_lane": "engineering"},
        ]), encoding="utf-8")
        idx = build_index(data_dir, files_dir=data_dir)
        recs = idx["records"]
        check("lane: contacts build derives engineering from the title",
              recs["+15555550111"]["audience_lane"] == "engineering", str(recs["+15555550111"]))
        check("lane: contacts build derives operations for a plant title",
              recs["+15555550222"]["audience_lane"] == "operations", str(recs["+15555550222"]))
        check("lane: an explicit record lane wins over the title",
              recs["+15555550333"]["audience_lane"] == "engineering", str(recs["+15555550333"]))

    # Inbound: the machine walk follows the CALLER's lane; the fork
    # lines ride verbatim in both tracks; prediction honesty holds.
    eng = ContactRecord(phone="+15555550444", name="Rich Remmes", company="UEI",
                        title="Senior Director of Mechanical Engineering", track="MI",
                        email_hook="internal first voice test")
    p_eng = prompts.build_inbound_system_prompt(eng, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    check("inbound eng: engineering walk rides (test cases), operations walk absent",
          "test case" in p_eng and "shift by shift" not in p_eng)
    check("inbound eng: NO operations proof story in the engineering lane",
          "bearing failure showed up" not in p_eng and "No operations proof story in this lane" in p_eng)
    ops = ContactRecord(phone="+15555550555", name="Pat Cole", company="FreshLine Foods",
                        title="Plant Manager", track="MI", email_hook="filler downtime")
    p_ops = prompts.build_inbound_system_prompt(ops, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    check("inbound ops: operations walk rides (OEE/shift view), engineering walk absent",
          "shift by shift" in p_ops and "test case" not in p_ops)
    check("inbound ops: the one bearing proof story is present",
          "bearing failure showed up six weeks" in p_ops)
    check("inbound: FORK lines verbatim in both tracks (machine + process)",
          prompts.FORK_MACHINE in p_ops and prompts.FORK_BP in p_ops
          and prompts.FORK_MACHINE in p_eng and prompts.FORK_BP in p_eng)
    check("inbound: BP walk carries the approved integration language",
          "systems they already have" in p_ops and "ERP, EDI, email" in p_ops)
    risky = ["live on your fleet today", "instant prediction", "predicts instantly",
             "running live on your machines today", "from day one", "prediction from day",
             "predictions from day", "switches on instantly"]
    maturity_line = ("The platform is a work in progress — we're landing patch "
                     "updates as we go. What I can show you today is what the "
                     "features do.")
    for label, prompt in (("eng", p_eng), ("ops", p_ops)):
        low = prompt.lower()
        check(f"inbound {label}: WIP standing line present, no guarantee phrasing, no defect talk",
              maturity_line in prompt and all(r not in low for r in risky)
              and "ob-1" not in low and "defect" not in low,
              ", ".join(r for r in risky if r in low))


# ------------------------------------------------- mock-test fixes


def test_mock_fixes() -> None:
    print("-- Mock-test fixes (Oct 30): walk cap, patience, fork-early, current-systems, scrub --")
    from vani import prompts
    from vani.contacts import ContactRecord
    from vani.engines.deepgram import EOT_TIMEOUT_MS

    eng = ContactRecord(phone="+15555550444", name="Rich Remmes", company="UEI",
                        title="Senior Director of Mechanical Engineering", track="MI",
                        email_hook="internal first voice test")
    p_eng = prompts.build_inbound_system_prompt(eng, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    ops = ContactRecord(phone="+15555550555", name="Pat Cole", company="FreshLine Foods",
                        title="Plant Manager", track="MI", email_hook="filler downtime")
    p_ops = prompts.build_inbound_system_prompt(ops, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    p_unknown = prompts.build_inbound_system_prompt(None, time_a="tomorrow at 10:00 AM CT",
                                                    time_b="tomorrow at 2:30 PM CT")
    built = (("eng", p_eng), ("ops", p_ops), ("unknown", p_unknown))

    # Fix 2 (engine side): the recogniser waits out a thinking pause.
    # Nov 2 retune: the backstop is 3000 and eager end-of-turn hides
    # the think latency instead — patience now lives in the eager
    # discard (TurnResumed), not in a longer dead wait.
    from vani.engines.deepgram import EAGER_EOT_THRESHOLD

    check("pause: EOT_TIMEOUT_MS is 3000 (Nov 2 backstop)", EOT_TIMEOUT_MS == 3000, str(EOT_TIMEOUT_MS))
    check("pause: EAGER_EOT_THRESHOLD is 0.6 (Nov 2 latency retune)",
          EAGER_EOT_THRESHOLD == 0.6, str(EAGER_EOT_THRESHOLD))

    for label, prompt in built:
        low = prompt.lower()
        # Fix 1: the walk is capped at two use cases in the inbound flow.
        check(f"inbound {label}: walk capped at TWO use cases",
              "at most two" in low and "do not tour the whole platform" in low)
        # Fix 2 (prompt side): the patience rule rides in the inbound flow.
        check(f"inbound {label}: patience rule present (wait; never answer your own question)",
              "patience — let silence work" in low and "never answer your own question" in low)
        # Speech-formatting regression (Nov 2 trial): the
        # demonstration's no-labels rule rides in the inbound flow.
        check(f"inbound {label}: demonstration no-labels speech rule present (NEVER SPOKEN)",
              "NEVER SPOKEN" in prompt and "never use markdown" in prompt)
        # Fix 3: no marketing framing language anywhere in the built prompt.
        check(f"inbound {label}: NO 'experience center' wording in the built prompt",
              "experience center" not in low)
        # Fix 5: both current-systems questions ride in the inbound flow
        # (the unknown-caller prompt carries both tracks; recognized
        # callers carry the same routing block).
        check(f"inbound {label}: current-systems questions present (machine + BP) + the use rule",
              prompts.CURRENT_SYSTEMS_QUESTIONS["MI"] in prompt
              and prompts.CURRENT_SYSTEMS_QUESTIONS["BP"] in prompt
              and "half the unspoken objection" in low)

    # Fix 4: the fork is offered IMMEDIATELY after the demonstration
    # answer, not at the end of a tour — in the built inbound prompt
    # the four-part demonstration instruction precedes the fork lines.
    for label, prompt in built:
        check(f"inbound {label}: demonstration answer precedes the fork offer",
              prompt.index("four-part shape of THE DEMONSTRATION")
              < prompt.index(prompts.FORK_MACHINE)
              and "while the answer is still warm" in prompt)


# ------------------------------------------------- namas layer (inbound)


def test_namas_inbound() -> None:
    print("-- Namas layer (Oct 30): Sahasranamam frame in the inbound flow --")
    from vani import prompts
    from vani.contacts import ContactRecord

    nama_names = [
        "Madhu", "Mādhava", "Suhṛt", "Lokabandhu", "Manohara",
        "Bhakta-vatsala", "Satya", "Amānī", "Upakāra", "Priya", "Jitakrodha",
    ]
    eng = ContactRecord(phone="+15555550444", name="Rich Remmes", company="UEI",
                        title="Senior Director of Mechanical Engineering", track="MI",
                        email_hook="internal first voice test")
    p_eng = prompts.build_inbound_system_prompt(eng, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    ops = ContactRecord(phone="+15555550555", name="Pat Cole", company="FreshLine Foods",
                        title="Plant Manager", track="MI", email_hook="filler downtime")
    p_ops = prompts.build_inbound_system_prompt(ops, time_a="tomorrow at 10:00 AM CT",
                                                time_b="tomorrow at 2:30 PM CT")
    p_unknown = prompts.build_inbound_system_prompt(None, time_a="tomorrow at 10:00 AM CT",
                                                    time_b="tomorrow at 2:30 PM CT")
    built = (("eng", p_eng), ("ops", p_ops), ("unknown", p_unknown))

    for label, prompt in built:
        check(f"inbound {label}: namas layer present with all nine namas + inner-compass line",
              "HOW YOU CARRY YOURSELF — THE NAMAS" in prompt
              and all(n in prompt for n in nama_names)
              and "These names are your inner compass, never spoken on a call" in prompt,
              ", ".join(n for n in nama_names if n not in prompt))
        check(f"inbound {label}: layer sits before the call flow (it governs the beats)",
              prompt.index("HOW YOU CARRY YOURSELF — THE NAMAS") < prompt.index("CALL FLOW:"))
        check(f"inbound {label}: routing sections carry their nama tags",
              "Madhu: sweetness first" in prompt
              and "Bhakta-vatsala — complete attention" in prompt
              and "Satya — only from the knowledge you carry" in prompt
              and "Priya — the choice is entirely theirs" in prompt
              and "THE OFFER AND BOOKING (Upakāra + Priya" in prompt)
        check(f"inbound {label}: Upakāra gift line in the LIVE offer/booking close",
              "The map Deepak draws on that call is theirs either way" in prompt
              and "whether or not they ever buy anything" in prompt)


def test_sms_webhook() -> None:
    print("-- D1: /sms-inbound webhook stores the typed reply --")
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        data_dir.mkdir(parents=True)
        os.environ.update({
            "VANI_DATA_DIR": str(data_dir),
            "TWILIO_ACCOUNT_SID": "ACsmoketest00000000000000000000",
            "TWILIO_AUTH_TOKEN": "smoke-token",
            "TWILIO_NUMBER": "+18178093797",
            "PUBLIC_BASE_URL": "https://example.test",
            "DEEPGRAM_API_KEY": "smoke-key",
            "GEMINI_API_KEY": "", "OPENAI_API_KEY": "",
            "VANI_DRY_RUN": "1",
        })
        from fastapi.testclient import TestClient

        import vani.app as appmod
        from vani.typed_capture import get_capture

        client = TestClient(appmod.app)
        r = client.post("/sms-inbound", data={"From": "+12012031340", "Body": "punitha.chowdary@gmail.com"})
        check("D1: webhook 200 + confirmation reply",
              r.status_code == 200 and "got it" in r.text, f"{r.status_code} {r.text[:80]}")
        cap = get_capture(data_dir, "+12012031340")
        check("D1: typed email is in the capture store for the session to find",
              cap is not None and cap["email"] == "punitha.chowdary@gmail.com", str(cap))


def test_chandra_assertion() -> None:
    print("-- C3: Chandra white-label artifacts remain company-free --")
    texts: list[str] = []

    def collect(obj):
        if isinstance(obj, str):
            texts.append(obj)
        elif isinstance(obj, dict):
            for v in obj.values():
                collect(v)
        elif isinstance(obj, list):
            for v in obj:
                collect(v)

    for name in ("chandra_test_script.json", "chandra_test_call_payload.json"):
        p = ROOT / "data" / name
        if p.exists():
            collect(json.loads(p.read_text(encoding="utf-8")))
    blob = "\n".join(texts).lower()
    check("C3: no 'things alive' / 'things ai' in the armed Chandra script artifacts",
          "things alive" not in blob and "things ai" not in blob,
          f"{len(texts)} strings scanned")


def test_day_guard() -> None:
    print("-- Fix C: one-call-per-day guard helpers + test contact --")
    from datetime import datetime as _dt
    from datetime import timedelta, timezone

    from vani import dayguard

    fri = _dt(2026, 10, 30, 12, 0, tzinfo=dayguard.CT)
    days = dayguard.next_working_days(fri)
    check("C: next 3 working days after Fri Oct 30 2026 are Mon Nov 2 / Tue Nov 3 / Wed Nov 4",
          [d.isoformat() for d in days] == ["2026-11-02", "2026-11-03", "2026-11-04"],
          str(days))
    props = dayguard.build_proposals(fri)
    check("C: proposals recommend the one-week follow-up day 'Fri Nov 6, 2026' (Oct 30 + 7), alternates Mon Nov 9 / Tue Nov 10 not recommended",
          props[0]["label"] == "Fri Nov 6, 2026" and props[0]["recommended"] is True
          and props[1]["recommended"] is False and props[2]["recommended"] is False
          and [p["date"] for p in props] == ["2026-11-06", "2026-11-09", "2026-11-10"],
          str(props))
    mon = _dt(2026, 11, 2, 12, 0, tzinfo=dayguard.CT)
    check("C: a call on Mon Nov 2 2026 proposes next on Mon Nov 9, 2026 (one-week gap)",
          dayguard.followup_day(mon).isoformat() == "2026-11-09"
          and dayguard.build_proposals(mon)[0]["label"] == "Mon Nov 9, 2026",
          str(dayguard.build_proposals(mon)))
    sat = _dt(2026, 10, 31, 12, 0, tzinfo=dayguard.CT)
    check("C: a call on Sat Oct 31 2026 rolls the +7 day (Sat Nov 7) forward to Mon Nov 9, 2026",
          dayguard.followup_day(sat).isoformat() == "2026-11-09",
          str(dayguard.followup_day(sat)))

    def row(cid, phone, ts, outcome, **kw):
        r = {"call_id": cid, "direction": "outbound", "phone": phone,
             "ts": ts, "outcome": outcome}
        r.update(kw)
        return r

    now = _dt.now(dayguard.CT)
    today_utc = now.astimezone(timezone.utc).isoformat(timespec="seconds")
    yday = (now - timedelta(days=1)).astimezone(timezone.utc).isoformat(timespec="seconds")
    phone = "+15555550123"
    rows_today = [row("a1", phone, today_utc, "queued"),
                  row("a1", phone, today_utc, "No engine available")]
    hit = dayguard.called_today(rows_today, phone)
    check("C: a real call today (even an engine-failure outcome) triggers the guard",
          hit is not None and hit["outcome"] == "No engine available", str(hit))
    check("C: a call yesterday does NOT trigger the guard",
          dayguard.called_today([row("a0", phone, yday, "Voicemail dropped")], phone) is None)
    msg = dayguard.guard_message("Jamie Rivera", hit, props)
    check("C: guard message carries name, time, outcome, rule and the one-week follow-up day",
          "Jamie Rivera" in msg and "one call per contact per day" in msg
          and "No engine available" in msg and "Fri Nov 6, 2026" in msg
          and "one-week gap" in msg, msg)
    corr = [row("a2", phone, today_utc, "queued", type="correction"),
            {"call_id": "a3", "direction": "inbound", "phone": phone,
             "ts": today_utc, "outcome": "answered"}]
    check("C: correction + inbound rows never count as dial attempts",
          dayguard.called_today(corr, phone) is None)
    trial_rows = [row("t1", "+12012031340", today_utc, "queued", trial=True),
                  row("t1", "+12012031340", today_utc, "Completed — no booking", trial=True)]
    thit = dayguard.called_today(trial_rows, "+12012031340")
    check("C: trial rows are visible as trial (the app-level guard exempts the test contact)",
          thit is not None and thit["trial"] is True, str(thit))
    from vani.config import Settings as _Settings

    check("C: Settings carries the designated TEST CONTACT number",
          _Settings().test_contact_phone == "+12012031340", _Settings().test_contact_phone)


async def test_connect_retry() -> None:
    print("-- G: Deepgram connect retry (Nov 2 handshake failure) --")
    import deepgram as deepgram_pkg

    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.engines.base import EngineCallbacks, EngineError
    from vani.engines.deepgram import DeepgramEngine

    async def _noop(*_a, **_k):
        return None

    async def _tool(_n, _a, _c):
        return {}

    cb = EngineCallbacks(
        audio_out=_noop, transcript=_noop, tool_call=_tool, error=_noop
    )
    packet = ContextPacket(
        contact_name="Retry Test", company="Things Alive", title="",
        track="MI", research_note="offline retry test — no network",
        phone="", language="",
    )
    settings = Settings(deepgram_api_key="offline-test-key")

    class FakeSock:
        def __init__(self):
            self.settings_sent = False

        async def send_settings(self, _msg):
            self.settings_sent = True

        async def recv(self):
            await asyncio.Event().wait()  # blocks until close() cancels

    class FakeCM:
        def __init__(self, behavior):
            self.behavior = behavior
            self.sock = FakeSock()

        async def __aenter__(self):
            if self.behavior == "raise":
                raise RuntimeError("invalid Connection header: close")
            return self.sock

        async def __aexit__(self, *_a):
            return None

    def fake_client_factory(behaviors):
        state = {"n": 0}

        class FakeV1:
            @staticmethod
            def connect():
                behavior = behaviors[min(state["n"], len(behaviors) - 1)]
                state["n"] += 1
                return FakeCM(behavior)

        class FakeAgent:
            v1 = FakeV1()

        class FakeClient:
            def __init__(self, **_kw):
                self.agent = FakeAgent()

        return FakeClient

    real_client = deepgram_pkg.AsyncDeepgramClient
    try:
        # 1) first handshake rejected, retry succeeds -> absorbed,
        #    connect() returns normally, 2 attempts recorded.
        deepgram_pkg.AsyncDeepgramClient = fake_client_factory(["raise", "ok"])
        eng = DeepgramEngine(settings, cb)
        await eng.connect(packet, "prompt", "greeting")
        check("G: retry absorbs a single handshake rejection",
              eng._sock is not None and eng.connect_attempts == 2,
              f"attempts={eng.connect_attempts}")
        await eng.close()

        # 2) both attempts rejected -> EngineError (session benches +
        #    falls back exactly as before).
        deepgram_pkg.AsyncDeepgramClient = fake_client_factory(["raise", "raise"])
        eng2 = DeepgramEngine(settings, cb)
        raised = False
        try:
            await eng2.connect(packet, "prompt", "greeting")
        except EngineError:
            raised = True
        check("G: exhausted retry still raises EngineError",
              raised and eng2.connect_attempts == 2,
              f"raised={raised} attempts={eng2.connect_attempts}")

        # 3) clean first attempt -> exactly 1 attempt, no retry burn.
        deepgram_pkg.AsyncDeepgramClient = fake_client_factory(["ok"])
        eng3 = DeepgramEngine(settings, cb)
        await eng3.connect(packet, "prompt", "greeting")
        check("G: clean connect uses exactly one attempt",
              eng3.connect_attempts == 1, f"attempts={eng3.connect_attempts}")
        await eng3.close()
    finally:
        deepgram_pkg.AsyncDeepgramClient = real_client


# ----------------------------------------------------------------- H: barge-in


async def test_barge_in() -> None:
    print("-- H: barge-in — UserStartedSpeaking flushes Twilio's playout buffer (Nov 2) --")
    import base64 as b64mod

    import deepgram as deepgram_pkg

    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.engines.base import EngineCallbacks
    from vani.engines.deepgram import DeepgramEngine

    # 1) Adapter: a UserStartedSpeaking event from Deepgram reaches
    #    the session hook; a LatencyReport is absorbed without error.
    from deepgram.agent.v1.types.agent_v1latency_report import AgentV1LatencyReport
    from deepgram.agent.v1.types.agent_v1user_started_speaking import (
        AgentV1UserStartedSpeaking,
    )

    class QueueSock:
        def __init__(self, items):
            self._items = list(items)
            self.settings_sent = False

        async def send_settings(self, _msg):
            self.settings_sent = True

        async def recv(self):
            if self._items:
                return self._items.pop(0)
            await asyncio.Event().wait()  # blocks until close() cancels

    class QueueCM:
        def __init__(self, sock):
            self.sock = sock

        async def __aenter__(self):
            return self.sock

        async def __aexit__(self, *_a):
            return None

    def factory(sock):
        class FakeV1:
            @staticmethod
            def connect():
                return QueueCM(sock)

        class FakeAgent:
            v1 = FakeV1()

        class FakeClient:
            def __init__(self, **_kw):
                self.agent = FakeAgent()

        return FakeClient

    async def _noop(*_a, **_k):
        return None

    async def _tool(_n, _a, _c):
        return {}

    packet = ContextPacket(
        contact_name="Barge Test", company="Things Alive", title="",
        track="MI", research_note="offline barge-in test — no network",
        phone="", language="",
    )
    settings = Settings(deepgram_api_key="<redacted>")
    real_client = deepgram_pkg.AsyncDeepgramClient
    try:
        fired = {"n": 0}
        errors: list = []

        async def _hook():
            fired["n"] += 1

        async def _err(exc):
            errors.append(exc)

        cb = EngineCallbacks(
            audio_out=_noop, transcript=_noop, tool_call=_tool,
            error=_err, user_started_speaking=_hook,
        )
        sock = QueueSock([
            AgentV1UserStartedSpeaking(),
            AgentV1LatencyReport(total_latency=1.25, stt_latency=0.3,
                                 ttt_text_latency=0.7, tts_latency=0.25),
        ])
        deepgram_pkg.AsyncDeepgramClient = factory(sock)
        eng = DeepgramEngine(settings, cb)
        await eng.connect(packet, "prompt", "greeting")
        await asyncio.sleep(0.3)
        check("H: UserStartedSpeaking reaches the session barge-in hook",
              fired["n"] == 1, f"fired={fired['n']}")
        check("H: LatencyReport is absorbed (no engine error)",
              not errors, str(errors))
        await eng.close()

        # 2) No hook wired (other engines / older call sites): the
        #    event is a safe no-op, never an error.
        cb2 = EngineCallbacks(
            audio_out=_noop, transcript=_noop, tool_call=_tool, error=_err
        )
        sock2 = QueueSock([AgentV1UserStartedSpeaking()])
        deepgram_pkg.AsyncDeepgramClient = factory(sock2)
        eng2 = DeepgramEngine(settings, cb2)
        await eng2.connect(packet, "prompt", "greeting")
        await asyncio.sleep(0.3)
        check("H: UserStartedSpeaking with no hook wired is a safe no-op",
              not errors, str(errors))
        await eng2.close()
    finally:
        deepgram_pkg.AsyncDeepgramClient = real_client

    # 3) Session: queued agent audio + caller speech onset -> exactly
    #    one Twilio "clear"; a second onset with nothing queued sends
    #    nothing; voicemail mode never clears.
    class _RecWS:
        def __init__(self):
            self.sent: list = []

        async def send_text(self, t):
            self.sent.append(json.loads(t))

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        pkt = ContextPacket(contact_name="Jamie Rivera", company="Acme",
                            phone="+15555550123", call_id="barge-1")
        s = _make_session(data_dir, LoggingBookingService(data_dir), pkt)
        ws = _RecWS()
        s._stream_sid = "MZ-barge-test"
        cb3 = s._callbacks(ws)
        frame_2s = b64mod.b64encode(b"\xff" * 16000).decode()  # 2.0 s of μ-law
        await cb3.audio_out(frame_2s)
        await cb3.user_started_speaking()
        clears = [m for m in ws.sent if m.get("event") == "clear"]
        check("H: barge-in flushes queued agent audio (one Twilio clear)",
              len(clears) == 1 and clears[0].get("streamSid") == "MZ-barge-test",
              str(ws.sent))
        await cb3.user_started_speaking()
        clears = [m for m in ws.sent if m.get("event") == "clear"]
        check("H: second onset with nothing queued sends no clear",
              len(clears) == 1, str(ws.sent))
        s._vm_mode = True
        s._vm_delivery_open = True
        await cb3.audio_out(frame_2s)
        await cb3.user_started_speaking()
        clears = [m for m in ws.sent if m.get("event") == "clear"]
        check("H: voicemail mode never clears (armed delivery is protected)",
              len(clears) == 1, str(ws.sent))


# ------------------------------------------------- I Nov 2 defect package


class _FakeWS:
    """Twilio-side socket double (smoke_test pattern): queues the
    connected/start events, records everything the session sends."""

    def __init__(self, call_id: str):
        import asyncio as _a

        self._incoming: "asyncio.Queue[str]" = _a.Queue()
        self.sent: list[dict] = []
        self._incoming.put_nowait(json.dumps({"event": "connected", "protocol": "Call", "version": "1.0.0"}))
        self._incoming.put_nowait(json.dumps({
            "event": "start",
            "start": {
                "streamSid": "MZ-i-test",
                "callSid": "CA-i-test",
                "customParameters": {"call_id": call_id},
            },
        }))

    async def accept(self):
        pass

    async def receive_text(self) -> str:
        return await self._incoming.get()

    async def send_text(self, text: str):
        self.sent.append(json.loads(text))

    def finish(self):
        self._incoming.put_nowait(json.dumps({"event": "stop"}))

    def media(self, payload: str):
        """Enqueue one inbound Twilio media frame (far-end audio)."""
        self._incoming.put_nowait(json.dumps({
            "event": "media",
            "streamSid": "MZ-i-test",
            "media": {"payload": payload},
        }))

    def media_frames(self) -> int:
        return sum(1 for m in self.sent if m.get("event") == "media")


async def _wait_for(pred, timeout: float = 8.0) -> bool:
    import asyncio as _a

    deadline = _a.get_event_loop().time() + timeout
    while _a.get_event_loop().time() < deadline:
        if pred():
            return True
        await _a.sleep(0.05)
    return pred()


class _DropRecorder:
    """Fake app-layer on_vm_drop (Nov 3 deterministic drop): records
    the redirect requests the session makes — the TwiML <Pause>
    length of each — and answers as Twilio would. Tests then play
    the carrier's other part: they stamp the call's completion via
    session.note_twilio_completed(...), exactly as the app's
    /status handler does in production, and the session's duration
    rule settles the outcome on that evidence."""

    def __init__(self, accept: bool = True):
        self.calls: list[float] = []
        self.accept = accept

    async def __call__(self, pause_s: float) -> bool:
        self.calls.append(pause_s)
        return self.accept


def _mailbox_engine_cls():
    from vani.engines.mock import MockEngine

    class _MailboxEngine(MockEngine):
        """Conversational until the test says otherwise: speaks the
        greeting (≥1 agent utterance BEFORE any AMD), hears the
        mailbox answer, then holds. say_exactly is NOT the delivery
        path since Nov 3 (the drop is a Twilio redirect); it only
        records, so tests can prove the session never asks the
        engine to deliver — `injected` must stay empty on VM calls
        (it still fills on escalation bridge lines, a live-call
        path)."""

        def __init__(self, settings, callbacks):
            super().__init__(settings, callbacks)
            self.injected: list[str] = []

        async def _run(self):
            if self._mode == "voicemail":
                return
            await self._speak(self._greeting)
            await self._listen("Hi, this is Marty Price.")
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                raise

        async def say_exactly(self, text: str) -> None:
            self.injected.append(text)

        async def converse(self, text: str) -> None:
            await self._speak(text)

        async def mailbox_line(self, text: str) -> None:
            await self._listen(text)

    return _MailboxEngine


async def _run_amd_call(tmp: str, *, amd_value: str = "machine_start"):
    """Drive one outbound session whose AMD verdict arrives only
    AFTER the first agent utterance. Returns (session, engine, ws,
    amd_cell, task, drops) with the call still live."""
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani import session as session_mod
    from vani.session import CallSession

    data_dir = Path(tmp)
    engine_cls = _mailbox_engine_cls()
    session_mod.ENGINE_CLASSES["mock"] = engine_cls
    pkt = ContextPacket(
        contact_name="Marty Price", company="Veeco",
        title="Director of Manufacturing Engineering", track="MI",
        email_hook="callback owed",
        research_note="internal sheet brief — never spoken",
        phone="+15127058492", step_number=1, attempt_number=2,
        time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
        retry_day="Tuesday", call_id="i-amd-1",
    )
    amd_cell: dict = {"v": None}
    drops = _DropRecorder()
    session = CallSession(
        settings=Settings(data_dir=data_dir),
        router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
        booking=LoggingBookingService(data_dir),
        packet=pkt,
        amd_getter=lambda: amd_cell["v"],
        engine_override="mock",
        on_vm_drop=drops,
    )
    ws = _FakeWS(pkt.call_id)
    task = asyncio.create_task(session.handle_twilio_ws(ws))
    ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
    assert ok, "engine never became ready"
    return session, session.engine, ws, amd_cell, task, drops


async def test_amd_midcall() -> None:
    print("-- I: late AMD — voicemail mode engages mid-conversation --")
    import vani.session as session_mod
    from vani.prompts import render_voicemail
    from vani.session import (
        OUTCOME_VM_DROPPED,
        OUTCOME_VM_MAILBOX_FULL,
        OUTCOME_VM_UNCONFIRMED,
    )

    saved = {k: getattr(session_mod, k) for k in
             ("VM_DROP_END_WAIT_S", "VM_TTS_CHARS_PER_S", "VM_DROP_CONFIRM_MARGIN_S")}
    session_mod.VM_DROP_END_WAIT_S = 30.0  # the beep must win in these cases
    session_mod.VM_TTS_CHARS_PER_S = 5000.0  # speak estimate ~0.1 s: fast, deterministic
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # --- case 1: machine verdict mid-call; the beep hands the
        # call to Twilio and the carrier duration evidence proves
        # the drop (Nov 3 path — the engine never speaks it).
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, drops = await _run_amd_call(tmp)
            check("I: session began as a live conversation (not VM)",
                  session._vm_mode is False and session.receiver_state() == "talking")
            amd_cell["v"] = "machine_start"  # the Marty race: verdict lands late
            switched = await _wait_for(lambda: session._vm_mode)
            check("I: late machine AMD switches the session to voicemail mode", switched)
            check("I: receiver state reads voicemail after the switch",
                  session.receiver_state() in ("voicemail", "voicemail_delivering"),
                  session.receiver_state())
            await engine.mailbox_line(
                "sorry I'm not able to take your call right now, but please leave "
                "your name, number, and a brief message after the tone."
            )
            frames_before = ws.media_frames()
            await engine.converse("Thank you for confirming, Marty!")
            check("I: conversational audio after the switch is gated (never reaches Twilio)",
                  ws.media_frames() == frames_before,
                  f"{frames_before} -> {ws.media_frames()}")
            res = await engine.cb.tool_call(
                "book_meeting", {"chosen_time": "today at 11:00 AM CT"}, "i-x")
            check("I: tools refuse in voicemail mode",
                  res.get("booked") is False and "voicemail mode" in (res.get("error") or ""),
                  str(res))
            amd_cell["v"] = "machine_end_beep"  # greeting over: the drop trigger
            redirected = await _wait_for(lambda: session._vm_redirect_accepted)
            check("I: the beep hands the call to Twilio — redirect with NO pause",
                  redirected and drops.calls == [0.0], str(drops.calls))
            check("I: the engine is NEVER asked to speak the message (no injection)",
                  engine.injected == [], str(engine.injected))
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("I: the drop is proven by the carrier duration evidence", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("I: outcome is 'Voicemail dropped' — never 'Completed — no booking'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)

        # --- case 2: redirect accepted, but the call ends almost at
        # once — long before the message could have been spoken.
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, drops = await _run_amd_call(tmp)
            amd_cell["v"] = "machine_end_beep"
            await _wait_for(lambda: session._vm_mode)
            await engine.mailbox_line("please leave a message after the tone.")
            redirected = await _wait_for(lambda: session._vm_redirect_accepted)
            check("I: (early-end) the drop was still handed to Twilio, engine silent",
                  redirected and drops.calls == [0.0] and engine.injected == [],
                  f"{drops.calls} / {engine.injected}")
            session.note_twilio_completed(session._vm_redirect_wall + 0.01)
            await _wait_for(lambda: session._vm_drop_settled)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("I: (early-end) outcome is the honest unconfirmed label",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)

        # --- case 3: machine verdict, mailbox announces it is full
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, drops = await _run_amd_call(tmp)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await engine.mailbox_line(
                "Sorry, this mailbox is full and cannot accept any messages at this time."
            )
            settled = await _wait_for(lambda: session._vm_mailbox_full)
            check("I: (full) the far-end full-mailbox line is detected after the switch", settled)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("I: (full) outcome is the mailbox-full label, nothing redirected or injected",
                  session.outcome == OUTCOME_VM_MAILBOX_FULL
                  and drops.calls == [] and engine.injected == [],
                  f"{session.outcome} / {drops.calls} / {engine.injected}")
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


async def test_panel_controls_session() -> None:
    print("-- I: panel stop + take-over at the session layer --")
    import vani.session as session_mod
    from vani.prompts import ESCALATION_BRIDGE_LINE
    from vani.session import OUTCOME_PANEL_STOP

    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # stop: outcome records the panel stop truthfully
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, _drops = await _run_amd_call(tmp)
            amd_cell["v"] = "human"
            await asyncio.sleep(0.4)  # watcher sees the human verdict and stands down
            check("I: panel stop accepted on a live call", session.request_panel_stop() is True)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("I: stopped call's outcome is 'Stopped from the panel by Deepak'",
                  session.outcome == OUTCOME_PANEL_STOP, session.outcome)

        # take-over: existing escalation machinery, panel_takeover trigger
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, _drops = await _run_amd_call(tmp)
            amd_cell["v"] = "human"
            captured: list[tuple[str, str]] = []

            async def _esc(reason: str, trigger: str) -> bool:
                captured.append((reason, trigger))
                return True

            session._on_escalate = _esc
            ok, reason = await session.request_panel_takeover()
            check("I: take-over fires the escalation path",
                  ok and session.escalated, f"{ok} {reason}")
            check("I: take-over is recorded with the panel_takeover trigger",
                  captured and captured[0][1] == "panel_takeover", str(captured))
            check("I: take-over speaks the exact bridge line first",
                  ESCALATION_BRIDGE_LINE in engine.injected, str(engine.injected))
            ws.finish()
            await asyncio.wait_for(task, timeout=10)

        # take-over refuses on a voicemail receiver
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, _drops = await _run_amd_call(tmp)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            ok, reason = await session.request_panel_takeover()
            check("I: take-over refuses when the receiver is a voicemail",
                  ok is False and "voicemail" in reason, f"{ok} {reason}")
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
    finally:
        session_mod.ENGINE_CLASSES["mock"] = real_mock


def test_call_decision_rule() -> None:
    print("-- K: call-initiation rule — email never generates a call; follow-ups are Deepak's decision --")
    import importlib.util
    from datetime import timezone as _tz

    from vani import dayguard

    spec = importlib.util.spec_from_file_location(
        "contact_dossier_k", ROOT / "scripts" / "contact_dossier.py")
    cd = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cd)

    now = datetime.now(dayguard.CT)
    today_utc = now.astimezone(_tz.utc).isoformat(timespec="seconds")
    email_only = "+15555550101"
    called = "+15555550102"
    with tempfile.TemporaryDirectory() as td:
        data_dir = Path(td)
        (data_dir / "contacts.json").write_text(json.dumps({"records": {
            email_only: {"name": "Email Only", "company": "MailCo", "track": "MI",
                         "email": "e@example.com", "email_hook": "step 1 hook",
                         "research_note": "researched; Apollo step 1 delivered"},
            called: {"name": "Called Today", "company": "CallCo", "track": "MI",
                     "email": "c@example.com", "email_hook": "step 1 hook",
                     "research_note": "researched"},
        }}), encoding="utf-8")
        rows = [
            {"call_id": "k1", "direction": "outbound", "phone": called,
             "ts": today_utc, "outcome": "queued", "attempt_number": 1},
            {"call_id": "k1", "direction": "outbound", "phone": called,
             "ts": today_utc, "outcome": "Completed — no booking",
             "attempt_number": 1},
        ]
        (data_dir / "call_history.jsonl").write_text(
            "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
        orig_data = cd.DATA
        cd.DATA = data_dir
        try:
            d_email = cd.Feed().dossier(email_only)
            check("K: email activity alone generates NO call item and NO call proposals",
                  not any(i["text"].startswith("Attempt") for i in d_email["action_items"])
                  and d_email["call_proposals"] == [],
                  str(d_email["action_items"]))
            d_called = cd.Feed().dossier(called)
            due_label = dayguard.day_label(dayguard.followup_day(now))
            expected = (f"Attempt 2 of 3 — due {due_label} (one-week gap after "
                        f"today's call; Deepak to decide the call)")
            match = [i for i in d_called["action_items"] if i["text"] == expected]
            check("K: a made call's follow-up is a DUE item at +7 days, owned by Deepak",
                  len(match) == 1 and match[0]["owner"] == "Deepak",
                  str(d_called["action_items"]))
            check("K: no Vani-owned call follow-up items remain",
                  not any(i["owner"] == "Vani" and i["text"].startswith("Attempt")
                          for i in d_called["action_items"]),
                  str(d_called["action_items"]))
        finally:
            cd.DATA = orig_data


def test_live_console_data() -> None:
    print("-- I: live transcript tail + boundary-clean clip --")
    from vani.contacts import _clip
    from vani.context import ContextPacket
    from vani.transcript import TranscriptRecorder, tail_transcript_segments

    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        pkt = ContextPacket(contact_name="Marty Price", company="Veeco",
                            phone="+15127058492", call_id="i-live-1")
        rec = TranscriptRecorder(data_dir, "i-live-1", pkt, "mock")
        rec.record_line("vani", "Hi Marty, I'm Vani.", True)
        rec.record_line("prospect", "Hi, this is Marty Price.", True)
        rec.record_line("vani", "partial draft", False)  # non-final: excluded
        segs = tail_transcript_segments(data_dir, "i-live-1")
        check("I: live tail returns final segments mid-call, in order",
              [s["role"] for s in segs] == ["vani", "prospect"]
              and segs[0]["text"].startswith("Hi Marty"), str(segs))
        rec.close("Completed — no booking", 0.5, 0.01, "test")
        check("I: tail still resolves after the call closes",
              len(tail_transcript_segments(data_dir, "i-live-1")) == 2)

    full_note = (
        "First live conversation of the campaign (Tue Oct 27, while traveling). "
        "Kept his own callback appointment hour on Wed — went to voicemail. "
        "RECONCILED Oct 30 PM: no Friday founder dial to this contact is in the "
        "call logs, so Friday's attempt never happened and no Friday voicemail "
        "promise was ever spoken. Monday is the SAME attempt, a make-up — "
        "opener owns the Friday miss. If Deepak did dial Friday using the "
        "sheet, the make-up message would already be on Marty's phone."
    )
    clipped = _clip(full_note, 400)
    check("I: store clip never cuts mid-word (the 'Friday u' fragment)",
          "Friday u" not in clipped
          and full_note.startswith(clipped)
          and (len(clipped) == len(full_note) or full_note[len(clipped)] in " ."),
          clipped[-60:])


def test_panel_endpoints() -> None:
    print("-- I: /calls/{id}/stop + /takeover endpoints + /health console fields --")
    from fastapi.testclient import TestClient

    import vani.app as appmod
    from vani.context import ContextPacket

    Path(appmod.settings.data_dir).mkdir(parents=True, exist_ok=True)

    hangups: list[str] = []

    async def _fake_hangup(settings, sid):
        hangups.append(sid)

    class _StubSession:
        def __init__(self, vm: bool = False, takeover=(True, "")):
            self.engine_name = "mock"
            self._started_wall = None
            self.outcome = "Completed — no booking"
            self._vm_mode = vm
            self.recorder = None
            self.stop_flag = False
            self._takeover = takeover

        def receiver_state(self):
            return "voicemail" if self._vm_mode else "talking"

        def request_panel_stop(self):
            self.stop_flag = True
            return True

        async def request_panel_takeover(self):
            return self._takeover

    orig_hangup = appmod.hangup_call
    appmod.hangup_call = _fake_hangup
    try:
        client = TestClient(appmod.app, raise_server_exceptions=False)

        def _entry(cid: str, session, sid: str | None = "CA-stub"):
            pkt = ContextPacket(contact_name="Stub Person", company="Stub Co",
                                phone="+15555550123", call_id=cid)
            e = appmod.PendingCall(packet=pkt, twilio_call_sid=sid, status="placed")
            e.session = session
            appmod.pending[cid] = e
            return e

        # health shape carries the console fields for a live call
        stub = _StubSession()
        _entry("i-ep-1", stub)
        h = client.get("/health").json()
        live = {c["call_id"]: c for c in h["live_calls"]}
        row = live.get("i-ep-1") or {}
        check("I: /health live_calls carry amd_result / receiver_state / vm_triggered / live_transcript",
              {"amd_result", "receiver_state", "vm_triggered", "live_transcript"} <= set(row)
              and row.get("receiver_state") == "talking" and row.get("vm_triggered") is False,
              str(sorted(row)))

        # stop: terminates via the carrier path + flags the session
        r = client.post("/calls/i-ep-1/stop")
        body = r.json()
        check("I: stop ends a live call (hangup by SID + session flagged)",
              r.status_code == 200 and body.get("ok") is True
              and hangups == ["CA-stub"] and stub.stop_flag is True, str(body)[:200])
        # idempotent: entry now terminal -> already_ended, no second hangup
        appmod.pending["i-ep-1"].status = "ended:Stopped from the panel by Deepak"
        r2 = client.post("/calls/i-ep-1/stop")
        check("I: second stop press reports already-ended and does nothing",
              r2.status_code == 200 and r2.json().get("already_ended") is True
              and hangups == ["CA-stub"], str(r2.json())[:200])
        # stop refuses a merely-queued registration (that's /end's job)
        _entry("i-ep-2", None, sid=None)
        appmod.pending["i-ep-2"].session = None
        r3 = client.post("/calls/i-ep-2/stop")
        check("I: stop refuses a queued-only call with 409",
              r3.status_code == 409, str(r3.status_code))

        # takeover: voicemail receiver refuses; talking receiver fires
        _entry("i-ep-3", _StubSession(vm=True))
        r4 = client.post("/calls/i-ep-3/takeover")
        check("I: takeover refuses a voicemail receiver with 409",
              r4.status_code == 409 and "voicemail" in (r4.json().get("error") or ""),
              str(r4.json())[:200])
        _entry("i-ep-4", _StubSession(vm=False, takeover=(True, "")))
        r5 = client.post("/calls/i-ep-4/takeover")
        check("I: takeover on a talking receiver succeeds",
              r5.status_code == 200 and r5.json().get("ok") is True, str(r5.json())[:200])
        _entry("i-ep-5", _StubSession(vm=False, takeover=(False, "already in progress")))
        r6 = client.post("/calls/i-ep-5/takeover")
        check("I: takeover surfaces the session's refusal as 409",
              r6.status_code == 409 and "already in progress" in (r6.json().get("error") or ""),
              str(r6.json())[:200])
        for cid in ("i-ep-1", "i-ep-2", "i-ep-3", "i-ep-4", "i-ep-5"):
            appmod.pending.pop(cid, None)
    finally:
        appmod.hangup_call = orig_hangup


# ------------------------------------------------- J: IMIG research step

def test_imig_research() -> None:
    print("-- J: IMIG research step — request → draft → verify → callable --")
    import importlib.util

    from vani import research
    from vani.contacts import write_store

    phone = "+19995550101"  # synthetic 555 number — never a real contact
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        files_dir = Path(tmp) / "files"
        data_dir.mkdir()
        files_dir.mkdir()
        # Base contact exists (Apollo-style) with NO research note yet.
        (data_dir / "manual_contacts.json").write_text(json.dumps([{
            "phone": phone, "name": "Synthetic Person",
            "company": "Synthetic Co", "title": "Director of Manufacturing Engineering",
            "track": "MI",
        }]), encoding="utf-8")
        write_store(data_dir, files_dir)

        st = research.research_state(data_dir, phone=phone, company="Synthetic Co")
        check("J: fresh contact is not_researched", st["status"] == "not_researched", st["status"])

        r = research.record_request(data_dir, "", phone=phone, by="Deepak")
        check("J: request resolves the company from the index and records",
              r.get("ok") is True and r["research"]["status"] == "requested"
              and r["research"]["requested_by"] == "Deepak", str(r)[:200])
        r2 = research.record_request(data_dir, "", phone="+19995550199")
        check("J: request with no company anywhere is refused, not fabricated",
              r2.get("ok") is False, str(r2)[:160])

        payload = {
            "company": "Synthetic Co",
            "phone": phone,
            "contact_name": "Synthetic Person",
            "contact_title": "Director of Manufacturing Engineering",
            "run_cost_usd": 0.11,
            "synthetic": True,
            "draft_email_hook": "synthetic expansion",
            "company_brief": [
                {"claim": "Synthetic Co runs three plants making synthetic widgets.",
                 "source": "IMIG · web"},
                {"claim": "A synthetic MES rollout was announced this year.",
                 "source": "IMIG · uploaded doc"},
            ],
            "decision_makers": [
                {"name": "Synthetic Person", "title": "Director of Manufacturing Engineering",
                 "linkedin": "https://www.linkedin.com/in/synthetic", "relevance": "85%",
                 "verify_flag": False},
                {"name": "Other Synthetic", "title": "VP Operations",
                 "linkedin": "", "relevance": "70%"},
            ],
            "sources": ["IMIG run (synthetic fixture)"],
        }
        ing = research.ingest_payload(data_dir, payload, source_file="synthetic.json")
        check("J: ingest lands a draft", ing.get("ok") is True
              and ing["research"]["status"] == "drafted", str(ing)[:200])
        draft = ing["research"]["draft"] or {}
        check("J: people facts are force-flagged unverified at ingest",
              bool(draft.get("decision_makers"))
              and all(m["verify_flag"] is True for m in draft["decision_makers"]))
        check("J: brief claims keep their IMIG source labels",
              [c["source"] for c in draft.get("company_brief", [])]
              == ["IMIG · web", "IMIG · uploaded doc"])
        check("J: draft note + hook clause are composed from the brief",
              "three plants" in draft.get("draft_research_note", "")
              and "synthetic expansion" in draft.get("draft_hook_clause", ""),
              draft.get("draft_hook_clause", ""))
        check("J: synthetic flag + run cost ride the draft",
              draft.get("synthetic") is True and draft.get("run_cost_usd") == 0.11)

        # Dossier gate proof: the draft is VISIBLE but the gate holds.
        spec = importlib.util.spec_from_file_location(
            "contact_dossier_j", ROOT / "scripts" / "contact_dossier.py")
        cd = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cd)
        orig_data = cd.DATA
        cd.DATA = data_dir
        try:
            d1 = cd.Feed().dossier(phone)
            check("J: dossier shows the draft while the gate STAYS closed",
                  d1["pitch"] is None
                  and d1["research_notes"]["research_note"] == ""
                  and d1["imig_research"]["status"] == "drafted"
                  and (d1["imig_research"]["draft"] or {}).get("synthetic") is True,
                  str(d1["imig_research"].get("status")))

            bad = research.promote_draft(data_dir, "+19995550199", files_dir=files_dir)
            check("J: verify with no draft is refused", bad.get("ok") is False)

            pro = research.promote_draft(data_dir, phone, by="Deepak", files_dir=files_dir)
            check("J: verify promotes note + hook clause effectively",
                  pro.get("ok") is True
                  and pro["promoted"]["research_note"] is True
                  and pro["promoted"]["hook_clause"] is True, str(pro)[:240])
            st2 = research.research_state(data_dir, phone=phone)
            check("J: state reads verified, by Deepak, flags cleared",
                  st2["status"] == "verified" and st2["verified_by"] == "Deepak"
                  and all(m["verify_flag"] is False
                          for m in (st2["draft"] or {}).get("decision_makers", [])))

            d2 = cd.Feed().dossier(phone)
            opener = (d2["pitch"] or {}).get("opener") or ""
            check("J: after verify the gate opens — pitch renders from the promoted note",
                  d2["pitch"] is not None and d2["pitch"].get("source") == "standard",
                  str((d2["pitch"] or {}).get("source")))
            check("J: the promoted hook clause is the opener's spoken because-line",
                  "synthetic expansion" in opener, opener[:180])
            check("J: dossier research state reads verified",
                  d2["imig_research"]["status"] == "verified")

            # A fresh IMIG run is a NEW draft — verification never
            # carries over to output nobody has verified.
            research.ingest_payload(data_dir, payload, source_file="synthetic2.json")
            st3 = research.research_state(data_dir, phone=phone)
            check("J: re-ingest resets the pack to drafted (unverified)",
                  st3["status"] == "drafted" and st3["verified_by"] == "", st3["status"])
        finally:
            cd.DATA = orig_data

        # File-drop convention: inbox ingest + already-ingested skip.
        inbox = data_dir / "research_inbox"
        inbox.mkdir()
        (inbox / "otherco.json").write_text(json.dumps({
            "company": "Other Synthetic Co", "synthetic": True,
            "company_brief": [{"claim": "Other Synthetic Co exists for this test.",
                               "source": "IMIG · web"}],
        }), encoding="utf-8")
        first = research.ingest_inbox(data_dir)
        second = research.ingest_inbox(data_dir)
        check("J: inbox ingest drafts the dropped file, then skips it",
              first["ok"] is True
              and research.research_state(data_dir, company="Other Synthetic Co")["status"] == "drafted"
              and any(r.get("skipped") for r in second["results"]),
              str(second)[:200])

    # The REAL IMIG export shape (modelled on the Nov 2 Veeco run):
    # company_brief_claims key, run{} object, decision_makers as an
    # OBJECT with provenance + rows + known_discrepancy, NO phone —
    # the pack must tie to the contact by unique company match, the
    # provenance must ride the draft verbatim, truncated claims stay
    # truncated, and every person row stays flagged.
    with tempfile.TemporaryDirectory() as tmp2:
        data2 = Path(tmp2) / "data"
        files2 = Path(tmp2) / "files"
        data2.mkdir()
        files2.mkdir()
        rphone = "+19995550102"
        (data2 / "manual_contacts.json").write_text(json.dumps([{
            "phone": rphone, "name": "Real Shape Person",
            "company": "Realshape Co", "title": "Director of Manufacturing Engineering",
            "track": "MI",
        }]), encoding="utf-8")
        write_store(data2, files2)
        real_payload = {
            "company": "Realshape Co",
            "run": {"date": "2026-11-02", "cost_usd": 0.0655, "searches": 5},
            "company_brief_claims": [
                {"claim": "Realshape revenue fell (amount truncated in IMIG UI)",
                 "source": "web: example.com FY results"},
                {"claim": "Realshape runs three plants.", "source": "web: example.com 10-K"},
            ],
            "decision_makers": {
                "provenance": "AI-SUGGESTED ONLY — IMIG People tab stated the LinkedIn API is not wired in this environment. Treat EVERY row as unverified.",
                "rows": [
                    {"name": "Dup Person", "title": "CTO", "relevance_pct": 70},
                    {"name": "Dup Person", "title": "CTO", "relevance_pct": 70,
                     "note": "duplicate row, as shown in IMIG"},
                ],
                "known_discrepancy": "The real contact does NOT appear anywhere in this list.",
            },
            "synthetic": True,
        }
        ring = research.ingest_payload(data2, real_payload, source_file="realshape.json")
        check("J: real-shape ingest ties to the contact by unique company match",
              ring.get("ok") is True and ring.get("phone") == rphone, str(ring)[:200])
        rdraft = (ring.get("research") or {}).get("draft") or {}
        check("J: real-shape provenance + discrepancy ride the draft verbatim",
              "AI-SUGGESTED ONLY" in rdraft.get("people_provenance", "")
              and "does NOT appear" in rdraft.get("people_discrepancy", ""),
              rdraft.get("people_provenance", "")[:80])
        check("J: real-shape makers flagged, relevance_pct mapped, duplicate note kept",
              len(rdraft.get("decision_makers", [])) == 2
              and all(m["verify_flag"] is True for m in rdraft["decision_makers"])
              and rdraft["decision_makers"][0]["relevance"] == "70%"
              and "duplicate row" in rdraft["decision_makers"][1].get("note", ""))
        check("J: real-shape run cost/date read from the run object; truncated claim untouched",
              rdraft.get("run_cost_usd") == 0.0655 and rdraft.get("run_at") == "2026-11-02"
              and any("truncated in IMIG UI" in c["claim"] for c in rdraft.get("company_brief", []))
              and [c["source"] for c in rdraft["company_brief"]]
              == ["web: example.com FY results", "web: example.com 10-K"],
              str(rdraft.get("run_cost_usd")))


async def _run_amd_call_hangup(tmp: str, engine_cls, hangup, drops: _DropRecorder | None = None):
    """_run_amd_call variant with a caller-supplied engine class, a
    hangup spy wired into the session, and a drop recorder (section
    L). Returns (session, engine, ws, amd_cell, task, drops)."""
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani import session as session_mod
    from vani.session import CallSession

    data_dir = Path(tmp)
    session_mod.ENGINE_CLASSES["mock"] = engine_cls
    pkt = ContextPacket(
        contact_name="Rich Remmes", company="Universal Electronics",
        title="Senior Director Mechanical Engineering", track="MI",
        email_hook="phone tag since his Wed callback",
        research_note="internal sheet brief — never spoken",
        phone="+16198181292", step_number=1, attempt_number=3,
        time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
        retry_day="Tuesday", call_id="l-vm-1",
    )
    amd_cell: dict = {"v": None}
    if drops is None:
        drops = _DropRecorder()
    session = CallSession(
        settings=Settings(data_dir=data_dir),
        router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
        booking=LoggingBookingService(data_dir),
        packet=pkt,
        amd_getter=lambda: amd_cell["v"],
        engine_override="mock",
        hangup=hangup,
        on_vm_drop=drops,
    )
    ws = _FakeWS(pkt.call_id)
    task = asyncio.create_task(session.handle_twilio_ws(ws))
    ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
    assert ok, "engine never became ready"
    return session, session.engine, ws, amd_cell, task, drops


async def test_vm_delivery_regression() -> None:
    print("-- L: delivery-path regressions (Rich Remmes crash, Nov 2 → Twilio drop, Nov 3) --")
    import vani.session as session_mod
    from deepgram.agent.v1.socket_client import AsyncV1SocketClient

    from vani.config import Settings
    from vani.engines.base import EngineCallbacks
    from vani.engines.deepgram import DeepgramEngine
    from vani.session import OUTCOME_VM_DROPPED, OUTCOME_VM_UNCONFIRMED

    async def _noop(*_a, **_k):
        return None

    async def _tool(_n, _a, _c):
        return {}

    cb = EngineCallbacks(
        audio_out=_noop, transcript=_noop, tool_call=_tool, error=_noop
    )

    # --- L1: the REAL say_exactly function end-to-end. Only the
    # websocket transport is fake; the socket client, the message
    # classes and the serialization are Deepgram's own. On the
    # pre-fix code say_exactly raised AttributeError ('str' object
    # has no attribute 'dict') — the exact production crash of
    # Nov 2 — while every mock-based suite stayed green.
    # say_exactly no longer carries the voicemail drop (Nov 3: the
    # drop is a Twilio redirect), but it still speaks the LIVE
    # escalation bridge line, so the wire regression stays proven.
    class FakeTransportWS:
        def __init__(self):
            self.payloads: list = []

        async def send(self, data):
            self.payloads.append(data)

    engine = DeepgramEngine(Settings(deepgram_api_key="offline-test-key"), cb)
    transport = FakeTransportWS()
    engine._sock = AsyncV1SocketClient(websocket=transport)
    armed = (
        "Hi Rich, this is Vani — the AI voice of Things Alive Solutions. "
        "Deepak will reach out again on Monday. Thank you."
    )
    raised = None
    try:
        await engine.say_exactly(armed)
    except Exception as exc:  # the production crash lands here
        raised = exc
    check("L1: real Deepgram say_exactly does not raise", raised is None, repr(raised))
    payload = None
    if transport.payloads:
        try:
            payload = json.loads(transport.payloads[0])
        except Exception:
            payload = None
    check("L1: exactly one InjectAgentMessage went on the wire",
          len(transport.payloads) == 1 and payload is not None
          and payload.get("type") == "InjectAgentMessage",
          str(transport.payloads)[:200])
    check("L1: the injected message is the armed text byte-for-byte",
          payload is not None and payload.get("message") == armed,
          (payload or {}).get("message", "")[:80])
    engine_ns = DeepgramEngine(Settings(deepgram_api_key="offline-test-key"), cb)
    try:
        await engine_ns.say_exactly(armed)
        noop_ok = True
    except Exception:
        noop_ok = False
    check("L1: say_exactly with no socket stays a silent no-op", noop_ok)

    # --- L2/L3: session-level drop behaviour on the Nov 3 path.
    saved = {k: getattr(session_mod, k) for k in
             ("VM_DROP_END_WAIT_S", "VM_TTS_CHARS_PER_S", "VM_DROP_CONFIRM_MARGIN_S")}
    session_mod.VM_DROP_END_WAIT_S = 30.0
    session_mod.VM_TTS_CHARS_PER_S = 5000.0
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # --- L2: Twilio REFUSES the redirect (the Nov 3 successor
        # of the Nov 2 crash class: the delivery mechanism itself
        # fails) -> quiet hangup, and the engine can put ZERO
        # further audio into the mailbox.
        hangup_calls: list = []

        async def _hangup_spy():
            hangup_calls.append(1)

        with tempfile.TemporaryDirectory() as tmp:
            drops = _DropRecorder(accept=False)
            session, eng, ws, amd_cell, task, drops = await _run_amd_call_hangup(
                tmp, _mailbox_engine_cls(), _hangup_spy, drops)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await eng.mailbox_line("please leave your message after the tone.")
            amd_cell["v"] = "machine_end_beep"
            attempted = await _wait_for(lambda: len(drops.calls) > 0)
            check("L2: the drop was attempted via redirect exactly once, engine never asked",
                  attempted and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            hung = await _wait_for(lambda: len(hangup_calls) > 0, timeout=5)
            check("L2: a refused redirect hangs the call up QUIETLY", hung)
            frames_before = ws.media_frames()
            await eng.converse("Thank you for your time, Rich.")
            check("L2: zero further agent audio reaches Twilio after the failure",
                  ws.media_frames() == frames_before,
                  f"{frames_before} -> {ws.media_frames()}")
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("L2: outcome is the honest unconfirmed label",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)

        # --- L3: the drop is IN FLIGHT via Twilio when the model
        # generates a line (production ordering: frames first,
        # transcript after). The frames arrive UNTAGGED and are
        # dropped at the writer; the line is recorded suppressed;
        # NOTHING aborts — Twilio owns the call now, and the
        # outcome settles on the duration evidence alone.
        hangup_calls3: list = []

        async def _hangup_spy3():
            hangup_calls3.append(1)

        with tempfile.TemporaryDirectory() as tmp:
            session, eng, ws, amd_cell, task, drops = await _run_amd_call_hangup(
                tmp, _mailbox_engine_cls(), _hangup_spy3)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await eng.mailbox_line("please leave your message after the tone.")
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted)
            check("L3: drop handed to Twilio — redirect accepted, engine injected nothing",
                  redirected and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            frames_before = ws.media_frames()
            import base64 as _b64

            silence_frame = _b64.b64encode(b"\xff" * 160).decode("ascii")
            for _ in range(3):
                await eng.cb.audio_out(silence_frame)
            check("L3: untagged audio during the drop is DROPPED, not forwarded",
                  ws.media_frames() == frames_before
                  and session._vm_dropped_frames == 3
                  and session._vm_leaked_frames == 0,
                  f"{frames_before} -> {ws.media_frames()} "
                  f"dropped={session._vm_dropped_frames} leaked={session._vm_leaked_frames}")
            await eng.cb.transcript("vani", "Thank you for your time, Rich.", True)
            await asyncio.sleep(0.3)
            check("L3: the generated line does NOT abort the in-flight drop",
                  session._vm_aborted is False and hangup_calls3 == [])
            check("L3: the line is recorded as suppressed",
                  "Thank you for your time, Rich." in session._vm_suppressed_lines,
                  str(session._vm_suppressed_lines))
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("L3: the drop still lands — duration evidence settles it", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("L3: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


async def test_vm_race() -> None:
    print("-- M: voicemail race — hard-stop + beep trigger (Heather Trombley, Nov 2 → Twilio drop, Nov 3) --")
    import base64 as b64mod

    import vani.session as session_mod
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.credits import CreditsState, UsageLogger
    from vani.dayguard import followup_day
    from vani.prompts import render_voicemail, voicemail_text_artifact
    from vani.router import EngineRouter
    from vani.session import OUTCOME_VM_DROPPED, CallSession

    silence = b64mod.b64encode(b"\xff" * 160).decode("ascii")
    saved = {k: getattr(session_mod, k) for k in
             ("VM_DROP_END_WAIT_S", "VM_TTS_CHARS_PER_S", "VM_DROP_CONFIRM_MARGIN_S")}
    session_mod.VM_DROP_END_WAIT_S = 30.0  # M1: the beep must be the trigger
    session_mod.VM_TTS_CHARS_PER_S = 5000.0
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # --- M1: the Heather replay. Production ordering matters:
        # Deepgram streams a line's AUDIO before its transcript
        # final lands — on the old engine-delivery shape the window
        # opened on a timer while that audio was still crossing,
        # and the intrusion latch could only fire after the fact
        # (call 7674f14642ea: "Thank you for the response, Heather."
        # into the window, drop aborted, nothing delivered). On the
        # Nov 3 shape the line's frames are dropped at the writer
        # and the drop waits for the beep, then leaves via Twilio.
        mailbox_cls = _mailbox_engine_cls()

        class _HeatherEngine(mailbox_cls):
            async def _run(self):
                if self._mode == "voicemail":
                    return
                await self._speak(self._greeting)
                await self._listen(
                    "Hi. You've reached Heather Trombley with DENTALEZ. "
                    "Please leave a detailed message, and I'll be happy "
                    "to return the call. Thank you, and have a great day."
                )
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    raise

            async def speak_frames_first(self, text: str) -> None:
                # Deepgram's real ordering: TTS frames stream out,
                # THEN the utterance's transcript final arrives.
                for _ in range(3):
                    await self.cb.audio_out(silence)
                    await asyncio.sleep(0.01)
                await self.cb.transcript("vani", text, True)

        session_mod.ENGINE_CLASSES["mock"] = _HeatherEngine
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Heather Trombley", company="DENTALEZ",
                title="President & COO", track="BP",
                email_hook="totalop billing",
                research_note=(
                    "DENTALEZ — the email thread is totalop billing; "
                    "billing and order admin is the paperwork wedge."
                ),
                phone="+14842387269", step_number=1, attempt_number=1,
                time_a="today at 1:00 PM ET", time_b="tomorrow at 10:00 AM ET",
                retry_day="",  # the production hole: no retry day was armed
                call_id="m-vm-heather",
            )
            amd_cell: dict = {"v": None}
            drops = _DropRecorder()
            session = CallSession(
                settings=Settings(data_dir=data_dir),
                router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
                booking=LoggingBookingService(data_dir),
                packet=pkt,
                amd_getter=lambda: amd_cell["v"],
                engine_override="mock",
                on_vm_drop=drops,
            )
            ws = _FakeWS(pkt.call_id)
            task = asyncio.create_task(session.handle_twilio_ws(ws))
            ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
            assert ok, "engine never became ready"
            engine = session.engine
            heard_greeting = await _wait_for(lambda: ws.media_frames() == 3)
            check("M1: greeting audio flowed before any verdict (legitimate)",
                  heard_greeting, str(ws.media_frames()))
            await _wait_for(lambda: session._last_far_line_at is not None)
            amd_cell["v"] = "machine_start"  # the verdict lands mid-greeting
            switched = await _wait_for(lambda: session._vm_mode)
            check("M1: machine verdict engages voicemail mode", switched)
            check("M1: hard stop flushed Twilio's queue (clear sent at the verdict)",
                  any(m.get("event") == "clear" for m in ws.sent))
            check("M1: think layer muzzled at the verdict (mute applied)",
                  engine.muted is True)
            frames_at_verdict = ws.media_frames()
            # The model answers the mailbox greeting — frames first,
            # exactly as production delivered them.
            await engine.speak_frames_first("Thank you for the response, Heather.")
            await asyncio.sleep(0.3)
            check("M1: ZERO agent audio reaches Twilio after the verdict",
                  ws.media_frames() == frames_at_verdict,
                  f"{frames_at_verdict} -> {ws.media_frames()}")
            # No beep yet and the bounded wait (30s here) is nowhere
            # near ripe: the drop must NOT fire into the greeting.
            await asyncio.sleep(1.2)
            check("M1: no drop before the beep trigger",
                  drops.calls == [] and engine.injected == [], str(drops.calls))
            amd_cell["v"] = "machine_end_beep"  # the beep: recording window opens
            redirected = await _wait_for(lambda: session._vm_redirect_accepted, timeout=5)
            check("M1: the drop fires on the beep trigger — redirect, NO pause, engine silent",
                  redirected and drops.calls == [0.0] and engine.injected == [],
                  f"{drops.calls} / {engine.injected}")
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("M1: the carrier duration evidence confirms the drop", heard)
            check("M1: NO audio crossed the stream after the verdict — Twilio spoke off-stream",
                  ws.media_frames() == frames_at_verdict,
                  f"{frames_at_verdict} -> {ws.media_frames()}")
            check("M1: AMD end verdict recorded (panel truth)",
                  session._vm_amd_end_seen == "machine_end_beep",
                  str(session._vm_amd_end_seen))
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("M1: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)

        # --- M2: no end event ever arrives (some mailboxes never
        # send one) — the bounded wait expires and the drop still
        # fires, protected by the <Pause> in the TwiML.
        session_mod.ENGINE_CLASSES["mock"] = _mailbox_engine_cls()
        session_mod.VM_DROP_END_WAIT_S = 1.0  # this fixture's bound
        with tempfile.TemporaryDirectory() as tmp:
            session, engine, ws, amd_cell, task, drops = await _run_amd_call(tmp)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await engine.mailbox_line("please leave a message after the tone.")
            redirected = await _wait_for(lambda: session._vm_redirect_accepted, timeout=6)
            check("M2: bounded wait delivers when no AMD end event arrives — WITH the pause",
                  redirected and drops.calls == [session_mod.VM_DROP_PAUSE_S]
                  and engine.injected == [],
                  f"{drops.calls} / {engine.injected}")
            check("M2: delivery happened WITHOUT any end verdict (trigger = bounded_wait)",
                  session._vm_amd_end_seen is None
                  and session._vm_drop_trigger == "bounded_wait",
                  f"{session._vm_amd_end_seen} / {session._vm_drop_trigger}")
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("M2: duration evidence confirms the bounded-wait drop", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("M2: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)

        # --- M3: packet hygiene — the empty retry slot (the other
        # half of Heather's call: "I'll try you again , ...").
        pkt_blank = ContextPacket(
            contact_name="Heather Trombley", company="DENTALEZ", track="BP",
            email_hook="totalop billing", phone="+14842387269", retry_day="",
        )
        rendered = render_voicemail(pkt_blank)
        check("M3: a packet with NO retry day renders the computed follow-up day",
              "again ," not in rendered
              and f"{followup_day():%a %b}" in rendered,
              rendered)
        check("M3: the validator flags Heather's exact holed text",
              voicemail_text_artifact(
                  "I'll try you again , or reach Deepak at 201-203-1340. "
                  "Thank you."
              ) is not None)
        check("M3: the validator passes clean texts (rendered + override shapes)",
              voicemail_text_artifact(rendered) is None
              and voicemail_text_artifact(
                  "Hi Jamie, this is Vani — an AI assistant working with "
                  "Deepak Panguluri. Sorry I missed you — Deepak will "
                  "follow up directly. Thank you."
              ) is None)
        pkt_set = ContextPacket(
            contact_name="Heather Trombley", company="DENTALEZ", track="BP",
            email_hook="totalop billing", phone="+14842387269",
            retry_day="Friday",
        )
        check("M3: an explicit retry day still wins over the computed one",
              "again Friday," in render_voicemail(pkt_set),
              render_voicemail(pkt_set))
        pkt_nohook = ContextPacket(
            contact_name="Heather Trombley", company="DENTALEZ", track="BP",
            email_hook="", phone="+14842387269", retry_day="Friday",
        )
        nohook = render_voicemail(pkt_nohook)
        check("M3: no email hook -> the clause is cleanly omitted (never 'about .')",
              "about ." not in nohook
              and "email yesterday. Deepak asks" in nohook
              and voicemail_text_artifact(nohook) is None,
              nohook)
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


async def test_audio_hold() -> None:
    print("-- N: AMD audio hold — the engine hears nothing until the verdict (Mike Scorzelli, Nov 2) --")
    import base64 as b64mod

    import vani.session as session_mod
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.credits import CreditsState, UsageLogger
    from vani.engines.mock import MockEngine
    from vani.prompts import render_voicemail
    from vani.router import EngineRouter
    from vani.session import (
        OUTCOME_VM_DROPPED,
        OUTCOME_VM_UNCONFIRMED,
        CallSession,
    )

    def frame(tag: int) -> str:
        return b64mod.b64encode(bytes([tag]) * 160).decode("ascii")

    class _HearingEngine(MockEngine):
        """Production causality: the model can only react to
        far-end audio that actually REACHES it via send_audio. The
        first audio released into it stands in for the carrier
        announcement: the engine transcribes it and generates the
        reply that killed Mike's drop. If no audio ever reaches
        it, it generates nothing beyond the greeting."""

        ANNOUNCEMENT = (
            "Your call has been forwarded to voice mail. The person "
            "you're trying to reach is not available. At the tone, "
            "please record your message. When you have finished "
            "recording, you may hang up."
        )

        def __init__(self, settings, callbacks):
            super().__init__(settings, callbacks)
            self.received: list[str] = []
            self.injected: list[str] = []
            self.reacted = False

        async def _run(self):
            if self._mode == "voicemail":
                return
            await self._speak(self._greeting)
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                raise

        async def send_audio(self, frame_b64: str) -> None:
            self.received.append(frame_b64)
            await super().send_audio(frame_b64)
            if not self.reacted:
                self.reacted = True
                asyncio.create_task(self._react())

        async def _react(self) -> None:
            await self._listen(self.ANNOUNCEMENT)
            await self._speak("It seems I've been forwarded to voice mail.")

        async def say_exactly(self, text: str) -> None:
            self.injected.append(text)
            await self._speak_injected(text)

    def _hold_session(tmp: str, call_id: str):
        data_dir = Path(tmp)
        pkt = ContextPacket(
            contact_name="Mike Scorzelli", company="Bourns, Inc.",
            title="Director of Engineering – Americas, Sensors Division",
            track="MI", email_hook="the rakon deal",
            research_note="internal sheet brief — never spoken",
            phone="+16198181292", step_number=1, attempt_number=1,
            time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
            retry_day="Tuesday", call_id=call_id,
        )
        amd_cell: dict = {"v": None}
        drops = _DropRecorder()
        session = CallSession(
            settings=Settings(data_dir=data_dir),
            router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
            booking=LoggingBookingService(data_dir),
            packet=pkt,
            amd_getter=lambda: amd_cell["v"],
            engine_override="mock",
            on_vm_drop=drops,
        )
        ws = _FakeWS(pkt.call_id)
        task = asyncio.create_task(session.handle_twilio_ws(ws))
        return session, ws, amd_cell, task, pkt, data_dir, drops

    def _events(data_dir: Path, kind: str) -> list[dict]:
        out = []
        tdir = data_dir / "transcripts"
        if not tdir.exists():
            return out
        for path in sorted(tdir.glob("*.jsonl")):
            for line in path.read_text(encoding="utf-8").splitlines():
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get("kind") == kind:
                    out.append(ev)
        return out

    saved = {k: getattr(session_mod, k) for k in
             ("VM_DROP_END_WAIT_S", "VM_TTS_CHARS_PER_S", "VM_DROP_CONFIRM_MARGIN_S",
              "AMD_HOLD_TIMEOUT_S")}
    session_mod.VM_DROP_END_WAIT_S = 30.0
    session_mod.VM_TTS_CHARS_PER_S = 5000.0
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # --- N1: the Mike replay, with production ordering. The
        # carrier announcement's audio arrives BEFORE the verdict
        # exists. On the old shape it streamed into a live engine,
        # which generated "It seems I've been forwarded to voice
        # mail." and the transcript-keyed latch aborted the drop.
        session_mod.ENGINE_CLASSES["mock"] = _HearingEngine
        session_mod.AMD_HOLD_TIMEOUT_S = 30.0
        with tempfile.TemporaryDirectory() as tmp:
            session, ws, amd_cell, task, pkt, data_dir, drops = _hold_session(tmp, "n-hold-mike")
            ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
            assert ok, "engine never became ready"
            eng = session.engine
            heard_greeting = await _wait_for(lambda: ws.media_frames() == 3)
            check("N1: she speaks her greeting during the hold (outbound audio unaffected)",
                  heard_greeting, str(ws.media_frames()))
            frames_in = [frame(i) for i in (1, 2, 3, 4, 5)]
            for f in frames_in:
                ws.media(f)
            await asyncio.sleep(0.4)
            check("N1: the engine received ZERO far-end frames before the verdict",
                  eng.received == [], str(len(eng.received)))
            check("N1: the held frames sit in the session buffer, unheard",
                  len(session._media_buffer) == 5, str(len(session._media_buffer)))
            amd_cell["v"] = "machine_start"
            switched = await _wait_for(lambda: session._vm_mode)
            check("N1: machine verdict engages voicemail mode", switched)
            check("N1: the buffer was DISCARDED — the engine still heard nothing",
                  eng.received == [] and len(session._media_buffer) == 0,
                  f"received={len(eng.received)} buffered={len(session._media_buffer)}")
            hold_events = _events(data_dir, "audio_hold")
            check("N1: transcript facts record the hold (discarded, held until verdict)",
                  len(hold_events) == 1
                  and hold_events[0].get("disposition") == "discarded_machine"
                  and hold_events[0].get("frames") == 5
                  and hold_events[0].get("audio_held_until_verdict") is True,
                  str(hold_events)[:200])
            frames_at_verdict = ws.media_frames()
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted, timeout=5)
            check("N1: the drop fires after the beep — redirect to Twilio, engine never asked",
                  redirected and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("N1: the carrier duration evidence confirms the drop", heard)
            check("N1: the engine generated NOTHING from the announcement (it never heard it)",
                  eng.reacted is False and session._vm_suppressed_lines == [],
                  f"reacted={eng.reacted} suppressed={session._vm_suppressed_lines}")
            check("N1: NO audio crossed the stream after the verdict — the drop is off-stream",
                  ws.media_frames() == frames_at_verdict,
                  f"{frames_at_verdict} -> {ws.media_frames()}")
            check("N1: frame accounting — nothing injected or forwarded, zero leaks",
                  session._vm_injected_frames == 0 and session._vm_forwarded_frames == 0
                  and session._vm_leaked_frames == 0,
                  f"injected={session._vm_injected_frames} forwarded={session._vm_forwarded_frames} "
                  f"leaked={session._vm_leaked_frames}")
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("N1: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)
            vm_audio = _events(data_dir, "vm_audio")
            check("N1: transcript facts record the Twilio drop (delivered_via / trigger)",
                  len(vm_audio) == 1
                  and vm_audio[0].get("delivered_via") == "twilio_say"
                  and vm_audio[0].get("trigger") == "machine_end_beep"
                  and vm_audio[0].get("redirect_accepted") is True,
                  str(vm_audio)[:220])

        # --- N2: a human verdict releases the held audio, in order.
        session_mod.ENGINE_CLASSES["mock"] = _HearingEngine
        session_mod.AMD_HOLD_TIMEOUT_S = 30.0
        with tempfile.TemporaryDirectory() as tmp:
            session, ws, amd_cell, task, pkt, data_dir, drops = _hold_session(tmp, "n-hold-human")
            ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
            assert ok, "engine never became ready"
            eng = session.engine
            frames_in = [frame(i) for i in (11, 12, 13, 14)]
            for f in frames_in:
                ws.media(f)
            await asyncio.sleep(0.3)
            check("N2: frames are held while the verdict is pending",
                  eng.received == [], str(len(eng.received)))
            amd_cell["v"] = "human"
            released = await _wait_for(lambda: eng.received == frames_in, timeout=5)
            check("N2: a human verdict releases the buffered audio IN ORDER",
                  released, f"{len(eng.received)} of {len(frames_in)} frames")
            check("N2: the session converses normally (no voicemail mode)",
                  session._vm_mode is False)
            check("N2: a human verdict NEVER redirects to the voicemail drop",
                  drops.calls == [] and session._vm_redirect_accepted is False,
                  str(drops.calls))
            hold_events = _events(data_dir, "audio_hold")
            check("N2: transcript facts record the release (held until verdict)",
                  len(hold_events) == 1
                  and hold_events[0].get("disposition") == "released_verdict"
                  and hold_events[0].get("audio_held_until_verdict") is True,
                  str(hold_events)[:200])
            ws.finish()
            await asyncio.wait_for(task, timeout=10)

        # --- N3: no verdict at all — the timeout releases the held
        # audio as unknown (a human must never sit in a dead call).
        # Frames are enqueued up front so they are genuinely
        # buffered when the watchdog fires.
        session_mod.ENGINE_CLASSES["mock"] = _HearingEngine
        session_mod.AMD_HOLD_TIMEOUT_S = 0.8
        with tempfile.TemporaryDirectory() as tmp:
            session, ws, amd_cell, task, pkt, data_dir, _drops = _hold_session(tmp, "n-hold-timeout")
            frames_in = [frame(i) for i in (21, 22, 23)]
            for f in frames_in:
                ws.media(f)
            ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
            assert ok, "engine never became ready"
            eng = session.engine
            released = await _wait_for(lambda: eng.received == frames_in, timeout=8)
            check("N3: no verdict within the timeout — held audio released as unknown",
                  released, f"{len(eng.received)} of {len(frames_in)} frames")
            check("N3: the hold was resolved by the timeout, not a verdict",
                  session._hold_disposition == "released_timeout",
                  str(session._hold_disposition))
            hold_events = _events(data_dir, "audio_hold")
            check("N3: transcript facts record the timeout release",
                  len(hold_events) == 1
                  and hold_events[0].get("disposition") == "released_timeout"
                  and hold_events[0].get("audio_held_until_verdict") is False
                  and hold_events[0].get("verdict") is None,
                  str(hold_events)[:200])
            ws.finish()
            await asyncio.wait_for(task, timeout=10)

        # --- N4a: late machine verdict AFTER a timeout release —
        # the watcher fallback engages voicemail mode; a model line
        # generated then, whose frames are all gated, is recorded
        # as SUPPRESSED and does NOT abort the clean drop.
        session_mod.AMD_HOLD_TIMEOUT_S = 0.8
        with tempfile.TemporaryDirectory() as tmp:
            session, eng, ws, amd_cell, task, drops = await _run_amd_call(tmp)
            await _wait_for(lambda: session._hold_disposition == "released_timeout")
            check("N4a: the hold timed out and released before the verdict existed",
                  session._hold_disposition == "released_timeout",
                  str(session._hold_disposition))
            amd_cell["v"] = "machine_start"  # the late verdict
            switched = await _wait_for(lambda: session._vm_mode)
            check("N4a: a late machine verdict still engages voicemail mode (fallback)",
                  switched)
            frames_at_verdict = ws.media_frames()
            await eng.converse("It seems I've been forwarded to voice mail.")
            await asyncio.sleep(0.3)
            check("N4a: the gated line does NOT abort the drop",
                  session._vm_aborted is False)
            suppressed = _events(Path(tmp), "vm_line_suppressed")
            check("N4a: the line is recorded as suppressed in the transcript facts",
                  len(suppressed) == 1
                  and "forwarded to voice mail" in (suppressed[0].get("text") or ""),
                  str(suppressed)[:200])
            check("N4a: the suppressed line's audio never reached Twilio",
                  ws.media_frames() == frames_at_verdict,
                  f"{frames_at_verdict} -> {ws.media_frames()}")
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted, timeout=5)
            check("N4a: the drop still lands after the beep — redirect, engine silent",
                  redirected and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("N4a: duration evidence confirms the drop despite the suppressed line", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("N4a: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)

        # --- N4b: frames driven through the conversational channel
        # while the drop is in flight are dropped and counted, the
        # line is suppressed, and the drop is untouched — then, with
        # NO completion evidence ever arriving, the confirm window
        # expires and the session ends the call itself, honestly
        # unconfirmed. (The code-defect tripwire — a non-injection
        # frame ACTUALLY forwarded — is proven white-box in P3.)
        session_mod.AMD_HOLD_TIMEOUT_S = 30.0
        hangup_calls_n: list = []

        async def _hangup_spy_n():
            hangup_calls_n.append(1)

        with tempfile.TemporaryDirectory() as tmp:
            session, eng, ws, amd_cell, task, drops = await _run_amd_call_hangup(
                tmp, _mailbox_engine_cls(), _hangup_spy_n)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await eng.mailbox_line("please leave your message after the tone.")
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted)
            check("N4b: drop handed to Twilio — redirect accepted, engine injected nothing",
                  redirected and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            import base64 as _b64

            silence_frame = _b64.b64encode(b"\xff" * 160).decode("ascii")
            frames_before = ws.media_frames()
            for _ in range(3):
                await eng.cb.audio_out(silence_frame)
            check("N4b: untagged frames during the drop are dropped + counted, zero forwarded",
                  ws.media_frames() == frames_before
                  and session._vm_dropped_frames == 3
                  and session._vm_leaked_frames == 0,
                  f"{frames_before} -> {ws.media_frames()} "
                  f"dropped={session._vm_dropped_frames} leaked={session._vm_leaked_frames}")
            await eng.cb.transcript("vani", "Thank you for your time.", True)
            await asyncio.sleep(0.3)
            check("N4b: the line does NOT abort — it is suppressed",
                  session._vm_aborted is False
                  and "Thank you for your time." in session._vm_suppressed_lines,
                  f"aborted={session._vm_aborted} suppressed={session._vm_suppressed_lines}")
            hung = await _wait_for(lambda: len(hangup_calls_n) > 0, timeout=8)
            check("N4b: no completion evidence — the confirm window expires into a quiet hangup", hung)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("N4b: outcome is the honest unconfirmed label",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


async def _run_vm_call(tmp: str, pkt):
    """_run_amd_call variant with a caller-supplied packet (section O
    needs synthetic contacts, a BP fixture, and the trial phone).
    Returns (session, engine, ws, amd_cell, task, drops)."""
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani import session as session_mod
    from vani.session import CallSession

    data_dir = Path(tmp)
    engine_cls = _mailbox_engine_cls()
    session_mod.ENGINE_CLASSES["mock"] = engine_cls
    amd_cell: dict = {"v": None}
    drops = _DropRecorder()
    session = CallSession(
        settings=Settings(data_dir=data_dir),
        router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
        booking=LoggingBookingService(data_dir),
        packet=pkt,
        amd_getter=lambda: amd_cell["v"],
        engine_override="mock",
        on_vm_drop=drops,
    )
    ws = _FakeWS(pkt.call_id)
    task = asyncio.create_task(session.handle_twilio_ws(ws))
    ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
    assert ok, "engine never became ready"
    return session, session.engine, ws, amd_cell, task, drops


async def test_vm_tagging() -> None:
    print("-- P: frame tagging + the Twilio drop — a generated line cannot touch the mailbox (Razi Sheikh, Nov 2 → Nov 3) --")
    import base64 as b64mod

    import vani.session as session_mod
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.credits import CreditsState, UsageLogger
    from vani.prompts import render_voicemail
    from vani.router import EngineRouter
    from vani.session import (
        OUTCOME_VM_DROPPED,
        OUTCOME_VM_UNCONFIRMED,
        CallSession,
    )

    silence = b64mod.b64encode(b"\xff" * 160).decode("ascii")
    CONFUSION = "It seems I may not have reached you correctly."

    def frame(tag: int) -> str:
        return b64mod.b64encode(bytes([tag]) * 160).decode("ascii")

    def _p_events(data_dir: Path, kind: str) -> list[dict]:
        out = []
        tdir = data_dir / "transcripts"
        if not tdir.exists():
            return out
        for path in sorted(tdir.glob("*.jsonl")):
            for line in path.read_text(encoding="utf-8").splitlines():
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get("kind") == kind:
                    out.append(ev)
        return out

    saved = {k: getattr(session_mod, k) for k in
             ("VM_DROP_END_WAIT_S", "VM_TTS_CHARS_PER_S", "VM_DROP_CONFIRM_MARGIN_S",
              "AMD_HOLD_TIMEOUT_S")}
    session_mod.VM_DROP_END_WAIT_S = 30.0
    session_mod.VM_TTS_CHARS_PER_S = 5000.0
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    session_mod.AMD_HOLD_TIMEOUT_S = 30.0
    real_mock = session_mod.ENGINE_CLASSES["mock"]
    try:
        # --- P1: the Razi replay (call 757f9a7bd69c), on the Nov 3
        # path. The hold discards the mailbox greeting unheard; the
        # muted model repeats its greeting (suppressed); after the
        # beep the call is handed to Twilio — and THEN the model
        # generates the exact confusion line whose frames killed
        # the Nov 2 drop. Those frames are dropped at the writer:
        # zero non-injection frames reach Twilio, the line is
        # suppressed, and the drop settles on the carrier duration
        # evidence alone.
        mailbox_cls = _mailbox_engine_cls()

        class _RaziEngine(mailbox_cls):
            async def _run(self):
                if self._mode == "voicemail":
                    return
                await self._speak(self._greeting)
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    raise

            async def repeat_greeting(self) -> None:
                # The muted model, having heard nothing
                # intelligible, generates its greeting again.
                await self._speak(self._greeting)

            async def repeat_greeting(self) -> None:
                # The muted model, having heard nothing
                # intelligible, generates its greeting again.
                await self._speak(self._greeting)

            async def confusion_line(self) -> None:
                # The exact line whose frames killed the Nov 2 drop
                # (call 757f9a7bd69c) — generated here AFTER the
                # redirect, the Nov 3 ordering: Twilio already owns
                # the call, so the line can only be suppressed.
                await self._speak(CONFUSION)

        session_mod.ENGINE_CLASSES["mock"] = _RaziEngine
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Razi Sheikh", company="Nisshinbo (NAMI)",
                title="Operations", track="BP",
                email_hook="the invoice thread",
                research_note="internal sheet brief — never spoken",
                phone="+15864197279", step_number=1, attempt_number=2,
                time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
                retry_day="Monday", call_id="p-vm-razi",
            )
            amd_cell: dict = {"v": None}
            drops = _DropRecorder()
            session = CallSession(
                settings=Settings(data_dir=data_dir),
                router=EngineRouter(CreditsState(data_dir), UsageLogger(data_dir)),
                booking=LoggingBookingService(data_dir),
                packet=pkt,
                amd_getter=lambda: amd_cell["v"],
                engine_override="mock",
                on_vm_drop=drops,
            )
            ws = _FakeWS(pkt.call_id)
            task = asyncio.create_task(session.handle_twilio_ws(ws))
            ok = await _wait_for(lambda: session._engine_ready and session.engine is not None)
            assert ok, "engine never became ready"
            eng = session.engine
            heard_greeting = await _wait_for(lambda: ws.media_frames() == 3)
            check("P1: she speaks her greeting during the hold (outbound audio unaffected)",
                  heard_greeting, str(ws.media_frames()))
            for i in (1, 2, 3, 4, 5):
                ws.media(frame(i))
            await asyncio.sleep(0.3)
            check("P1: the mailbox greeting's frames sit held, unheard",
                  len(session._media_buffer) == 5, str(len(session._media_buffer)))
            amd_cell["v"] = "machine_start"
            switched = await _wait_for(lambda: session._vm_mode)
            check("P1: machine verdict engages voicemail mode; the hold DISCARDS the greeting",
                  switched and len(session._media_buffer) == 0,
                  f"buffered={len(session._media_buffer)}")
            frames_at_verdict = ws.media_frames()
            await eng.repeat_greeting()
            await asyncio.sleep(0.2)
            check("P1: the repeated greeting is suppressed — nothing crossed, nothing aborted",
                  ws.media_frames() == frames_at_verdict
                  and session._vm_aborted is False
                  and len(session._vm_suppressed_lines) == 1,
                  f"media {frames_at_verdict} -> {ws.media_frames()} "
                  f"suppressed={session._vm_suppressed_lines}")
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted, timeout=6)
            check("P1: the drop fires after the beep — redirect to Twilio, engine never asked",
                  redirected and drops.calls == [0.0] and eng.injected == [],
                  f"{drops.calls} / {eng.injected}")
            await eng.confusion_line()
            await asyncio.sleep(0.3)
            check("P1: the confusion line lands DURING the drop — and changes nothing",
                  session._vm_aborted is False
                  and ws.media_frames() == frames_at_verdict,
                  f"media {frames_at_verdict} -> {ws.media_frames()} "
                  f"aborted={session._vm_aborted}")
            check("P1: accounting — 0 injected, 0 forwarded, 6 conversational dropped, 0 leaked",
                  session._vm_injected_frames == 0
                  and session._vm_forwarded_frames == 0
                  and session._vm_dropped_frames == 6
                  and session._vm_leaked_frames == 0,
                  f"inj={session._vm_injected_frames} fwd={session._vm_forwarded_frames} "
                  f"drop={session._vm_dropped_frames} leak={session._vm_leaked_frames}")
            check("P1: BOTH generated lines recorded as suppressed (greeting repeat + confusion)",
                  len(session._vm_suppressed_lines) == 2
                  and any("reached you correctly" in s for s in session._vm_suppressed_lines),
                  str(session._vm_suppressed_lines))
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("P1: the carrier duration evidence confirms the drop", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("P1: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)
            vm_audio = _p_events(data_dir, "vm_audio")
            check("P1: transcript facts carry the ledger + drop facts (dropped=6, leaked=0, twilio_say)",
                  len(vm_audio) == 1
                  and vm_audio[0].get("forwarded_frames") == 0
                  and vm_audio[0].get("injected_frames") == 0
                  and vm_audio[0].get("dropped_frames") == 6
                  and vm_audio[0].get("leaked_frames") == 0
                  and vm_audio[0].get("delivered_via") == "twilio_say"
                  and vm_audio[0].get("trigger") == "machine_end_beep",
                  str(vm_audio)[:240])

        # --- P2: Deepgram attribution, fully offline. The real
        # adapter segments the shared socket's frame stream into
        # utterances and tags ONLY the utterance whose transcript
        # IS the injected text. A pre-capture utterance's tail and
        # a confusion utterance both exit untagged; the injection
        # exits tagged, frame-for-frame.
        from vani.engines.base import EngineCallbacks, bytes_to_mulaw_b64
        from vani.engines.deepgram import DeepgramEngine

        untagged: list[str] = []
        tagged: list[str] = []

        async def _cap_out(f: str) -> None:
            untagged.append(f)

        async def _cap_inj(f: str) -> None:
            tagged.append(f)

        async def _cap_tx(*_a) -> None:
            return None

        async def _cap_tool(_n, _a, _c):
            return {}

        cb2 = EngineCallbacks(
            audio_out=_cap_out, transcript=_cap_tx, tool_call=_cap_tool,
            error=_cap_tx, audio_out_injected=_cap_inj,
        )

        class AgentV1ConversationText:
            def __init__(self, role, content):
                self.role = role
                self.content = content

        class AgentV1AgentStartedSpeaking:
            pass

        class AgentV1AgentAudioDone:
            pass

        class AgentV1InjectionRefused:
            pass

        class _FakeSock:
            def __init__(self, script):
                self.script = list(script)
                self.injects: list = []
                self.prompts: list = []

            async def send_inject_agent_message(self, msg):
                self.injects.append(msg)

            async def send_update_prompt(self, msg):
                self.prompts.append(msg)

            async def recv(self):
                if self.script:
                    return self.script.pop(0)
                await asyncio.sleep(30)

        A, B1, B2 = b"\x01" * 20, b"\x02" * 20, b"\x03" * 20
        C1, C2, C3 = b"\x04" * 20, b"\x05" * 20, b"\x06" * 20
        sock = _FakeSock([
            A,                                            # pre-capture utterance tail
            AgentV1AgentStartedSpeaking(),                # boundary: tail flushes untagged
            B1, B2,                                       # the confusion utterance
            AgentV1ConversationText("assistant", CONFUSION),
            AgentV1AgentAudioDone(),                      # pairs: confusion exits untagged
            AgentV1AgentStartedSpeaking(),
            C1, C2, C3,                                   # the injection utterance
            AgentV1ConversationText("assistant", "ARMED TEXT"),
            AgentV1AgentAudioDone(),                      # pairs: injection exits TAGGED
        ])
        deng = DeepgramEngine(Settings(deepgram_api_key="offline-test-key"), cb2)
        deng._sock = sock
        await deng.mute()  # voicemail-arms the adapter
        await deng.say_exactly("ARMED TEXT")
        rtask = asyncio.create_task(deng._receive_loop())
        await asyncio.sleep(0.8)
        rtask.cancel()
        try:
            await rtask
        except (asyncio.CancelledError, Exception):
            pass
        enc = bytes_to_mulaw_b64
        check("P2: the pre-capture tail + the confusion utterance exit UNTAGGED, in order",
              untagged == [enc(A), enc(B1), enc(B2)], str(untagged))
        check("P2: ONLY the injection utterance's frames exit TAGGED, frame-for-frame",
              tagged == [enc(C1), enc(C2), enc(C3)], str(tagged))
        check("P2: attribution completed — no injection left pending",
              deng._inject_pending == [], str(deng._inject_pending))
        # A refused injection clears the pending attribution
        # (fail-closed: the session's confirm wait settles it).
        sock2 = _FakeSock([AgentV1InjectionRefused()])
        deng2 = DeepgramEngine(Settings(deepgram_api_key="offline-test-key"), cb2)
        deng2._sock = sock2
        await deng2.mute()
        await deng2.say_exactly("NEVER SPOKEN")
        rtask2 = asyncio.create_task(deng2._receive_loop())
        await asyncio.sleep(0.5)
        rtask2.cancel()
        try:
            await rtask2
        except (asyncio.CancelledError, Exception):
            pass
        check("P2: an injection refusal clears the pending attribution",
              deng2._inject_pending == [], str(deng2._inject_pending))

        # --- P3: the intrusion latch as TRIPWIRE, post-redirect.
        # White-box: force the one state the writer makes
        # impossible — a non-injection frame counted as forwarded
        # in VM mode — while the drop is in flight via Twilio. The
        # next model line must trip the latch and be logged as a
        # code defect in the transcript facts — but the abort must
        # RECORD ONLY: Twilio owns the call by then, the leaked
        # frame went nowhere (the stream is already replaced), and
        # a hangup would cut the <Say> mid-message. The outcome
        # settles on the carrier duration evidence.
        hangup_calls_p: list = []

        async def _hangup_spy_p():
            hangup_calls_p.append(1)

        with tempfile.TemporaryDirectory() as tmp:
            session, eng, ws, amd_cell, task, drops = await _run_amd_call_hangup(
                tmp, _mailbox_engine_cls(), _hangup_spy_p)
            amd_cell["v"] = "machine_start"
            await _wait_for(lambda: session._vm_mode)
            await eng.mailbox_line("please leave your message after the tone.")
            amd_cell["v"] = "machine_end_beep"
            redirected = await _wait_for(lambda: session._vm_redirect_accepted)
            check("P3: drop in flight via Twilio — redirect accepted",
                  redirected and drops.calls == [0.0], str(drops.calls))
            session._vm_forwarded_frames += 1  # the simulated writer defect
            check("P3: the derived leak count sees the defect",
                  session._vm_leaked_frames == 1, str(session._vm_leaked_frames))
            await eng.cb.transcript("vani", "Thank you for your time.", True)
            aborted = await _wait_for(lambda: session._vm_aborted, timeout=5)
            check("P3: the tripwire fires and records the abort", aborted)
            defects = _p_events(Path(tmp), "vm_audio_defect")
            check("P3: the defect is recorded in the transcript facts as a code defect",
                  len(defects) == 1 and defects[0].get("leaked_frames") == 1,
                  str(defects)[:200])
            await asyncio.sleep(0.8)  # a pre-redirect abort would have hung up by now
            check("P3: post-redirect the abort does NOT hang up (Twilio owns the call)",
                  hangup_calls_p == [], str(hangup_calls_p))
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
            heard = await _wait_for(lambda: session._vm_delivered)
            check("P3: the drop still settles on the carrier evidence", heard)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("P3: outcome is 'Voicemail dropped'",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


async def test_email_drafts() -> None:
    print("-- O: auto-draft on voicemail failure (Deepak approves each send) --")
    import subprocess
    import sys as _sys

    import vani.session as session_mod
    from vani import email_drafts as ed
    from vani.context import ContextPacket
    from vani.prompts import render_voicemail, voicemail_text_artifact
    from vani.session import (
        OUTCOME_VM_DROPPED,
        OUTCOME_VM_MAILBOX_FULL,
        OUTCOME_VM_UNCONFIRMED,
    )

    saved = {k: getattr(session_mod, k) for k in ("VM_DROP_END_WAIT_S",)}
    session_mod.VM_DROP_END_WAIT_S = 30.0  # the beep drives these fixtures
    real_mock = session_mod.ENGINE_CLASSES["mock"]

    async def _fail_vm(tmp: str, pkt, *, dropped: bool = False):
        """Drive one outbound call into a mailbox on the Nov 3
        drop path. Default: the redirect is accepted but the
        carrier ends the call almost at once — long before the
        message could have been spoken — so the duration rule
        settles it UNCONFIRMED. dropped=True stamps the completion
        past the speak estimate instead: a proven drop."""
        session, engine, ws, amd_cell, task, drops = await _run_vm_call(tmp, pkt)
        amd_cell["v"] = "machine_start"
        await _wait_for(lambda: session._vm_mode)
        amd_cell["v"] = "machine_end_beep"
        await _wait_for(lambda: session._vm_redirect_accepted)
        if dropped:
            session.note_twilio_completed(
                session._vm_redirect_wall + session._vm_speak_estimate_s + 5)
        else:
            session.note_twilio_completed(session._vm_redirect_wall + 0.01)
        await _wait_for(lambda: session._vm_drop_settled)
        ws.finish()
        await asyncio.wait_for(task, timeout=10)
        return session

    try:
        # --- O1: MI failure -> exactly one draft, composed per the
        # approved shape, hole-free, no price named.
        with tempfile.TemporaryDirectory() as tmp:
            pkt = ContextPacket(
                contact_name="Synthia Metrics", company="Acme Industrial",
                title="Director of Manufacturing Engineering", track="MI",
                email_hook="pump failures",
                picture=(
                    "Our machine models watch critical equipment and flag "
                    "failures weeks ahead. At Acme Industrial, that's "
                    "usually where the unplanned downtime hides."
                ),
                phone="+15550101001", step_number=1, attempt_number=1,
                time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
                retry_day="Monday", call_id="o-draft-mi-1",
            )
            session = await _fail_vm(tmp, pkt)
            check("O1: fixture call ends unconfirmed",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)
            drafts = ed.load_drafts(Path(tmp))
            check("O1: exactly one draft auto-created", len(drafts) == 1,
                  str(len(drafts)))
            d = drafts[0] if drafts else {}
            check("O1: draft is tied to the failed call + contact",
                  d.get("call_id") == "o-draft-mi-1"
                  and d.get("phone") == "+15550101001"
                  and d.get("state") == "draft",
                  str({k: d.get(k) for k in ("call_id", "phone", "state")}))
            check("O1: subject is the default shape",
                  d.get("subject") == "Tried you today, Synthia",
                  d.get("subject", ""))
            body = d.get("body", "")
            check("O1: body opens with the phone-attempt line + hook bridge",
                  body.startswith(
                      "Synthia — my team tried to reach you by phone "
                      "earlier today, following up on my note about "
                      "pump failures."
                  ), body[:130])
            check("O1: body carries the call's picture verbatim",
                  pkt.picture in body)
            check("O1: body asks the armed voicemail question, first person",
                  "The question I'd put to you: where does unplanned "
                  "downtime hurt most?" in body, body)
            check("O1: MI body names no price, carries the map close",
                  "fixed-price" not in body and "fixed price" not in body
                  and "yours to keep either way" in body)
            check("O1: draft is hole-free and NOT flagged needs_attention",
                  voicemail_text_artifact(body) is None
                  and "{" not in body and "}" not in body
                  and d.get("needs_attention") is False,
                  str(d.get("attention_reason")))

        # --- O2: BP failure -> hook-thread subject + fixed-price line.
        with tempfile.TemporaryDirectory() as tmp:
            pkt = ContextPacket(
                contact_name="Synthia Parker", company="Acme Clinics",
                title="President & COO", track="BP",
                email_hook="totalop billing",
                phone="+15550101002", step_number=1, attempt_number=1,
                time_a="today at 1:00 PM ET", time_b="tomorrow at 10:00 AM ET",
                retry_day="Monday", call_id="o-draft-bp-1",
            )
            session = await _fail_vm(tmp, pkt)
            check("O2: fixture call ends unconfirmed",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)
            drafts = ed.load_drafts(Path(tmp))
            d = drafts[0] if drafts else {}
            check("O2: BP subject uses the hook-thread form",
                  len(drafts) == 1
                  and d.get("subject") == "Tried you today — the totalop billing thread",
                  d.get("subject", ""))
            check("O2: BP body carries the fixed-price pilot line + BP question",
                  "scoped as a fixed-price pilot" in d.get("body", "")
                  and "where does the manual work actually hurt most?"
                  in d.get("body", ""),
                  d.get("body", "")[:200])
            check("O2: BP draft is hole-free",
                  d.get("needs_attention") is False
                  and voicemail_text_artifact(d.get("body", "")) is None)

        # --- O3: voicemail DROPPED -> no draft (the message landed).
        with tempfile.TemporaryDirectory() as tmp:
            pkt = ContextPacket(
                contact_name="Synthia Metrics", company="Acme Industrial",
                track="MI", email_hook="pump failures",
                phone="+15550101003", step_number=1, attempt_number=1,
                retry_day="Monday", call_id="o-draft-mi-2",
            )
            session = await _fail_vm(tmp, pkt, dropped=True)
            check("O3: fixture call ends dropped",
                  session.outcome == OUTCOME_VM_DROPPED, session.outcome)
            check("O3: no draft for a landed voicemail",
                  ed.load_drafts(Path(tmp)) == [])

        # --- O4: trial call (the test contact) -> no draft, even on
        # an unconfirmed voicemail outcome.
        with tempfile.TemporaryDirectory() as tmp:
            pkt = ContextPacket(
                contact_name="Deepak Panguluri", company="Things Alive",
                track="MI", email_hook="trial",
                phone="+12012031340", step_number=1, attempt_number=1,
                retry_day="Monday", call_id="o-draft-trial-1",
            )
            session = await _fail_vm(tmp, pkt)
            check("O4: trial fixture still ends unconfirmed",
                  session.outcome == OUTCOME_VM_UNCONFIRMED, session.outcome)
            check("O4: no draft for a trial call",
                  ed.load_drafts(Path(tmp)) == [])

        # --- O5: dedupe — a second failure while a draft is pending
        # stacks nothing.
        with tempfile.TemporaryDirectory() as tmp:
            base = dict(
                contact_name="Synthia Metrics", company="Acme Industrial",
                track="MI", email_hook="pump failures",
                phone="+15550101005", step_number=1,
                time_a="today at 11:00 AM CT", time_b="today at 12:00 PM CT",
                retry_day="Monday",
            )
            await _fail_vm(tmp, ContextPacket(attempt_number=1, call_id="o-dedupe-1", **base))
            await _fail_vm(tmp, ContextPacket(attempt_number=2, call_id="o-dedupe-2", **base))
            drafts = ed.load_drafts(Path(tmp))
            check("O5: two failures, one pending draft (the first call's)",
                  len(drafts) == 1 and drafts[0].get("call_id") == "o-dedupe-1",
                  str([(x.get("call_id"), x.get("state")) for x in drafts]))

        # --- O6: state machine + guards at the store level.
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Synthia Metrics", company="Acme Industrial",
                track="MI", email_hook="pump failures",
                phone="+15550101006", retry_day="Monday",
            )
            r = ed.maybe_create_for_session(
                data_dir, pkt=pkt, call_id="o-state-1",
                outcome=OUTCOME_VM_UNCONFIRMED,
                vm_text=render_voicemail(pkt), is_trial=False,
            )
            check("O6: mailbox-full outcome also drafts",
                  ed.maybe_create_for_session(
                      data_dir,
                      pkt=ContextPacket(
                          contact_name="Synthia Full", company="Acme Industrial",
                          track="MI", email_hook="pump failures",
                          phone="+15550101007", retry_day="Monday"),
                      call_id="o-state-full",
                      outcome=OUTCOME_VM_MAILBOX_FULL, vm_text="", is_trial=False,
                  )["created"] is True)
            check("O6: human conversation drafts nothing",
                  ed.maybe_create_for_session(
                      data_dir, pkt=pkt, call_id="o-state-human",
                      outcome="Completed — no booking",
                      vm_text="", is_trial=False,
                  )["created"] is False)
            check("O6: inbound drafts nothing",
                  ed.maybe_create_for_session(
                      data_dir,
                      pkt=ContextPacket(
                          contact_name="Synthia In", company="Acme",
                          track="MI", phone="+15550101008",
                          direction="inbound"),
                      call_id="o-state-in",
                      outcome=OUTCOME_VM_UNCONFIRMED, vm_text="",
                      is_trial=False,
                  )["created"] is False)
            draft = r["draft"]
            did = draft["id"]
            ap = ed.approve_draft(data_dir, did)
            check("O6: approve records state + approver + final-text snapshot",
                  ap["ok"] and ap["draft"]["state"] == "approved"
                  and ap["draft"]["approved_by"] == "Deepak"
                  and ap["draft"]["approved_subject"] == draft["subject"]
                  and ap["draft"]["approved_body"] == draft["body"]
                  and bool(ap["draft"]["approved_at"]),
                  str(ap)[:200])
            check("O6: editing an approved draft is refused (snapshot integrity)",
                  ed.update_draft(data_dir, did, body="rewritten")["ok"] is False)
            ms = ed.mark_sent(data_dir, did, "Apollo activity log: sent 2026-11-02 (test)")
            check("O6: mark-sent from approved closes the draft with evidence",
                  ms["ok"] and ms["draft"]["state"] == "sent"
                  and ms["draft"]["sent_at"]
                  and "Apollo" in ms["draft"]["send_evidence"],
                  str(ms)[:200])
            check("O6: mark-sent refuses a non-approved draft",
                  ed.mark_sent(data_dir, ed.pending_draft_for(data_dir, "+15550101007")["id"], "x")["ok"] is False)
            check("O6: mark-sent refuses without evidence",
                  ed.mark_sent(data_dir, did, "  ")["ok"] is False)
            # edit on a live draft re-validates
            live = ed.pending_draft_for(data_dir, "+15550101007")
            bad = ed.update_draft(data_dir, live["id"], body="Short holed text, again , sorry.")
            check("O6: a holed edit flags needs_attention with the reason",
                  bad["ok"] and bad["draft"]["needs_attention"] is True
                  and bool(bad["draft"]["attention_reason"]),
                  str(bad["draft"].get("attention_reason")))
            check("O6: approving a flagged draft is refused until it is clean",
                  ed.approve_draft(data_dir, live["id"])["ok"] is False)
            fixed = ed.update_draft(
                data_dir, live["id"],
                body=("Synthia — my team tried to reach you by phone earlier "
                      "today. Our machine models watch critical equipment "
                      "and flag failures weeks ahead. The question I'd put "
                      "to you: where does unplanned downtime hurt most? "
                      "Twenty minutes with me, no pitch — the map is yours "
                      "either way. Just reply with a time that suits you."),
            )
            check("O6: a clean edit clears the flag and marks the draft edited",
                  fixed["ok"] and fixed["draft"]["needs_attention"] is False
                  and fixed["draft"]["edited"] is True)
            dis = ed.discard_draft(data_dir, live["id"])
            check("O6: discard closes a pending draft",
                  dis["ok"] and dis["draft"]["state"] == "discarded"
                  and ed.pending_draft_for(data_dir, "+15550101007") is None)

        # --- O7: the CLI the panel + parent use (temp data dir via
        # VANI_DATA_DIR, the config.py convention).
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Synthia Metrics", company="Acme Industrial",
                track="MI", email_hook="pump failures",
                phone="+15550101009", retry_day="Monday",
            )
            r = ed.maybe_create_for_session(
                data_dir, pkt=pkt, call_id="o-cli-1",
                outcome=OUTCOME_VM_UNCONFIRMED,
                vm_text=render_voicemail(pkt), is_trial=False,
            )
            did = r["draft"]["id"]
            cli = Path(__file__).resolve().parent / "email_drafts.py"
            env = dict(os.environ, VANI_DATA_DIR=str(data_dir))

            def _cli(*argv: str) -> dict:
                out = subprocess.run(
                    [_sys.executable, str(cli), *argv],
                    capture_output=True, text=True, env=env, timeout=30,
                )
                return json.loads(out.stdout.strip().splitlines()[-1])

            check("O7: CLI count reports the pending draft",
                  _cli("count").get("pending") == 1)
            check("O7: CLI approve records the approval",
                  _cli("approve", "--id", did).get("draft", {}).get("state") == "approved")
            sent = _cli("mark-sent", "--id", did,
                        "--evidence", "Apollo send confirmed (test fixture)")
            check("O7: CLI mark-sent closes it; count returns to zero",
                  sent.get("draft", {}).get("state") == "sent"
                  and _cli("count").get("pending") == 0)
    finally:
        for k, v in saved.items():
            setattr(session_mod, k, v)
        session_mod.ENGINE_CLASSES["mock"] = real_mock


def test_vm_drop_endpoints() -> None:
    print("-- Q: deterministic drop endpoints — /voice-vm TwiML + /status evidence (Nov 3) --")
    import time as _time

    from fastapi.testclient import TestClient

    import vani.app as appmod
    from vani.context import ContextPacket
    from vani.prompts import render_voicemail
    from vani.telephony import VM_DROP_VOICE, build_vm_twiml

    # --- the TwiML builder itself
    tw = build_vm_twiml("Hello <there> & welcome.")
    check("Q: TwiML speaks the text, escaped, in the drop voice, then hangs up",
          f'<Say voice="{VM_DROP_VOICE}">Hello &lt;there&gt; &amp; welcome.</Say>' in tw
          and "<Hangup/>" in tw and "<Pause" not in tw, tw)
    tw2 = build_vm_twiml("Hello.", pause_s=2.0)
    check("Q: the bounded-wait TwiML puts the <Pause> BEFORE the <Say>",
          '<Pause length="2"/>' in tw2
          and tw2.index("<Pause") < tw2.index("<Say"), tw2)
    check("Q: empty text serves hangup-only (no <Say> oracle)",
          "<Say" not in build_vm_twiml("") and "<Hangup/>" in build_vm_twiml(""),
          build_vm_twiml(""))

    Path(appmod.settings.data_dir).mkdir(parents=True, exist_ok=True)
    client = TestClient(appmod.app, raise_server_exceptions=False)

    def _entry(cid: str, pkt, *, armed: bool, pause: float = 0.0):
        e = appmod.PendingCall(packet=pkt, twilio_call_sid="CA-q", status="placed")
        e.vm_drop_armed = armed
        e.vm_pause_s = pause
        appmod.pending[cid] = e
        return e

    try:
        # unknown id -> hangup-only
        r = client.get("/voice-vm", params={"call_id": "q-unknown"})
        check("Q: /voice-vm refuses an unknown call_id (hangup-only)",
              r.status_code == 200 and "<Say" not in r.text and "<Hangup/>" in r.text,
              r.text[:160])
        # known but NOT armed -> hangup-only
        pkt = ContextPacket(contact_name="Quinn Standard", company="Acme",
                            track="MI", email_hook="pump failures",
                            phone="+15550101101", retry_day="Monday")
        _entry("q-unarmed", pkt, armed=False)
        r = client.get("/voice-vm", params={"call_id": "q-unarmed"})
        check("Q: /voice-vm refuses an UNARMED call (hangup-only)",
              r.status_code == 200 and "<Say" not in r.text, r.text[:160])
        # armed, standard packet -> the rendered armed text, byte-equal
        e = _entry("q-std", pkt, armed=True, pause=2.0)
        r = client.get("/voice-vm", params={"call_id": "q-std"})
        armed = render_voicemail(pkt)
        import html as _html

        check("Q: armed standard call serves the rendered voicemail text byte-equal",
              _html.escape(armed) in r.text
              and f'<Say voice="{VM_DROP_VOICE}">' in r.text
              and '<Pause length="2"/>' in r.text, r.text[:240])
        # armed, script override -> the override's own text verbatim
        pkt2 = ContextPacket(
            contact_name="Quinn Override", company="Acme", phone="+15550101102",
            script={"greeting": "g", "system_prompt": "s",
                    "voicemail": "Quinn — custom armed message, verbatim."})
        _entry("q-override", pkt2, armed=True)
        r = client.get("/voice-vm", params={"call_id": "q-override"})
        check("Q: armed override call serves the override voicemail verbatim, no pause",
              "Quinn — custom armed message, verbatim." in r.text
              and "<Pause" not in r.text, r.text[:240])
        # armed INBOUND -> refused (inbound never takes the drop path)
        pkt3 = ContextPacket(contact_name="Quinn In", company="Acme",
                             phone="+15550101103", direction="inbound")
        _entry("q-inbound", pkt3, armed=True)
        r = client.get("/voice-vm", params={"call_id": "q-inbound"})
        check("Q: /voice-vm refuses an inbound call even if flagged armed",
              r.status_code == 200 and "<Say" not in r.text, r.text[:160])

        # --- /status: the completed stamp is the duration evidence
        class _NoteSession:
            def __init__(self):
                self.noted: list[float] = []

            def note_twilio_completed(self, wall: float) -> None:
                self.noted.append(wall)

        pkt4 = ContextPacket(contact_name="Quinn Status", company="Acme",
                             phone="+15550101104")
        e4 = appmod.PendingCall(packet=pkt4, twilio_call_sid="CA-q4", status="placed")
        stub = _NoteSession()
        e4.session = stub
        appmod.pending["q-status"] = e4
        r = client.post("/status?call_id=q-status", data={"CallStatus": "ringing"})
        check("Q: a non-completed status stamps nothing",
              e4.twilio_completed_wall is None and stub.noted == [],
              f"{e4.twilio_completed_wall} / {stub.noted}")
        before = _time.time()
        r = client.post("/status?call_id=q-status", data={"CallStatus": "completed"})
        check("Q: the completed status stamps the entry AND the live session",
              r.status_code == 200
              and e4.twilio_completed_wall is not None
              and e4.twilio_completed_wall >= before
              and stub.noted == [e4.twilio_completed_wall],
              f"{e4.twilio_completed_wall} / {stub.noted}")
    finally:
        for cid in ("q-unarmed", "q-std", "q-override", "q-inbound", "q-status"):
            appmod.pending.pop(cid, None)


def test_api_token_gate() -> None:
    print("-- R: API token gate on call control (Nov 3) --")
    from fastapi.testclient import TestClient

    import vani.app as appmod

    client = TestClient(appmod.app, raise_server_exceptions=False)
    saved = os.environ.get("VANI_API_TOKEN")
    token = "test-token-for-gate-checks"
    bearer = {"Authorization": f"Bearer {token}"}
    try:
        os.environ["VANI_API_TOKEN"] = token
        r = client.post("/calls", json={})
        check("R: POST /calls with no token -> 401 unauthorized",
              r.status_code == 401 and r.json().get("error") == "unauthorized",
              f"{r.status_code} {r.text[:120]}")
        r = client.post("/calls/r-x/end", json={})
        check("R: POST /calls/{id}/end with no token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/calls/r-x/stop")
        check("R: POST /calls/{id}/stop with no token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/calls/r-x/takeover")
        check("R: POST /calls/{id}/takeover with no token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/calls", json={},
                        headers={"Authorization": "Bearer wrong-token"})
        check("R: POST /calls with a wrong token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/calls", json={},
                        headers={"Authorization": f"Token {token}"})
        check("R: POST /calls with a non-Bearer scheme -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/calls", json={}, headers=bearer)
        check("R: correct token passes the gate — an invalid packet "
              "earns its normal 422, not a 401",
              r.status_code == 422, f"{r.status_code} {r.text[:120]}")
        r = client.post("/calls/r-x/stop", headers=bearer)
        check("R: correct token passes the gate on a control route — "
              "an unknown id earns its normal 404",
              r.status_code == 404, f"{r.status_code}")
        r = client.post("/status?call_id=r-unknown", data={"CallStatus": "ringing"})
        check("R: Twilio /status answers with no token (webhooks ungated)",
              r.status_code == 200, f"{r.status_code}")
        r = client.get("/health")
        check("R: GET /health stays open with no token",
              r.status_code == 200, f"{r.status_code}")
        del os.environ["VANI_API_TOKEN"]
        r = client.post("/calls", json={})
        check("R: VANI_API_TOKEN unset -> local-trust mode, gate inert "
              "(422 on an invalid packet, not 401)",
              r.status_code == 422, f"{r.status_code}")
    finally:
        if saved is None:
            os.environ.pop("VANI_API_TOKEN", None)
        else:
            os.environ["VANI_API_TOKEN"] = saved


def test_admin_restart() -> None:
    print("-- S: admin restart endpoint (Nov 3) --")
    from fastapi.testclient import TestClient

    import vani.app as appmod

    client = TestClient(appmod.app, raise_server_exceptions=False)
    saved = os.environ.get("VANI_API_TOKEN")
    token = "test-token-for-gate-checks"
    bearer = {"Authorization": f"Bearer {token}"}
    # The whole point of the stub: a suite that really scheduled the
    # exit would kill ITSELF one second later. The endpoint must call
    # the module-level scheduler (never os._exit directly) — these
    # checks pin that contract.
    scheduled: list[int] = []
    real_schedule = appmod._schedule_restart
    appmod._schedule_restart = lambda *a, **k: scheduled.append(1)
    try:
        os.environ["VANI_API_TOKEN"] = token
        r = client.post("/admin/restart")
        check("S: POST /admin/restart with no token -> 401 unauthorized",
              r.status_code == 401 and r.json().get("error") == "unauthorized"
              and scheduled == [],
              f"{r.status_code} {r.text[:120]} scheduled={scheduled}")
        r = client.post("/admin/restart",
                        headers={"Authorization": "Bearer wrong-token"})
        check("S: POST /admin/restart with a wrong token -> 401, no exit",
              r.status_code == 401 and scheduled == [],
              f"{r.status_code} scheduled={scheduled}")
        r = client.post("/admin/restart", headers=bearer)
        check("S: correct token -> 202 restarting, exit scheduled once",
              r.status_code == 202 and r.json().get("status") == "restarting"
              and scheduled == [1],
              f"{r.status_code} {r.text[:120]} scheduled={scheduled}")
        del os.environ["VANI_API_TOKEN"]
        r = client.post("/admin/restart")
        check("S: token unset -> local-trust mode, restart still answers "
              "202 (the VM/panel localhost path)",
              r.status_code == 202 and scheduled == [1, 1],
              f"{r.status_code} scheduled={scheduled}")
        r = client.get("/health")
        check("S: /health exposes the process boot marker "
              "(process_started_at == the module's PROCESS_STARTED_AT)",
              r.status_code == 200
              and r.json().get("process_started_at") == appmod.PROCESS_STARTED_AT,
              f"{r.status_code} {r.text[:160]}")
    finally:
        appmod._schedule_restart = real_schedule
        if saved is None:
            os.environ.pop("VANI_API_TOKEN", None)
        else:
            os.environ["VANI_API_TOKEN"] = saved


async def test_machine_lane() -> None:
    print("-- T: machine lane — registry, route rules, trigger contract (Nov 3) --")
    import dataclasses
    from datetime import timezone as _tz

    from fastapi.testclient import TestClient

    import vani.app as appmod
    from vani import machine_lane as ml
    from vani import prompts as prompts_mod

    tmp = Path(tempfile.mkdtemp(prefix="vani-ml-"))
    lane = ml.MachineLane(tmp)
    real_machine = appmod.machine
    real_settings = appmod.settings
    real_place = appmod.place_outbound_call
    real_post = appmod.post_outcome_callback
    real_dry_run = appmod.DRY_RUN
    placed: list[tuple[str, str]] = []
    callbacks: list[tuple[str, dict]] = []

    async def fake_place(settings, phone, call_id):
        placed.append((phone, call_id))
        return "CA-test-sid"

    async def fake_post(url, payload):
        callbacks.append((url, payload))
        return True

    appmod.machine = lane
    # Temp data dir (call-history writes stay in tmp) + blank Twilio
    # fields flipped ON for the dial path: the fake place function
    # stands in for Twilio, so the config gate must pass.
    appmod.settings = dataclasses.replace(
        real_settings,
        data_dir=tmp,
        twilio_account_sid="AC-test",
        twilio_auth_token="test-token",
        twilio_number="+18178093797",
        public_base_url="https://vani.test",
    )
    appmod.place_outbound_call = fake_place
    appmod.post_outcome_callback = fake_post
    # These checks dial (through fake_place), so they need the live
    # dial path. app.DRY_RUN is read from VANI_DRY_RUN once, at import,
    # and section D sets that variable before importing the app in this
    # same process — left alone, every dial here registered as a dry
    # run and five checks failed for a reason that had nothing to do
    # with the machine lane.
    appmod.DRY_RUN = False
    client = TestClient(appmod.app, raise_server_exceptions=False)
    saved_api = os.environ.get("VANI_API_TOKEN")
    saved_plat = os.environ.get("VANI_PLATFORM_TOKEN")
    api_tok, plat_tok = "api-token-T", "platform-token-T"
    api_h = {"Authorization": f"Bearer {api_tok}"}
    plat_h = {"Authorization": f"Bearer {plat_tok}"}
    account_body = {
        "account_id": "acme-plants",
        "account_name": "Acme Plants",
        "contact_name": "Pat Miller",
        "registered_numbers": [{"number": "+15551234567", "primary": True}],
        "machines": [
            {"machine_id": "pump-7", "name": "Pump 7", "type": "centrifugal pump",
             "site": "Bay 2"}
        ],
        "timezone": "America/Chicago",
        "callback_url": "https://platform.test/callback",
        "status": "active",
    }
    trigger_body = {
        "event_id": "evt-100",
        "account_id": "acme-plants",
        "machine": {"machine_id": "pump-7", "name": "Pump 7",
                    "type": "centrifugal pump", "site": "Bay 2"},
        "trigger": {"kind": "alert", "severity": "critical",
                    "fired_at": "2026-11-03T14:05:00-06:00",
                    "title": "Bearing temperature rising"},
        "context": {
            "health_card_summary": "Health card amber — bearing wear trending up.",
            "prediction": {"statement": "Bearing failure likely within 10 days",
                           "confidence": "82%"},
            "signals": [{"name": "Bearing temperature", "value": "92", "unit": "°C",
                         "threshold": "85 °C"}],
            "recommended_action": "Plan a bearing swap at the next scheduled stop.",
        },
    }
    try:
        os.environ["VANI_API_TOKEN"] = api_tok
        os.environ["VANI_PLATFORM_TOKEN"] = plat_tok

        # --- registry CRUD + validation (A1) ---
        r = client.post("/admin/customers", json=account_body)
        check("T: POST /admin/customers with no token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/platform/alert-call", json=trigger_body, headers=api_h)
        check("T: the API token does NOT unlock the platform trigger -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/admin/customers", json=account_body, headers=plat_h)
        check("T: the platform token does NOT unlock admin customers -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/admin/customers", json=account_body, headers=api_h)
        check("T: create account -> 201 with the record",
              r.status_code == 201 and r.json().get("account_id") == "acme-plants",
              f"{r.status_code} {r.text[:160]}")
        r = client.post("/admin/customers", json=account_body, headers=api_h)
        check("T: duplicate account_id -> 422",
              r.status_code == 422, f"{r.status_code}")
        clash = dict(account_body, account_id="other-co")
        r = client.post("/admin/customers", json=clash, headers=api_h)
        check("T: a number registered to another account -> 422, never a silent overwrite",
              r.status_code == 422, f"{r.status_code}")
        bad = dict(account_body, account_id="bad-phone",
                   registered_numbers=[{"number": "123"}])
        r = client.post("/admin/customers", json=bad, headers=api_h)
        check("T: a non-E.164 number -> 422",
              r.status_code == 422, f"{r.status_code}")
        r = client.get("/admin/customers", headers=api_h)
        check("T: list shows exactly the one valid account",
              r.status_code == 200
              and [a["account_id"] for a in r.json()["accounts"]] == ["acme-plants"],
              f"{r.status_code} {r.text[:160]}")
        r = client.get("/admin/customers/nope", headers=api_h)
        check("T: unknown account -> 404", r.status_code == 404, f"{r.status_code}")
        upd = dict(account_body, timezone="America/New_York")
        r = client.put("/admin/customers/acme-plants", json=upd, headers=api_h)
        check("T: PUT update round-trips (timezone changed)",
              r.status_code == 200 and r.json().get("timezone") == "America/New_York",
              f"{r.status_code} {r.text[:160]}")
        r = client.put("/admin/customers/acme-plants", json=account_body, headers=api_h)
        check("T: PUT restores the Chicago timezone for the dial checks",
              r.status_code == 200 and r.json().get("timezone") == "America/Chicago",
              f"{r.status_code}")
        check("T: registry lookup_by_phone resolves the account",
              (lane.registry.lookup_by_phone("+15551234567") or {}).get("account_id")
              == "acme-plants")
        check("T: primary_number is the flagged number",
              lane.registry.primary_number(lane.registry.get("acme-plants"))
              == "+15551234567")

        # --- route rules endpoints (A3) ---
        r = client.get("/admin/machine-rules", headers=api_h)
        doc = r.json()
        check("T: rules GET serves the seeded spec defaults at version 1",
              r.status_code == 200 and doc["version"] == 1
              and doc["rules"]["severity_actions"] == {
                  "critical": "call_now", "warning": "call_business_hours",
                  "info": "no_call"}
              and doc["rules"]["retry"] == {
                  "max_attempts": 2, "gap_minutes": 45, "voicemail_on_final": True}
              and doc["rules"]["storm_caps"] == {
                  "per_machine_per_day": 3, "per_account_per_day": 6},
              f"{r.status_code} {r.text[:200]}")
        bad_rules = json.loads(json.dumps(doc["rules"]))
        bad_rules["severity_actions"]["critical"] = "whenever"
        r = client.put("/admin/machine-rules", json={"rules": bad_rules}, headers=api_h)
        check("T: an invalid rules save -> 422 (never a fake success)",
              r.status_code == 422, f"{r.status_code}")
        tweaked = json.loads(json.dumps(doc["rules"]))
        tweaked["retry"]["gap_minutes"] = 30
        r = client.put("/admin/machine-rules", json={"rules": tweaked}, headers=api_h)
        check("T: a valid save bumps the version and stamps updated_at",
              r.status_code == 200 and r.json()["version"] == 2
              and bool(r.json()["updated_at"])
              and r.json()["rules"]["retry"]["gap_minutes"] == 30,
              f"{r.status_code} {r.text[:160]}")
        tweaked["retry"]["gap_minutes"] = 45
        client.put("/admin/machine-rules", json={"rules": tweaked}, headers=api_h)

        # --- rules evaluation matrix (pure) ---
        rules = lane.rules.load()["rules"]
        acct = lane.registry.get("acme-plants")
        night = datetime(2026, 11, 3, 3, 0, tzinfo=_tz.utc)   # 21:00 CT — quiet + outside BH
        day = datetime(2026, 11, 3, 15, 0, tzinfo=_tz.utc)    # 09:00 CT — business hours
        d = ml.evaluate_trigger(rules, acct, "critical", night)
        check("T: critical in quiet hours -> dial (critical is exempt)",
              d["action"] == "dial", str(d))
        d = ml.evaluate_trigger(rules, acct, "warning", day)
        check("T: warning inside business hours -> dial",
              d["action"] == "dial", str(d))
        d = ml.evaluate_trigger(rules, acct, "warning", night)
        check("T: warning at night -> defer to the next window open (08:00 CT = 14:00Z)",
              d["action"] == "defer" and d["due_at"].startswith("2026-11-03T14:00"),
              str(d))
        d = ml.evaluate_trigger(rules, acct, "info", day)
        check("T: info -> hold for inbound review, never a call",
              d["action"] == "hold" and d["policy_outcome"] == "held_for_inbound_review",
              str(d))
        off = dict(acct, status="alert_calls_off")
        d = ml.evaluate_trigger(rules, off, "critical", day)
        check("T: opt-out account -> suppressed_by_policy even for critical",
              d["action"] == "suppress" and d["policy_outcome"] == "suppressed_by_policy",
              str(d))
        d = ml.evaluate_trigger(rules, acct, "warning", day, machine_dials_today=3)
        check("T: per-machine storm cap (3/day) -> suppress",
              d["action"] == "suppress", str(d))
        d = ml.evaluate_trigger(rules, acct, "warning", day, account_dials_today=6)
        check("T: per-account storm cap (6/day) -> suppress",
              d["action"] == "suppress", str(d))

        # --- trigger contract (A2) ---
        r = client.post("/platform/alert-call", json=trigger_body)
        check("T: trigger with no platform token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/platform/alert-call", json=trigger_body,
                        headers={"Authorization": "Bearer wrong"})
        check("T: trigger with a wrong platform token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.post("/platform/alert-call",
                        json=dict(trigger_body, account_id="ghost"), headers=plat_h)
        check("T: unknown account_id -> 422",
              r.status_code == 422, f"{r.status_code}")
        r = client.post("/platform/alert-call",
                        json=dict(trigger_body, customer_phone="+15559998888"),
                        headers=plat_h)
        check("T: customer_phone that is not registered -> 422 (cross-check)",
              r.status_code == 422, f"{r.status_code}")
        bad_sev = json.loads(json.dumps(trigger_body))
        bad_sev["trigger"]["severity"] = "urgent"
        r = client.post("/platform/alert-call", json=bad_sev, headers=plat_h)
        check("T: a severity outside critical|warning|info -> 422",
              r.status_code == 422, f"{r.status_code}")
        r = client.post("/platform/alert-call", json=trigger_body, headers=plat_h)
        body = r.json()
        check("T: critical trigger -> 202 queued with a call_id",
              r.status_code == 202 and body.get("status") == "queued"
              and bool(body.get("call_id")),
              f"{r.status_code} {r.text[:160]}")
        check("T: the dial went to the account's primary registered number",
              placed == [("+15551234567", body.get("call_id"))], str(placed))
        r = client.post("/platform/alert-call", json=trigger_body, headers=plat_h)
        check("T: duplicate event_id -> 200 duplicate with the ORIGINAL call_id, no second dial",
              r.status_code == 200 and r.json().get("status") == "duplicate"
              and r.json().get("call_id") == body.get("call_id") and len(placed) == 1,
              f"{r.status_code} {r.text[:160]} placed={placed}")
        check("T: alert calls never consume SDR attempts (history rows are lane=machine)",
              appmod._attempts_used("+15551234567") == 0)
        info_body = dict(trigger_body, event_id="evt-info")
        info_body["trigger"] = dict(trigger_body["trigger"], severity="info")
        r = client.post("/platform/alert-call", json=info_body, headers=plat_h)
        check("T: info trigger -> 202 held_for_inbound_review, no dial",
              r.status_code == 202
              and r.json().get("status") == "held_for_inbound_review"
              and len(placed) == 1,
              f"{r.status_code} {r.text[:160]}")

        # --- deferred trigger fires through the scheduler path ---
        due_ctx = {
            "account_id": "acme-plants", "phone": "+15551234567",
            "machine": trigger_body["machine"], "trigger": trigger_body["trigger"],
            "context": trigger_body["context"],
            "callback_url": "https://platform.test/callback",
            "language": "", "event_id": "evt-deferred",
        }
        lane.ledger.append({
            "trigger_id": "trig-due", "event_id": "evt-deferred",
            "account_id": "acme-plants", "machine_id": "pump-7",
            "state": "deferred", "reason": "test seed",
            "due_at": "2020-01-01T00:00:00+00:00", "attempt": 1, "ctx": due_ctx,
        })
        fired = await appmod.process_due_alerts()
        check("T: a due deferred trigger dials through process_due_alerts",
              fired == 1 and len(placed) == 2, f"fired={fired} placed={placed}")

        # --- settle + outcome callback shape (§3.4) ---
        from vani.app import PendingCall
        from vani.context import ContextPacket

        pkt = ContextPacket(contact_name="Pat Miller", company="Acme Plants",
                            track="MI", phone="+15551234567", direction="outbound")
        pkt.call_id = "alert-call-1"
        entry = PendingCall(packet=pkt)
        entry.alert_ctx = {
            "trigger_id": "trig-1", "event_id": "evt-100",
            "account_id": "acme-plants", "machine_id": "pump-7",
            "machine_name": "Pump 7",
            "callback_url": "https://platform.test/callback",
            "attempt": 1, "redial_ctx": due_ctx,
        }
        enum = await appmod._settle_alert_outcome(
            entry, "Voicemail dropped", call_id="alert-call-1",
            duration_s=31.0, spoke=False)
        check("T: a dropped alert voicemail settles to voicemail_dropped",
              enum == "voicemail_dropped", enum)
        settled = [row for row in lane.ledger.rows() if row.get("state") == "settled"]
        check("T: the settle wrote its own ledger row (alert ledger, not SDR)",
              len(settled) == 1 and settled[0]["outcome"] == "voicemail_dropped",
              str(settled))
        payload = appmod._alert_callback_payload(
            entry.alert_ctx, call_id="alert-call-1", outcome=enum,
            summary="s", duration_s=31.0, attempt=1,
            called_at="2026-11-03T20:05:00+00:00")
        check("T: the §3.4 callback payload carries exactly the contract fields",
              set(payload) == {"event_id", "call_id", "account_id", "machine_id",
                               "outcome", "summary", "duration_s", "attempt",
                               "called_at"},
              str(sorted(payload)))
        await appmod._fire_alert_callback(entry.alert_ctx, payload)
        check("T: the outcome callback POSTs to the account callback_url",
              callbacks and callbacks[-1][0] == "https://platform.test/callback"
              and callbacks[-1][1]["outcome"] == "voicemail_dropped",
              str(callbacks))
        enum2 = await appmod._settle_alert_outcome(
            entry, "Completed — no booking", call_id="alert-call-2",
            duration_s=0.0, spoke=False)
        retry_rows = [row for row in lane.ledger.rows()
                      if row.get("state") == "deferred"
                      and row.get("trigger_id") == "trig-1"]
        check("T: a no-answer settle schedules the retry on the same deferred mechanism",
              enum2 == "no_answer" and len(retry_rows) == 1
              and retry_rows[0]["attempt"] == 2,
              f"enum={enum2} rows={retry_rows}")

        # --- snapshots + inbound customer packet (A5) ---
        r = client.post("/platform/account-snapshot", json={
            "account_id": "acme-plants", "generated_at": "2026-11-03T13:55:00-06:00",
            "machines": [{"machine_id": "pump-7", "name": "Pump 7", "site": "Bay 2",
                          "health_card_summary": "Amber — bearing wear trending up.",
                          "prediction": {"statement": "Bearing failure likely within 10 days",
                                         "confidence": "82%"},
                          "recent_alerts": [{"title": "Bearing temperature rising",
                                             "status": "call placed"}]}],
        }, headers=plat_h)
        check("T: account snapshot accepted (platform token)",
              r.status_code == 200 and r.json().get("ok") is True,
              f"{r.status_code} {r.text[:160]}")
        r = client.post("/platform/account-snapshot",
                        json={"account_id": "ghost", "machines": []}, headers=plat_h)
        check("T: snapshot for an unknown account -> 422",
              r.status_code == 422, f"{r.status_code}")
        ipkt = appmod._inbound_customer_packet(
            "inb-1", "+15551234567", lane.registry.get("acme-plants"))
        check("T: inbound customer packet carries the account + newest snapshot",
              ipkt.customer is not None
              and (ipkt.account_snapshot or {}).get("generated_at")
              == "2026-11-03T13:55:00-06:00")
        greeting = prompts_mod.render_customer_inbound_greeting(
            lane.registry.get("acme-plants"))
        check("T: the customer greeting names them and offers Deepak's fork",
              greeting.startswith("Hi Pat") and "review the latest updates" in greeting,
              greeting)
        mp = {
            "account_name": "Acme Plants", "contact_name": "Pat Miller",
            "contact_name_first": "Pat",
            "machine": trigger_body["machine"], "trigger": trigger_body["trigger"],
            "context": trigger_body["context"], "time_a": "Tue 10 AM", "time_b": "Wed 2 PM",
        }
        opener = prompts_mod.render_alert_opener(mp)
        check("T: the alert opener discloses + names the machine and alert in the first breath",
              "AI voice" in opener and "Pump 7" in opener
              and "Bearing temperature rising" in opener, opener)
        vm = prompts_mod.render_alert_voicemail(mp, "+18178093797")
        check("T: the alert voicemail is composed from the packet (machine, action, callback number)",
              "Pump 7" in vm and "bearing swap" in vm and "+18178093797" in vm, vm)
        sysp = prompts_mod.build_alert_system_prompt(mp)
        check("T: the alert system prompt grounds in the packet (prediction + confidence as stated)",
              "Bearing failure likely within 10 days" in sysp and "82%" in sysp
              and "NEVER invent a reading" in sysp,
              sysp[:120])

        # --- aggregated admin status (A6) ---
        r = client.get("/admin/status")
        check("T: /admin/status with no token -> 401",
              r.status_code == 401, f"{r.status_code}")
        r = client.get("/admin/status", headers=api_h)
        st = r.json()
        check("T: /admin/status aggregates twilio/deepgram/api/machine_lane",
              r.status_code == 200
              and set(st) >= {"twilio", "deepgram", "api", "machine_lane"}
              and st["api"]["registered_customers"] == 1
              and st["api"]["platform_gate_set"] is True
              and st["machine_lane"]["rules_version"] >= 1
              and st["machine_lane"]["alert_calls_today"] >= 1,
              f"{r.status_code} {r.text[:240]}")
    finally:
        appmod.machine = real_machine
        appmod.settings = real_settings
        appmod.place_outbound_call = real_place
        appmod.post_outcome_callback = real_post
        appmod.DRY_RUN = real_dry_run
        if saved_api is None:
            os.environ.pop("VANI_API_TOKEN", None)
        else:
            os.environ["VANI_API_TOKEN"] = saved_api
        if saved_plat is None:
            os.environ.pop("VANI_PLATFORM_TOKEN", None)
        else:
            os.environ["VANI_PLATFORM_TOKEN"] = saved_plat


async def main() -> int:
    print("== Vani fix-list checks (A–D, offline) ==")
    test_dates()
    await test_booking()
    await test_booking_microsoft()
    await test_session()
    test_prompts_and_settings()
    test_lanes()
    test_mock_fixes()
    test_namas_inbound()
    test_typed_and_verify()
    test_sms_webhook()
    test_chandra_assertion()
    test_day_guard()
    test_call_decision_rule()
    await test_connect_retry()
    await test_barge_in()
    await test_amd_midcall()
    await test_panel_controls_session()
    test_live_console_data()
    test_panel_endpoints()
    test_imig_research()
    await test_vm_delivery_regression()
    await test_vm_race()
    await test_audio_hold()
    await test_vm_tagging()
    await test_email_drafts()
    test_vm_drop_endpoints()
    test_api_token_gate()
    test_admin_restart()
    await test_machine_lane()
    print(f"\n== {'ALL CHECKS PASSED' if not FAILURES else 'FAILURES: ' + ', '.join(FAILURES)} ==")
    return 0 if not FAILURES else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
