"""Vani service — FastAPI app.

Endpoints:
  GET  /health        non-secret status (config presence, router, credits)
  POST /calls         queue + place an outbound call from a context packet
  POST /voice         TwiML webhook (outbound): connects the call to /media-stream
  POST /voice-vm      TwiML: the deterministic voicemail drop — Twilio's
                      own <Say> speaks the armed text after the session
                      redirects a machine-answered call here (Nov 3)
  POST /voice-inbound TwiML webhook (inbound): someone called the 817
                      number — caller recognition + inbound session
  POST /dial-bridge   TwiML: <Dial> bridge to Deepak (escalation target)
  POST /dial-result   Twilio Dial action callback: log outcome, hand
                      the caller back to Vani (resume TwiML)
  POST /amd           Twilio async AMD callback (AnsweredBy verdict)
  POST /status        Twilio status callback (logged; a "completed"
                      also stamps the voicemail drop's duration proof)
  WS   /media-stream  Twilio Media Streams websocket -> CallSession
  GET  /usage         usage_log.md contents (for the Command Center)
  GET  /credits       credits state snapshot
  POST /admin/restart operator restart: answers 202, then exits the
                      process so Railway's ON_FAILURE policy revives
                      it (Nov 3, 2026 — the Command Center's Restart
                      button needs a real revive path)

Set VANI_DRY_RUN=1 to register packets without dialing (pre-Twilio).
No endpoint returns secret values.

Call control is token-gated when VANI_API_TOKEN is set (Nov 3, 2026):
POST /calls, POST /calls/{id}/end|stop|takeover and POST
/admin/restart require `Authorization: Bearer <token>`; when the var
is unset the service runs in local-trust mode (the VM instance + the
Command Center's localhost contracts). Twilio webhooks and the
read-only GETs stay open by design — Twilio can't present the token.
"""
from __future__ import annotations

import asyncio
import hmac
import logging
import os
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse, PlainTextResponse

from .booking import make_booking_service
from .config import ENGINE_ORDER, Settings
from .contacts import (
    GOAL_FILES_DIR,
    ContactStore,
    append_call_history,
    normalize_phone,
    write_store,
)
from .context import TRACKS, ContextPacket
from .credits import CreditsState, UsageLogger
from . import dayguard
from .escalation import build_dial_twiml, log_escalation
from .platform_ask import ask_available
from .prompts import (
    EMPTY_PACKET_LINE,
    ENGINE_UNAVAILABLE_LINE,
    _packet_context_lines,
    build_alert_system_prompt,
    build_system_prompt,
    render_alert_opener,
    render_alert_voicemail,
    render_opener,
    render_voicemail,
    voicemail_text_artifact,
)
from .machine_lane import (
    MachineLane,
    RegistryError,
    evaluate_trigger,
    map_session_outcome,
    outcome_summary,
    post_outcome_callback,
)
from .router import EngineRouter
from .session import MACHINE_ANSWERS, OUTCOME_PANEL_STOP, CallSession
from .transcript import tail_transcript_segments
from .telephony import (
    build_fallback_twiml,
    build_sms_reply_twiml,
    build_stream_twiml,
    build_vm_twiml,
    fetch_account,
    fetch_balance,
    fetch_own_number,
    hangup_call,
    place_outbound_call,
    redirect_call_to_url,
)
from .typed_capture import record_capture
from .verify import verify_fields

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("vani.app")

settings = Settings.from_env()
credits = CreditsState(settings.data_dir)
usage = UsageLogger(settings.data_dir)
router = EngineRouter(credits, usage)
# Engines without an API key can never serve a call; bench them up front
# so router.select() lands on the first keyed engine instead of failing
# the call at connect time. (Oct 29: only the Deepgram key is provisioned.)
for _engine in ENGINE_ORDER:
    if not settings.engine_key_present(_engine):
        router.bench(_engine, "API key not configured")
booking = make_booking_service(settings)
DRY_RUN = os.environ.get("VANI_DRY_RUN", "") == "1"

# Process boot marker (Nov 3, 2026): captured once at import and
# exposed on /health as process_started_at, so an operator — or the
# Command Center's Restart button — can PROVE a restart replaced the
# process (the marker changes) instead of trusting that a 202 was the
# end of the story.
PROCESS_STARTED_AT = datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ensure_contacts_store() -> None:
    """Build the caller-recognition store when missing or older than
    any of its sources (call sheets / call history)."""
    store_path = settings.data_dir / "contacts.json"
    stale = not store_path.exists()
    if not stale:
        sm = store_path.stat().st_mtime
        sources = list(GOAL_FILES_DIR.glob("ThingsAlive_CallSheet_*.csv")) + [
            GOAL_FILES_DIR / "ThingsAlive_Merged_CallSheet_Oct27-29_20261025.csv",
            GOAL_FILES_DIR / "ThingsAlive_Trucking_CallSheet_20261024.csv",
            settings.data_dir / "call_history.jsonl",
            settings.data_dir / "manual_contacts.json",
        ]
        stale = any(p.exists() and p.stat().st_mtime > sm for p in sources)
    if stale:
        try:
            write_store(settings.data_dir)
        except Exception as exc:
            log.warning("contacts store build failed: %s", exc)


_ensure_contacts_store()
contacts = ContactStore(settings.data_dir)
# Machine lane (Nov 3, 2026): the customer registry, route rules,
# alert ledger and account snapshots — see vani/machine_lane.py and
# ThingsAlive_Vani_MachineLane_Spec_20261103.md.
machine = MachineLane(settings.data_dir)


def _refresh_contacts_store() -> None:
    try:
        write_store(settings.data_dir)
    except Exception as exc:
        log.warning("contacts store refresh failed: %s", exc)


def _field_verifier(*, name: str, company: str, email: str, phone: str, typed_email=None) -> dict:
    """Section D5 verifier handed to every CallSession: fuzzy-match
    the captured fields against the live contacts index."""
    return verify_fields(
        contacts.all_records(),
        name=name,
        company=company,
        email=email,
        phone=phone,
        typed_email=typed_email,
    )


def next_offered_times() -> tuple[str, str]:
    """The two meeting times offered on inbound calls, mirroring the
    outbound pattern: next business day, 10:00 AM and 2:30 PM CT."""
    today = datetime.now().date()
    d = today + timedelta(days=1)
    while d.weekday() >= 5:
        d += timedelta(days=1)
    label = "tomorrow" if (d - today).days == 1 else f"{d.strftime('%A, %B')} {d.day}"
    return f"{label} at 10:00 AM CT", f"{label} at 2:30 PM CT"


ARMED_SCRIPTS_FILENAME = "armed_scripts.jsonl"


def _armed_script_snapshot(packet: ContextPacket) -> dict:
    """The exact script this call is armed with, as a snapshot dict:
    the packet's script override VERBATIM when one is armed (standing
    or Deepak-edited per-call), otherwise the standard renders the
    session will speak (opener / system prompt / voicemail)."""
    if packet.script:
        return {
            "source": "script_override",
            "edited": bool(packet.script_edited),
            "script": {
                "greeting": packet.script.get("greeting", ""),
                "system_prompt": packet.script.get("system_prompt", ""),
                "voicemail": packet.script.get("voicemail", ""),
            },
        }
    if packet.machine_packet:
        # Machine lane: the snapshot records the ALERT renders the
        # session will speak (six-beat prompt + packet voicemail).
        mp = packet.machine_packet
        return {
            "source": "machine_packet",
            "edited": False,
            "script": {
                "greeting": render_alert_opener(mp),
                "system_prompt": build_alert_system_prompt(
                    mp, ask_platform=ask_available(packet, settings)
                ),
                "voicemail": render_alert_voicemail(mp, settings.twilio_number),
            },
        }
    return {
        "source": "standard",
        "edited": False,
        "script": {
            "greeting": render_opener(packet),
            "system_prompt": build_system_prompt(packet),
            "voicemail": render_voicemail(packet),
        },
    }


def _append_armed_script(packet: ContextPacket, call_id: str) -> None:
    """Persist the armed-script snapshot for this call, append-only,
    keyed by call_id (data/armed_scripts.jsonl). The dossier feed
    surfaces it in the contact's Completed Call view so the version
    she actually spoke is auditable afterward. A snapshot failure
    must never block arming — log and move on."""
    import json as _json

    try:
        snap = _armed_script_snapshot(packet)
        row = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "call_id": call_id,
            "phone": packet.phone,
            "contact_name": packet.contact_name,
            "direction": packet.direction,
            "dry_run": DRY_RUN,
            "trial": _is_test_contact(packet.phone),
            "attempt_number": packet.attempt_number,
            "step_number": packet.step_number,
            **snap,
        }
        path = settings.data_dir / ARMED_SCRIPTS_FILENAME
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(_json.dumps(row, ensure_ascii=False) + "\n")
    except Exception as exc:
        log.warning("armed-script snapshot failed for call %s: %s", call_id, exc)


MAX_ATTEMPTS = 3  # blueprint: max 3 attempts per contact, ever


def _attempts_used(phone: str) -> int:
    """Outbound attempts already used for this phone, derived from the
    durable call-history registry — the same derivation the dossier
    feed shows Deepak (scripts/contact_dossier.py `_attempts_used`):
    the highest attempt_number recorded across the contact's
    outbound calls, else the count of distinct outbound calls.
    Dry-run arms never reach the registry (they return before
    append_call_history), so proofs don't consume attempts."""
    import json as _json

    path = settings.data_dir / "call_history.jsonl"
    if not path.exists():
        return 0
    target = normalize_phone(phone)
    by_call: dict[str, dict] = {}
    dec = _json.JSONDecoder()
    for line in path.read_text(encoding="utf-8").splitlines():
        idx = 0
        line = line.strip()
        while idx < len(line):
            try:
                row, end = dec.raw_decode(line, idx)
            except _json.JSONDecodeError:
                break
            idx = end
            if not isinstance(row, dict):
                continue
            if normalize_phone(row.get("phone") or "") != target:
                continue
            if row.get("trial"):
                continue  # trial calls never count as prospect attempts
            cid = row.get("call_id")
            if not cid:
                continue
            g = by_call.setdefault(cid, {"direction": "", "attempt": None})
            if row.get("lane") == "machine":
                # Machine-lane alert calls share the history file
                # but NEVER consume SDR attempts (Nov 3, 2026).
                g["direction"] = "machine"
                continue
            if not g["direction"]:
                g["direction"] = row.get("direction") or ""
            if row.get("attempt_number"):
                g["attempt"] = row["attempt_number"]
    outbound = [g for g in by_call.values() if g["direction"] == "outbound"]
    atts = [g["attempt"] for g in outbound if g["attempt"]]
    if atts:
        return max(atts)
    return len(outbound)


def _is_test_contact(phone: str) -> bool:
    """Deepak's own number is the designated TEST CONTACT: arms to it
    are trial calls (flagged everywhere, exempt from the day guard,
    never counted as prospect attempts)."""
    return normalize_phone(phone or "") == normalize_phone(settings.test_contact_phone)


# Minimum size of a hand-authored override system prompt for the
# override to count as carrying researched context in its own right
# (the Chandra pattern's prompt runs ~5.5k characters; a template
# stub does not approach this).
_OVERRIDE_RESEARCH_MIN_PROMPT = 800


def _override_carries_research(packet: ContextPacket) -> bool:
    """Mechanical substance check for the script-override route of
    the no-blind-calls gate: an override counts as research only when
    its text is ABOUT THIS CONTACT — it names the contact or their
    company — AND its system prompt is a substantive hand-authored
    context, not a stub or a pasted template. Anything less is not
    research, however it is labelled."""
    script = packet.script or {}
    prompt = (script.get("system_prompt") or "").strip()
    if len(prompt) < _OVERRIDE_RESEARCH_MIN_PROMPT:
        return False
    text = "\n".join(
        str(script.get(k) or "") for k in ("greeting", "system_prompt", "voicemail")
    ).lower()
    name = (packet.contact_name or "").strip().lower()
    if name and name in text:
        return True
    company = packet.company or ""
    for sep in ("—", "–", ",", "(", "|", " - "):
        company = company.split(sep)[0]
    company = company.strip().lower()
    return len(company) >= 3 and company in text


def _trial_attempts_used(phone: str) -> int:
    """Trial calls already placed to the test contact (all days) —
    only used to number the next trial; trials have no cap."""
    target = normalize_phone(phone)
    cids = {
        r.get("call_id")
        for r in dayguard.load_history_rows(settings.data_dir)
        if r.get("trial")
        and (r.get("direction") or "") == "outbound"
        and normalize_phone(r.get("phone") or "") == target
        and r.get("call_id")
    }
    return len(cids)


@dataclass
class PendingCall:
    packet: ContextPacket
    amd_result: Optional[str] = None
    twilio_call_sid: Optional[str] = None
    status: str = "queued"
    escalation: Optional[dict] = None
    created_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat(timespec="seconds")
    )
    # The live CallSession, attached by _run_session when the media
    # stream connects — /health reads engine/started-at/outcome from
    # it so the panel sees the call as it is NOW, not as registered.
    session: Optional[object] = None
    # Wall-clock end of the call (ISO + epoch), stamped when the
    # entry reaches a terminal state — completed entries in /health
    # carry real start/end times, never registry archaeology.
    ended_at: Optional[str] = None
    ended_wall: Optional[float] = None
    # Panel stop (live console): Deepak terminated this call from
    # the Command Center — the session flag + history carry it.
    stop_requested: bool = False
    # Deterministic voicemail drop (Nov 3): the session arms the
    # drop (vm_drop_armed + the TwiML <Pause> length) at the moment
    # it redirects the live call here; /voice-vm serves the armed
    # text ONLY for an armed entry. twilio_completed_wall is the
    # /status completed stamp the session's duration rule reads.
    vm_drop_armed: bool = False
    vm_pause_s: float = 0.0
    twilio_completed_wall: Optional[float] = None
    # Machine lane (Nov 3, 2026): set for alert calls only.
    # alert_ctx carries everything the settle path needs (trigger /
    # event ids, account, machine, callback url, attempt);
    # alert_suppress_vm keeps the deterministic drop silent on
    # non-final attempts when the rules say voicemail_on_final.
    alert_ctx: Optional[dict] = None
    alert_suppress_vm: bool = False


pending: dict[str, PendingCall] = {}

# Terminal registry states: anything else is a live call (queued or
# in progress). "ended:<outcome>" is written when a session finishes;
# place-failed / blocked entries never connected.
_TERMINAL_STATUS_PREFIX = "ended:"
_TERMINAL_STATUSES = ("place-failed", "blocked-missing-twilio-config")


def _call_lifecycle(entry: PendingCall) -> dict:
    """One registry entry as an explicit lifecycle state — the model
    the Command Center renders: Queued (armed, not yet connected),
    In progress (media session attached now), Completed (ended, with
    outcome). An ended call is Completed the moment its session
    writes the final status — it never lingers as pending (the Kitz
    regression, Oct 30: the call ended 13:34:50 CT on an engine
    error, yet a 13:35 status read still showed pendingCalls=1
    because the raw registry size was reported)."""
    pkt = entry.packet
    status = entry.status or ""
    session = entry.session
    outcome = None
    if status.startswith(_TERMINAL_STATUS_PREFIX):
        state = "completed"
        outcome = status[len(_TERMINAL_STATUS_PREFIX):] or "Completed"
    elif status in _TERMINAL_STATUSES:
        state = "completed"
        outcome = "Place failed" if status == "place-failed" else "Blocked — missing Twilio config"
    elif session is not None:
        state = "in_progress"
    else:
        state = "queued"
    started_at = entry.created_at
    engine = None
    started_wall = None
    if session is not None:
        engine = getattr(session, "engine_name", None)
        # Wall clock ONLY: session._started_at is monotonic (duration
        # math) — rendering it via fromtimestamp produced the
        # 1970-01-01 epoch bug on completed entries (Oct 30).
        started_wall = getattr(session, "_started_wall", None)
        if started_wall:
            started_at = datetime.fromtimestamp(started_wall, tz=timezone.utc).isoformat(timespec="seconds")
        if state == "completed" and not status.startswith(_TERMINAL_STATUS_PREFIX):
            outcome = getattr(session, "outcome", None) or outcome
    duration_min = None
    if state == "completed" and started_wall and entry.ended_wall:
        duration_min = round(max(0.0, (entry.ended_wall - started_wall) / 60.0), 2)
    # Live console fields (Nov 2): who/what the far end IS right now
    # (AMD verdict, receiver state, voicemail-mode engagement) and
    # the running transcript — tailed from the call's own JSONL,
    # which the recorder appends to and flushes DURING the call, so
    # the panel sees her words as she speaks them, not at hangup.
    amd_result = entry.amd_result or "pending"
    vm_triggered = False
    receiver_state = "ringing" if state != "completed" else "completed"
    segments: list[dict] = []
    if session is not None:
        vm_triggered = bool(getattr(session, "_vm_mode", False))
        if state == "in_progress":
            _rs = getattr(session, "receiver_state", None)
            receiver_state = (
                _rs()
                if callable(_rs)
                else ("talking" if getattr(session, "_engine_ready", False) else "ringing")
            )
            if entry.escalation and entry.escalation.get("outcome") == "connected":
                receiver_state = "bridged"
            segments = tail_transcript_segments(
                settings.data_dir, pkt.call_id, limit=30
            )
        elif state == "completed":
            segments = tail_transcript_segments(
                settings.data_dir, pkt.call_id, limit=80
            )
    return {
        "call_id": pkt.call_id,
        "contact_name": pkt.contact_name,
        "phone": pkt.phone,
        "direction": pkt.direction,
        # Lane marker (Nov 3, 2026): "machine" for machine-lane
        # alert calls / customer inbound, "sdr" for the campaign
        # lane — the panel can tell the two apart in its mirror.
        "lane": "machine" if (pkt.machine_packet or pkt.customer) else "sdr",
        "state": state,
        "status": status,
        "engine": engine,
        "started_at": started_at,
        "ended_at": entry.ended_at if state == "completed" else None,
        "duration_min": duration_min,
        "trial": _is_test_contact(pkt.phone),
        "outcome": outcome,
        "amd_result": amd_result,
        "receiver_state": receiver_state,
        "vm_triggered": vm_triggered,
        "live_transcript": segments,
    }


def _live_calls() -> list[dict]:
    """Queued + In progress entries, oldest first."""
    return [
        view
        for view in (_call_lifecycle(e) for e in pending.values())
        if view["state"] != "completed"
    ]


def _transcript_facts(
    call_id: str,
) -> tuple[Optional[str], Optional[float], Optional[str], bool]:
    """(engine, duration_min, amd_result, vm_triggered) from the
    call's transcript event log, when one exists — the durable truth
    for calls whose registry entry is gone (e.g. after a service
    restart). amd/vm facts come ONLY from events the session itself
    recorded (an "amd" event at connect, an "amd_voicemail_switch"
    event on a mid-call engagement) — nothing is reconstructed after
    the fact, so a call whose AMD verdict was never recorded in its
    own log reports amd_result=None honestly."""
    import glob as _glob
    import json as _json

    engine: Optional[str] = None
    minutes: Optional[float] = None
    amd_result: Optional[str] = None
    vm_triggered = False
    for path in _glob.glob(str(settings.data_dir / "transcripts" / f"*{call_id}.jsonl")):
        try:
            lines = open(path, encoding="utf-8").read().splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                ev = _json.loads(line)
            except ValueError:
                continue
            if ev.get("kind") == "call_started" and ev.get("engine"):
                engine = ev["engine"]
            elif ev.get("kind") == "call_ended" and ev.get("minutes") is not None:
                minutes = float(ev["minutes"])
            elif ev.get("kind") == "amd" and ev.get("answered_by"):
                amd_result = str(ev["answered_by"])
                if amd_result in MACHINE_ANSWERS:
                    vm_triggered = True
            elif ev.get("kind") == "amd_voicemail_switch":
                if ev.get("answered_by"):
                    amd_result = str(ev["answered_by"])
                vm_triggered = True
    return engine, minutes, amd_result, vm_triggered


def _recent_completed() -> list[dict]:
    """Completed calls, newest first — the live registry MERGED with
    today's durable call_history (America/Chicago), deduplicated by
    call_id. The registry alone loses every call the moment the
    service restarts (Oct 30: after the restart, the panel showed
    none of the day's four completed calls, so Deepak could not see
    what had happened). History is the durable truth for outcome and
    times; the registry overlays live detail (engine) when it still
    holds the entry. A history call counts as Completed only when it
    has a terminal (non-"queued") outcome row."""
    by_id: dict[str, dict] = {}
    rows = dayguard.load_history_rows(settings.data_dir)
    today = dayguard.today_outbound_calls(rows)
    # inbound calls today belong in the day's completed truth too
    from datetime import datetime as _dt

    today_ct = _dt.now(dayguard.CT).date()
    grouped_in: dict[str, dict] = {}
    for r in rows:
        if r.get("type") == "correction" or (r.get("direction") or "") != "inbound":
            continue
        cid = r.get("call_id")
        ts = r.get("ts") or ""
        if not cid or not ts or dayguard._ct_date(ts) != today_ct:
            continue
        g = grouped_in.setdefault(
            cid,
            {"call_id": cid, "phone": normalize_phone(r.get("phone") or ""),
             "first_ts": ts, "last_ts": ts, "outcome": "", "trial": False,
             "contact_name": r.get("contact_name") or ""},
        )
        g["first_ts"] = min(g["first_ts"], ts)
        g["last_ts"] = max(g["last_ts"], ts)
        if (r.get("outcome") or "").strip():
            g["outcome"] = r["outcome"]
        if r.get("trial"):
            g["trial"] = True
    inbound_today = grouped_in  # call_id -> summary

    def _history_view(call: dict, direction: str, name: str) -> dict:
        engine, minutes, amd_result, vm_triggered = _transcript_facts(call["call_id"])
        return {
            "call_id": call["call_id"],
            "contact_name": name,
            "phone": call["phone"],
            "direction": direction,
            "state": "completed",
            "status": f"ended:{call['outcome']}",
            "engine": engine,
            "started_at": call["first_ts"],
            "ended_at": call["last_ts"],
            "duration_min": minutes,
            "trial": bool(call.get("trial")),
            "outcome": call["outcome"],
            "amd_result": amd_result,
            "receiver_state": "completed",
            "vm_triggered": vm_triggered,
            "live_transcript": tail_transcript_segments(
                settings.data_dir, call["call_id"], limit=80
            ),
        }

    for phone, calls in today.items():
        for call in calls:
            if call["outcome"] == "queued":
                continue  # unresolved in history; the registry speaks for it
            name = next(
                (r.get("contact_name") for r in rows
                 if r.get("call_id") == call["call_id"] and r.get("contact_name")),
                "",
            )
            by_id[call["call_id"]] = _history_view(call, "outbound", name or "")
    live_ids = {
        e.packet.call_id
        for e in pending.values()
        if _call_lifecycle(e)["state"] != "completed"
    }
    for cid, call in inbound_today.items():
        if cid in by_id or cid in live_ids:
            continue  # a live registry entry speaks for it while it runs
        by_id[cid] = _history_view(call, "inbound", call["contact_name"])

    for view in (_call_lifecycle(e) for e in pending.values()):
        if view["state"] != "completed":
            continue
        existing = by_id.get(view["call_id"])
        if existing is None:
            by_id[view["call_id"]] = view
        else:
            # Same call in both: history owns outcome + times; the
            # registry may add the engine it actually ran on.
            if not existing.get("engine") and view.get("engine"):
                existing["engine"] = view["engine"]
            existing["trial"] = bool(existing.get("trial") or view.get("trial"))
    done = sorted(
        by_id.values(),
        key=lambda v: v.get("ended_at") or v.get("started_at") or "",
        reverse=True,
    )
    return done[:20]

app = FastAPI(title="Vani — Things AI voice agent", version="0.2.0")


# API TOKEN GATE (Nov 3, 2026 — Deepak: "Gate the hosted /calls
# endpoint with a token before any prospect use"). Phase B put this
# service on a public Railway URL, and POST /calls arms real outbound
# calls at Twilio expense — until today a bare curl could place one.
# The call-control routes (POST /calls, POST /calls/{id}/end, /stop,
# /takeover, and POST /admin/restart) therefore require
# `Authorization: Bearer <token>` WHEN
# the VANI_API_TOKEN env var is set in the process environment — the
# hosted deployment sets it (operator copy lives at
# data/hosted_api_token.txt on the VM, chmod 600, never deployed:
# data/ is railwayignored + gitignored). Where the var is UNSET the
# service runs in documented local-trust mode — no gate at all — which
# is how the VM instance keeps serving the Command Center's localhost
# contracts untouched. Twilio webhooks and the read-only GETs are NOT
# gated: Twilio cannot present the token, and /health is the parent
# agent's liveness probe (its metadata exposure is a known, accepted
# residual). Comparison is constant-time (hmac.compare_digest).
def _api_token_gate(request: Request) -> Optional[JSONResponse]:
    expected = os.environ.get("VANI_API_TOKEN") or ""
    if not expected:
        return None  # local-trust mode: no token configured, no gate
    scheme, _, presented = (request.headers.get("authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(
        presented.strip(), expected
    ):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    return None


def _platform_token_gate(request: Request) -> Optional[JSONResponse]:
    """Bearer gate for the PLATFORM routes (Nov 3, 2026 — spec §3):
    the Things Alive IoT Platform's own credential, VANI_PLATFORM_
    TOKEN — deliberately a DIFFERENT secret from the panel/operator
    token: the API token must not unlock the trigger, and the
    platform token must not unlock the admin surface. Same posture
    as the API gate: unset env trusts (local dev / tests); set =
    enforced on every /platform/* write."""
    expected = os.environ.get("VANI_PLATFORM_TOKEN") or ""
    if not expected:
        return None  # local-trust mode: no token configured, no gate
    scheme, _, presented = (request.headers.get("authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(
        presented.strip(), expected
    ):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    return None


# ---------------------------------------------------------------------------
# ADMIN RESTART (Nov 3, 2026 — Deepak: "van start restart and refresh
# buttons are missing"). The Railway Command Center's Restart button
# needs a real revive path on the hosted service, and this is it: the
# endpoint answers 202 FIRST, then — one second later, on a timer
# thread, so the response has flushed — exits the process with code 1.
# The exit code is the mechanism, not a bug: the deployment's restart
# policy is ON_FAILURE (railway.json), so a non-zero exit starts a
# fresh container process, while a clean exit 0 would read as an
# intentional stop and she would stay down. Durable state lives on the
# /data volume and is untouched by a process exit; a call IN FLIGHT at
# restart time is dropped — the accepted cost of an operator restart,
# logged below with the live-call count on every invocation. Gated by
# the same VANI_API_TOKEN as the call controls. The exit and its
# scheduling are module-level functions so the test suite can stub
# them — a suite that really exited would kill itself mid-run.
def _exit_for_restart() -> None:
    """Terminate this process so Railway's ON_FAILURE policy revives it."""
    for handler in logging.getLogger().handlers:
        try:
            handler.flush()
        except Exception:
            pass
    os._exit(1)


def _schedule_restart(delay_s: float = 1.0) -> None:
    timer = threading.Timer(delay_s, _exit_for_restart)
    timer.daemon = True
    timer.start()


@app.post("/admin/restart")
async def admin_restart(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    live = len(_live_calls())
    log.warning(
        "admin restart: /admin/restart invoked — exiting in 1s for "
        "Railway revival; %d live call(s) will be dropped",
        live,
    )
    _schedule_restart()
    return JSONResponse({"status": "restarting"}, status_code=202)


@app.get("/health")
async def health():
    import json as _json

    sync_info = {}
    sync_path = settings.data_dir / "inbound_sync.json"
    if sync_path.exists():
        try:
            sync_info = _json.loads(sync_path.read_text(encoding="utf-8"))
        except Exception:
            sync_info = {}
    return {
        "service": "vani",
        "process_started_at": PROCESS_STARTED_AT,
        "dry_run": DRY_RUN,
        "config": settings.status(),
        "router": router.status(),
        # LIVE call registry, read at request time: pending_calls is
        # the number of calls Queued or In progress RIGHT NOW —
        # completed entries never count (they are listed separately
        # under recent_completed with their outcomes).
        "pending_calls": len(_live_calls()),
        "live_calls": _live_calls(),
        "recent_completed": _recent_completed(),
        "inbound": {
            "contacts_indexed": len(contacts),
            "contacts_stats": contacts.stats,
            "escalation_target_configured": bool(settings.deepak_forward_number),
            "webhook_sync": sync_info,
        },
    }


@app.post("/calls")
async def create_call(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    body = await request.json()
    try:
        packet = ContextPacket.from_dict(body)
    except (ValueError, TypeError) as exc:
        return JSONResponse({"error": f"invalid context packet: {exc}"}, status_code=422)

    # ARMING GATE — NO BLIND CALLS (Deepak, Oct 29; doctrine restated
    # Nov 2: "without research we are not calling the customers
    # blind"). The guarantee lives at INTAKE: the callable list is
    # built Apollo pull → research → only then listed, and the
    # dossier/panel render unresearched contacts pitch-blocked, never
    # armable. This gate is the arm-time BACKSTOP, and it covers
    # EVERY packet type: a customer arm (any number other than the
    # designated test contact) must carry research in a real form —
    #   * a populated packet.research_note (any packet type), or
    #   * a script override that itself embeds researched,
    #     contact-specific context (the Chandra pattern), verified
    #     mechanically by _override_carries_research.
    # A bare or template-only override is NOT research: the blanket
    # override exemption this gate used to carry let a customer call
    # proceed with neither, and the ruling closes it. Trial arms to
    # the test contact are exempt (he is not a customer; trials are
    # how the system is proven). Inbound calls are not armed here.
    if (
        packet.direction == "outbound"
        and not _is_test_contact(packet.phone)
        and not (packet.research_note or "").strip()
        and not _override_carries_research(packet)
    ):
        return JSONResponse(
            {
                "error": (
                    "no research — we don't call customers blind: this arm "
                    "carries no research for the contact. Add the contact's "
                    "dossier research notes (packet.research_note), or arm a "
                    "script override whose text itself embeds researched, "
                    "contact-specific context. The callable list is built "
                    "research-first: Apollo pull, then research, then listed."
                )
            },
            status_code=422,
        )
    if not packet.phone:
        return JSONResponse({"error": "packet.phone (E.164) is required"}, status_code=422)

    # VOICEMAIL-TEXT INTEGRITY GATE (Nov 2, Heather Trombley): her
    # override packet carried a voicemail text whose retry-day slot
    # had rendered blank — "I'll try you again , or reach Deepak at
    # 201-203-1340" — and it armed cleanly, because the completeness
    # gate below exempts script overrides and nothing ever read the
    # text she would speak into a mailbox. Whatever text would be
    # delivered is checked here, for EVERY outbound packet: the
    # override's own voicemail text verbatim, or the standard render
    # (whose retry day is now computed when the packet carries none —
    # see prompts._default_retry_day). An empty-slot artifact
    # refuses the arm before anything is registered.
    if packet.direction == "outbound":
        vm_text = ""
        if packet.script:
            vm_text = (packet.script.get("voicemail") or "").strip()
        else:
            try:
                vm_text = render_voicemail(packet)
            except Exception:
                vm_text = ""
        artifact = voicemail_text_artifact(vm_text) if vm_text else None
        if artifact is not None:
            return JSONResponse(
                {
                    "error": (
                        "voicemail text has an empty slot "
                        f"({artifact!r}) — a template field rendered "
                        "blank, and she would speak the hole into the "
                        "mailbox. Fix the packet (retry_day / "
                        "email_hook) or the override's voicemail text "
                        "before arming this call."
                    )
                },
                status_code=422,
            )

    # ARM COMPLETENESS GATE (Oct 30, after the Kitz arm went out with
    # empty offered times and the wrong attempt number): a STANDARD
    # outbound packet must carry the two meeting times it will offer
    # and the voicemail retry day — she cannot offer "" on a live
    # call. The attempt number is NEVER trusted from the packet: it
    # is derived here from the contact's durable call history, and a
    # contact whose 3 attempts are used up cannot arm at all.
    # Script-override packets are exempt from THIS gate (their own
    # script carries its times; the no-blind-calls gate above is the
    # one that covers them). Dry-run registrations pass
    # through this same gate, so proofs stay honest.
    if packet.direction == "outbound" and not packet.script:
        missing = [
            field
            for field in ("time_a", "time_b", "retry_day")
            if not (getattr(packet, field) or "").strip()
        ]
        if missing:
            return JSONResponse(
                {
                    "error": (
                        "incomplete arm packet: missing "
                        + ", ".join(missing)
                        + ". Add two meeting times (time_a, time_b) and a "
                        "retry day (retry_day) before starting this call."
                    )
                },
                status_code=422,
            )
        if _is_test_contact(packet.phone):
            # Trial call: no prospect attempt cap, ever — trials are
            # how the system itself gets proven before prospects.
            packet.attempt_number = _trial_attempts_used(packet.phone) + 1
        else:
            used = _attempts_used(packet.phone)
            if used >= MAX_ATTEMPTS:
                return JSONResponse(
                    {
                        "error": (
                            f"attempts exhausted for this contact: {used} of "
                            f"{MAX_ATTEMPTS} outbound attempts already used — "
                            "no further calls may be armed."
                        )
                    },
                    status_code=422,
                )
            packet.attempt_number = used + 1

    # Spoken-times timezone: default from the contact record when the
    # arming side didn't set it on the packet.
    if packet.direction == "outbound" and not (packet.prospect_tz or "").strip():
        rec = contacts.lookup(packet.phone)
        if rec is not None and (rec.timezone or "").strip():
            packet.prospect_tz = rec.timezone

    # ONE-CALL-PER-CONTACT-PER-DAY GUARD (Fix C, Deepak, Oct 30 —
    # after Kitz and Remmes each received TWO calls in one day): a
    # contact already dialed today (America/Chicago, durable history
    # — queued/placed and every terminal outcome, including the
    # engine failures, because those calls DID ring) may not be
    # armed again today. Fires before the snapshot, before history,
    # before any telephony: a refused arm leaves no trace anywhere.
    # The TEST CONTACT is exempt — trial calls repeat freely, by
    # design. No other exemption exists, for any number.
    if packet.direction == "outbound" and not _is_test_contact(packet.phone):
        first = dayguard.called_today(
            dayguard.load_history_rows(settings.data_dir), packet.phone
        )
        if first is not None:
            proposals = dayguard.build_proposals()
            return JSONResponse(
                {
                    "error": "already_called_today",
                    "message": dayguard.guard_message(
                        packet.contact_name, first, proposals
                    ),
                    "called_today": {
                        "call_id": first["call_id"],
                        "called_at": first["first_ts"],
                        "outcome": first["outcome"],
                    },
                    "proposals": proposals,
                },
                status_code=422,
            )

    # ENGINE-DOWN GUARD (Oct 30): never arm into silence. When the
    # router has no available engine (all benched or unconfigured),
    # a placed call reaches the contact with nobody able to speak —
    # that is exactly how today's four bad calls happened. Refuse
    # here, before anything is registered or dialed.
    if packet.direction == "outbound" and router.status()["next_engine"] is None:
        return JSONResponse(
            {
                "error": (
                    "no_engine_available: Engine down — every conversation "
                    "engine is benched or unconfigured, so a call placed now "
                    "would reach the contact in silence. Restart the session "
                    "before arming."
                )
            },
            status_code=422,
        )

    call_id = uuid.uuid4().hex[:12]
    packet.call_id = call_id
    entry = PendingCall(packet=packet)
    pending[call_id] = entry

    # Armed-script snapshot: logged for EVERY armed call (dry-run
    # included, flagged as such) before anything is dialed, so the
    # version she was armed with — as-displayed or Deepak-edited —
    # is on the record against this call_id.
    _append_armed_script(packet, call_id)

    if DRY_RUN:
        entry.status = "dry-run-registered"
        return {"call_id": call_id, "status": entry.status}

    # Durable attempt registry — inbound caller recognition reads this.
    append_call_history(
        settings.data_dir,
        {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "call_id": call_id,
            "direction": packet.direction,
            "phone": packet.phone,
            "contact_name": packet.contact_name,
            "company": packet.company,
            "title": packet.title,
            "track": packet.track,
            "email_hook": packet.email_hook,
            "research_note": packet.research_note,
            "audience_lane": packet.lane,
            "step_number": packet.step_number,
            "attempt_number": packet.attempt_number,
            "trial": _is_test_contact(packet.phone),
            "outcome": "queued",
        },
    )
    _refresh_contacts_store()

    cfg = settings.status()
    if not cfg["twilio_configured"] or not cfg["public_base_url_set"]:
        entry.status = "blocked-missing-twilio-config"
        return JSONResponse(
            {
                "call_id": call_id,
                "status": entry.status,
                "error": "Twilio credentials / PUBLIC_BASE_URL not configured; call not placed.",
            },
            status_code=503,
        )
    try:
        entry.twilio_call_sid = await place_outbound_call(settings, packet.phone, call_id)
        entry.status = "placed"
    except Exception as exc:
        entry.status = "place-failed"
        return JSONResponse(
            {"call_id": call_id, "status": entry.status, "error": str(exc)},
            status_code=502,
        )
    return {"call_id": call_id, "status": entry.status, "twilio_call_sid": entry.twilio_call_sid}


@app.post("/calls/{call_id}/end")
async def end_call(call_id: str, request: Request):
    """End a Queued registration that never connected (dry-run arms,
    stale queues) so it leaves the live pending count and lands in
    Completed. A call with a live media session attached is NOT
    ended here — hanging up a connected call is a deliberate act on
    the call itself, not a registry cleanup (409)."""
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    entry = pending.get(call_id)
    if entry is None:
        return JSONResponse({"error": f"unknown call_id: {call_id}"}, status_code=404)
    if _call_lifecycle(entry)["state"] == "completed":
        return {"call_id": call_id, **_call_lifecycle(entry)}
    if entry.session is not None:
        return JSONResponse(
            {"error": "call is in progress (media session attached); not ended from the registry"},
            status_code=409,
        )
    try:
        body = await request.json()
    except Exception:
        body = {}
    outcome = (body or {}).get("outcome") or "Cleared — registration ended"
    entry.status = f"ended:{outcome}"
    entry.ended_wall = time.time()
    entry.ended_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    return {"call_id": call_id, **_call_lifecycle(entry)}


@app.post("/calls/{call_id}/stop")
async def stop_call(call_id: str, request: Request):
    """LIVE STOP (Command Center live console, Nov 2): terminate a
    live Twilio call NOW — mid-conversation or mid-voicemail-delivery
    alike — and record the truth: "Stopped from the panel by Deepak".
    Separate from /calls/{id}/end (queued registrations only): this
    path requires a live session and/or a Twilio CallSid, ends the
    call at the carrier, and is idempotent (a second press on an
    ended call reports already_ended and changes nothing)."""
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    entry = pending.get(call_id)
    if entry is None:
        return JSONResponse({"error": f"unknown call_id: {call_id}"}, status_code=404)
    view = _call_lifecycle(entry)
    if view["state"] == "completed":
        return {"call_id": call_id, "ok": True, "already_ended": True, **view}
    if entry.stop_requested:
        return {
            "call_id": call_id, "ok": True, "already_ended": False,
            "stop_requested": True, **view,
        }
    session = entry.session
    if session is None and not entry.twilio_call_sid:
        return JSONResponse(
            {
                "error": (
                    "call is only queued — no live session or Twilio call to stop; "
                    "end the registration via POST /calls/{id}/end instead"
                )
            },
            status_code=409,
        )
    entry.stop_requested = True
    if session is not None:
        session.request_panel_stop()
    hangup_error = None
    if entry.twilio_call_sid:
        try:
            await hangup_call(settings, entry.twilio_call_sid)
        except Exception as exc:
            hangup_error = str(exc)
            log.error("panel stop hangup failed for call %s: %s", call_id, exc)
    if session is None:
        # Placed but the media stream never attached (still ringing):
        # the carrier leg is terminated above, so the registry entry
        # is terminal now — stamp it, no session will ever finalize it.
        entry.status = f"ended:{OUTCOME_PANEL_STOP}"
        entry.ended_wall = time.time()
        entry.ended_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        append_call_history(
            settings.data_dir,
            {
                "ts": entry.ended_at,
                "call_id": call_id,
                "direction": entry.packet.direction,
                "phone": entry.packet.phone,
                "contact_name": entry.packet.contact_name,
                "company": entry.packet.company,
                "track": entry.packet.track,
                "email_hook": entry.packet.email_hook,
                "trial": _is_test_contact(entry.packet.phone),
                "outcome": OUTCOME_PANEL_STOP,
            },
        )
        if entry.alert_ctx is not None:
            # A machine-lane alert call stopped before its session
            # attached settles here (Nov 3, 2026): ledger + outcome
            # callback, exactly as a session-ended settle would.
            asyncio.create_task(
                _settle_alert_outcome(
                    entry,
                    OUTCOME_PANEL_STOP,
                    call_id=call_id,
                    duration_s=0.0,
                    spoke=False,
                )
            )
    return {
        "call_id": call_id,
        "ok": True,
        "already_ended": False,
        "stop_requested": True,
        "hangup_error": hangup_error,
        **_call_lifecycle(entry),
    }


@app.post("/calls/{call_id}/takeover")
async def takeover_call(call_id: str, request: Request):
    """TAKE OVER (Command Center live console, Nov 2): Deepak takes
    the live call himself. Runs the EXISTING escalation machinery
    with the panel_takeover trigger — Vani speaks the bridge line,
    the call redirects to /dial-bridge (callerId = the 817 number),
    and the takeover + dial result land in escalations.jsonl and the
    call record in the same shapes as a tool-triggered escalation.
    Refused (409) when there is nothing to take over: no live
    session, a voicemail receiver, or a bridge already in flight."""
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    entry = pending.get(call_id)
    if entry is None:
        return JSONResponse({"error": f"unknown call_id: {call_id}"}, status_code=404)
    view = _call_lifecycle(entry)
    if view["state"] == "completed":
        return JSONResponse({"error": "the call has already ended"}, status_code=409)
    session = entry.session
    if session is None:
        return JSONResponse(
            {"error": "no live session to take over yet"}, status_code=409
        )
    if view["receiver_state"] in ("voicemail", "voicemail_delivering"):
        return JSONResponse(
            {
                "error": (
                    "the receiver is a voicemail — there is no one to take over from"
                )
            },
            status_code=409,
        )
    if view["receiver_state"] == "bridged":
        return JSONResponse(
            {"error": "this call is already bridged to Deepak"}, status_code=409
        )
    ok, reason = await session.request_panel_takeover()
    if not ok:
        return JSONResponse({"error": reason}, status_code=409)
    return {"call_id": call_id, "ok": True, **_call_lifecycle(entry)}


@app.post("/voice")
async def voice(request: Request):
    call_id = request.query_params.get("call_id", "")
    twiml = build_stream_twiml(settings.public_base_url, call_id)
    return PlainTextResponse(twiml, media_type="text/xml")


@app.api_route("/voice-vm", methods=["GET", "POST"])
async def voice_vm(request: Request):
    """The deterministic voicemail drop (Nov 3). When a session's
    AMD verdict says a machine answered, the session redirects the
    live call here once the mailbox greeting has ended; Twilio's
    own <Say> speaks the armed voicemail text — the script
    override's own text verbatim when one is armed, else the
    standard render (the same integrity-gated source the arm
    carried) — and hangs up. The drop never runs through the
    conversation engine: six Nov 2–3 drops died on model
    dependence, and the one message that reliably landed that week
    (Jeremy Winterrowd's fallback line) arrived by exactly this
    redirect road.

    The text is served ONLY for a call the session has armed for a
    drop (entry.vm_drop_armed): unknown, unarmed, or inbound ids
    get a hangup-only response, so this public URL can never be
    used as a text-to-speech oracle."""
    call_id = request.query_params.get("call_id", "")
    entry = pending.get(call_id)
    if entry is None or not entry.vm_drop_armed or entry.packet.direction == "inbound":
        log.warning(
            "voice-vm fetch for unknown/unarmed call_id %r — hangup-only TwiML",
            call_id,
        )
        return PlainTextResponse(build_vm_twiml(""), media_type="text/xml")
    pkt = entry.packet
    if pkt.script and pkt.script.get("voicemail"):
        text = pkt.script["voicemail"]
    elif pkt.machine_packet:
        # Machine lane: the drop speaks the packet-composed ALERT
        # text (spec §3.5) — never the SDR campaign voicemail.
        text = render_alert_voicemail(pkt.machine_packet, settings.twilio_number)
    else:
        text = render_voicemail(pkt)
    log.info(
        "voice-vm drop served for call %s (%d chars, pause %.0fs)",
        call_id, len(text), entry.vm_pause_s,
    )
    return PlainTextResponse(
        build_vm_twiml(text, pause_s=entry.vm_pause_s), media_type="text/xml"
    )


@app.api_route("/voice-fallback", methods=["GET", "POST"])
async def voice_fallback(request: Request):
    """Engine-independent failure line. Sessions that cannot start
    any conversation engine redirect the live call here; Twilio's
    own <Say> speaks the apology and the call ends cleanly — the
    caller never sits in dead air (Oct 29 silence guard)."""
    log.warning(
        "Fallback line played for call %s",
        request.query_params.get("call_id", "?"),
    )
    return PlainTextResponse(
        build_fallback_twiml(ENGINE_UNAVAILABLE_LINE), media_type="text/xml"
    )


# ---------------------------------------------------------------------------
# MACHINE LANE (Nov 3, 2026 — Deepak: "build the pipeline for machine
# on things alive iot platform"). Spec: ThingsAlive_Vani_MachineLane_
# Spec_20261103.md. The platform pushes a trigger; Vani evaluates the
# route rules (vani/machine_lane.py), dials through the SAME outbound
# machinery as the SDR lane with a machine packet, drops a packet-
# composed voicemail through the deterministic <Say> path, and
# reports the outcome back to the platform. Alert calls keep their
# own ledger (data/alert_calls.jsonl) and never consume SDR
# attempts; deferred triggers and retries ride the scheduler loop at
# the bottom of this section.
# ---------------------------------------------------------------------------


async def _fire_alert_callback(ctx: dict, payload: dict) -> None:
    """POST the §3.4 outcome payload to the trigger's callback URL
    (request override, else the account's registered URL). Fire-and-
    forget with one bounded retry inside post_outcome_callback; the
    result lands in the alert ledger either way — a callback that
    never lands is visible, never silent."""
    url = ctx.get("callback_url") or ""
    if not url:
        return
    ok = await post_outcome_callback(url, payload)
    machine.ledger.append(
        {
            "trigger_id": ctx.get("trigger_id"),
            "event_id": ctx.get("event_id"),
            "account_id": ctx.get("account_id"),
            "machine_id": ctx.get("machine_id"),
            "state": "callback",
            "outcome": payload.get("outcome"),
            # Which attempt this callback was for, so a replay of a
            # refused one (scripts/replay_outcome_callbacks.py) can tell
            # two attempts with the same outcome apart.
            "call_id": payload.get("call_id"),
            "attempt": payload.get("attempt"),
            "callback_ok": ok,
            "callback_url": url,
        }
    )
    if not ok:
        log.error(
            "alert outcome callback failed for event %s (outcome %s)",
            ctx.get("event_id"),
            payload.get("outcome"),
        )


def _alert_callback_payload(ctx: dict, *, call_id: str, outcome: str, summary: str,
                            duration_s: float, attempt: int, called_at: str) -> dict:
    """The §3.4 payload, exactly: the platform dedupes on event_id."""
    return {
        "event_id": ctx.get("event_id"),
        "call_id": call_id,
        "account_id": ctx.get("account_id"),
        "machine_id": ctx.get("machine_id"),
        "outcome": outcome,
        "summary": summary,
        "duration_s": duration_s,
        "attempt": attempt,
        "called_at": called_at,
    }


async def _settle_alert_outcome(entry: PendingCall, session_outcome: str, *,
                                call_id: str, duration_s: float, spoke: bool) -> str:
    """Settle one alert call attempt: map the session outcome to the
    §3.4 enum, write the ledger row, fire the outcome callback, and
    schedule the retry (same scheduler mechanism as deferrals) when
    the enum is retryable and attempts remain. Returns the enum."""
    ctx = entry.alert_ctx or {}
    attempt = int(ctx.get("attempt") or 1)
    enum = map_session_outcome(session_outcome, spoke=spoke)
    summary = outcome_summary(
        enum, session_outcome, attempt=attempt, machine_name=ctx.get("machine_name") or ""
    )
    machine.ledger.append(
        {
            "trigger_id": ctx.get("trigger_id"),
            "event_id": ctx.get("event_id"),
            "account_id": ctx.get("account_id"),
            "machine_id": ctx.get("machine_id"),
            "state": "settled",
            "call_id": call_id,
            "attempt": attempt,
            "outcome": enum,
            "session_outcome": session_outcome,
            "summary": summary,
            "duration_s": duration_s,
        }
    )
    payload = _alert_callback_payload(
        ctx,
        call_id=call_id,
        outcome=enum,
        summary=summary,
        duration_s=duration_s,
        attempt=attempt,
        called_at=entry.created_at,
    )
    asyncio.create_task(_fire_alert_callback(ctx, payload))
    rules = machine.rules.load()["rules"]
    retry_cfg = rules.get("retry") or {}
    if enum in ("no_answer", "voicemail_not_delivered") and attempt < int(
        retry_cfg.get("max_attempts") or 1
    ):
        gap = int(retry_cfg.get("gap_minutes") or 45)
        due = datetime.now(timezone.utc) + timedelta(minutes=gap)
        machine.ledger.append(
            {
                "trigger_id": ctx.get("trigger_id"),
                "event_id": ctx.get("event_id"),
                "account_id": ctx.get("account_id"),
                "machine_id": ctx.get("machine_id"),
                "state": "deferred",
                "reason": f"retry — attempt {attempt + 1} after {enum}",
                "due_at": due.isoformat(timespec="seconds"),
                "attempt": attempt + 1,
                "ctx": ctx.get("redial_ctx"),
            }
        )
        log.info(
            "alert trigger %s: attempt %d ended %s — retry due %s",
            ctx.get("trigger_id"), attempt, enum, due.isoformat(timespec="seconds"),
        )
    return enum


async def _settle_alert_call(entry: PendingCall, session) -> None:
    """Settle hook for a session-ended alert call (called from
    _run_session): spoke = the customer actually said something on
    the transcript; duration from the lifecycle view."""
    call_id = entry.packet.call_id
    view = _call_lifecycle(entry)
    duration_s = round(float(view.get("duration_min") or 0.0) * 60.0, 1)
    segments = tail_transcript_segments(settings.data_dir, call_id, limit=80)
    spoke = any(s.get("role") == "prospect" for s in segments)
    await _settle_alert_outcome(
        entry,
        getattr(session, "outcome", "") or "",
        call_id=call_id,
        duration_s=duration_s,
        spoke=spoke,
    )


async def _dial_alert(*, trigger_id: str, event_id: str, account: dict, phone: str,
                      machine_d: dict, trigger_d: dict, context_d: dict,
                      callback_url: str, language: str, attempt: int) -> dict:
    """Place one alert call attempt through the existing outbound
    machinery. Returns {call_id, placed, dry_run, error}. Infra
    failures (no Twilio config, place error) settle immediately
    with the failed outcome + callback — the platform hears about
    them the same way it hears about completed calls."""
    # Greet whoever is on the number being dialled, not the account's
    # first contact (a number can carry its own contact_name).
    account = machine.registry.seen_from(account, phone)
    rules = machine.rules.load()["rules"]
    retry_cfg = rules.get("retry") or {}
    max_attempts = int(retry_cfg.get("max_attempts") or 1)
    # The deterministic drop stays silent unless this is the final
    # attempt AND the rules allow a final-attempt voicemail.
    suppress_vm = bool(retry_cfg.get("voicemail_on_final")) and attempt < max_attempts
    if not retry_cfg.get("voicemail_on_final"):
        suppress_vm = False
    call_id = uuid.uuid4().hex[:12]
    time_a, time_b = next_offered_times()
    contact_name = account.get("contact_name") or ""
    mp = {
        "account_id": account.get("account_id"),
        "account_name": account.get("account_name"),
        "contact_name": contact_name,
        "contact_name_first": contact_name.split()[0] if contact_name else "",
        "machine": machine_d,
        "trigger": trigger_d,
        "context": context_d,
        # The account's latest pushed update, so the call can answer about
        # any of their machines, not only the one it rang about.
        "account_snapshot": machine.snapshots.get(account.get("account_id") or ""),
        # The platform's own id for this alert: ask_platform sends it
        # so an answer on this call is about this alert.
        "event_id": event_id,
        "time_a": time_a,
        "time_b": time_b,
    }
    packet = ContextPacket(
        contact_name=contact_name or "Customer",
        company=account.get("account_name") or "Customer account",
        track="MI",
        phone=phone,
        direction="outbound",
        attempt_number=min(attempt, 3),
        language=language or account.get("language") or "",
        time_a=time_a,
        time_b=time_b,
        machine_packet=mp,
    )
    packet.call_id = call_id
    packet.validate()
    redial_ctx = {
        "account_id": account.get("account_id"),
        "phone": phone,
        "machine": machine_d,
        "trigger": trigger_d,
        "context": context_d,
        "callback_url": callback_url,
        "language": language,
        "event_id": event_id,
    }
    entry = PendingCall(packet=packet)
    entry.alert_ctx = {
        "trigger_id": trigger_id,
        "event_id": event_id,
        "account_id": account.get("account_id"),
        "machine_id": machine_d.get("machine_id"),
        "machine_name": machine_d.get("name"),
        "callback_url": callback_url,
        "attempt": attempt,
        "redial_ctx": redial_ctx,
    }
    entry.alert_suppress_vm = suppress_vm
    pending[call_id] = entry
    _append_armed_script(packet, call_id)
    machine.ledger.append(
        {
            "trigger_id": trigger_id,
            "event_id": event_id,
            "account_id": account.get("account_id"),
            "machine_id": machine_d.get("machine_id"),
            "state": "dialing",
            "call_id": call_id,
            "attempt": attempt,
            "phone": phone,
        }
    )
    if DRY_RUN:
        entry.status = "dry-run-registered"
        machine.ledger.append(
            {
                "trigger_id": trigger_id,
                "event_id": event_id,
                "account_id": account.get("account_id"),
                "machine_id": machine_d.get("machine_id"),
                "state": "dry_run",
                "call_id": call_id,
                "attempt": attempt,
            }
        )
        log.info("DRY RUN: alert call %s registered, not dialed", call_id)
        return {"call_id": call_id, "placed": False, "dry_run": True, "error": None}
    append_call_history(
        settings.data_dir,
        {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "call_id": call_id,
            "direction": "outbound",
            "phone": phone,
            "contact_name": packet.contact_name,
            "company": packet.company,
            "track": "MI",
            "email_hook": "",
            "trial": _is_test_contact(phone),
            "outcome": "queued",
            "lane": "machine",
            "account_id": account.get("account_id"),
            "machine_id": machine_d.get("machine_id"),
        },
    )
    _cfg = settings.status()
    if not _cfg["twilio_configured"] or not _cfg["public_base_url_set"]:
        entry.status = "blocked-missing-twilio-config"
        await _settle_alert_outcome(
            entry,
            "Blocked — missing Twilio config",
            call_id=call_id,
            duration_s=0.0,
            spoke=False,
        )
        return {"call_id": call_id, "placed": False, "dry_run": False,
                "error": "missing Twilio configuration or public base URL"}
    try:
        entry.twilio_call_sid = await place_outbound_call(settings, phone, call_id)
        entry.status = "placed"
        log.info(
            "Alert call placed: %s -> %s (account %s, machine %s, attempt %d)",
            call_id, phone, account.get("account_id"),
            machine_d.get("machine_id"), attempt,
        )
        return {"call_id": call_id, "placed": True, "dry_run": False, "error": None}
    except Exception as exc:
        entry.status = "place-failed"
        log.error("Alert call place failed for %s: %s", call_id, exc)
        await _settle_alert_outcome(
            entry, "Place failed", call_id=call_id, duration_s=0.0, spoke=False
        )
        return {"call_id": call_id, "placed": False, "dry_run": False, "error": str(exc)}


async def process_due_alerts(now: Optional[datetime] = None) -> int:
    """Fire every deferred alert trigger whose window has opened.
    The scheduler loop calls this every 20s; the rules are re-
    evaluated at fire time against the CURRENT registry + rules, so
    an opt-out or a tightened cap landed after the deferral is
    honored, not bypassed. Returns how many triggers were dialed."""
    now = now or datetime.now(timezone.utc)
    fired = 0
    for trigger_id, row in machine.ledger.trigger_states().items():
        if row.get("state") != "deferred":
            continue
        due_raw = row.get("due_at") or ""
        try:
            due = datetime.fromisoformat(str(due_raw).replace("Z", "+00:00"))
        except ValueError:
            continue
        if due.tzinfo is None:
            due = due.replace(tzinfo=timezone.utc)
        if due > now:
            continue
        ctx = row.get("ctx") or {}
        account = machine.registry.get(
            ctx.get("account_id") or row.get("account_id") or ""
        )
        attempt = int(row.get("attempt") or 1)
        base = {
            "trigger_id": trigger_id,
            "event_id": row.get("event_id"),
            "account_id": row.get("account_id"),
            "machine_id": row.get("machine_id"),
        }
        if account is None:
            machine.ledger.append(
                {**base, "state": "suppressed",
                 "policy_outcome": "suppressed_by_policy",
                 "reason": "account no longer registered"}
            )
            continue
        rules = machine.rules.load()["rules"]
        severity = str((ctx.get("trigger") or {}).get("severity") or "warning")
        m_dials, a_dials = machine.ledger.dial_counts(
            account, row.get("machine_id") or "", now
        )
        decision = evaluate_trigger(
            rules, account, severity, now,
            machine_dials_today=m_dials, account_dials_today=a_dials,
        )
        if decision["action"] == "dial":
            result = await _dial_alert(
                trigger_id=trigger_id,
                event_id=row.get("event_id") or "",
                account=account,
                phone=ctx.get("phone") or machine.registry.primary_number(account) or "",
                machine_d=ctx.get("machine") or {},
                trigger_d=ctx.get("trigger") or {},
                context_d=ctx.get("context") or {},
                callback_url=ctx.get("callback_url") or account.get("callback_url") or "",
                language=ctx.get("language") or "",
                attempt=attempt,
            )
            if result["placed"] or result["dry_run"]:
                fired += 1
        elif decision["action"] == "defer":
            machine.ledger.append(
                {**base, "state": "deferred", "reason": decision["reason"],
                 "due_at": decision["due_at"], "attempt": attempt, "ctx": ctx}
            )
        else:
            machine.ledger.append(
                {**base,
                 "state": "held" if decision["action"] == "hold" else "suppressed",
                 "policy_outcome": decision["policy_outcome"],
                 "reason": decision["reason"]}
            )
            cb_ctx = {
                "trigger_id": trigger_id,
                "event_id": row.get("event_id"),
                "account_id": account.get("account_id"),
                "machine_id": row.get("machine_id"),
                "callback_url": ctx.get("callback_url") or account.get("callback_url") or "",
            }
            payload = _alert_callback_payload(
                cb_ctx,
                call_id=trigger_id,
                outcome=decision["policy_outcome"],
                summary=outcome_summary(
                    decision["policy_outcome"], decision["reason"],
                    attempt=attempt,
                    machine_name=(ctx.get("machine") or {}).get("name") or "",
                ),
                duration_s=0.0,
                attempt=attempt,
                called_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
            )
            asyncio.create_task(_fire_alert_callback(cb_ctx, payload))
    return fired


_alert_scheduler_task: Optional[asyncio.Task] = None


async def _alert_scheduler_loop() -> None:
    """The due-check loop: deferred alert triggers (business-hours
    deferrals + unanswered retries) fire when their window opens.
    20s cadence; a failure inside one pass is logged and the loop
    lives on — a dead scheduler would strand deferred alerts
    silently, which is the one failure this lane must not have."""
    while True:
        try:
            await process_due_alerts()
        except Exception:
            log.exception("alert scheduler pass failed")
        await asyncio.sleep(20)


@app.on_event("startup")
async def _start_alert_scheduler() -> None:
    global _alert_scheduler_task
    if _alert_scheduler_task is None:
        _alert_scheduler_task = asyncio.create_task(_alert_scheduler_loop())


# --- Machine lane: admin surface (panel/operator token) ---------------------


@app.get("/admin/customers")
async def admin_customers_list(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    return {"accounts": machine.registry.list_accounts()}


@app.get("/admin/customers/{account_id}")
async def admin_customers_get(account_id: str, request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    account = machine.registry.get(account_id)
    if account is None:
        return JSONResponse({"error": f"unknown account_id: {account_id}"}, status_code=404)
    return account


@app.post("/admin/customers")
async def admin_customers_create(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "request body must be JSON"}, status_code=422)
    try:
        account = machine.registry.create(body or {})
    except RegistryError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    return JSONResponse(account, status_code=201)


@app.put("/admin/customers/{account_id}")
async def admin_customers_update(account_id: str, request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "request body must be JSON"}, status_code=422)
    try:
        account = machine.registry.update(account_id, body or {})
    except RegistryError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    if account is None:
        return JSONResponse({"error": f"unknown account_id: {account_id}"}, status_code=404)
    return account


@app.get("/admin/machine-rules")
async def admin_machine_rules_get(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    return machine.rules.load()


@app.put("/admin/machine-rules")
async def admin_machine_rules_put(request: Request):
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "request body must be JSON"}, status_code=422)
    rules_doc = (body or {}).get("rules", body)
    try:
        saved = machine.rules.save(rules_doc or {})
    except RegistryError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    return saved


# --- Machine lane: platform surface (platform token) ------------------------


@app.post("/platform/alert-call")
async def platform_alert_call(request: Request):
    """The §3 trigger contract. The platform POSTs when an alert
    fires; Vani owns everything after acceptance. event_id is the
    idempotency key: a duplicate returns 200 with the original
    call reference and never dials twice."""
    denied = _platform_token_gate(request)
    if denied is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "request body must be JSON"}, status_code=422)
    body = body or {}
    event_id = str(body.get("event_id") or "").strip()
    if not event_id:
        return JSONResponse({"error": "event_id is required"}, status_code=422)
    account_id = str(body.get("account_id") or "").strip()
    if not account_id:
        return JSONResponse({"error": "account_id is required"}, status_code=422)
    account = machine.registry.get(account_id)
    if account is None:
        return JSONResponse(
            {"error": f"unknown account_id: {account_id} — register the account first"},
            status_code=422,
        )
    machine_d = body.get("machine") or {}
    if not isinstance(machine_d, dict) or not machine_d.get("machine_id") or not machine_d.get("name"):
        return JSONResponse(
            {"error": "machine {machine_id, name} is required"}, status_code=422
        )
    trigger_in = body.get("trigger") or {}
    if not isinstance(trigger_in, dict):
        return JSONResponse({"error": "trigger must be an object"}, status_code=422)
    kind = str(trigger_in.get("kind") or "alert")
    if kind not in ("alert", "trigger_action"):
        return JSONResponse(
            {"error": "trigger.kind must be 'alert' or 'trigger_action'"}, status_code=422
        )
    severity = str(trigger_in.get("severity") or "").strip().lower()
    if severity not in ("critical", "warning", "info"):
        return JSONResponse(
            {"error": "trigger.severity must be one of critical | warning | info "
                      "(map the platform's severity scale to these three — spec §8)"},
            status_code=422,
        )
    context_d = body.get("context")
    if not isinstance(context_d, dict):
        return JSONResponse(
            {"error": "context (the machine packet) is required"}, status_code=422
        )
    # account_id is authoritative; customer_phone is a cross-check
    # only — a disagreement is a contract error (422), never a
    # silent re-route (spec §3).
    phone = ""
    if body.get("customer_phone"):
        phone = normalize_phone(str(body["customer_phone"]))
        registered = {
            n.get("number") for n in account.get("registered_numbers") or []
        }
        if phone not in registered:
            return JSONResponse(
                {"error": "customer_phone is not a registered number for this account"},
                status_code=422,
            )
    if not phone:
        phone = machine.registry.primary_number(account) or ""
    if not phone:
        return JSONResponse(
            {"error": "account has no registered number to call"}, status_code=422
        )
    # Idempotency: the first ledger row for this event is the
    # anchor — a re-POST returns the original disposition.
    first = machine.ledger.find_by_event(event_id, account_id)
    if first is not None:
        trigger_id = first.get("trigger_id")
        call_id = None
        for row in machine.ledger.rows():
            if row.get("trigger_id") == trigger_id and row.get("call_id"):
                call_id = row["call_id"]
                break
        return JSONResponse(
            {"status": "duplicate", "event_id": event_id,
             "call_id": call_id or trigger_id, "trigger_id": trigger_id},
            status_code=200,
        )
    title = (
        str(trigger_in.get("title") or "").strip()
        or str(context_d.get("alert_title") or context_d.get("title") or "").strip()
        or f"{severity} alert on {machine_d.get('name')}"
    )
    if _packet_context_lines(context_d) == EMPTY_PACKET_LINE:
        # The 8 Dec failure mode: a packet whose fields Vani does not
        # read arms a call that knows only the alert's title. Loud in
        # the log, so it never again looks like a normal call.
        log.warning(
            "alert trigger %s for %s: the packet's context renders EMPTY — "
            "fields received: %s", event_id, machine_d.get("machine_id"),
            sorted(context_d.keys()),
        )
    trigger_d = {
        "kind": kind,
        "severity": severity,
        "fired_at": str(trigger_in.get("fired_at") or ""),
        "title": title,
    }
    callback_url = str(body.get("callback_url") or account.get("callback_url") or "")
    language = str(body.get("language") or account.get("language") or "")
    trigger_id = uuid.uuid4().hex[:12]
    machine.ledger.append(
        {
            "trigger_id": trigger_id,
            "event_id": event_id,
            "account_id": account_id,
            "machine_id": machine_d.get("machine_id"),
            "state": "received",
            "severity": severity,
            "phone": phone,
        }
    )
    now = datetime.now(timezone.utc)
    rules = machine.rules.load()["rules"]
    m_dials, a_dials = machine.ledger.dial_counts(
        account, machine_d.get("machine_id") or "", now
    )
    decision = evaluate_trigger(
        rules, account, severity, now,
        machine_dials_today=m_dials, account_dials_today=a_dials,
    )
    redial_ctx = {
        "account_id": account_id,
        "phone": phone,
        "machine": machine_d,
        "trigger": trigger_d,
        "context": context_d,
        "callback_url": callback_url,
        "language": language,
        "event_id": event_id,
    }
    base = {"trigger_id": trigger_id, "event_id": event_id}
    if decision["action"] == "dial":
        result = await _dial_alert(
            trigger_id=trigger_id, event_id=event_id, account=account, phone=phone,
            machine_d=machine_d, trigger_d=trigger_d, context_d=context_d,
            callback_url=callback_url, language=language, attempt=1,
        )
        if result["dry_run"]:
            return JSONResponse(
                {**base, "call_id": result["call_id"], "status": "dry_run",
                 "disposition": "dialed (dry run — registered, not dialed)"},
                status_code=202,
            )
        if result["placed"]:
            return JSONResponse(
                {**base, "call_id": result["call_id"], "status": "queued",
                 "disposition": "dialed"},
                status_code=202,
            )
        return JSONResponse(
            {**base, "call_id": result["call_id"], "status": "failed",
             "disposition": "failed", "error": result["error"]},
            status_code=202,
        )
    if decision["action"] == "defer":
        machine.ledger.append(
            {
                "trigger_id": trigger_id, "event_id": event_id,
                "account_id": account_id, "machine_id": machine_d.get("machine_id"),
                "state": "deferred", "reason": decision["reason"],
                "due_at": decision["due_at"], "attempt": 1, "ctx": redial_ctx,
            }
        )
        log.info(
            "alert trigger %s deferred: %s (due %s)",
            trigger_id, decision["reason"], decision["due_at"],
        )
        return JSONResponse(
            {**base, "call_id": None, "status": "deferred",
             "disposition": "deferred", "reason": decision["reason"],
             "retry_at": decision["due_at"]},
            status_code=202,
        )
    # hold / suppress — terminal at evaluation; the platform still
    # gets its outcome callback so the disposition is never silent.
    machine.ledger.append(
        {
            "trigger_id": trigger_id, "event_id": event_id,
            "account_id": account_id, "machine_id": machine_d.get("machine_id"),
            "state": "held" if decision["action"] == "hold" else "suppressed",
            "policy_outcome": decision["policy_outcome"],
            "reason": decision["reason"],
        }
    )
    cb_ctx = {
        "trigger_id": trigger_id, "event_id": event_id, "account_id": account_id,
        "machine_id": machine_d.get("machine_id"), "callback_url": callback_url,
    }
    payload = _alert_callback_payload(
        cb_ctx, call_id=trigger_id, outcome=decision["policy_outcome"],
        summary=outcome_summary(
            decision["policy_outcome"], decision["reason"],
            attempt=1, machine_name=machine_d.get("name") or "",
        ),
        duration_s=0.0, attempt=1, called_at=now.isoformat(timespec="seconds"),
    )
    asyncio.create_task(_fire_alert_callback(cb_ctx, payload))
    return JSONResponse(
        {**base, "call_id": None, "status": decision["policy_outcome"],
         "disposition": decision["action"], "reason": decision["reason"]},
        status_code=202,
    )


@app.post("/platform/account-snapshot")
async def platform_account_snapshot(request: Request):
    """Spec §4.1 Option A (v1): the platform PUSHES an account
    snapshot on material change; the inbound account review speaks
    from the newest one and states its generated_at honestly."""
    denied = _platform_token_gate(request)
    if denied is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "request body must be JSON"}, status_code=422)
    body = body or {}
    account_id = str(body.get("account_id") or "").strip()
    if not account_id or machine.registry.get(account_id) is None:
        return JSONResponse(
            {"error": f"unknown account_id: {account_id or '(missing)'}"},
            status_code=422,
        )
    machines_in = body.get("machines")
    if machines_in is not None and not isinstance(machines_in, list):
        return JSONResponse({"error": "machines must be a list"}, status_code=422)
    saved = machine.snapshots.save(
        account_id,
        {
            "generated_at": str(body.get("generated_at") or ""),
            "machines": machines_in or [],
        },
    )
    return {"ok": True, "account_id": account_id, "received_at": saved["received_at"]}


# --- Machine lane: aggregated admin status -----------------------------------


@app.get("/admin/status")
async def admin_status(request: Request):
    """One read for the Command Center's Admin tab (Nov 3, 2026):
    Twilio (live API), Deepgram credit + last engine connect, the
    API surface itself, and the machine lane — read-only, and
    credential presence is reported as booleans, never values."""
    denied = _api_token_gate(request)
    if denied is not None:
        return denied
    twilio_sec: dict = {
        "configured": bool(settings.status()["twilio_configured"]),
        "number": settings.twilio_number,
        "account_status": None,
        "account_type": None,
        "balance": None,
        "currency": None,
        "voice_url": None,
        "sms_url": None,
        "webhooks_in_sync": None,
        "error": None,
    }
    if twilio_sec["configured"]:
        try:
            acct = await fetch_account(settings)
            twilio_sec["account_status"] = acct.get("status")
            twilio_sec["account_type"] = acct.get("type")
            num = await fetch_own_number(settings)
            twilio_sec["voice_url"] = num.get("voice_url")
            twilio_sec["sms_url"] = num.get("sms_url")
            bal = await fetch_balance(settings)
            twilio_sec["balance"] = bal.get("balance")
            twilio_sec["currency"] = bal.get("currency")
            base = (settings.public_base_url or "").rstrip("/")
            twilio_sec["webhooks_in_sync"] = bool(
                base
                and num.get("voice_url") == f"{base}/voice-inbound"
                and num.get("sms_url") == f"{base}/sms-inbound"
            )
        except Exception as exc:
            twilio_sec["error"] = str(exc)
    last_connect_ok: Optional[bool] = None
    last_connect_at: Optional[str] = None
    engine_failures = ("Engine connect failed", "Engine error", "No engine available")
    for row in reversed(dayguard.load_history_rows(settings.data_dir)):
        outcome = str(row.get("outcome") or "")
        if not outcome or outcome in ("queued", "answered"):
            continue
        last_connect_ok = not any(outcome.startswith(f) for f in engine_failures)
        last_connect_at = row.get("ts")
        break
    rules_doc = machine.rules.load()
    triggers_today = machine.triggers_today(dayguard.CT)
    return {
        "twilio": twilio_sec,
        "deepgram": {
            "credit_remaining_usd": credits.deepgram_credit_remaining,
            "last_engine_connect_ok": last_connect_ok,
            "last_engine_connect_at": last_connect_at,
        },
        "api": {
            "process_started_at": PROCESS_STARTED_AT,
            "gate_enforced": bool((os.environ.get("VANI_API_TOKEN") or "").strip()),
            "platform_gate_set": bool((os.environ.get("VANI_PLATFORM_TOKEN") or "").strip()),
            "booking_backend": settings.booking_backend,
            "dry_run": DRY_RUN,
            "contacts_indexed": len(contacts),
            "registered_customers": len(machine.registry.list_accounts()),
        },
        "machine_lane": {
            "rules_version": rules_doc.get("version"),
            "rules_updated_at": rules_doc.get("updated_at"),
            "triggers_today": triggers_today,
            "alert_calls_today": machine.alert_calls_today(dayguard.CT),
        },
    }


# --- Inbound (two-way calling) -----------------------------------------------


def _inbound_customer_packet(call_id: str, from_number: str, account: dict) -> ContextPacket:
    """Inbound packet for a REGISTERED CUSTOMER (machine lane,
    Nov 3, 2026 — spec §4): the registry record + the account's
    newest pushed snapshot ride the packet; CallSession branches
    on packet.customer into the recognized-account fork."""
    time_a, time_b = next_offered_times()
    packet = ContextPacket(
        contact_name=account.get("contact_name") or "Customer",
        company=account.get("account_name") or "Customer account",
        track="MI",
        phone=from_number,
        time_a=time_a,
        time_b=time_b,
        direction="inbound",
        language=account.get("language") or "",
        customer=account,
        account_snapshot=machine.snapshots.get(account.get("account_id") or ""),
    )
    packet.call_id = call_id
    packet.validate()
    return packet


def _inbound_packet(call_id: str, from_number: str, rec) -> ContextPacket:
    time_a, time_b = next_offered_times()
    if rec is not None:
        packet = ContextPacket(
            contact_name=rec.name or "Caller",
            company=rec.company or "Unknown company",
            title=rec.title,
            track=rec.track if rec.track in TRACKS else "BP",
            email_hook=rec.email_hook,
            hook_detail=rec.email_hook,
            email=rec.email,
            phone=from_number,
            time_a=time_a,
            time_b=time_b,
            direction="inbound",
            language=rec.language or "",
            audience_lane=rec.audience_lane or "",
            contact=asdict(rec),
        )
    else:
        packet = ContextPacket(
            contact_name="Inbound caller",
            company="Unknown",
            track="BP",
            phone=from_number,
            time_a=time_a,
            time_b=time_b,
            direction="inbound",
            contact=None,
        )
    packet.call_id = call_id
    packet.validate()
    return packet


@app.api_route("/voice-inbound", methods=["GET", "POST"])
async def voice_inbound(request: Request):
    """Twilio fetches this when someone calls the 817 number. Look the
    caller up in the recognition store, register an inbound pending
    call, and connect the media stream — CallSession takes it from
    there with the inbound prompt variant."""
    form = await request.form() if request.method == "POST" else request.query_params
    from_number = normalize_phone(str(form.get("From", "")))
    call_sid = str(form.get("CallSid", "")) or None
    rec = contacts.lookup(from_number) if from_number else None
    # Machine lane (Nov 3, 2026 — spec §4/§8): the customer registry
    # is consulted IN ADDITION to the SDR contacts, and a registered
    # CUSTOMER identity WINS over an SDR-contact identity when the
    # same number exists in both — the spec's §8 proposal, taken
    # here and PENDING Deepak's confirmation. Unregistered callers
    # keep the existing generic/recognized-contact behavior and are
    # never shown any account data.
    cust = machine.registry.lookup_by_phone(from_number) if from_number else None
    call_id = uuid.uuid4().hex[:12]
    if cust is not None:
        packet = _inbound_customer_packet(call_id, from_number, cust)
    else:
        packet = _inbound_packet(call_id, from_number, rec)
    entry = PendingCall(packet=packet, twilio_call_sid=call_sid, status="inbound-answered")
    pending[call_id] = entry
    log.info(
        "Inbound call %s from %s — %s",
        call_id,
        from_number or "?",
        f"registered customer: {cust.get('contact_name')} ({cust.get('account_name')})"
        if cust
        else (f"recognized: {rec.name} ({rec.company})" if rec else "unknown caller"),
    )
    append_call_history(
        settings.data_dir,
        {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "call_id": call_id,
            "direction": "inbound",
            "phone": from_number,
            "contact_name": packet.contact_name,
            "company": packet.company,
            "outcome": "answered",
            "recognized": rec is not None,
        },
    )
    twiml = build_stream_twiml(settings.public_base_url, call_id)
    return PlainTextResponse(twiml, media_type="text/xml")


async def _handle_escalation(entry: PendingCall, reason: str, trigger: str) -> bool:
    """Log the escalation and redirect the live call to /dial-bridge.
    Returns True when the redirect was issued."""
    pkt = entry.packet
    base = {
        "call_id": pkt.call_id,
        "caller_phone": pkt.phone,
        "recognized": pkt.contact is not None,
        "caller_name": pkt.contact_name if pkt.contact else "",
        "trigger": trigger,
        "reason": reason,
    }
    sid = entry.twilio_call_sid
    if not sid:
        log_escalation(settings.data_dir, {**base, "outcome": "failed", "error": "no Twilio CallSid on the pending entry"})
        return False
    log_escalation(settings.data_dir, {**base, "outcome": "initiated"})
    entry.escalation = {**base, "outcome": "initiated"}
    try:
        await redirect_call_to_url(
            settings, sid, f"{settings.public_base_url}/dial-bridge?call_id={pkt.call_id}"
        )
        return True
    except Exception as exc:
        log_escalation(settings.data_dir, {**base, "outcome": "failed", "error": str(exc)})
        entry.escalation = {**base, "outcome": "failed"}
        return False


@app.api_route("/dial-bridge", methods=["GET", "POST"])
async def dial_bridge(request: Request):
    """Answers the escalation redirect with the <Dial> bridge to
    Deepak (caller-ID = the 817 number, ~25s timeout)."""
    call_id = request.query_params.get("call_id", "")
    twiml = build_dial_twiml(
        settings.public_base_url,
        call_id,
        settings.deepak_forward_number,
        settings.twilio_number,
    )
    return PlainTextResponse(twiml, media_type="text/xml")


@app.post("/dial-result")
async def dial_result(request: Request):
    """Dial action callback. Log the outcome; hand the caller back to
    Vani (resume stream) with the packet flagged so her next segment
    opens with the fallback line (no answer) or the wrap-up line
    (connected)."""
    form = await request.form()
    call_id = request.query_params.get("call_id", "")
    dial_status = str(form.get("DialCallStatus", "") or "")
    dial_duration = str(form.get("DialCallDuration", "") or "")
    if dial_status == "completed":
        outcome = "connected"
    elif dial_status in ("no-answer", "busy"):
        outcome = "no-answer"
    else:
        outcome = "failed"
    entry = pending.get(call_id)
    base = {
        "call_id": call_id,
        "caller_phone": entry.packet.phone if entry else "",
        "recognized": bool(entry and entry.packet.contact),
        "caller_name": entry.packet.contact_name if entry and entry.packet.contact else "",
        "trigger": "dial_result",
        "reason": entry.escalation.get("reason", "") if entry and entry.escalation else "",
        "outcome": outcome,
        "dial_status": dial_status,
        "dial_duration_s": dial_duration,
    }
    log_escalation(settings.data_dir, base)
    if entry is None:
        return PlainTextResponse(
            '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
            media_type="text/xml",
        )
    if entry.escalation:
        entry.escalation = {**entry.escalation, "outcome": outcome}
    entry.packet.inbound_resume = "connected" if outcome == "connected" else "no_answer"
    entry.status = f"escalation-{outcome}"
    twiml = build_stream_twiml(settings.public_base_url, call_id)
    return PlainTextResponse(twiml, media_type="text/xml")


@app.api_route("/sms-inbound", methods=["GET", "POST"])
async def sms_inbound(request: Request):
    """Messaging webhook (section D1): a caller replies to Vani's
    capture text with their email TYPED. Store it against their
    phone; the live session picks it up via check_typed_capture /
    the pre-booking lookup. The number's SmsUrl is pointed here by
    the same sync that manages the voice webhook."""
    form = await request.form() if request.method == "POST" else request.query_params
    from_number = normalize_phone(str(form.get("From", "")))
    body = str(form.get("Body", "") or "")
    record = record_capture(settings.data_dir, from_number, body) if from_number else None
    email = (record or {}).get("email")
    log.info(
        "Inbound SMS from %s — typed email %s",
        from_number or "?",
        "captured" if email else "not found in body",
    )
    reply = (
        "Thanks — got it. I'll use that email for the invite."
        if email
        else "Thanks! Please reply with just your email address, and I'll use it for the invite."
    )
    return PlainTextResponse(build_sms_reply_twiml(reply), media_type="text/xml")


@app.post("/amd")
async def amd(request: Request):
    form = await request.form()
    call_id = request.query_params.get("call_id", "")
    answered_by = form.get("AnsweredBy")
    if call_id in pending and answered_by:
        pending[call_id].amd_result = str(answered_by)
        log.info("AMD for %s: %s", call_id, answered_by)
    return PlainTextResponse("")


@app.post("/status")
async def status_cb(request: Request):
    form = await request.form()
    call_id = request.query_params.get("call_id", "")
    call_status = form.get("CallStatus")
    log.info("Twilio status for %s: %s", call_id, call_status)
    if call_status == "completed":
        # The voicemail drop's duration evidence (Nov 3): stamp the
        # completion moment on the registry entry and hand it to
        # the live session, whose driver measures the post-redirect
        # duration against the message's estimated speak time.
        entry = pending.get(call_id)
        if entry is not None:
            entry.twilio_completed_wall = time.time()
            if entry.session is not None:
                entry.session.note_twilio_completed(entry.twilio_completed_wall)
    return PlainTextResponse("")


@app.get("/usage")
async def usage_log():
    path = usage.path
    return PlainTextResponse(path.read_text(encoding="utf-8") if path.exists() else "")


@app.get("/credits")
async def credits_snapshot():
    return {
        "deepgram_credit_remaining_usd": round(credits.deepgram_credit_remaining, 2),
        "engine_order": router.status()["engine_order"],
    }


@app.websocket("/media-stream")
async def media_stream(ws: WebSocket):
    # Peek is not possible on a WS; CallSession reads the start event and
    # we hand it a lookup into the pending registry via the packet it
    # finds there. We therefore run the session against a small shim:
    # the session is created once the call_id is known — handled by
    # buffering the first message inside a wrapper below.
    await _run_session(ws)


class _BufferedWS:
    """Replays the messages consumed while locating the 'start' event
    to CallSession, in order, then passes through to the real socket."""

    def __init__(self, ws: WebSocket, buffered: list[str]):
        self._ws = ws
        self._buffered = list(buffered)

    async def accept(self):
        await self._ws.accept()

    async def receive_text(self):
        if self._buffered:
            return self._buffered.pop(0)
        return await self._ws.receive_text()

    async def send_text(self, text: str):
        await self._ws.send_text(text)


async def _run_session(ws: WebSocket):
    import json

    await ws.accept()
    # Twilio sends a 'connected' event BEFORE 'start'; read until the
    # 'start' event arrives and buffer everything consumed on the way.
    buffered: list[str] = []
    call_id = ""
    for _ in range(10):
        text = await ws.receive_text()
        buffered.append(text)
        try:
            msg = json.loads(text)
        except Exception:
            continue
        if msg.get("event") == "start":
            call_id = (
                msg.get("start", {}).get("customParameters", {}) or {}
            ).get("call_id", "")
            break
    entry = pending.get(call_id)
    if entry is None:
        log.warning("media-stream for unknown call_id %r — closing", call_id)
        await ws.close()
        return
    # Twilio's start event also carries the CallSid — capture it for
    # inbound entries (escalation redirects need it) if missing.
    if not entry.twilio_call_sid:
        for text in buffered:
            try:
                m = json.loads(text)
            except Exception:
                continue
            if m.get("event") == "start":
                entry.twilio_call_sid = m.get("start", {}).get("callSid") or None
                break

    async def _hangup():
        if entry.twilio_call_sid:
            await hangup_call(settings, entry.twilio_call_sid)

    # Escalation callback is wired for EVERY call: inbound, script-
    # override outbound, and standard outbound campaign calls — the
    # outbound script offers the prospect a live forward to Deepak
    # for any question Vani cannot answer, so the bridge must exist
    # on the standard path too, not just inbound.
    async def _on_escalate(reason: str, trigger: str, _entry=entry) -> bool:
        return await _handle_escalation(_entry, reason, trigger)

    on_escalate = _on_escalate

    async def _fatal(reason: str, _entry=entry) -> None:
        """Silence guard: no engine could start — redirect the live
        call to /voice-fallback so the caller hears the apology line
        from Twilio's <Say> and the call ends cleanly."""
        log.error(
            "Engine start failed for call %s (%s) — redirecting to fallback line",
            _entry.packet.call_id,
            reason,
        )
        sid = _entry.twilio_call_sid
        if not sid or not settings.public_base_url:
            log.error(
                "Cannot redirect call %s to fallback (sid=%s, base set=%s)",
                _entry.packet.call_id,
                bool(sid),
                bool(settings.public_base_url),
            )
            return
        await redirect_call_to_url(
            settings,
            sid,
            f"{settings.public_base_url}/voice-fallback?call_id={_entry.packet.call_id}",
        )

    async def _vm_drop(pause_s: float, _entry=entry) -> bool:
        """Deterministic voicemail drop (Nov 3): the session has
        decided the mailbox greeting is over — arm this entry for
        the drop (so /voice-vm will serve its text, with this
        <Pause>) and redirect the live Twilio call there. Twilio's
        own <Say> speaks the message; the engine is out of the
        path. Returns True only when Twilio accepted the redirect."""
        if _entry.alert_suppress_vm:
            # Machine lane (Nov 3, 2026): the route rules say the
            # alert voicemail lands on the FINAL attempt only —
            # this attempt ends quietly and the retry rides the
            # alert scheduler. Returning False makes the session
            # hang up without delivering anything.
            log.info(
                "Voicemail drop suppressed for alert call %s (non-final attempt)",
                _entry.packet.call_id,
            )
            return False
        sid = _entry.twilio_call_sid
        if not sid or not settings.public_base_url:
            log.error(
                "Cannot redirect call %s to /voice-vm (sid=%s, base set=%s)",
                _entry.packet.call_id,
                bool(sid),
                bool(settings.public_base_url),
            )
            return False
        _entry.vm_pause_s = pause_s
        _entry.vm_drop_armed = True
        try:
            await redirect_call_to_url(
                settings,
                sid,
                f"{settings.public_base_url}/voice-vm?call_id={_entry.packet.call_id}",
            )
            return True
        except Exception as exc:
            _entry.vm_drop_armed = False
            log.error(
                "Voicemail drop redirect failed for call %s: %s",
                _entry.packet.call_id,
                exc,
            )
            return False

    session = CallSession(
        settings=settings,
        router=router,
        booking=booking,
        packet=entry.packet,
        amd_getter=lambda: entry.amd_result,
        hangup=_hangup,
        on_escalate=on_escalate,
        on_fatal=_fatal,
        on_vm_drop=_vm_drop,
        field_verifier=_field_verifier,
    )
    # Attach the live session to the registry entry: from here the
    # entry's lifecycle reads In progress, with the session's engine
    # and start time, until the final status lands below.
    entry.session = session
    # CallSession calls accept() itself; the real socket is already
    # accepted, so the buffered shim turns accept into a no-op and
    # replays the buffered messages (connected, start, ...) in order.
    buffered_ws = _BufferedWS(ws, buffered)

    async def _accept_once():
        return None  # already accepted above

    buffered_ws.accept = _accept_once  # type: ignore[method-assign]
    await session.handle_twilio_ws(buffered_ws)
    entry.status = f"ended:{session.outcome}"
    entry.ended_wall = time.time()
    entry.ended_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    # Final outcome joins the durable registry, so the NEXT inbound
    # call from this number recognizes what happened on this one.
    append_call_history(
        settings.data_dir,
        {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "call_id": call_id,
            "direction": entry.packet.direction,
            "phone": entry.packet.phone,
            "contact_name": entry.packet.contact_name,
            "company": entry.packet.company,
            "track": entry.packet.track,
            "email_hook": entry.packet.email_hook,
            "trial": _is_test_contact(entry.packet.phone),
            "outcome": session.outcome,
            # Machine-lane rows are marked so the SDR readers
            # (attempts, day guard) skip them (Nov 3, 2026).
            **(
                {"lane": "machine"}
                if (entry.packet.machine_packet or entry.packet.customer)
                else {}
            ),
        },
    )
    if entry.alert_ctx is not None:
        # Machine lane: the alert call settles into its own ledger
        # (outcome enum + callback + retry scheduling, spec §3.4).
        await _settle_alert_call(entry, session)
    _refresh_contacts_store()
