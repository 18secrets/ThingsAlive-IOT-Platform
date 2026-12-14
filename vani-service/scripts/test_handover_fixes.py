#!/usr/bin/env python3
"""Checks for the four issues of the 8 Dec 2026 machine-lane test call
(handover of 9 Dec 2026). Offline only: temp data dirs, HTTP answered
by an in-process transport, no live calls.

  1  Packet field names: a packet in the Integration Guide's names
     (summary, health_card, string prediction, key_signals,
     machine_status) renders in full, as one in the Machine Lane
     Spec's names does; the same text under both names is spoken
     once; the alert prompt holds the alert as real and open; a
     snapshot machine speaks both its open alerts and its health card.
  2  Speech cleaning: Markdown, bullets, headings, emoji and symbol
     runs never reach a voice on any path Vani holds; units, numbers
     and punctuation survive; the machine-lane prompts carry the
     plain-speech rule.
  3  Outcome callback: X-Vani-Secret is sent; a 401 is not retried
     blindly; a 503 gets its one retry; the refused outcomes can be
     rebuilt from the ledger for replay.
  4  ask_platform: offered only on machine-lane calls with the
     platform configured, in all three engines; the body matches the
     platform's /ask contract; answers, refusals, 503s and timeouts
     each come back as something the agent can say, never a stall.

Run:  python scripts/test_handover_fixes.py     (exit 0 = all checks passed)
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


class _FakeHTTP:
    """Swap httpx.AsyncClient for one whose every request is answered
    by `handler`, recording what was sent."""

    def __init__(self, handler):
        self.handler = handler
        self.requests: list[httpx.Request] = []
        self._orig = httpx.AsyncClient

    def __enter__(self):
        orig, outer = self._orig, self

        async def record(request: httpx.Request):
            outer.requests.append(request)
            result = outer.handler(request)
            if asyncio.iscoroutine(result):
                result = await result
            return result

        class Client(orig):
            def __init__(self, *a, **kw):
                kw.pop("proxy", None)
                kw["transport"] = httpx.MockTransport(record)
                super().__init__(*a, **kw)

        httpx.AsyncClient = Client
        return self

    def __exit__(self, *exc):
        httpx.AsyncClient = self._orig


# The packet as the platform sent it on 8 Dec (Integration Guide §6.2 names).
GUIDE_CONTEXT = {
    "alert_title": "Coolant temperature high",
    "summary": "Coolant on DG-01 reached 108 °C against its 105 °C limit at 07:05.",
    "recommended_action": "Check the radiator and coolant level before the next run.",
    "health_card": "Health score 62 of 100; cooling is the weakest area.",
    "machine_status": "Running at 40% load",
    "prediction": "Overheating risk is high over the next 24 hours.",
    "key_signals": ["Coolant temperature 108 °C", "Load 40%"],
}
# The same alert in the Machine Lane Spec's names.
SPEC_CONTEXT = {
    "health_card_summary": "Health score 62 of 100; cooling is the weakest area.",
    "prediction": {"statement": "Overheating risk is high over the next 24 hours.", "confidence": "high"},
    "signals": [{"name": "Coolant temperature", "value": 108, "unit": "°C", "threshold": "105 °C"}],
    "recommended_action": "Check the radiator and coolant level before the next run.",
    "notes": "Coolant on DG-01 reached 108 °C against its 105 °C limit at 07:05.",
}
EVENT_UUID = "94b39496-1c2d-4e5f-8a9b-0c1d2e3f4a5b"


def _mp(context: dict) -> dict:
    return {
        "account_id": "usa-test-01", "account_name": "USA Test Client",
        "contact_name": "Deepak Panguluri", "contact_name_first": "Deepak",
        "machine": {"machine_id": "dg-01", "name": "DG-01", "type": "diesel generator", "site": "Grapevine"},
        "trigger": {"kind": "alert", "severity": "critical", "title": "Coolant temperature high",
                    "fired_at": "2026-12-08T07:05:00+00:00"},
        "context": context, "event_id": EVENT_UUID, "time_a": "", "time_b": "",
    }


# ------------------------------------------------------------------ 1


def test_packet_fields() -> None:
    print("-- 1: packet field names (guide and spec both read) --")
    from vani.prompts import (
        EMPTY_PACKET_LINE, _packet_context_lines, _snapshot_machine_lines, build_alert_system_prompt,
    )

    g = _packet_context_lines(GUIDE_CONTEXT)
    check("1: a guide-shaped packet no longer renders empty", g != EMPTY_PACKET_LINE, g)
    for label, needle in [
        ("summary", "108 °C against its 105 °C limit"),
        ("health_card", "Health score 62 of 100"),
        ("string prediction", "Overheating risk is high"),
        ("string key_signals", "Signal: Load 40%."),
        ("machine_status", "Machine status: Running at 40% load"),
        ("recommended_action", "Check the radiator"),
    ]:
        check(f"1: guide field {label} is rendered", needle in g, g)

    s = _packet_context_lines(SPEC_CONTEXT)
    check("1: the spec-shaped packet still renders the health card, prediction and confidence",
          "Health card: Health score 62" in s and "confidence, as the platform states it: high" in s, s)
    check("1: the spec-shaped signal object still renders value, unit and threshold",
          "Coolant temperature is reading 108 °C against a threshold of 105 °C" in s, s)

    both = dict(GUIDE_CONTEXT, **{"notes": GUIDE_CONTEXT["summary"],
                                  "health_card_summary": GUIDE_CONTEXT["health_card"]})
    b = _packet_context_lines(both)
    check("1: the same text under both names (platform MR !326) is spoken once",
          b.count("108 °C against its 105 °C limit") == 1 and b.count("Health score 62") == 1, b)
    check("1: a packet with nothing Vani reads still renders the empty marker",
          _packet_context_lines({"unknown_field": "x"}) == EMPTY_PACKET_LINE)

    prompt = build_alert_system_prompt(_mp(GUIDE_CONTEXT))
    check("1: the alert prompt carries the guide packet's facts",
          "Health score 62 of 100" in prompt and EMPTY_PACKET_LINE not in prompt)
    check("1: the alert prompt holds the alert as real and open",
          "THE ALERT IS REAL AND OPEN" in prompt and "Never say there are no open alerts" in prompt)

    snap = {"machines": [
        {"machine_id": "dg-01", "name": "DG-01", "status": "1 open alerts, the most serious: critical",
         "health_card": "Health score 62 of 100."},
        {"machine_id": "dg-02", "name": "DG-02", "state": "No open alerts",
         "health_card_summary": "Health score 90 of 100.", "prediction": "Low risk this week."},
    ]}
    lines = _snapshot_machine_lines(snap)
    check("1: snapshot: the guide's status is spoken (open alerts were hidden before)",
          "1 open alerts, the most serious: critical" in lines, lines)
    check("1: snapshot: state AND health card are both spoken",
          "No open alerts" in lines and "Health score 90 of 100." in lines, lines)
    check("1: snapshot: the guide's health_card and a string prediction are spoken",
          "Health score 62 of 100." in lines and "Prediction: Low risk this week." in lines, lines)


def test_snapshot_detail() -> None:
    print("-- 5: the platform's detailed snapshot (VANI_SNAPSHOT_DETAIL) --")
    from vani.prompts import _snapshot_machine_lines

    # Exactly the shape the platform's vani-snapshot.ts sends with detail on.
    snap = {"machines": [{
        "machine_id": "dg-01", "name": "DG-01", "status": "No open alerts", "state": "No open alerts",
        "health_score": 71, "health_card_summary": "Health score 71 of 100: a prediction showing rising risk.",
        "recent_alerts": [
            {"title": "Coolant temperature high", "severity": "critical", "state": "resolved",
             "fired_at": "2026-12-08T07:05:00.000Z", "resolution": "Radiator cleaned"},
            {"title": "Low oil pressure", "severity": "high", "state": "open", "fired_at": "2026-12-12T03:00:00.000Z"},
        ],
        "open_work_orders": [{"reference": "WO-12", "title": "Replace coolant hose", "status": "in-progress",
                              "due_at": "2026-12-20T00:00:00.000Z"}],
        "open_predictions": [{"scenario": "Overheating", "severity": "high", "risk_score": 78,
                              "confidence": "full", "scored_at": "2026-12-13T06:00:00.000Z"}],
    }]}
    lines = _snapshot_machine_lines(snap)
    check("5: a recent alert's state is spoken (the platform names it `state`)",
          "Recent alert: Low oil pressure — open" in lines, lines)
    check("5: a resolved alert says so, with what resolved it",
          "Recent alert: Coolant temperature high — resolved (resolved with: Radiator cleaned)" in lines, lines)
    check("5: open predictions are spoken with severity, score and confidence",
          "Open prediction: Overheating — high risk, 78 out of 100 (confidence, as the platform states it: full)"
          in lines, lines)
    check("5: open work orders are spoken with status and due date",
          "Open work order: Replace coolant hose — in-progress, due 2026-12-20" in lines, lines)
    quiet = _snapshot_machine_lines({"machines": [{"name": "Pump 7", "state": "No open alerts", "open_predictions": [
        {"scenario": "coolant drift", "severity": "none", "risk_score": 11, "confidence": "full"}]}]})
    check("5: a quiet prediction (demo account) is said as no elevated risk, never 'none risk'",
          "Open prediction: coolant drift — no elevated risk, 11 out of 100" in quiet and "none risk" not in quiet, quiet)
    check("5: a snapshot without detail renders exactly as before",
          _snapshot_machine_lines({"machines": [{"name": "DG-02", "state": "No open alerts"}]})
          == "- DG-02 — No open alerts")


def test_prompt_fits_engine() -> None:
    print("-- 6: a big account fits Deepgram's 25,000-character prompt --")
    from vani.prompts import PROMPT_CHAR_LIMIT, _snapshot_machine_lines, build_customer_inbound_system_prompt

    account = {"account_id": "usa-test-01", "account_name": "USA Test Client", "contact_name": "Deepak Panguluri",
               "machines": []}
    names = ["Excessive Fuel Consumption Rate", "Coolant Thermal Runaway Drift",
             "Engine Lubrication & Low Oil Pressure", "High Engine Stress & Duty Fatigue", "Hydraulic Circuit Heat Soak"]

    def fleet(n: int) -> dict:
        return {"generated_at": "2026-12-14T08:00:00Z", "machines": [{
            "machine_id": f"m{i}", "name": f"Concrete Pump BSA 2109 HD {3100000 + i}", "state": "No open alerts",
            "health_score": 80, "health_card_summary": "Health score 80 of 100: a prediction showing rising risk.",
            "open_work_orders": [{"title": "concrete-pump-coolant-drift: risk 100 when raised", "status": "created",
                                  "due_at": "2026-10-29T00:00:00Z"}],
            "open_predictions": [{"scenario": names[0], "severity": "none", "risk_score": 30, "confidence": "full"}],
            "prediction_scores": [{"scenario": n, "severity": "high" if (i, j) == (3, 1) else "none",
                                   "risk_score": 80 if (i, j) == (3, 1) else 10 + j, "confidence": "full"}
                                  for j, n in enumerate(names)],
        } for i in range(n)]}

    def prompt(snap: dict) -> str:
        return build_customer_inbound_system_prompt(account, snap, time_a="", time_b="", ask_platform=True)

    p = prompt(fleet(84))
    check("6: an 84-machine demo account stays under the engine's limit", len(p) <= PROMPT_CHAR_LIMIT, str(len(p)))
    check("6: every machine is still listed, every scenario named once in a legend",
          all(f"BSA 2109 HD {3100000 + i}" in p for i in range(84))
          and "S2 = Coolant Thermal Runaway Drift" in p and p.count("Coolant Thermal Runaway Drift") == 1, p[-600:])
    check("6: an elevated score is marked, a quiet one is just its number",
          "S2 80 HIGH" in p and "S1 10, S2 11, S3 12" in p, p[-600:])
    check("6: jobs are counted with the earliest due date", "1 open job, earliest due 2026-10-29" in p)

    big = prompt(fleet(400))
    check("6: an account too big even compact is cut under the limit, and says so",
          len(big) <= PROMPT_CHAR_LIMIT and "more machines not listed here; look any of them up with ask_platform" in big,
          str(len(big)))

    small = _snapshot_machine_lines(fleet(1))
    check("6: a small account keeps the full form, with every scenario's score on one line",
          "Prediction scores (risk out of 100): Excessive Fuel Consumption Rate 10, Coolant Thermal Runaway Drift 11" in small
          and "Open prediction:" in small, small)


def test_name_per_number() -> None:
    print("-- 7: a registered number can carry its own contact name --")
    import tempfile
    from pathlib import Path as _P
    from vani.machine_lane import CustomerRegistry
    from vani.prompts import render_customer_inbound_greeting

    with tempfile.TemporaryDirectory() as d:
        reg = CustomerRegistry(_P(d))
        reg.create({"account_id": "usa-test-01", "account_name": "USA Test Client", "contact_name": "Deepak Panguluri",
                    "registered_numbers": [{"number": "+12012031340"},
                                           {"number": "+91 98270 40023", "primary": True, "contact_name": "Tapas Mohanty"}]})
        tapas = reg.lookup_by_phone("+919827040023")
        deepak = reg.lookup_by_phone("+12012031340")
        check("7: a call from a number with its own name is greeted by that name",
              tapas is not None and render_customer_inbound_greeting(tapas).startswith("Hi Tapas,"),
              render_customer_inbound_greeting(tapas or {}))
        check("7: a number without one keeps the account's contact name",
              deepak is not None and render_customer_inbound_greeting(deepak).startswith("Hi Deepak,"))
        stored = reg.get("usa-test-01")
        check("7: the stored account is unchanged by a lookup", stored["contact_name"] == "Deepak Panguluri")
        check("7: a call placed to a number names whoever is on it",
              CustomerRegistry.seen_from(stored, "+919827040023")["contact_name"] == "Tapas Mohanty"
              and CustomerRegistry.seen_from(stored, "+12012031340")["contact_name"] == "Deepak Panguluri")
        check("7: the primary number is the one named primary", reg.primary_number(stored) == "+919827040023")


def test_alert_call_grounding() -> None:
    print("-- 8: an alert call: no invented action, the account's data, the score it holds --")
    from vani.prompts import ASK_PLATFORM_RULE, PROMPT_CHAR_LIMIT, build_alert_system_prompt

    ctx = {"alert_title": "Engine coolant above 105 °C",
           "notes": "Coolant above 105 °C on 6 of the last 10 readings, reaching 111 °C.",
           "health_card_summary": "Health score 58 of 100: 2 open alerts."}
    bare = build_alert_system_prompt(_mp(ctx), ask_platform=True)
    check("8: an alert with no recommended action says so and forbids inventing one",
          "this alert carries none. Do NOT suggest one of your own" in bare, bare[:200])
    with_action = build_alert_system_prompt(_mp(dict(ctx, recommended_action="Check the radiator")), ask_platform=True)
    check("8: an alert with one still gives it verbatim",
          'in substance verbatim: "Check the radiator"' in with_action and "carries none" not in with_action)
    check("8: what the call holds is answered from it, and a platform 'don't have it' never overrides it",
          "never through ask_platform" in ASK_PLATFORM_RULE and "the data above is right" in ASK_PLATFORM_RULE)
    check("8: with no account update, the prompt has no account block and no marker left in it",
          "THE REST OF THEIR ACCOUNT" not in bare and "\u0000" not in bare)

    names = ["Excessive Fuel Consumption Rate", "Coolant Thermal Runaway Drift"]
    snap = {"generated_at": "2026-12-14T09:44:17Z", "machines": [{
        "machine_id": f"m{i}", "name": f"Rock Body Tipper {3800000 + i}", "state": "No open alerts",
        "health_score": 70 + i % 20, "health_card_summary": "Health score 70 of 100.",
        "prediction_scores": [{"scenario": n, "severity": "none", "risk_score": 5 + j, "confidence": "full"}
                              for j, n in enumerate(names)]} for i in range(84)]}
    mp = dict(_mp(ctx), account_snapshot=snap)
    big = build_alert_system_prompt(mp, ask_platform=True)
    check("8: an alert call carries the whole account, inside the engine's limit",
          "THE REST OF THEIR ACCOUNT" in big and "Rock Body Tipper 3800083" in big and len(big) <= PROMPT_CHAR_LIMIT,
          str(len(big)))
    small = build_alert_system_prompt(dict(_mp(ctx), account_snapshot={"machines": snap["machines"][:2]}), ask_platform=True)
    check("8: a small account is in its full form, scores and all",
          "Prediction scores (risk out of 100): Excessive Fuel Consumption Rate 5" in small, small[-400:])


# ------------------------------------------------------------------ 2


def test_speech() -> None:
    print("-- 2: speech cleaning --")
    from vani.speech import clean_for_speech as c

    cases = [
        ("**Coolant temperature** is *high*.", "Coolant temperature is high."),
        ("## Summary\n- Coolant: 108 °C\n- Load: 40%", "Summary. Coolant: 108 °C. Load: 40%."),
        ("1. Check the radiator\n2) Stop at shift end", "Check the radiator. Stop at shift end."),
        ("Reads 98% ✅ 🔥 now", "Reads 98% now"),
        ("See [the dashboard](https://x.y) and `code`", "See the dashboard and code"),
        ("Machine #3 *** check", "Machine number 3 check"),
        ("ratio 3 * 2", "ratio 3 times 2"),
        ("Negative -5 °C, 12.5 bar, 1,200 rpm.", "Negative -5 °C, 12.5 bar, 1,200 rpm."),
        ("sensor coolant_temp_c", "sensor coolant temp c"),
        ("", ""),
    ]
    for raw, want in cases:
        got = c(raw)
        check(f"2: {raw[:34]!r} -> {want[:34]!r}", got == want, repr(got))
    for raw, _ in cases:
        once = c(raw)
        check(f"2: idempotent on {raw[:24]!r}", c(once) == once, repr(c(once)))
    nasty = "**A** __b__ _c_ *d* ~~e~~ # f\n> g\n• h ✓ ⚠️ 🚨 ``` | --- ==="
    out = c(nasty)
    check("2: no Markdown or symbol survives", not any(ch in out for ch in "*_~#>•`|=✓⚠🚨"), repr(out))

    from vani.prompts import (
        build_alert_system_prompt, build_customer_inbound_system_prompt, render_alert_voicemail,
    )
    check("2: the alert prompt carries the plain-speech rule",
          "PLAIN SPOKEN WORDS" in build_alert_system_prompt(_mp(SPEC_CONTEXT)))
    acct = {"account_id": "usa-test-01", "account_name": "USA Test", "contact_name": "Deepak P",
            "machines": [{"name": "DG-01"}]}
    check("2: the customer inbound prompt carries the plain-speech rule",
          "PLAIN SPOKEN WORDS" in build_customer_inbound_system_prompt(acct, None, time_a="a", time_b="b"))
    vm = render_alert_voicemail(_mp(dict(SPEC_CONTEXT, recommended_action="**Stop** the *engine*")), "+18175551234")
    check("2: the alert voicemail <Say> text is cleaned", "*" not in vm and "Stop the engine" in vm, vm)

    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.engines.deepgram import build_settings_dict
    pkt = ContextPacket(contact_name="Deepak", company="USA Test", track="MI", machine_packet=_mp(SPEC_CONTEXT))
    d = build_settings_dict(Settings(), pkt, "p", "Hi **Deepak**, about your *DG-01*")
    check("2: the Deepgram greeting is cleaned", d["agent"]["greeting"] == "Hi Deepak, about your DG-01",
          d["agent"]["greeting"])


# ------------------------------------------------------------------ 3


async def test_callback() -> None:
    print("-- 3: outcome callback secret --")
    from vani.machine_lane import post_outcome_callback

    with _FakeHTTP(lambda r: httpx.Response(200)) as fake:
        ok = await post_outcome_callback("https://p.test/api/v1/vani/outcome-callback", {"event_id": "e"}, "s3cret")
    check("3: a callback lands", ok)
    check("3: X-Vani-Secret is sent with the configured value",
          fake.requests and fake.requests[0].headers.get("x-vani-secret") == "s3cret")

    with _FakeHTTP(lambda r: httpx.Response(401)) as fake:
        ok = await post_outcome_callback("https://p.test/cb", {"event_id": "e"}, "wrong")
    check("3: a 401 is reported as not landed", ok is False)
    check("3: a 401 is not retried with the same secret", len(fake.requests) == 1, str(len(fake.requests)))

    with _FakeHTTP(lambda r: httpx.Response(503)) as fake:
        ok = await post_outcome_callback("https://p.test/cb", {"event_id": "e"}, "s3cret")
    check("3: a 503 keeps its one immediate retry", ok is False and len(fake.requests) == 2,
          str(len(fake.requests)))

    import os
    saved = os.environ.pop("VANI_CALLBACK_SECRET", None)
    try:
        with _FakeHTTP(lambda r: httpx.Response(200)) as fake:
            await post_outcome_callback("https://p.test/cb", {"event_id": "e"})
        check("3: with no secret configured, no empty header is sent",
              "x-vani-secret" not in fake.requests[0].headers)
        os.environ["VANI_CALLBACK_SECRET"] = "from-env"
        with _FakeHTTP(lambda r: httpx.Response(200)) as fake:
            await post_outcome_callback("https://p.test/cb", {"event_id": "e"})
        check("3: the app's two-argument call reads the secret from VANI_CALLBACK_SECRET",
              fake.requests[0].headers.get("x-vani-secret") == "from-env")
    finally:
        os.environ.pop("VANI_CALLBACK_SECRET", None)
        if saved is not None:
            os.environ["VANI_CALLBACK_SECRET"] = saved

    import importlib.util
    spec = importlib.util.spec_from_file_location("replay", ROOT / "scripts" / "replay_outcome_callbacks.py")
    replay = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(replay)
    rows = [
        {"ts": "t0", "state": "dialing", "event_id": "ev1", "call_id": "c1"},
        {"ts": "t1", "state": "settled", "event_id": "ev1", "call_id": "c1", "attempt": 1,
         "account_id": "usa-test-01", "machine_id": "dg-01", "outcome": "completed_spoke_with_customer",
         "summary": "Customer answered.", "duration_s": 62.0},
        {"ts": "t2", "state": "callback", "event_id": "ev1", "outcome": "completed_spoke_with_customer",
         "callback_ok": False, "callback_url": "https://p.test/cb"},
        {"ts": "t3", "state": "settled", "event_id": "ev2", "call_id": "c2", "attempt": 1,
         "outcome": "no_answer", "summary": "x", "duration_s": 0.0},
        {"ts": "t4", "state": "callback", "event_id": "ev2", "outcome": "no_answer",
         "call_id": "c2", "callback_ok": True, "callback_url": "https://p.test/cb"},
    ]
    todo = replay.refused_outcomes(rows, None)
    check("3: replay finds exactly the refused 8 Dec-style outcome (no call_id on its callback row)",
          len(todo) == 1 and todo[0][1]["event_id"] == "ev1", json.dumps(todo))
    check("3: the replayed payload is the §3.4 payload, called_at from the dial",
          todo and todo[0][1] == {
              "event_id": "ev1", "call_id": "c1", "account_id": "usa-test-01", "machine_id": "dg-01",
              "outcome": "completed_spoke_with_customer", "summary": "Customer answered.",
              "duration_s": 62.0, "attempt": 1, "called_at": "t0"} and todo[0][0] == "https://p.test/cb")
    rows.append({"ts": "t5", "state": "callback", "event_id": "ev1", "outcome": "completed_spoke_with_customer",
                 "call_id": "c1", "callback_ok": True, "callback_url": "https://p.test/cb", "replay": True})
    check("3: an outcome already replayed successfully is not sent again",
          replay.refused_outcomes(rows, None) == [])


# ------------------------------------------------------------------ 4


async def test_ask() -> None:
    print("-- 4: ask_platform --")
    from vani.config import Settings
    from vani.context import ContextPacket
    from vani.engines.deepgram import _functions_for
    from vani.platform_ask import ask_available, ask_platform, build_ask_body

    on = Settings(platform_api_base_url="https://api.test", vani_callback_secret="s3cret")
    off = Settings()
    alert_pkt = ContextPacket(contact_name="Deepak", company="USA Test", track="MI",
                              phone="+12012031340", machine_packet=_mp(SPEC_CONTEXT))
    alert_pkt.call_id = "call123"
    inbound_pkt = ContextPacket(contact_name="Deepak", company="USA Test", track="MI", direction="inbound",
                                phone="+12012031340", customer={"account_id": "usa-test-01"})
    sdr_pkt = ContextPacket(contact_name="Pat", company="Acme", phone="+12012031340")

    names = lambda pkt, st: [f["name"] for f in _functions_for(pkt, st)]  # noqa: E731
    check("4: Deepgram offers ask_platform on an alert call when configured",
          "ask_platform" in names(alert_pkt, on))
    check("4: ... and on a recognised customer's inbound call", "ask_platform" in names(inbound_pkt, on))
    check("4: never on an SDR call", "ask_platform" not in names(sdr_pkt, on))
    check("4: never when the platform URL/secret are not configured", "ask_platform" not in names(alert_pkt, off))
    check("4: the existing four tools are unchanged",
          names(sdr_pkt, on) == ["book_meeting", "escalate_to_deepak", "request_typed_email", "check_typed_capture"])
    from deepgram.agent.v1.types.agent_v1settings import AgentV1Settings
    from vani.engines.deepgram import build_settings_dict
    try:
        AgentV1Settings.model_validate(build_settings_dict(on, alert_pkt, "p", "g"))
        valid = True
    except Exception as exc:  # noqa: BLE001
        valid = str(exc)
    check("4: the Deepgram SDK accepts the settings payload carrying ask_platform", valid is True, str(valid))
    from google.genai import types as gtypes
    from vani.platform_ask import ASK_PLATFORM_TOOL
    try:
        gtypes.FunctionDeclaration(
            name=ASK_PLATFORM_TOOL["name"], description=ASK_PLATFORM_TOOL["description"],
            parameters=gtypes.Schema(type="OBJECT", properties={
                "question": gtypes.Schema(type="STRING", description="q")}, required=["question"]))
        gvalid = True
    except Exception as exc:  # noqa: BLE001
        gvalid = str(exc)
    check("4: the Gemini SDK accepts the ask_platform declaration", gvalid is True, str(gvalid))
    check("4: Settings reports the ask as ready only with both values",
          on.platform_ask_ready and not off.platform_ask_ready
          and not Settings(platform_api_base_url="https://x").platform_ask_ready)

    from vani.prompts import build_alert_system_prompt
    check("4: the alert prompt guides the tool only when it is offered",
          "ask_platform TOOL" in build_alert_system_prompt(_mp(SPEC_CONTEXT), ask_platform=True)
          and "ask_platform" not in build_alert_system_prompt(_mp(SPEC_CONTEXT), ask_platform=False))

    body = build_ask_body(alert_pkt, "  what is the   coolant now? ", turn_id="t1")
    check("4: body matches the /ask contract", body == {
        "account_id": "usa-test-01", "conversation_id": "call123", "caller_phone": "+12012031340",
        "question": "what is the coolant now?", "machine_id": "dg-01", "event_id": EVENT_UUID, "turn_id": "t1",
    }, json.dumps(body))
    non_uuid = ContextPacket(contact_name="D", company="U", track="MI", phone="+12012031340",
                             machine_packet=dict(_mp(SPEC_CONTEXT), event_id="not-a-uuid"))
    check("4: a non-platform event id is left out (the platform 400s the whole question on it)",
          build_ask_body(non_uuid, "q", turn_id="t")["event_id"] is None)
    check("4: the question is capped at the platform's 500 characters",
          len(build_ask_body(alert_pkt, "x" * 900, turn_id="t")["question"]) == 500)
    ib = build_ask_body(inbound_pkt, "how are my machines?", turn_id="t")
    check("4: inbound: account from the registry record, no machine or event",
          ib["account_id"] == "usa-test-01" and ib["machine_id"] is None and ib["event_id"] is None)

    def answered(r: httpx.Request):
        return httpx.Response(200, json={
            "conversation_id": "call123", "status": "answered",
            "answer": "**Coolant** is at 98 °C now.", "machine": {"machine_id": "dg-01", "name": "DG-01"}})

    with _FakeHTTP(answered) as fake:
        res = await ask_platform(on, body)
    req = fake.requests[0] if fake.requests else None
    check("4: POSTs to {base}/api/v1/vani/ask with X-Vani-Secret",
          req is not None and str(req.url) == "https://api.test/api/v1/vani/ask"
          and req.headers.get("x-vani-secret") == "s3cret")
    check("4: the request body is the contract body", req is not None and json.loads(req.content) == body)
    check("4: an answer comes back cleaned for speech",
          res.get("answered") is True and res.get("answer") == "Coolant is at 98 °C now.", json.dumps(res))
    check("4: the machine the answer was about is returned for follow-ups",
          res.get("machine") == {"machine_id": "dg-01", "name": "DG-01"})

    refusal = "That machine isn't one you have access to, so I can't tell you about it."
    with _FakeHTTP(lambda r: httpx.Response(200, json={
            "conversation_id": "c", "status": "refused", "reason": "not_your_machine", "answer": refusal})):
        res = await ask_platform(on, body)
    check("4: a refusal is passed on as the words to say", res.get("answered") is False
          and res.get("answer") == refusal, json.dumps(res))

    for code in (503, 401, 400, 500):
        with _FakeHTTP(lambda r, c=code: httpx.Response(c, json={"message": "x"})):
            res = await ask_platform(on, body)
        check(f"4: HTTP {code} falls back without an answer to invent",
              res.get("answered") is False and "answer" not in res and "Do not guess" in res.get("note", ""))

    async def slow(r):
        await asyncio.sleep(5)
        return httpx.Response(200, json={"status": "answered", "answer": "late"})

    with _FakeHTTP(slow):
        t0 = time.monotonic()
        res = await ask_platform(on, body, timeout_s=0.3)
        took = time.monotonic() - t0
    check("4: a slow platform is cut off at the timeout, never stalling the call",
          res.get("answered") is False and took < 1.5, f"{took:.2f}s")

    with _FakeHTTP(lambda r: httpx.Response(200)) as fake:
        res = await ask_platform(on, dict(body, caller_phone="2012031340"))
    check("4: a non-E.164 caller phone is not sent (the platform would 400 it)",
          not fake.requests and res.get("answered") is False)

    # Through the session's real tool dispatch.
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani.session import CallSession
    from vani.booking import LoggingBookingService

    class _WS:
        async def send_text(self, t):
            pass

    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)
        st = Settings(data_dir=d, platform_api_base_url="https://api.test", vani_callback_secret="s3cret")
        sess = CallSession(settings=st, router=EngineRouter(CreditsState(d), UsageLogger(d)),
                           booking=LoggingBookingService(d), packet=inbound_pkt)
        cb = sess._callbacks(_WS())
        with _FakeHTTP(answered) as fake:
            r1 = await cb.tool_call("ask_platform", {"question": "how is DG-01?"}, "fc1")
            r2 = await cb.tool_call("ask_platform", {"question": "and its fuel?"}, "fc2")
        b1, b2 = (json.loads(x.content) for x in fake.requests[:2])
        check("4: session: ask_platform dispatches (no more 'unknown tool')",
              r1.get("answered") is True and "error" not in r1, json.dumps(r1))
        check("4: session: a follow-up stays on the machine the last answer was about",
              b1["machine_id"] is None and b2["machine_id"] == "dg-01", f"{b1['machine_id']} {b2['machine_id']}")
        check("4: session: each question gets its own turn_id", b1["turn_id"] != b2["turn_id"])

        sdr = CallSession(settings=st, router=EngineRouter(CreditsState(d), UsageLogger(d)),
                          booking=LoggingBookingService(d), packet=sdr_pkt)
        with _FakeHTTP(answered) as fake:
            r = await sdr._callbacks(_WS()).tool_call("ask_platform", {"question": "x"}, "fc3")
        check("4: session: an SDR call cannot reach the platform even if the model tries",
              not fake.requests and r.get("answered") is False)


async def main() -> int:
    test_packet_fields()
    test_snapshot_detail()
    test_prompt_fits_engine()
    test_name_per_number()
    test_alert_call_grounding()
    test_speech()
    await test_callback()
    await test_ask()
    print()
    if FAILURES:
        print(f"== {len(FAILURES)} CHECK(S) FAILED ==")
        for f in FAILURES:
            print("   -", f)
        return 1
    print("== ALL CHECKS PASSED ==")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
