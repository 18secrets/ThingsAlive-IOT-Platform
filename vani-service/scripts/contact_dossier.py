#!/usr/bin/env python3
"""Contact-dossier feed for the SDR Command Center's per-contact record.

Builds, for each contact in the Vani index (data/contacts.json), the four
sections the dashboard card renders:

  1. Planned Call Pitch  — rendered from vani.prompts (standard lane) or
     the stored per-call script override (e.g. the Chandra white-label
     payload), never re-implemented copy.
  2. Research Notes      — exactly what the contact record holds.
  3. Transcript          — every recorded call for the phone, full text.
  4. Action Items        — derived mechanically from bookings / call
     history / escalations / transcripts. Nothing is invented: a rule
     fires only when its evidence row exists.

Usage:
  python3 scripts/contact_dossier.py --phone +14089108200   # one dossier, JSON to stdout
  python3 scripts/contact_dossier.py --all                  # data/contact_dossiers.json (atomic)
  python3 scripts/contact_dossier.py --selftest             # acceptance checks (Chandra proof + --all)

Runs fully offline: no service, no network, no secrets.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
sys.path.insert(0, str(ROOT))

from vani.contacts import normalize_phone  # noqa: E402
from vani.context import ContextPacket, TRACKS  # noqa: E402
from vani import dayguard  # noqa: E402
from vani import email_drafts as email_drafts_store  # noqa: E402
from vani import prompts as P  # noqa: E402
from vani import research as imig_research_store  # noqa: E402

GATE_MESSAGE = "Research notes required before arming an outbound call"
ATTEMPTS_MAX = 3

VM_OUTCOMES = {
    "Voicemail dropped",
    "Voicemail unavailable — mailbox full",
    "Voicemail not delivered — unconfirmed",
    "No answer",
    "No-answer",
}
MAILBOX_FULL_OUTCOME = "Voicemail unavailable — mailbox full"
VM_TEXT_MARKERS = (
    "automated voice messaging system",
    "mailbox is full",
    "voicemail",
)
REFUSAL_MARKERS = ("declin", "refus", "not interested", "do not call", "don't call", "grace —", "closed —")


# --------------------------------------------------------------------------
# loaders (tolerant: call_history.jsonl line 1 is two concatenated objects
# from the first dry-run build — split with raw_decode instead of dying)
# --------------------------------------------------------------------------

def _load_jsonl(path: Path) -> list[dict]:
    rows: list[dict] = []
    if not path.exists():
        return rows
    dec = json.JSONDecoder()
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        idx = 0
        while idx < len(line):
            try:
                obj, end = dec.raw_decode(line, idx)
            except json.JSONDecodeError:
                break
            if isinstance(obj, dict):
                rows.append(obj)
            idx = end
            while idx < len(line) and line[idx] in " \t":
                idx += 1
    return rows


def _load_contacts() -> dict[str, dict]:
    payload = json.loads((DATA / "contacts.json").read_text(encoding="utf-8"))
    return payload.get("records", {})


def _load_lane_overrides() -> dict[str, dict]:
    """data/lane_overrides.json — {phone: {lane, assigned_by,
    assigned_at, ...}} written by scripts/lane_override.py. Only the
    audit fields are surfaced on the dossier."""
    path = DATA / "lane_overrides.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict[str, dict] = {}
    for phone, rec in data.items():
        if isinstance(rec, dict) and rec.get("lane"):
            out[normalize_phone(phone)] = {
                "lane": rec["lane"],
                "assigned_by": rec.get("assigned_by", ""),
                "assigned_at": rec.get("assigned_at", ""),
            }
    return out


# --------------------------------------------------------------------------
# transcripts
# --------------------------------------------------------------------------

_FOOTER = re.compile(r"\*\*Outcome:\*\*\s*(.*?)\s*\|\s*\*\*Duration:\*\*\s*([\d.]+)\s*min")


def _parse_transcript(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    head = {}
    for line in text.splitlines()[:12]:
        m = re.match(r"-\s*([^:]+):\s*(.*)", line)
        if m:
            head[m.group(1).strip().lower()] = m.group(2).strip()
    title = ""
    for line in text.splitlines()[:2]:
        if line.startswith("# "):
            title = line[2:].split("—")[1].strip() if "—" in line else line[2:]
            break
    foot = _FOOTER.search(text)
    att = re.search(r"Attempt\s+(\d+)\s+of\s+3", text)
    return {
        "call_id": head.get("call id", ""),
        "started": head.get("started", ""),
        "direction": head.get("direction", ""),
        "outcome": foot.group(1) if foot else "",
        "duration_min": float(foot.group(2)) if foot else None,
        "attempt_number": int(att.group(1)) if att else None,
        "contact_label": title,
        "text": text,
        "path": str(path),
    }


def _index_transcripts() -> tuple[dict[str, dict], list[dict]]:
    by_id: dict[str, dict] = {}
    all_t: list[dict] = []
    for p in sorted(glob.glob(str(DATA / "transcripts" / "*.md"))):
        t = _parse_transcript(Path(p))
        all_t.append(t)
        if t["call_id"]:
            by_id[t["call_id"]] = t
    return by_id, all_t


# --------------------------------------------------------------------------
# script overrides (stored per-call payloads under data/*.json)
# --------------------------------------------------------------------------

_NON_PAYLOAD = {"contacts.json", "session_status.json", "credits_state.json",
                "inbound_sync.json", "contact_dossiers.json", "lane_overrides.json",
                "research_drafts.json"}


def _index_script_overrides() -> dict[str, dict]:
    out: dict[str, dict] = {}
    for p in sorted(glob.glob(str(DATA / "*.json"))):
        name = os.path.basename(p)
        if name in _NON_PAYLOAD:
            continue
        try:
            d = json.loads(Path(p).read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(d, dict) and d.get("phone") and isinstance(d.get("script"), dict):
            out[normalize_phone(d["phone"])] = d
    return out


# --------------------------------------------------------------------------
# call classification (mechanical, from records only)
# --------------------------------------------------------------------------

def _is_voicemail_class(outcome: str, text: str) -> bool:
    if outcome in VM_OUTCOMES or outcome.lower().startswith("voicemail"):
        return True
    low = (text or "").lower()
    return any(m in low for m in VM_TEXT_MARKERS[:2])  # messaging-system / mailbox-full lines


def _is_mailbox_full(outcome: str, text: str) -> bool:
    return outcome == MAILBOX_FULL_OUTCOME or "mailbox is full" in (text or "").lower()


def _is_refusal(outcome: str) -> bool:
    low = (outcome or "").lower()
    return any(m in low for m in REFUSAL_MARKERS)


def _started_dt(call: dict) -> datetime | None:
    """The call's start as an aware datetime, or None if unparseable."""
    raw = (call.get("started") or "").strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


# --------------------------------------------------------------------------
# dossier assembly
# --------------------------------------------------------------------------

class Feed:
    def __init__(self) -> None:
        self.records = _load_contacts()
        self.history_rows = _load_jsonl(DATA / "call_history.jsonl")
        self.booking_rows = _load_jsonl(DATA / "bookings.jsonl")
        self.escalation_rows = _load_jsonl(DATA / "escalations.jsonl")
        self.tx_by_id, self.tx_all = _index_transcripts()
        self.overrides = _index_script_overrides()
        # Lane overrides (Deepak's "Assign to Vani", Oct 30): the
        # durable assignment store written by scripts/lane_override.py.
        # Surfaced on every dossier so brief + schedule + dossier all
        # read the same lane truth.
        self.lane_overrides = _load_lane_overrides()
        # Armed-script snapshots (app.py appends one per armed call,
        # keyed by call_id): the version Vani was armed with for each
        # call — as-displayed or Deepak-edited — for the Completed
        # Call view. Latest row per call_id wins.
        self.armed_rows = _load_jsonl(DATA / "armed_scripts.jsonl")
        self.armed_by_call: dict[str, dict] = {}
        for r in self.armed_rows:
            cid = r.get("call_id")
            if cid:
                self.armed_by_call[cid] = r
        # One-call-per-day state (Fix C): today's real outbound calls
        # by phone + the reschedule proposals — the SAME helpers the
        # service's POST /calls guard uses, so the panel and the
        # refusal can never disagree.
        self.today_calls = dayguard.today_outbound_calls(self.history_rows)
        self.proposals = dayguard.build_proposals()
        # Pending follow-up email drafts (auto-draft on voicemail
        # failure, Nov 2): the store is vani/email_drafts.py; the
        # feed surfaces each contact's ONE pending draft (the store's
        # dedupe guarantees at most one) so the Completed Call tab
        # can render it against the failed call it belongs to.
        self.pending_email_drafts: dict[str, dict] = {}
        for d in email_drafts_store.load_drafts(DATA):
            if d.get("state") in email_drafts_store.PENDING_STATES:
                ph = normalize_phone(d.get("phone") or "")
                if ph:
                    self.pending_email_drafts[ph] = d

    # -- per-phone slices ---------------------------------------------------

    def _history_for(self, phone: str) -> list[dict]:
        return [r for r in self.history_rows
                if normalize_phone(r.get("phone") or r.get("caller_phone") or "") == phone]

    def _calls_for(self, phone: str, record: dict) -> list[dict]:
        """One entry per call: history rows grouped by call_id, enriched
        with the transcript file (fallback: match by contact name)."""
        grouped: dict[str, dict] = {}
        for r in self._history_for(phone):
            cid = r.get("call_id")
            if not cid:
                continue
            g = grouped.setdefault(cid, {"call_id": cid, "rows": []})
            g["rows"].append(r)
        calls: list[dict] = []
        used_tx: set[str] = set()
        for cid, g in grouped.items():
            rows = sorted(g["rows"], key=lambda r: r.get("ts", ""))
            final = [r for r in rows if (r.get("outcome") or "") not in ("", "queued")]
            outcome = (final[-1].get("outcome") if final else rows[-1].get("outcome", "")) or ""
            tx = self.tx_by_id.get(cid)
            if tx:
                used_tx.add(cid)
            calls.append({
                "call_id": cid,
                "started": (tx or {}).get("started") or rows[0].get("ts", ""),
                "direction": (tx or {}).get("direction") or rows[0].get("direction", ""),
                "outcome": (tx or {}).get("outcome") or outcome,
                "duration_min": (tx or {}).get("duration_min"),
                "attempt_number": next((r.get("attempt_number") for r in rows if r.get("attempt_number")), None)
                or (tx or {}).get("attempt_number"),
                "trial": any(bool(r.get("trial")) for r in rows),
                "text": (tx or {}).get("text", ""),
                "armed_script": self.armed_by_call.get(cid),
            })
        # fallback: transcripts naming this contact but not linked by id
        name = (record.get("name") or "").strip()
        if name:
            for tx in self.tx_all:
                if tx["call_id"] and tx["call_id"] not in used_tx and name in tx["contact_label"]:
                    used_tx.add(tx["call_id"])
                    calls.append({
                        "call_id": tx["call_id"],
                        "started": tx["started"],
                        "direction": tx["direction"],
                        "outcome": tx["outcome"],
                        "duration_min": tx["duration_min"],
                        "attempt_number": tx["attempt_number"],
                        "trial": bool((self.armed_by_call.get(tx["call_id"]) or {}).get("trial")),
                        "text": tx["text"],
                        "armed_script": self.armed_by_call.get(tx["call_id"]),
                    })
        calls.sort(key=lambda c: c["started"] or "", reverse=True)
        return calls

    def _bookings_for(self, call_ids: set[str]) -> list[dict]:
        """Booking rows tied to this phone's calls: by corrects_call_id,
        or by a call_id named in the row's notes. A correction supersedes
        the row it corrects (latest state wins)."""
        corrections = {r.get("corrects_call_id"): r for r in self.booking_rows
                       if r.get("type") == "correction" and r.get("corrects_call_id")}
        out: list[dict] = []
        for r in self.booking_rows:
            if r.get("type") == "correction":
                if r.get("corrects_call_id") in call_ids:
                    out.append(r)
                continue
            notes = r.get("notes", "")
            hit = next((cid for cid in call_ids if cid and cid in notes), None)
            if hit and hit not in corrections:
                out.append(r)
        return out

    # -- pitch ---------------------------------------------------------------

    def _pitch(self, phone: str, record: dict, calls: list[dict]):
        payload = self.overrides.get(phone)
        if payload:
            s = payload["script"]
            return {
                "source": "script_override",
                "greeting": s.get("greeting", ""),
                "system_prompt": s.get("system_prompt", ""),
                "voicemail": s.get("voicemail", ""),
            }, ""
        note = (record.get("research_note") or "").strip()
        if not note:
            return None, GATE_MESSAGE
        armed = {}
        for r in sorted(self._history_for(phone), key=lambda r: r.get("ts", "")):
            if r.get("step_number"):
                armed = r
        track = record.get("track") if record.get("track") in TRACKS else "BP"
        pkt = ContextPacket(
            contact_name=record.get("name", ""),
            company=record.get("company", ""),
            title=record.get("title", ""),
            track=track,
            email_hook=record.get("email_hook", ""),
            research_note=record.get("research_note", ""),
            hook_clause=record.get("hook_clause", "") or "",
            hook_detail=record.get("hook_detail", "") or "",
            picture="",  # not an index field — render_picture frames from the notes
            prospect_tz=record.get("timezone", "") or "",
            email=record.get("email", ""),
            phone=phone,
            step_number=armed.get("step_number", 1),
            attempt_number=armed.get("attempt_number", 1),
            time_a=armed.get("time_a", ""),
            time_b=armed.get("time_b", ""),
            retry_day=armed.get("retry_day", ""),
            language=record.get("language", "") or "",
        )
        try:
            return {
                "source": "standard",
                "opener": P.render_opener(pkt),
                # The exact spoken "because ..." clause the arm will
                # use (Nov 2): derived from the email hook / armed
                # hook_clause — the panel surfaces it as its own
                # editable per-call field. The research note is NOT
                # the opener anymore; it is background only.
                "hook_clause": P.spoken_hook_clause(pkt),
                "picture": P.render_picture(pkt),
                "discovery": P.render_discovery(pkt),
                "offer": P.render_offer(pkt),
                "voicemail": P.render_voicemail(pkt),
                "system_prompt": P.build_system_prompt(pkt),
            }, ""
        except Exception as exc:  # never let one bad record break the feed
            return None, f"pitch render failed: {exc}"

    # -- action items ----------------------------------------------------------

    def _action_items(self, phone: str, record: dict, calls: list[dict]) -> list[dict]:
        items: list[dict] = []
        seen: set[str] = set()

        def add(text: str, owner: str, status: str = "open") -> None:
            if text not in seen:
                seen.add(text)
                items.append({"text": text, "owner": owner, "status": status})

        call_ids = {c["call_id"] for c in calls if c["call_id"]}

        # bookings
        for b in self._bookings_for(call_ids):
            meeting = b.get("meeting") or {}
            when = (meeting.get("time_label") and f"{meeting.get('date', '')} {meeting['time_label']}".strip()) \
                or meeting.get("start") or b.get("chosen_time") or "the booked time"
            status = (b.get("invite_status") or "").strip().lower()
            if status == "sent":
                add(f"Invite sent for {when} — watch for acceptance", "Deepak")
            elif any(k in status for k in ("review", "unverified", "held", "needs")):
                add("Invite held — unverified email, needs a human glance", "Deepak")
            else:  # "pending", or a pre-honesty stub row with no invite_status (no invite was sent)
                add("Invite pending — confirm it goes out by email", "Deepak")

        # escalations that never connected (final dial_result rows only)
        for e in self.escalation_rows:
            if normalize_phone(e.get("caller_phone") or "") != phone:
                continue
            if e.get("trigger") == "dial_result" and (e.get("outcome") or "") != "connected":
                add("Escalation to Deepak didn't connect — call the contact back", "Deepak")

        # one-pager promised on a call, with no later booking
        booked_ts = max([b.get("ts", "") for b in self._bookings_for(call_ids)] or [""])
        for c in calls:
            vani_lines = [ln for ln in c["text"].splitlines() if ln.startswith("**VANI:**")]
            if any("one-pager" in ln.lower() for ln in vani_lines) and c["started"] >= booked_ts:
                add("One-pager promised on the call — send it", "Deepak")

        # mailbox full on any call
        if any(_is_mailbox_full(c["outcome"], c["text"]) for c in calls):
            add("Voicemail box full — prime the contact by text/email before the next attempt", "Deepak")

        # refusal / grace close
        attempts_used = self._attempts_used(calls)

        # one-call-per-day (Fix C): already called today → the next
        # action is the reschedule onto the recommended follow-up
        # day — one week after today's call (Deepak, Nov 2 2026) —
        # and it replaces the generic retry item. The item is a DUE
        # item for Deepak's decision, never an auto-armed Vani call
        # (call-initiation rule, Deepak, Nov 2 2026).
        called_today_item = False
        today_list = self.today_calls.get(phone) or []
        if today_list and not today_list[0].get("trial"):
            rec = next((p for p in self.proposals if p.get("recommended")), None)
            if (
                rec
                and attempts_used < ATTEMPTS_MAX
                and not any(_is_refusal(c["outcome"]) for c in calls)
            ):
                add(
                    f"Attempt {attempts_used + 1} of {ATTEMPTS_MAX} — due "
                    f"{rec['label']} (one-week gap after today's call; "
                    f"Deepak to decide the call)",
                    "Deepak",
                )
                called_today_item = True

        if any(_is_refusal(c["outcome"]) for c in calls):
            add("Closed — contact declined; do not call again", "Vani", "done")
        elif attempts_used < ATTEMPTS_MAX and calls and not called_today_item:
            # The follow-up anchor: the most recent REAL outbound call
            # — non-trial, actually dialed (a queued registration is
            # not a call), and not a booking (a booked call carries
            # its own invite items above). ANY such call earns the
            # +7d Deepak-decision item. The old gate additionally
            # required the last call to be voicemail-class, which
            # silently dropped contacts whose last call ended
            # "Completed — no booking" (a live answer who hung up, or
            # Vani talking to a mailbox greeting recorded as a
            # conversation) or in an engine failure: Marty Price,
            # Kurt Shea and Leo Klinstein lost their Nov 9 items on
            # Nov 3, the moment the called-today branch above stopped
            # covering their Nov 2 calls (found Nov 3 2026).
            anchor_call = next(
                (c for c in calls
                 if c["direction"] == "outbound" and not c.get("trial")
                 and (c["outcome"] or "").strip()
                 and (c["outcome"] or "").strip().lower() != "queued"
                 and not (c["outcome"] or "").startswith("Booked")),
                None,
            )
            if anchor_call is not None:
                # A follow-up to a call actually made is a DUE item
                # for Deepak's decision (call-initiation rule, Deepak,
                # Nov 2 2026) — never an auto Vani retry. A retry day
                # named in the armed packet (set when Deepak armed
                # that call) is kept; otherwise the due date is the
                # one-week follow-up day after the last call.
                retry_day = self._retry_day(phone)
                if retry_day:
                    add(f"Attempt {attempts_used + 1} of {ATTEMPTS_MAX} — due "
                        f"{retry_day} (retry day set when the call was armed; "
                        f"Deepak to decide the call)", "Deepak")
                else:
                    anchor = _started_dt(anchor_call) or datetime.now(timezone.utc)
                    due = dayguard.day_label(dayguard.followup_day(anchor))
                    add(f"Attempt {attempts_used + 1} of {ATTEMPTS_MAX} — due "
                        f"{due} (one-week gap after the last call; "
                        f"Deepak to decide the call)", "Deepak")
        return items

    def _retry_day(self, phone: str) -> str:
        payload = self.overrides.get(phone)
        if payload and payload.get("retry_day"):
            return str(payload["retry_day"])
        for r in self._history_for(phone):
            if r.get("retry_day"):
                return str(r["retry_day"])
        return ""

    @staticmethod
    def _attempts_used(calls: list[dict]) -> int:
        # Trial calls (to the test contact) never count as attempts.
        atts = [c["attempt_number"] for c in calls
                if c["direction"] == "outbound" and c["attempt_number"] and not c.get("trial")]
        if atts:
            return max(atts)
        return len({c["call_id"] for c in calls
                    if c["direction"] == "outbound" and c["call_id"] and not c.get("trial")})

    # -- IMIG research step ---------------------------------------------------

    def _imig_research(self, phone: str, record: dict) -> dict:
        """The contact's IMIG research state (vani/research.py stores).
        A draft here NEVER feeds research_notes or the pitch — only
        Deepak's verify (promote_draft) moves a draft into the live
        research the gate reads. Surfaced verbatim so the panel can
        render the step: not researched / requested / running /
        drafted (with verify flags) / verified."""
        try:
            return imig_research_store.research_state(
                DATA, phone=phone, company=record.get("company", ""))
        except Exception:
            return {
                "status": "not_researched",
                "company": record.get("company", ""),
                "requested_by": "",
                "requested_at": "",
                "draft": None,
                "verified_by": "",
                "verified_at": "",
            }

    # -- main -------------------------------------------------------------------

    def _email_draft(self, phone: str) -> dict | None:
        d = self.pending_email_drafts.get(phone)
        if d is None:
            return None
        return {
            "id": d.get("id", ""),
            "call_id": d.get("call_id", ""),
            "subject": d.get("subject", ""),
            "body": d.get("body", ""),
            "state": d.get("state", ""),
            "needs_attention": bool(d.get("needs_attention")),
            "attention_reason": d.get("attention_reason", ""),
            "edited": bool(d.get("edited")),
            "created_at": d.get("created_at", ""),
            "approved_at": d.get("approved_at", ""),
            "approved_by": d.get("approved_by", ""),
            "call_outcome": d.get("call_outcome", ""),
        }

    def dossier(self, phone: str) -> dict:
        phone = normalize_phone(phone)
        record = self.records.get(phone)
        if record is None:
            raise KeyError(f"no contact record for {phone}")
        calls = self._calls_for(phone, record)
        pitch, blocked = self._pitch(phone, record, calls)
        attempts_used = self._attempts_used(calls)
        last = calls[0] if calls else {}
        today_list = self.today_calls.get(phone) or []
        first_today = today_list[0] if today_list else None
        called_today = (
            {
                "call_id": first_today["call_id"],
                "called_at": first_today["first_ts"],
                "outcome": first_today["outcome"],
                "trial": bool(first_today.get("trial")),
                "calls_today": len(today_list),
            }
            if first_today
            else None
        )
        notes = {
            "research_note": record.get("research_note", ""),
            "email_hook": record.get("email_hook", ""),
            "history": record.get("history", []),
        }
        if "hook_detail" in record:
            notes["hook_detail"] = record.get("hook_detail", "")
        return {
            "identity": {
                "name": record.get("name", ""),
                "first_name": (record.get("name") or "").split()[0] if record.get("name") else "",
                "title": record.get("title", ""),
                "company": record.get("company", ""),
                "track": record.get("track", ""),
                "phone": phone,
                "email": record.get("email", ""),
                "timezone": record.get("timezone", ""),
                "language": record.get("language", ""),
            },
            "research_notes": notes,
            "imig_research": self._imig_research(phone, record),
            "lane_override": self.lane_overrides.get(phone),
            # Fix C: called-today state + reschedule proposals — the
            # same truth the POST /calls guard enforces. Proposals
            # are only meaningful for a real (non-trial) call today.
            "called_today": called_today,
            "call_proposals": (
                self.proposals
                if called_today and not called_today["trial"]
                else []
            ),
            "pitch": pitch,
            "pitch_blocked_reason": blocked,
            "transcripts": [
                {
                    "call_id": c["call_id"],
                    "started": c["started"],
                    "direction": c["direction"],
                    "outcome": c["outcome"],
                    "duration_min": c["duration_min"],
                    "trial": bool(c.get("trial")),
                    "text": c["text"],
                    "armed_script": c.get("armed_script"),
                }
                for c in calls if c["text"]
            ],
            # Every armed-script snapshot for this phone (latest per
            # call_id), newest first — including dry-run armings that
            # have no transcript, so the Completed Call view can show
            # the exact version she was armed with for any call.
            "armed_scripts": sorted(
                [
                    {
                        "call_id": r.get("call_id", ""),
                        "ts": r.get("ts", ""),
                        "source": r.get("source", ""),
                        "edited": bool(r.get("edited")),
                        "dry_run": bool(r.get("dry_run")),
                        "trial": bool(r.get("trial")),
                        "script": r.get("script") or {},
                    }
                    for r in self.armed_by_call.values()
                    if normalize_phone(r.get("phone") or "") == phone
                ],
                key=lambda r: r["ts"] or "",
                reverse=True,
            ),
            "calls_summary": {
                "attempts_used": attempts_used,
                "attempts_max": ATTEMPTS_MAX,
                "trials": len([c for c in calls if c.get("trial")]),
                "last_outcome": last.get("outcome", ""),
                "last_call_at": last.get("started", ""),
            },
            # The contact's pending follow-up email draft (auto-draft
            # on voicemail failure) or None. call_id ties it to the
            # failed call whose Completed Call card it renders under;
            # state "approved" means APPROVED — AWAITING SEND (the
            # Apollo send is a separate, evidenced step — never
            # implied by the approval).
            "email_draft": self._email_draft(phone),
            "action_items": self._action_items(phone, record, calls),
        }

    def all_dossiers(self) -> dict:
        out: dict = {"generated_at": datetime.now(timezone.utc).isoformat()}
        for phone in sorted(self.records):
            out[phone] = self.dossier(phone)
        return out


# --------------------------------------------------------------------------
# selftest — the acceptance proof
# --------------------------------------------------------------------------

def selftest() -> int:
    feed = Feed()
    fails: list[str] = []

    def check(label: str, ok: bool, detail: str = "") -> None:
        print(f"{'PASS' if ok else 'FAIL'}  {label}" + (f" — {detail}" if detail else ""))
        if not ok:
            fails.append(label)

    d = feed.dossier("+14089108200")
    rn = d["research_notes"]
    check("chandra research_notes carry GCC context",
          "Global Competency Center" in rn["research_note"] and "Southwest" in rn["research_note"])
    check("chandra research_notes carry the email hook",
          "Global Competency Center" in rn["email_hook"])
    p = d["pitch"] or {}
    check("chandra pitch.source == script_override", p.get("source") == "script_override")
    check("chandra pitch has white-label greeting/system_prompt/voicemail",
          all(p.get(k) for k in ("greeting", "system_prompt", "voicemail"))
          and "Things Alive" not in p.get("greeting", ""))
    ids = {t["call_id"] for t in d["transcripts"]}
    check("chandra transcripts include both of today's calls",
          {"49029214bc0a", "1a4b428abfca"} <= ids, f"found {sorted(ids)}")
    check("chandra transcripts carry full text + outcomes",
          all(t["text"] and t["outcome"] for t in d["transcripts"]))
    texts = {i["text"] for i in d["action_items"]}
    check("chandra action_items include the attempt-3 retry",
          any(t.startswith("Attempt 3 of 3") for t in texts), "; ".join(sorted(texts)))
    check("chandra action_items include the mailbox-full priming item",
          any("Voicemail box full" in t for t in texts))
    check("chandra attempts_used == 2", d["calls_summary"]["attempts_used"] == 2,
          str(d["calls_summary"]))

    # Marty Price (Nov 2 defect fixture): his standard pitch must
    # carry the derived spoken hook clause, and his opener must
    # contain NONE of the internal founder-sheet research sentences
    # the old greeting read aloud (truncated mid-word).
    m = feed.dossier("+15127058492")
    mp = m["pitch"] or {}
    mopen = mp.get("opener") or ""
    check("marty pitch carries the derived hook clause, spoken in the opener",
          bool(mp.get("hook_clause")) and mp["hook_clause"] in mopen,
          mp.get("hook_clause", ""))
    check("marty opener speaks NO internal research sentences",
          "RECONCILED" not in mopen
          and "First live conversation of the campaign" not in mopen
          and "Friday u" not in mopen,
          mopen[:200])

    # Follow-up item generalization (Nov 3 2026): the +7d Deepak-
    # decision item must survive the day AFTER the call for EVERY
    # non-trial called contact with attempts remaining — not only
    # voicemail-class last calls. Marty (last outcome "Completed —
    # no booking"), Kurt Shea ("Engine connect failed") and Leo
    # Klinstein ("Completed — no booking", live answer) all called
    # Nov 2 → all carry the Mon Nov 9 item. Rich Remmes is at 3 of 3
    # → NO attempt item, ever.
    for ph, label in (("+15127058492", "marty"), ("+14133883301", "shea"),
                      ("+16307974950", "leo")):
        dd = feed.dossier(ph)
        texts = {i["text"] for i in dd["action_items"]}
        check(f"{label} carries the +7d follow-up item after a non-voicemail-class last call",
              any(t.startswith("Attempt 2 of 3") and "Mon Nov 9, 2026" in t for t in texts),
              "; ".join(sorted(texts)))
    r = feed.dossier("+16198181292")
    rtexts = {i["text"] for i in r["action_items"]}
    check("rich remmes (attempts exhausted) carries NO attempt item",
          not any(t.startswith("Attempt ") for t in rtexts),
          "; ".join(sorted(rtexts)))

    # Auto-draft on voicemail failure: every dossier carries the
    # email_draft key (None while no draft is pending), and a surfaced
    # draft is always pending-state and tied to its failed call.
    check("every dossier carries the email_draft key",
          all(
              "email_draft" in dd
              for dd in feed.all_dossiers().values()
              if isinstance(dd, dict) and "phone" in dd
          ))
    check("surfaced email drafts are pending and call-tied",
          all(
              dd["email_draft"]["state"] in ("draft", "approved")
              and dd["email_draft"]["call_id"]
              and dd["email_draft"]["subject"] and dd["email_draft"]["body"]
              for dd in feed.all_dossiers().values()
              if isinstance(dd, dict) and dd.get("email_draft")
          ))

    # IMIG research step: every dossier carries the state block with a
    # valid status, and a contact with no live research note and no
    # IMIG draft stays pitch-blocked (a draft alone never opens the
    # gate — only Deepak's verify promotes it into live research).
    check("every dossier carries a valid imig_research state",
          all(
              (dd.get("imig_research") or {}).get("status")
              in ("not_researched", "requested", "running", "drafted", "verified")
              for dd in feed.all_dossiers().values()
              if isinstance(dd, dict) and "imig_research" in dd
          ))
    unresearched = next(
        (ph for ph, rec in feed.records.items()
         if not (rec.get("research_note") or "").strip()
         and not feed.overrides.get(ph)),
        None,
    )
    if unresearched:
        ud = feed.dossier(unresearched)
        check("unresearched contact stays pitch-blocked with an IMIG state",
              ud["pitch"] is None and ud["imig_research"]["status"] != "verified",
              f"{unresearched}: {ud['imig_research']['status']}")

    allf = feed.all_dossiers()
    total = len(feed.records)
    keys = {k for k in allf if k != "generated_at"}
    check("--all covers every contact", keys == set(feed.records), f"{len(keys)}/{total}")
    check("--all chandra entry matches the single run", allf["+14089108200"] == d)
    pitched = sum(1 for k in keys if allf[k]["pitch"])
    blocked = sum(1 for k in keys if not allf[k]["pitch"])
    print(f"INFO  --all: {total} contacts, {pitched} pitched, {blocked} pitch-blocked")
    print("SELFTEST " + ("PASSED" if not fails else f"FAILED ({len(fails)})"))
    return 0 if not fails else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--phone", help="one contact, E.164 (dossier JSON to stdout)")
    g.add_argument("--all", action="store_true", help="write data/contact_dossiers.json for every contact")
    g.add_argument("--selftest", action="store_true", help="run the acceptance checks")
    args = ap.parse_args()

    feed = Feed()
    if args.selftest:
        return selftest()
    if args.phone:
        try:
            d = feed.dossier(args.phone)
        except KeyError as exc:
            print(json.dumps({"error": str(exc)}), file=sys.stderr)
            return 2
        print(json.dumps(d, indent=2, ensure_ascii=False))
        return 0
    payload = feed.all_dossiers()
    target = DATA / "contact_dossiers.json"
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, target)
    n = len(payload) - 1
    pitched = sum(1 for k, v in payload.items() if k != "generated_at" and v["pitch"])
    print(f"wrote {target} — {n} contacts, {pitched} pitched, {n - pitched} pitch-blocked")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
