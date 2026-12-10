#!/usr/bin/env python3
"""Automated checks for the Oct 29 outbound-script configuration.

Offline only: temp data dirs, mock engine, no live calls.

  1  Opener = Deepak's approved blueprint wording (locked phrases).
  2  Beat 3 (correction): NO generic kiln-bearing default — the
     picture comes from the contact's dossier (packet.picture) or is
     framed from their own bottleneck words; the kiln story appears
     ONLY when the packet's picture material carries it.
  3  Per-track discovery + ask (MI "you name the price"; BP/trucking
     fixed-price), hook beat, escalation offer, prospect timezone.
  4  Arming gate: POST /calls refuses a standard outbound packet
     with empty research notes; script-override packets are exempt;
     prospect_tz defaults from the contact record.
  5  Voicemail determinism: AMD-machine session connects muted
     (empty greeting, mute prompt); the drop itself is a Twilio
     redirect (Nov 3) — Twilio's own <Say> speaks the armed text
     off-stream, the engine is never asked to deliver, no engine
     audio crosses the stream in voicemail mode, and the outcome
     claims a drop only on the carrier duration evidence (redirect
     accepted + the completed call outlasted the speak estimate);
     mailbox-full and unconfirmed outcomes are honest; tools are
     refused and untagged audio is dropped in voicemail mode.
  6  Experience strategy: audience-lane derivation (title decides,
     operations default, packet value wins); per-lane machine walks
     (engineering = diagnostics/test cases/quality/ThingsCare, NO
     operations pitch language; operations = OEE/availability/fuel);
     the FORK verbatim in the outbound flow, seated between the
     discovery probe and the offer; BP walk carries the approved
     integration language; platform maturity framing — the WIP
     standing line present, prediction presented as a capability,
     finished-guarantee phrasings absent, no internal defect talk.
  7  Mock-test fixes (Oct 30): walk capped at TWO use cases;
     pause tolerance (endpointing backstop + the prompt patience
     rule; eot 2000 -> 4000 Oct 30, retuned Nov 2 to a 3000 ms
     backstop + eager end-of-turn); no marketing framing wording
     in any built prompt;
     fork-early order (walk -> problem question -> demonstration
     answer -> fork -> offer) with the four-part demonstration
     structure encoded; the current-systems question per track.
  8  Namas layer (Oct 30): the Sahasranamam persuasion layer from
     Deepak's founder-call frame rides in the outbound prompt —
     all nine namas named, beat headers labelled with their namas
     as on his call sheets, the "inner compass, never spoken" line,
     and the Upakara gift line in the live close.

Run:  python scripts/test_outbound.py   (exit 0 = all checks passed)
"""
from __future__ import annotations

import asyncio
import json
import os
import re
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


def _packet(**kw):
    from vani.context import ContextPacket

    base = dict(
        contact_name="Jamie Rivera",
        company="Acme Paving",
        title="VP Operations",
        track="BP",
        email_hook="driver paperwork delays",
        research_note="dispatchers re-key every driver ticket by hand",
        hook_detail="dispatchers re-keying every ticket",
        email="jamie@acmepaving.example",
        phone="+15555550123",
        time_a="tomorrow at 10:00 AM",
        time_b="tomorrow at 2:30 PM",
        retry_day="Friday",
    )
    base.update(kw)
    return ContextPacket(**base)


# ------------------------------------------------------------ 1 + 2 + 3 copy


def test_copy() -> None:
    print("-- 1: approved opener (blueprint Section 5, locked) --")
    from vani import prompts

    check(
        "opener carries Deepak's locked wording",
        "Hi {name}, I'm Vani — the AI voice of machines and things at Things Alive "
        "Solutions. I'm calling to connect you with our CTO, Deepak Panguluri, "
        "because {hook_clause}." in prompts.OPENER
        and "This call may be recorded — is that alright? I only need about a minute." in prompts.OPENER,
        prompts.OPENER,
    )
    # Nov 2 (Marty Price defect): the because-slot is a SPOKEN hook
    # clause — the internal research note must never be the opener
    # again, and no composed greeting may end mid-word.
    marty_note = (
        "First live conversation of the campaign (Tue Oct 27, while traveling). "
        "Kept his own callback appointment hour on Wed — went to voicemail. "
        "RECONCILED Oct 30 PM: no Friday founder dial to this contact is in the "
        "call logs, so Friday's attempt never happened and no Friday voicemail "
        "promise was ever spoken. Monday is the SAME attempt, a make-up — "
        "opener owns the Friday miss. If Deepak did dial Friday u"
    )
    marty = _packet(
        contact_name="Marty Price", company="Veeco",
        title="Director of Manufacturing Engineering", track="MI",
        email_hook="callback owed", research_note=marty_note,
    )
    m_open = prompts.render_opener(marty)
    check(
        "opener: Marty's greeting contains NO internal research sentences",
        "First live conversation of the campaign" not in m_open
        and "RECONCILED" not in m_open
        and "Friday u" not in m_open
        and marty_note not in m_open,
        m_open,
    )
    check(
        "opener: Marty's clause derives from the email hook",
        "because Deepak wanted me to follow up on his note about callback owed." in m_open,
        m_open,
    )
    check(
        "hook clause: an armed hook_clause wins verbatim",
        prompts.spoken_hook_clause(
            _packet(hook_clause="you told Deepak the line stops twice a month",
                    email_hook="ignored hook")
        ) == "you told Deepak the line stops twice a month",
    )
    check(
        "hook clause: neutral fallback when no hook exists",
        prompts.spoken_hook_clause(_packet(email_hook="", hook_clause=""))
        == prompts.NEUTRAL_HOOK_CLAUSE,
    )
    long_clause = "the " + "verylongword " * 40 + "ends here today"
    shortened = prompts.spoken_hook_clause(_packet(hook_clause=long_clause))
    check(
        "hook clause: over-cap clause shortens at a word boundary, never mid-word",
        len(shortened) <= prompts.HOOK_CLAUSE_CAP
        and long_clause.startswith(shortened)
        and long_clause[len(shortened)] == " ",
        shortened,
    )
    check(
        "research note rides as labelled background in the system prompt, not the opener",
        "Research background (INTERNAL" in prompts.build_system_prompt(marty)
        and "never read it aloud" in prompts.build_system_prompt(marty)
        and "RECONCILED" not in m_open,
    )
    check(
        "robot shield is the blueprint wording",
        "Yes — an AI voice, exactly as I introduced myself." in prompts.ROBOT_SHIELD
        and "I only find the 20 minutes." in prompts.ROBOT_SHIELD,
    )

    print("-- 2: beat 3 — dossier picture, no generic kiln default --")
    food = _packet(
        contact_name="Pat Cole", company="FreshLine Foods", title="Plant Manager",
        track="MI", email_hook="filler downtime on the ready-meal lines",
        research_note="runs four ready-meal lines; filler jams and changeover scrap are the standing bottleneck",
        hook_detail="filler jams on the ready-meal lines",
    )
    p_food = prompts.build_system_prompt(food) + prompts.render_opener(food)
    low = p_food.lower()
    check(
        "(b) non-matching MI world (food lines): NO kiln/cement/bearing anywhere",
        all(w not in low for w in ("kiln", "cement", "bearing")),
    )
    pic_food = prompts.render_picture(food)
    check(
        "(d) notes-only picture reflects their equipment/bottleneck words",
        "filler jams" in pic_food and "ready-meal" in pic_food, pic_food,
    )
    check(
        "(d) notes-only picture makes NO proof/outcome claim",
        "showed up" not in pic_food and "weeks before" not in pic_food
        and "would have stopped" not in pic_food,
        pic_food,
    )
    notes_only = _packet(
        contact_name="Pat Cole", company="FreshLine Foods", track="MI",
        hook_detail="", email_hook="",
        research_note="bottleneck: the spiral freezer backs up the whole hall",
    )
    check(
        "(d) research note alone still lands their words in the picture",
        "spiral freezer" in prompts.render_picture(notes_only),
        prompts.render_picture(notes_only),
    )

    cement = _packet(
        contact_name="Raj Menon", company="Deccan Cement", title="Head of Operations",
        track="MI", email_hook="kiln downtime",
        research_note="operates a 2M-ton cement plant; kiln bearing wear is the known watch item",
        hook_detail="kiln bearing wear on Line 1",
        picture=prompts.KILN_PICTURE.format(company="Deccan Cement"),
    )
    p_cement = prompts.build_system_prompt(cement)
    check(
        "(c) cement rotating-equipment packet whose picture carries the kiln story HAS it",
        "bearing failure showed up six weeks before it would have stopped the line" in p_cement,
    )
    check(
        "KILN_PICTURE is the blueprint MI picture, verbatim",
        prompts.KILN_PICTURE.startswith("Our machine models watch critical equipment")
        and "Deepak's question for operations like {company} is simply where unplanned downtime hurts most." in prompts.KILN_PICTURE,
    )

    print("-- 3: per-track probe + ask, hook, escalation, timezone --")
    mi = prompts.build_system_prompt(_packet(track="MI", prospect_tz="Eastern Time"))
    check("MI: discovery is the blueprint downtime probe",
          prompts.DISCOVERY in mi)
    check("MI: ask is prospect-priced ('you name the price', 30-day)",
          "you name the price" in mi and "thirty days, one line" in mi)
    check("MI: offered times spoken with the prospect's timezone named",
          "(Eastern Time — your local time)" in mi and "prospect's own timezone, Eastern Time" in mi)

    bp = prompts.build_system_prompt(_packet(track="BP"))
    check("BP: probe is the paperwork-flow question",
          "chasing that paperwork by hand" in bp)
    check("BP: ask is fixed-price and NOT prospect-priced",
          "fixed price" in bp and "you name the price" not in bp)
    check("BP: picture is the approved paperwork-layer frame with their hook detail",
          "We automate the paperwork layer" in bp and "dispatchers re-keying every ticket" in bp)

    tk_pkt = _packet(
        contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
        email_hook="driver updates and expenses",
        research_note="dispatch chases driver updates by phone all day",
        hook_detail="driver updates chased by phone",
    )
    tk = prompts.build_system_prompt(tk_pkt)
    check("Trucking: picture is the driver-updates + expenses wedge",
          "driver updates" in prompts.render_picture(tk_pkt) and "expense documents" in prompts.render_picture(tk_pkt))
    check("Trucking: probe is the playbook's WhatsApp/phone-tag question",
          "How do driver updates reach dispatch today — still WhatsApp and phone tag?" in tk)
    check("Trucking: ask is fixed-price, NOT prospect-priced",
          "fixed price" in tk and "you name the price" not in tk)

    any_track = prompts.build_system_prompt(_packet(track="MI"))
    check("hook beat ties the call to THIS prospect's email hook",
          "I sent you a note about driver paperwork delays — that's the reason for my call." in any_track)
    check("escalation: outbound prompt carries the live-forward offer + bridge line",
          "ESCALATION — CONNECT DEEPAK LIVE" in any_track
          and prompts.ESCALATION_BRIDGE_LINE in any_track
          and "escalate_to_deepak" in any_track
          and "do NOT bluff" in any_track)
    check("claims: picture is the only proof material; no cement default in claims",
          "The only proof material you may use is the picture in beat 3" in any_track
          and "cement-plant bearing catch" not in any_track)
    check("lanes: scale-lanes-only note rides in the prompt context",
          "Vani scale lanes only" in any_track and "Hand-worked Tier-1 accounts are never dialed by Vani" in any_track)


# ------------------------------------------------------------------ 4 gate


def test_picture_hierarchy() -> None:
    print("-- 2b: picture source hierarchy (Deepak's ruling, Nov 2: notes -> compose; no notes -> standard pitch) --")
    from vani import prompts

    # (a1) A Marty-style internal log note WITH world facts embedded:
    # the picture is composed FROM the note's facts — and not one
    # log-style sentence is read into it, and no claim appears that
    # the notes do not support.
    log_note = (
        "Spoke live Tue Oct 27 while traveling — first live conversation of the campaign. "
        "His Austin hall runs two coating lines, and the vacuum pumps on Line 2 keep tripping mid-shift. "
        "RECONCILED Oct 30 PM: no Friday founder dial happened, so no voicemail promise was ever spoken. "
        "Attempt 2 went to voicemail Wed. If Deepak did dial Friday u"
    )
    voss = _packet(
        contact_name="Marty Voss", company="Voss Finishing Systems", title="Director of Manufacturing Engineering",
        track="MI", email_hook="callback owed", hook_detail="", research_note=log_note,
    )
    pic = prompts.render_picture(voss)
    check("(a) log-style note: picture is composed from the note's facts (equipment + bottleneck)",
          "vacuum pumps" in pic and "coating lines" in pic, pic)
    check("(a) log-style note: NO internal-log sentence or marker is read into the picture",
          all(s not in pic for s in (
              "RECONCILED", "went to voicemail", "Oct 27", "Oct 30", "Spoke live",
              "first live conversation", "If Deepak did dial", "Friday u", "callback owed")),
          pic)
    check("(a) log-style note: NO claim beyond what the notes support",
          all(s not in pic for s in ("showed up", "six weeks", "cement", "kiln", "bearing", "%", "saved")),
          pic)
    check("(a) the note composer itself keeps facts and drops the log",
          "vacuum pumps" in prompts.picture_detail_from_notes(log_note)
          and "RECONCILED" not in prompts.picture_detail_from_notes(log_note),
          prompts.picture_detail_from_notes(log_note))

    # (a2) Marty Price's REAL stored note — a pure call log carrying
    # no world facts: nothing speakable survives composition, so the
    # beat falls to the standard pitch; the email hook is the hook
    # beat's material, never a picture detail.
    marty_real_note = (
        "First live conversation of the campaign (Tue Oct 27, while traveling). "
        "Kept his own callback appointment hour on Wed — went to voicemail. "
        "RECONCILED Oct 30 PM: no Friday founder dial to this contact is in the call logs, "
        "so Friday's attempt never happened and no Friday voicemail promise was ever spoken. "
        "Monday is the SAME attempt, a make-up — opener owns the Friday miss. "
        "If Deepak did dial Friday u"
    )
    marty = _packet(
        contact_name="Marty Price", company="Veeco", title="Director of Manufacturing Engineering",
        track="MI", email_hook="callback owed", hook_detail="", research_note=marty_real_note,
    )
    check("(a) a pure call-log note yields NO spoken detail (composer returns empty)",
          prompts.picture_detail_from_notes(marty_real_note) == "",
          repr(prompts.picture_detail_from_notes(marty_real_note)))
    check("(a) pure-log note -> picture is the standard MI frame; no log fragments, no email hook",
          prompts.render_picture(marty)
          == "Our machine models watch critical equipment and flag failures "
             "weeks ahead. At operations like Veeco, that's usually where the unplanned downtime hides."
          and "callback owed" not in prompts.render_picture(marty),
          prompts.render_picture(marty))

    # (b) No research notes at all -> the STANDARD PITCH picture for
    # the track: the claim-free bottleneck frame, no invented
    # specifics (no customer names, no metrics, no machine the
    # contact doesn't have), and never a broken "with , ..." gap.
    std_cases = [
        ("MI", "Northbeam Plastics",
         "Our machine models watch critical equipment and flag failures "
         "weeks ahead. At operations like Northbeam Plastics, that's usually where the "
         "unplanned downtime hides."),
        ("BP", "Harbor Lane Foods",
         "We automate the paperwork layer — orders, invoices, shipment "
         "documents — so it moves itself instead of being chased. At operations like "
         "Harbor Lane Foods, that's usually where the hours hide."),
        ("TRUCKING", "Ortiz Trucking",
         "We take the paperwork chase off dispatch — driver updates, trip "
         "and expense documents, the invoices behind them — so it moves itself instead of "
         "being chased by phone. At operations like Ortiz Trucking, that's usually where "
         "the hours hide."),
    ]
    for track, company, expected in std_cases:
        pkt = _packet(contact_name="Sam Ortiz", company=company, track=track,
                      email_hook="some email hook", hook_detail="", research_note="")
        got = prompts.render_picture(pkt)
        check(f"(b) no notes ({track}) -> the track's standard pitch picture, verbatim frame",
              got == expected, got)
        check(f"(b) no notes ({track}) -> no invented specifics, no broken detail gap",
              not any(ch.isdigit() for ch in got) and "%" not in got and "with ," not in got
              and "some email hook" not in got,
              got)

    # Tier 1 lock: an armed packet.picture still wins verbatim, even
    # when research notes are present.
    armed = _packet(
        contact_name="Raj Menon", company="Deccan Cement", track="MI",
        research_note=log_note, hook_detail="",
        picture=prompts.KILN_PICTURE.format(company="Deccan Cement"),
    )
    check("(t1) an armed packet.picture is spoken verbatim, ahead of notes and standard pitch",
          prompts.render_picture(armed) == prompts.KILN_PICTURE.format(company="Deccan Cement"),
          prompts.render_picture(armed)[:120])


def test_no_short_version_spoken() -> None:
    print("-- 2c: 'short version' scaffold label is never spoken (Deepak's ruling, Nov 2) --")
    from vani import prompts

    # The lead-in belongs to the picture's construction — internal
    # scaffolding — never to her mouth: no rendered spoken field, on
    # any track or picture tier, may carry it. The picture begins as
    # the picture itself.
    needle = "short version"
    for track in ("MI", "BP", "TRUCKING"):
        # Standard-picture path: no notes, no hook detail, no armed
        # picture -> the track's *_STANDARD template.
        std = _packet(track=track, company="Northbeam Plastics",
                      hook_detail="", research_note="")
        # Tier-2 path: hook detail composed into the track frame.
        tier2 = _packet(track=track, company="Northbeam Plastics")
        for label, pkt in (("standard", std), ("tier-2", tier2)):
            spoken = {
                "opener": prompts.render_opener(pkt),
                "picture": prompts.render_picture(pkt),
                "discovery": prompts.render_discovery(pkt),
                "offer": prompts.render_offer(pkt),
                "voicemail": prompts.render_voicemail(pkt),
                "system prompt": prompts.build_system_prompt(pkt),
                "voicemail prompt": prompts.build_voicemail_prompt(pkt),
            }
            for field, text in spoken.items():
                check(f"no-scaffold ({track}/{label}): {field} carries no 'short version'",
                      needle not in text.lower(), text[:120])
    # The kiln proof picture (arming-side + the inbound proof line) too.
    kiln = prompts.KILN_PICTURE.format(company="Deccan Cement")
    check("no-scaffold: KILN_PICTURE carries no 'short version'",
          needle not in kiln.lower(), kiln[:120])


def test_gate() -> None:
    print("-- 4: arming gates (research + completeness) + timezone default (POST /calls) --")
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        data_dir.mkdir(parents=True)
        # Seed a contacts index whose record carries a timezone.
        (data_dir / "contacts.json").write_text(
            json.dumps({
                "records": {
                    "+15555550123": {
                        "phone": "+15555550123", "name": "Jamie Rivera",
                        "company": "Acme Paving", "title": "VP Operations",
                        "email": "jamie@acmepaving.example", "track": "BP",
                        "email_hook": "driver paperwork delays",
                        "research_note": "dispatchers re-key every driver ticket by hand",
                        "language": "", "timezone": "Eastern Time",
                        "sources": ["test"], "history": [],
                    }
                },
                "stats": {}, "total_contacts": 1,
            }),
            encoding="utf-8",
        )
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

        client = TestClient(appmod.app)
        base = {
            "contact_name": "Jamie Rivera", "company": "Acme Paving",
            "track": "BP", "phone": "+15555550123",
            "email_hook": "driver paperwork delays",
            "time_a": "tomorrow at 10:00 AM", "time_b": "tomorrow at 2:30 PM",
            "retry_day": "Friday",
        }
        r = client.post("/calls", json=base)
        check("(a) empty research notes -> arming REFUSED (422)",
              r.status_code == 422, f"{r.status_code} {r.text[:160]}")
        check("(a) refusal names the gate, and no call was registered",
              "no research" in r.json().get("error", "")
              and "call customers blind" in r.json().get("error", "")
              and "call_id" not in r.json(),
              r.text[:200])
        r2 = client.post("/calls", json={**base, "research_note": "dispatchers re-key every driver ticket by hand"})
        check("with research notes -> armed (dry-run registered)",
              r2.status_code == 200 and r2.json().get("status") == "dry-run-registered",
              f"{r2.status_code} {r2.text[:160]}")
        pkt = appmod.pending[r2.json()["call_id"]].packet
        check("prospect_tz defaults from the contact record",
              pkt.prospect_tz == "Eastern Time", pkt.prospect_tz)
        r3 = client.post("/calls", json={
            "contact_name": "Jamie Rivera", "company": "Acme Paving",
            "track": "BP", "phone": "+15555550123",
            "script": {"greeting": "g", "system_prompt": "s", "voicemail": "v"},
        })
        check("(a) bare script override with NO research -> arming REFUSED (422): "
              "an override is not research by itself (no-blind-calls doctrine, Nov 2)",
              r3.status_code == 422
              and "call customers blind" in r3.json().get("error", "")
              and "call_id" not in r3.json(),
              f"{r3.status_code} {r3.text[:200]}")

        # --- arm completeness gate: offered times + retry day are
        # mandatory on standard packets, and the attempt number is
        # derived from call history, never trusted from the packet.
        snap_path = data_dir / "armed_scripts.jsonl"

        def snap_count() -> int:
            return len(snap_path.read_text(encoding="utf-8").splitlines()) if snap_path.exists() else 0

        pending_before, snaps_before = len(appmod.pending), snap_count()
        r4 = client.post("/calls", json={
            **base,
            "research_note": "dispatchers re-key every driver ticket by hand",
            "time_a": "", "time_b": "", "retry_day": "",
        })
        check("(b) empty offered times -> arming REFUSED (422) naming the missing fields",
              r4.status_code == 422 and "time_a" in r4.text
              and "time_b" in r4.text and "retry_day" in r4.text,
              f"{r4.status_code} {r4.text[:200]}")
        check("(b) refusal registers nothing: no pending call, no snapshot, no history row",
              len(appmod.pending) == pending_before and snap_count() == snaps_before
              and not (data_dir / "call_history.jsonl").exists(),
              f"pending {len(appmod.pending)}/{pending_before}, snaps {snap_count()}/{snaps_before}")

        hist_path = data_dir / "call_history.jsonl"
        hist_path.write_text(json.dumps({
            "ts": "2026-10-29T15:00:00+00:00", "call_id": "hist-att-1",
            "direction": "outbound", "phone": "+15555550123",
            "contact_name": "Jamie Rivera", "attempt_number": 1,
            "outcome": "Voicemail dropped",
        }) + "\n", encoding="utf-8")
        r5 = client.post("/calls", json={
            **base,
            "research_note": "dispatchers re-key every driver ticket by hand",
            "attempt_number": 1,  # stale/wrong on purpose — server must override
        })
        check("(c) with times -> armed; attempt DERIVED from history (packet said 1, server sets 2)",
              r5.status_code == 200
              and appmod.pending[r5.json()["call_id"]].packet.attempt_number == 2,
              f"{r5.status_code} {r5.text[:160]}")

        hist_path.write_text(json.dumps({
            "ts": "2026-10-30T15:00:00+00:00", "call_id": "hist-att-3",
            "direction": "outbound", "phone": "+15555550123",
            "contact_name": "Jamie Rivera", "attempt_number": 3,
            "outcome": "Voicemail dropped",
        }) + "\n", encoding="utf-8")
        pending_before, snaps_before = len(appmod.pending), snap_count()
        r6 = client.post("/calls", json={
            **base,
            "research_note": "dispatchers re-key every driver ticket by hand",
        })
        check("(d) attempts exhausted (3 of 3 used) -> arming REFUSED (422)",
              r6.status_code == 422 and "attempts exhausted" in r6.text,
              f"{r6.status_code} {r6.text[:200]}")
        check("(d) exhaustion refusal registers nothing",
              len(appmod.pending) == pending_before and snap_count() == snaps_before,
              f"pending {len(appmod.pending)}/{pending_before}, snaps {snap_count()}/{snaps_before}")

        # --- the researched-override route (the Chandra pattern): an
        # override whose text itself embeds researched, contact-
        # specific context IS research, and arms with no research_note.
        researched_override = {
            "greeting": (
                "Hi Jamie, I'm Vani — an AI assistant working with Deepak Panguluri. "
                "Deepak asked me to reach out about Acme Paving's driver paperwork — "
                "the tickets your dispatchers re-key by hand after every shift."
            ),
            "system_prompt": (
                "You are Vani, an AI assistant working with Deepak Panguluri. You are "
                "NOT Deepak Panguluri. You are making one short, warm, consultative call "
                "to Jamie Rivera, VP Operations at Acme Paving.\n\n"
                "WHY YOU ARE CALLING: Acme Paving's dispatchers re-key every driver "
                "ticket by hand after each shift, and Jamie Rivera owns that process. "
                "Deepak wants to explore where automation could take the manual load "
                "off Acme Paving's dispatch desk — the ticket flow from the yard to "
                "the invoice — without changing how Jamie's crews work in the field.\n\n"
                "CALL FLOW: deliver the greeting, get recording consent, then ask how "
                "the driver tickets move from the yard to dispatch today, how much of "
                "the team's week goes to re-keying them, and whether automating that "
                "ticket flow is already on Acme Paving's roadmap. If Jamie asks to "
                "speak to Deepak or to a human, connect him directly. If he is open "
                "to talking later, offer a 20-minute call with Deepak. Never invent "
                "metrics, savings figures, or customer names. Keep the call warm, "
                "short, and honest, and end politely on any refusal."
            ),
            "voicemail": (
                "Hi Jamie, this is Vani — an AI assistant working with Deepak "
                "Panguluri, about Acme Paving's driver-ticket paperwork. Sorry I "
                "missed you — Deepak will follow up directly. Thank you."
            ),
        }
        r7 = client.post("/calls", json={
            "contact_name": "Jamie Rivera", "company": "Acme Paving",
            "track": "BP", "phone": "+15555550123",
            "script": researched_override,
        })
        check("(a) override embedding researched, contact-specific context (NO research_note) -> armed",
              r7.status_code == 200 and r7.json().get("status") == "dry-run-registered",
              f"{r7.status_code} {r7.text[:160]}")

        # --- voicemail-text integrity gate (Nov 2, Heather
        # Trombley): her override packet armed cleanly with a
        # voicemail text whose retry-day slot had rendered blank —
        # "I'll try you again , or reach Deepak at 201-203-1340" —
        # because the completeness gate exempts overrides and
        # nothing ever read the text. The gate reads it now, for
        # overrides and standard renders alike.
        holed_override = dict(researched_override)
        holed_override["voicemail"] = (
            "Heather, this is Vani — the AI voice of Things Alive — "
            "following up on Deepak's email yesterday about totalop "
            "billing. I'll try you again , or reach Deepak at "
            "201-203-1340. Thank you."
        )
        pending_before = len(appmod.pending)
        r8 = client.post("/calls", json={
            "contact_name": "Jamie Rivera", "company": "Acme Paving",
            "track": "BP", "phone": "+15555550123",
            "script": holed_override,
        })
        check("(g) override with an EMPTY-SLOT voicemail text -> arming REFUSED (422)",
              r8.status_code == 422
              and "empty slot" in r8.json().get("error", ""),
              f"{r8.status_code} {r8.text[:200]}")
        check("(g) the refusal registers nothing",
              len(appmod.pending) == pending_before,
              f"pending {len(appmod.pending)}/{pending_before}")
        # A standard packet with NO email hook: the render omits
        # the hook clause cleanly (never "about ."), so the arm
        # proceeds and the text she would speak is hole-free.
        r9 = client.post("/calls", json={
            **base, "phone": "+15555550199",
            "research_note": "dispatchers re-key every driver ticket by hand",
            "email_hook": "",
        })
        from vani.prompts import render_voicemail as _rvm
        from vani.prompts import voicemail_text_artifact as _vm_art
        r9_pkt = appmod.pending[r9.json()["call_id"]].packet if r9.status_code == 200 else None
        check("(g) standard packet with no email hook -> armed; its voicemail render is hole-free",
              r9.status_code == 200 and r9_pkt is not None
              and _vm_art(_rvm(r9_pkt)) is None
              and "about ." not in _rvm(r9_pkt),
              f"{r9.status_code} {r9.text[:200]}")
        if r9.status_code == 200:
            client.post(f"/calls/{r9.json()['call_id']}/end", json={})

        # --- live call registry lifecycle: /health reads the CURRENT
        # registry — pending counts only Queued/In progress, and an
        # ended call is Completed with its outcome, never lingering
        # as pending (the Kitz regression: his call ended on an
        # engine error at 13:34:50 CT; a 13:35 read still showed
        # pendingCalls=1 because the raw registry size was reported).
        h = client.get("/health").json()
        check("(e) /health pending_calls counts only live calls (3 arms registered, all Queued)",
              h["pending_calls"] == 3 and len(h["live_calls"]) == 3
              and all(c["state"] == "queued" for c in h["live_calls"]),
              f"pending={h['pending_calls']} live={len(h['live_calls'])}")
        r2_id = r2.json()["call_id"]
        end = client.post(f"/calls/{r2_id}/end", json={})
        h2 = client.get("/health").json()
        check("(e) ending a Queued registration -> Completed; pending drops to 2",
              end.status_code == 200 and end.json()["state"] == "completed"
              and h2["pending_calls"] == 2
              and any(c["call_id"] == r2_id for c in h2["recent_completed"]),
              f"{end.status_code} pending={h2['pending_calls']}")
        from vani.context import ContextPacket

        kitz_pkt = ContextPacket(contact_name="Thomas Kitz", company="MICRO", track="MI",
                                 phone="+19082082476", call_id="kitz-regression")
        appmod.pending["kitz-regression"] = appmod.PendingCall(
            packet=kitz_pkt, status="ended:Engine error — call ended")
        h3 = client.get("/health").json()
        kitz_view = next((c for c in h3["recent_completed"] if c["call_id"] == "kitz-regression"), None)
        check("(e) Kitz regression: ended engine-error call reads Completed with outcome, pending unchanged",
              h3["pending_calls"] == 2 and kitz_view is not None
              and kitz_view["outcome"] == "Engine error — call ended",
              f"pending={h3['pending_calls']} view={kitz_view}")
        missing = client.post("/calls/nope-not-real/end", json={})
        check("(e) ending an unknown call_id -> 404", missing.status_code == 404,
              str(missing.status_code))
        r7_entry = appmod.pending[r7.json()["call_id"]]
        r7_entry.session = object()
        busy = client.post(f"/calls/{r7.json()['call_id']}/end", json={})
        check("(e) a call with a live session attached is NOT ended from the registry (409)",
              busy.status_code == 409, str(busy.status_code))
        r7_entry.session = None
        del appmod.pending["kitz-regression"]

        # --- trial exemption: the designated test contact is not a
        # customer — a no-research arm to Deepak's own number proceeds
        # as a trial (trials are how the system itself is proven).
        rt = client.post("/calls", json={
            "contact_name": "Deepak", "company": "Things Alive (internal test)",
            "track": "MI", "phone": "+12012031340",
            "time_a": "today at 2:30 PM", "time_b": "tomorrow at 10:30 AM",
            "retry_day": "Wednesday",
        })
        check("(f) test-contact arm with NO research -> armed as a trial (not a customer call)",
              rt.status_code == 200
              and appmod.pending[rt.json()["call_id"]].packet.attempt_number == 1,
              f"{rt.status_code} {rt.text[:160]}")


def test_day_guard_posts() -> None:
    print("-- 4b: one-call-per-day guard + trial calls + engine-down + status merge (POST /calls, /health) --")
    from datetime import datetime, timedelta, timezone

    import vani.app as appmod
    from fastapi.testclient import TestClient

    client = TestClient(appmod.app)
    data_dir = Path(appmod.settings.data_dir)
    (data_dir / "transcripts").mkdir(parents=True, exist_ok=True)
    now_utc = datetime.now(timezone.utc)
    now_iso = now_utc.isoformat(timespec="seconds")
    yday_iso = (now_utc - timedelta(days=1)).isoformat(timespec="seconds")
    hist_path = data_dir / "call_history.jsonl"

    def seed_history(rows: list[dict]) -> None:
        with hist_path.open("a", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r) + "\n")

    def hrow(cid, phone, ts, outcome, name="Jamie Rivera", **kw):
        r = {"ts": ts, "call_id": cid, "direction": "outbound", "phone": phone,
             "contact_name": name, "company": "Acme Paving", "track": "BP",
             "outcome": outcome}
        r.update(kw)
        return r

    # (i) status merge fixture: a completed call today that exists
    # ONLY in durable history (registry never saw it — the restart
    # case from Oct 30, when the panel showed none of the day's
    # four completed calls).
    seed_history([
        hrow("fixturemerge1", "+15555550123", now_iso, "queued"),
        hrow("fixturemerge1", "+15555550123", now_iso, "Voicemail dropped"),
    ])
    tx = data_dir / "transcripts" / f"{now_utc.strftime('%Y%m%d-%H%M%S')}_fixturemerge1.jsonl"
    tx.write_text(
        json.dumps({"kind": "call_started", "engine": "deepgram"}) + "\n"
        + json.dumps({"kind": "call_ended", "minutes": 1.5}) + "\n",
        encoding="utf-8",
    )
    h = client.get("/health").json()
    merged = [c for c in h["recent_completed"] if c["call_id"] == "fixturemerge1"]
    check("(i) /health recent_completed MERGES today's durable history (restart-proof)",
          len(merged) == 1, f"{len(merged)} entries: {merged}")
    if merged:
        m = merged[0]
        check("(i) merged entry: Completed, true outcome, transcript duration, real timestamps",
              m["state"] == "completed" and m["outcome"] == "Voicemail dropped"
              and m["duration_min"] == 1.5 and m["engine"] == "deepgram"
              and m["started_at"].startswith(now_utc.strftime("%Y-%m-%d"))
              and not m["started_at"].startswith("1970"),
              str(m))

    base = {
        "contact_name": "Jamie Rivera", "company": "Acme Paving",
        "track": "BP", "phone": "+15555550123",
        "email_hook": "driver paperwork delays",
        "research_note": "dispatchers re-key every driver ticket by hand",
        "time_a": "tomorrow at 10:00 AM", "time_b": "tomorrow at 2:30 PM",
        "retry_day": "Friday",
    }
    pending_before = len(appmod.pending)
    r = client.post("/calls", json=base)
    body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
    check("(ii) second arm to a contact already called today -> 422 already_called_today",
          r.status_code == 422 and body.get("error") == "already_called_today",
          f"{r.status_code} {r.text[:200]}")
    check("(ii) refusal message: one-per-day rule + the earlier call's outcome",
          "one call per contact per day" in (body.get("message") or "")
          and "Voicemail dropped" in (body.get("message") or ""),
          str(body.get("message")))
    props = body.get("proposals") or []
    from vani import dayguard as _dg
    check("(ii) refusal carries 3 proposals, first = the one-week follow-up day, recommended",
          len(props) == 3 and props[0].get("recommended") is True
          and props[0].get("date") == _dg.followup_day().isoformat()
          and all(p.get("weekday") in ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday") for p in props),
          str(props))
    check("(ii) refused arm registered NOTHING (no pending entry)",
          len(appmod.pending) == pending_before, f"{len(appmod.pending)}/{pending_before}")

    # (iii) a call YESTERDAY does not block today's arm
    seed_history([hrow("ydaycall1", "+15555550177", yday_iso, "Voicemail dropped", name="Sam Ortiz")])
    r = client.post("/calls", json={**base, "phone": "+15555550177", "contact_name": "Sam Ortiz"})
    check("(iii) called yesterday only -> arm allowed (dry-run registered)",
          r.status_code == 200 and r.json().get("status") == "dry-run-registered",
          f"{r.status_code} {r.text[:160]}")

    # (iv) TEST CONTACT: two same-day arms pass the guard; rows and
    # snapshots are flagged trial
    seed_history([
        hrow("trialhist1", "+12012031340", now_iso, "queued", name="Deepak Panguluri", trial=True),
        hrow("trialhist1", "+12012031340", now_iso, "Completed — no booking",
             name="Deepak Panguluri", trial=True),
    ])
    trial_pkt = {**base, "phone": "+12012031340", "contact_name": "Deepak Panguluri",
                 "company": "Things Alive"}
    r1 = client.post("/calls", json=trial_pkt)
    r2 = client.post("/calls", json=trial_pkt)
    check("(iv) test contact: two same-day arms both pass the day guard (trial)",
          r1.status_code == 200 and r2.status_code == 200
          and r1.json().get("status") == "dry-run-registered"
          and r2.json().get("status") == "dry-run-registered",
          f"{r1.status_code}/{r2.status_code} {r2.text[:160]}")
    snaps = [json.loads(ln) for ln in (data_dir / "armed_scripts.jsonl").read_text().splitlines() if ln.strip()]
    trial_snaps = [s for s in snaps if s.get("phone") == "+12012031340"]
    check("(iv) trial arms are flagged trial in the armed-script snapshots",
          len(trial_snaps) >= 2 and all(s.get("trial") is True for s in trial_snaps[-2:]),
          str(trial_snaps[-1:]))

    # (v) engine down: with every engine benched, an arm to a fresh
    # prospect is refused BEFORE registration — arming into silence
    saved_benched = set(appmod.router._benched)
    try:
        appmod.router._benched.update({"gemini", "deepgram", "openai"})
        pending_before = len(appmod.pending)
        r = client.post("/calls", json={**base, "phone": "+15555550199", "contact_name": "Pat Lee"})
        check("(v) no engine available -> arm refused 422 with the plain engine-down reason",
              r.status_code == 422 and "Engine down" in r.text and "Restart the session" in r.text,
              f"{r.status_code} {r.text[:200]}")
        check("(v) engine-down refusal registered NOTHING",
              len(appmod.pending) == pending_before, f"{len(appmod.pending)}/{pending_before}")
    finally:
        appmod.router._benched.clear()
        appmod.router._benched.update(saved_benched)


# ------------------------------------------------------- 5 voicemail mode


def _make_vm_session(data_dir: Path, packet, engine_override="mock"):
    from vani.booking import LoggingBookingService
    from vani.config import Settings
    from vani.credits import CreditsState, UsageLogger
    from vani.router import EngineRouter
    from vani.session import CallSession

    settings = Settings(data_dir=data_dir)
    router = EngineRouter(CreditsState(data_dir), UsageLogger(data_dir))
    drops: list[float] = []

    async def _fake_drop(pause_s: float) -> bool:
        # The app layer's part of the Nov 3 drop: record the
        # redirect request (its <Pause> length) and accept, as
        # Twilio would. Tests stamp the completion afterwards via
        # session.note_twilio_completed(...).
        drops.append(pause_s)
        return True

    session = CallSession(
        settings=settings, router=router,
        booking=LoggingBookingService(data_dir), packet=packet,
        amd_getter=lambda: "machine_start", engine_override=engine_override,
        on_vm_drop=_fake_drop,
    )
    session.drop_calls = drops  # test handle
    return session


async def test_voicemail() -> None:
    print("-- 5: voicemail determinism (mock engine, AMD machine, Twilio drop) --")
    import time as _time

    import vani.session as session_mod
    from scripts.smoke_test import FakeTwilioWS
    from vani import prompts
    from vani.context import ContextPacket

    saved = (session_mod.VM_DROP_END_WAIT_S, session_mod.VM_TTS_CHARS_PER_S,
             session_mod.VM_DROP_CONFIRM_MARGIN_S)
    session_mod.VM_DROP_END_WAIT_S = 0.8  # fixtures never send an end event: bounded path
    session_mod.VM_TTS_CHARS_PER_S = 5000.0  # speak estimate ~0.1 s (+ the pause)
    session_mod.VM_DROP_CONFIRM_MARGIN_S = 2.0
    try:
        # --- happy path: the machine answer hands the drop to
        # Twilio; the completed call outlasts the message.
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
                email_hook="driver updates and expenses",
                research_note="dispatch chases driver updates by phone",
                phone="+15555550123", retry_day="Monday", call_id="vm-test-1",
            )
            s = _make_vm_session(data_dir, pkt)
            ws = FakeTwilioWS(pkt.call_id)
            task = asyncio.create_task(s.handle_twilio_ws(ws))
            for _ in range(60):
                if s.drop_calls:
                    break
                await asyncio.sleep(0.1)
            armed = prompts.render_voicemail(pkt)
            engine = s.engine
            check("VM: the drop is handed to Twilio — redirect WITH the bounded-wait pause",
                  s.drop_calls == [session_mod.VM_DROP_PAUSE_S], str(s.drop_calls))
            check("VM: engine connected ONCE, in voicemail mode",
                  engine is not None and len(engine.connect_calls) == 1
                  and engine.connect_calls[0]["mode"] == "voicemail",
                  str(engine.connect_calls if engine else None))
            cc = engine.connect_calls[0]
            check("VM: NO generative greeting/prompt sent (empty greeting, mute prompt, script not armed)",
                  cc["greeting"] == "" and cc["system_prompt"] == prompts.VM_MUTE_PROMPT
                  and armed not in cc["system_prompt"],
                  f"greeting={cc['greeting']!r} prompt={cc['system_prompt'][:60]!r}")
            # The carrier's completion stamp lands past the speak
            # estimate: the duration rule proves the drop.
            s.note_twilio_completed(_time.time() + 60)
            for _ in range(60):
                if s.outcome == "Voicemail dropped":
                    break
                await asyncio.sleep(0.1)
            check("VM: delivered outcome on the carrier duration evidence",
                  s.outcome == "Voicemail dropped", s.outcome)
            media_out = sum(1 for m in ws.sent if m.get("event") == "media")
            check("VM: NO engine audio crosses the stream — Twilio speaks the drop off-stream",
                  media_out == 0, str(media_out))
            import json as _json

            facts = []
            for jf in sorted((data_dir / "transcripts").glob("*.jsonl")):
                for line in jf.read_text(encoding="utf-8").splitlines():
                    ev = _json.loads(line)
                    if ev.get("kind") == "vm_drop":
                        facts.append(ev)
            check("VM: transcript facts carry the drop (twilio_say / bounded_wait / text size)",
                  len(facts) == 1 and facts[0].get("delivered_via") == "twilio_say"
                  and facts[0].get("trigger") == "bounded_wait"
                  and facts[0].get("text_chars") == len(armed)
                  and facts[0].get("redirect_accepted") is True,
                  str(facts)[:220])
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("VM: final outcome stays the honest drop",
                  s.outcome == "Voicemail dropped", s.outcome)

        # --- mailbox full: honest unavailable, message never delivered
        session_mod.VM_DROP_END_WAIT_S = 30.0  # the full line must win, not the bound
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Chandra Nayani", company="Southwest Airlines — GCC program",
                track="BP", email_hook="Global Competency Center reporting — AI automation",
                research_note="his GCC reporting work at Southwest",
                phone="+14089108200", retry_day="Friday", call_id="vm-test-2",
            )
            s = _make_vm_session(data_dir, pkt)

            class WS:
                async def send_text(self, t):
                    pass

            ws = FakeTwilioWS(pkt.call_id)
            task = asyncio.create_task(s.handle_twilio_ws(ws))
            cb = s._callbacks(WS())
            for _ in range(50):
                if s.engine is not None:
                    break
                await asyncio.sleep(0.05)
            await cb.transcript(
                "prospect",
                "The mailbox is full and cannot accept any messages at this time.",
                True,
            )
            await asyncio.sleep(1.2)
            armed = prompts.render_voicemail(pkt)
            check("VM mailbox-full: outcome is the honest unavailable label",
                  s.outcome == "Voicemail unavailable — mailbox full", s.outcome)
            check("VM mailbox-full: delivery never confirmed, drop never redirected",
                  s._vm_delivered is False and s.drop_calls == [])
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            transcripts = sorted((data_dir / "transcripts").glob("*.md"))
            md = transcripts[-1].read_text(encoding="utf-8") if transcripts else ""
            check("VM mailbox-full: armed text was never spoken into the full box",
                  f"**VANI:** {armed}" not in md)
            check("VM mailbox-full: final outcome is NOT a drop",
                  s.outcome == "Voicemail unavailable — mailbox full", s.outcome)
        session_mod.VM_DROP_END_WAIT_S = 0.8

        # --- unconfirmed: the redirect lands but the call ends
        # almost at once — the message cannot have been spoken.
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = ContextPacket(
                contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
                email_hook="driver updates and expenses",
                research_note="dispatch chases driver updates by phone",
                phone="+15555550123", retry_day="Monday", call_id="vm-test-3",
            )
            s = _make_vm_session(data_dir, pkt)
            ws = FakeTwilioWS(pkt.call_id)
            task = asyncio.create_task(s.handle_twilio_ws(ws))
            for _ in range(60):
                if s._vm_redirect_accepted:
                    break
                await asyncio.sleep(0.1)
            check("VM unconfirmed: the redirect WAS accepted (the drop was attempted)",
                  s._vm_redirect_accepted and len(s.drop_calls) == 1, str(s.drop_calls))
            s.note_twilio_completed(s._vm_redirect_wall + 0.01)
            for _ in range(60):
                if s._vm_drop_settled:
                    break
                await asyncio.sleep(0.1)
            ws.finish()
            await asyncio.wait_for(task, timeout=10)
            check("VM unconfirmed: outcome is the honest not-delivered label",
                  s.outcome == "Voicemail not delivered — unconfirmed", s.outcome)

        # --- audio gate: nothing reaches the line in voicemail mode
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pkt = _packet(call_id="vm-test-4")
            s = _make_vm_session(data_dir, pkt)
            s._vm_mode = True

            class RecWS:
                def __init__(self):
                    self.sent: list[str] = []

                async def send_text(self, t):
                    self.sent.append(t)

            rec_ws = RecWS()
            cb = s._callbacks(rec_ws)
            await cb.audio_out("AAAA")
            check("VM gate: engine audio is dropped in voicemail mode",
                  rec_ws.sent == [], str(rec_ws.sent))
            s._vm_delivery_open = True
            s._stream_sid = "MZ-gate"
            await cb.audio_out("AAAA")
            check("VM gate: UNTAGGED audio is dropped even while a drop is in flight (frame tagging, Nov 2)",
                  rec_ws.sent == [] and s._vm_dropped_frames == 2, str(rec_ws.sent))
            await cb.audio_out_injected("AAAA")
            check("VM gate: TAGGED injection audio still flows (the live escalation channel)",
                  len(rec_ws.sent) == 1, str(rec_ws.sent))
            r = await cb.tool_call("book_meeting", {"chosen_time": "x"}, "fc-vm")
            check("VM gate: tools are refused in voicemail mode",
                  r.get("booked") is False and "voicemail mode" in (r.get("error") or ""), str(r))
    finally:
        (session_mod.VM_DROP_END_WAIT_S, session_mod.VM_TTS_CHARS_PER_S,
         session_mod.VM_DROP_CONFIRM_MARGIN_S) = saved


# ------------------------------------------------- 6 experience strategy


# Finished-guarantee phrasings: they present a feature as live and
# complete on the prospect's own fleet today. The maturity frame
# presents prediction as a capability inside the work-in-progress
# standing line; these guarantee strings must appear NOWHERE in a
# built prompt.
RISKY_PREDICTION_CLAIMS = [
    "live on your fleet today",
    "instant prediction",
    "predicts instantly",
    "running live on your machines today",
    "from day one",
    "prediction from day",
    "predictions from day",
    "switches on instantly",
]

# Deepak's maturity standing line, verbatim (claims discipline in
# both prompt systems).
MATURITY_LINE = (
    "The platform is a work in progress — we're landing patch "
    "updates as we go. What I can show you today is what the "
    "features do."
)


def test_experience() -> None:
    print("-- 6: experience strategy (lanes, walks, fork, prediction honesty) --")
    from vani import prompts
    from vani.context import ContextPacket, derive_audience_lane

    # lane derivation: title decides, operations is the default,
    # an explicit value always wins.
    check("lane: 'VP Engineering' -> engineering",
          derive_audience_lane("VP Engineering") == "engineering")
    check("lane: 'Senior Director of Mechanical Engineering' -> engineering",
          derive_audience_lane("Senior Director of Mechanical Engineering") == "engineering")
    check("lane: 'Director of Quality' -> engineering",
          derive_audience_lane("Director of Quality") == "engineering")
    check("lane: 'R&D Manager' -> engineering",
          derive_audience_lane("R&D Manager") == "engineering")
    check("lane: 'Plant Manager' -> operations",
          derive_audience_lane("Plant Manager") == "operations")
    check("lane: 'VP Operations' -> operations",
          derive_audience_lane("VP Operations") == "operations")
    check("lane: unknown/empty title -> operations (the default)",
          derive_audience_lane("") == "operations" and derive_audience_lane("Chief Executive Officer") == "operations")
    check("lane: explicit value wins over the title",
          derive_audience_lane("Plant Manager", "engineering") == "engineering"
          and derive_audience_lane("VP Engineering", "operations") == "operations")
    check("lane: packet resolves from title; packet value wins",
          _packet(title="VP Engineering", track="MI").lane == "engineering"
          and _packet(title="Plant Manager", track="MI", audience_lane="engineering").lane == "engineering")
    try:
        ContextPacket.from_dict({"contact_name": "X", "company": "Y", "audience_lane": "banana"})
        check("lane: an invalid packet lane is rejected", False, "no ValueError")
    except ValueError:
        check("lane: an invalid packet lane is rejected", True)

    # per-lane walk content discipline (the walk constants themselves)
    eng_low = prompts.WALK_MACHINE_ENGINEERING.lower()
    check("eng walk: diagnostics + test cases + quality + ThingsCare",
          all(w in eng_low for w in ("diagnostics", "test case", "quality", "thingscare")))
    check("eng walk: NO operations pitch language (no OEE, no downtime, no availability)",
          all(w not in eng_low for w in ("oee", "downtime", "availability")))
    ops_low = prompts.WALK_MACHINE_OPERATIONS.lower()
    check("ops walk: OEE + availability + unplanned downtime + fuel",
          all(w in ops_low for w in ("oee", "availability", "unplanned downtime", "fuel")))
    check("walks: both machine walks carry the library spine (15 classes x 5 scenarios)",
          "15 equipment classes" in prompts.WALK_MACHINE_ENGINEERING
          and "15 equipment classes" in prompts.WALK_MACHINE_OPERATIONS)

    # the fork, verbatim, in the built outbound prompts; the right
    # walk rides along per lane/track.
    mi_eng = prompts.build_system_prompt(_packet(track="MI", title="VP Engineering"))
    check("outbound MI/eng: FORK_MACHINE verbatim + engineering walk, no ops walk",
          prompts.FORK_MACHINE in mi_eng and "test case" in mi_eng and "shift by shift" not in mi_eng)
    mi_ops = prompts.build_system_prompt(_packet(track="MI", title="Plant Manager"))
    check("outbound MI/ops: FORK_MACHINE verbatim + operations walk, no eng walk",
          prompts.FORK_MACHINE in mi_ops and "shift by shift" in mi_ops and "test case" not in mi_ops)
    bp_out = prompts.build_system_prompt(_packet(track="BP"))
    tk_out = prompts.build_system_prompt(_packet(track="TRUCKING"))
    check("outbound BP + trucking: FORK_BP verbatim",
          prompts.FORK_BP in bp_out and prompts.FORK_BP in tk_out)
    check("outbound: mock-test order — walk < problem question < demonstration answer < fork < offer",
          mi_ops.index("THE WALK (") < mi_ops.index("THE PROBLEM QUESTION (")
          < mi_ops.index("THE DEMONSTRATION ANSWER (") < mi_ops.index("THE FORK (")
          < mi_ops.index("THE OFFER (")
          and bp_out.index("THE WALK (") < bp_out.index("THE PROBLEM QUESTION (")
          < bp_out.index("THE DEMONSTRATION ANSWER (") < bp_out.index("THE FORK (")
          < bp_out.index("THE OFFER ("))
    check("outbound: the demonstration block rides along",
          "THE DEMONSTRATION" in mi_ops and "Reflect their own world back at them" in mi_ops)

    # BP walk: approved integration-with-current-systems language.
    check("BP walk: integration language from the approved copy (their systems, ERP/EDI/email, no rip-and-replace)",
          "systems they already have" in prompts.WALK_BP
          and "ERP, EDI, email" in prompts.WALK_BP
          and "No rip-and-replace" in prompts.WALK_BP
          and "systems they already have" in bp_out)

    # platform maturity framing: prediction IS presented as a
    # capability in the machine walks, inside the work-in-progress
    # standing line; finished-guarantee phrasings and internal
    # defect talk appear nowhere.
    check("maturity: prediction presented as a capability in BOTH machine walks",
          "prediction scenarios" in prompts.WALK_MACHINE_ENGINEERING
          and "prediction scenarios" in prompts.WALK_MACHINE_OPERATIONS)
    for label, prompt in (("MI/eng", mi_eng), ("MI/ops", mi_ops), ("BP", bp_out), ("trucking", tk_out)):
        check(f"maturity: WIP standing line present in outbound {label} prompt",
              MATURITY_LINE in prompt and "PLATFORM MATURITY" in prompt)
        low = prompt.lower()
        check(f"maturity: no finished-guarantee phrasing in outbound {label} prompt",
              all(r not in low for r in RISKY_PREDICTION_CLAIMS),
              ", ".join(r for r in RISKY_PREDICTION_CLAIMS if r in low))
        check(f"maturity: no internal defect talk in outbound {label} prompt",
              "ob-1" not in low and "defect" not in low)


# ------------------------------------------------- 7 mock-test fixes


def test_mock_fixes() -> None:
    print("-- 7: mock-test fixes (walk cap, patience, fork-early, current-systems, scrub) --")
    from vani import prompts
    from vani.engines.deepgram import EAGER_EOT_THRESHOLD, EOT_TIMEOUT_MS, build_settings_dict
    from vani.config import Settings
    from vani.context import ContextPacket

    mi_eng = prompts.build_system_prompt(_packet(track="MI", title="VP Engineering"))
    mi_ops = prompts.build_system_prompt(_packet(track="MI", title="Plant Manager"))
    bp_out = prompts.build_system_prompt(_packet(track="BP"))
    tk_out = prompts.build_system_prompt(_packet(
        contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
        email_hook="driver updates and expenses",
        research_note="dispatch chases driver updates by phone all day",
        hook_detail="driver updates chased by phone",
    ))
    built = (("MI/eng", mi_eng), ("MI/ops", mi_ops), ("BP", bp_out), ("trucking", tk_out))

    # Fix 1: the proactive walk is capped at two use cases, everywhere.
    check("walk cap: the AT-MOST-TWO instruction rides in WALK_CAP_RULE",
          "AT MOST TWO" in prompts.WALK_CAP_RULE and "Do not tour the whole platform" in prompts.WALK_CAP_RULE)
    for label, prompt in built:
        check(f"walk cap: cap instruction present in outbound {label} prompt",
              "AT MOST TWO" in prompt and "Do not tour the whole platform" in prompt)

    # Fix 2: pause tolerance — engine setting + prompt patience rule.
    # Nov 2 retune: backstop 3000 + eager end-of-turn at 0.6; the
    # patience rule in the prompt is unchanged.
    check("pause: EOT_TIMEOUT_MS constant is 3000 (Nov 2 backstop)",
          EOT_TIMEOUT_MS == 3000, str(EOT_TIMEOUT_MS))
    check("pause: EAGER_EOT_THRESHOLD constant is 0.6 (Nov 2 latency retune)",
          EAGER_EOT_THRESHOLD == 0.6, str(EAGER_EOT_THRESHOLD))
    pkt = ContextPacket(contact_name="Jamie Rivera", company="Acme Paving", track="BP")
    prov = build_settings_dict(Settings(), pkt, "p", "g")["agent"]["listen"]["provider"]
    check("pause: built Deepgram settings carry eot_timeout_ms 3000 + eager_eot_threshold 0.6",
          prov.get("eot_timeout_ms") == 3000 and prov.get("eager_eot_threshold") == 0.6, str(prov))
    for label, prompt in built:
        check(f"pause: patience rule present in outbound {label} prompt",
              "PATIENCE — LET SILENCE WORK" in prompt and "Never answer your own question" in prompt)

    # Fix 3: no marketing framing language in any built outbound prompt.
    for label, prompt in built:
        check(f"scrub: NO 'experience center' wording in outbound {label} prompt",
              "experience center" not in prompt.lower())

    # Fix 4: the demonstration answer's protected four-part structure,
    # encoded by name; the fork follows the answer, before the offer.
    demo = prompts.DEMONSTRATION
    check("demonstration: machine four-part shape encoded (scenario/signals/library pattern/health card)",
          all(w in demo for w in ("THE SCENARIO", "THE SIGNALS", "THE LIBRARY PATTERN", "THE HEALTH CARD")))
    check("demonstration: BP mirror encoded (process pattern/exception/surfacing/what their team sees)",
          all(w in demo for w in ("THE PROCESS PATTERN", "THE EXCEPTION", "HOW IT SURFACES", "WHAT THEIR TEAM SEES")))
    # Speech-formatting regression (Nov 2 trial): she read the
    # scaffolding aloud — "1. **THE SCENARIO**: ..." — because the
    # block modelled a numbered markdown list. The shape stays; the
    # audible formatting is now explicitly forbidden, and the block
    # itself no longer models it.
    check("demonstration: no-labels speech rule present (scaffolding is NEVER SPOKEN)",
          "NEVER SPOKEN" in demo and "never say a part name aloud" in demo
          and "never number the parts" in demo and "never use markdown" in demo)
    check("demonstration: block carries NO markdown bold and NO numbered list to imitate",
          "**" not in demo and not re.search(r"(?m)^\d+\.\s", demo))
    for label, prompt in built:
        check(f"demonstration: no-labels speech rule rides in outbound {label} prompt",
              "NEVER SPOKEN" in prompt and "never use markdown" in prompt)
    check("fork-early: the fork beat offers it IMMEDIATELY after the answer, hot",
          "IMMEDIATELY after that answer lands" in mi_ops and "while the demonstration is hot" in mi_ops)
    check("fork-early: FORK line text sits between the demonstration-answer beat and the offer",
          mi_ops.index("THE DEMONSTRATION ANSWER (") < mi_ops.index(prompts.FORK_MACHINE) < mi_ops.index("THE OFFER (")
          and bp_out.index("THE DEMONSTRATION ANSWER (") < bp_out.index(prompts.FORK_BP) < bp_out.index("THE OFFER ("))

    # Fix 5: the current-systems question per track + the use rule.
    check("current-systems: MI question in the MI prompt",
          prompts.CURRENT_SYSTEMS_QUESTIONS["MI"] in mi_ops)
    check("current-systems: BP question in the BP prompt",
          prompts.CURRENT_SYSTEMS_QUESTIONS["BP"] in bp_out)
    check("current-systems: trucking question in the trucking prompt",
          prompts.CURRENT_SYSTEMS_QUESTIONS["TRUCKING"] in tk_out)
    for label, prompt in built:
        check(f"current-systems: the use rule rides in outbound {label} prompt (their stack, approved ground)",
              "half the unspoken objection" in prompt and "sits on top of it" in prompt)


# ------------------------------------------------- 8 namas layer

# The nine namas of Deepak's founder-call frame (Suhṛt + Lokabandhu
# ride as one paired entry in the layer, both names present).
NAMA_NAMES = [
    "Madhu", "Mādhava", "Suhṛt", "Lokabandhu", "Manohara",
    "Bhakta-vatsala", "Satya", "Amānī", "Upakāra", "Priya", "Jitakrodha",
]


def test_namas() -> None:
    print("-- 8: namas layer (Sahasranamam frame, as on Deepak's call sheets) --")
    from vani import prompts

    layer = prompts.NAMAS_LAYER
    check("namas: the layer section is present, headed as a persuasion layer",
          "HOW YOU CARRY YOURSELF — THE NAMAS" in layer
          and "persuasion as embodied quality" in layer)
    check("namas: all nine namas named in the layer (incl. the Suhṛt + Lokabandhu pair)",
          all(n in layer for n in NAMA_NAMES),
          ", ".join(n for n in NAMA_NAMES if n not in layer))
    check("namas: the inner-compass line — the names are never spoken on a call",
          "These names are your inner compass, never spoken on a call" in layer)

    mi_eng = prompts.build_system_prompt(_packet(track="MI", title="VP Engineering"))
    mi_ops = prompts.build_system_prompt(_packet(track="MI", title="Plant Manager"))
    bp_out = prompts.build_system_prompt(_packet(track="BP"))
    tk_out = prompts.build_system_prompt(_packet(
        contact_name="Sam Ortiz", company="Ortiz Trucking", track="TRUCKING",
        email_hook="driver updates and expenses",
        research_note="dispatch chases driver updates by phone all day",
        hook_detail="driver updates chased by phone",
    ))
    for label, prompt in (("MI/eng", mi_eng), ("MI/ops", mi_ops), ("BP", bp_out), ("trucking", tk_out)):
        check(f"namas: layer rides in outbound {label} prompt, before the call flow",
              "HOW YOU CARRY YOURSELF — THE NAMAS" in prompt
              and prompt.index("HOW YOU CARRY YOURSELF — THE NAMAS") < prompt.index("CALL FLOW")
              and all(n in prompt for n in NAMA_NAMES)
              and "inner compass, never spoken on a call" in prompt)
    check("namas: layer rides even when the packet has no email hook (no hook beat)",
          "HOW YOU CARRY YOURSELF — THE NAMAS" in prompts.build_system_prompt(
              _packet(track="MI", email_hook="")))

    # Beat headers carry their namas, exactly as Deepak's call sheets
    # label them (checked on the MI/ops prompt, which has every beat).
    for tag in (
        "THE OPENER (Madhu/Mādhava",
        "THE HOOK (Suhṛt + Lokabandhu",
        "THE PICTURE (Manohara",
        "THE WALK (Suhṛt + Lokabandhu",
        "THE PROBLEM QUESTION (Bhakta-vatsala",
        "THE DEMONSTRATION ANSWER (Satya",
        "THE FORK (Priya",
        "THE OFFER (Upakāra + Priya",
        "BOOKING (Amānī + Satya",
        "GRACE ON REFUSAL (Jitakrodha",
    ):
        check(f"namas: beat header labelled — {tag}…", tag in mi_ops, tag)

    # Upakāra in the LIVE close (not only the voicemail): every
    # track's offer carries the gift line, and it reaches the prompt.
    for track in ("MI", "BP", "TRUCKING"):
        check(f"namas: Upakāra gift line in the live offer close ({track})",
              "the map is yours either way" in prompts.render_offer(_packet(track=track)))
    check("namas: the gift line is inside the outbound prompt's offer beat",
          "the map is yours either way — useful even if you never speak again" in mi_ops)


async def main() -> int:
    print("== Vani outbound-script checks (offline) ==")
    test_copy()
    test_picture_hierarchy()
    test_no_short_version_spoken()
    test_gate()
    test_day_guard_posts()
    await test_voicemail()
    test_experience()
    test_mock_fixes()
    test_namas()
    print(f"\n== {'ALL CHECKS PASSED' if not FAILURES else 'FAILURES: ' + ', '.join(FAILURES)} ==")
    return 0 if not FAILURES else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
