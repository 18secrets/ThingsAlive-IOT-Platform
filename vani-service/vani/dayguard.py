"""One-call-per-contact-per-day guard + reschedule proposals (Fix C,
Oct 30 2026 — after Kitz and Remmes each got TWO Vani calls in one
day because nothing stopped the second arm).

Pure helpers shared by the service (vani/app.py POST /calls gate)
and the dossier feed (scripts/contact_dossier.py), so the refusal
the service gives and the state the Command Center shows can never
drift apart.

Counting rule: a "real dial attempt" is a call_id in the durable
call_history.jsonl with at least one outbound row. Gate-refusals
write no history and dry-run arms return before append_call_history,
so neither can ever count. Correction rows and inbound rows never
count. Days are America/Chicago days.
"""
from __future__ import annotations

import csv
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from .contacts import GOAL_FILES_DIR, normalize_phone

CT = ZoneInfo("America/Chicago")


def load_history_rows(data_dir: Path) -> list[dict]:
    """All rows of call_history.jsonl, tolerating concatenated-object
    lines (the file's first line carries two objects from the first
    dry-run build — same raw_decode discipline as the dossier feed)."""
    path = Path(data_dir) / "call_history.jsonl"
    if not path.exists():
        return []
    rows: list[dict] = []
    dec = json.JSONDecoder()
    for line in path.read_text(encoding="utf-8").splitlines():
        idx = 0
        line = line.strip()
        while idx < len(line):
            try:
                row, end = dec.raw_decode(line, idx)
            except json.JSONDecodeError:
                break
            idx = end
            if isinstance(row, dict):
                rows.append(row)
    return rows


def _ct_date(ts_iso: str) -> date | None:
    try:
        dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(CT).date()


def today_outbound_calls(
    rows: list[dict], now: datetime | None = None
) -> dict[str, list[dict]]:
    """Today's (CT) real outbound attempts, grouped by normalized
    phone, oldest first. One summary per call_id:
    {call_id, phone, first_ts, last_ts, outcome, trial} — outcome is
    the final non-"queued" outcome, or "queued" while unresolved."""
    today = (now or datetime.now(CT)).astimezone(CT).date()
    grouped: dict[str, dict] = {}
    for r in rows:
        if r.get("type") == "correction":
            continue
        # Machine-lane alert calls (Nov 3, 2026) share the history
        # file so the panel sees them, but they are NOT SDR dial
        # attempts: they never trigger this guard and never consume
        # a contact's attempts (the machine lane keeps its own
        # ledger in data/alert_calls.jsonl).
        if r.get("lane") == "machine":
            continue
        if (r.get("direction") or "") != "outbound":
            continue
        cid = r.get("call_id")
        ts = r.get("ts") or ""
        if not cid or not ts or _ct_date(ts) != today:
            continue
        phone = normalize_phone(r.get("phone") or "")
        if not phone:
            continue
        g = grouped.setdefault(
            cid,
            {
                "call_id": cid,
                "phone": phone,
                "first_ts": ts,
                "last_ts": ts,
                "outcome": "",
                "trial": False,
            },
        )
        g["first_ts"] = min(g["first_ts"], ts)
        g["last_ts"] = max(g["last_ts"], ts)
        outcome = (r.get("outcome") or "").strip()
        if outcome and outcome != "queued":
            g["outcome"] = outcome
        if r.get("trial"):
            g["trial"] = True
    for g in grouped.values():
        if not g["outcome"]:
            g["outcome"] = "queued"
    by_phone: dict[str, list[dict]] = {}
    for g in grouped.values():
        by_phone.setdefault(g["phone"], []).append(g)
    for calls in by_phone.values():
        calls.sort(key=lambda c: c["first_ts"])
    return by_phone


def called_today(
    rows: list[dict], phone: str, now: datetime | None = None
) -> dict | None:
    """The first of today's real outbound calls to this phone, or
    None. This is the guard's trigger: one is already too many."""
    calls = today_outbound_calls(rows, now).get(normalize_phone(phone), [])
    return calls[0] if calls else None


def next_working_days(now: datetime | None = None, count: int = 3) -> list[date]:
    """The next `count` Mon–Fri days after today (CT), in order."""
    d = (now or datetime.now(CT)).astimezone(CT).date()
    out: list[date] = []
    while len(out) < count:
        d += timedelta(days=1)
        if d.weekday() < 5:
            out.append(d)
    return out


def scheduled_dial_counts(
    days: list[date], files_dir: Path = GOAL_FILES_DIR
) -> dict[str, int]:
    """Already-scheduled dials per day, from the call sheets the
    service can see: rows across ThingsAlive_CallSheet_*{YYYYMMDD}*.csv
    in the goal files dir (founder sheets are the schedule of record;
    a day with no sheet yet counts 0)."""
    counts: dict[str, int] = {}
    files_dir = Path(files_dir)
    for d in days:
        suffix = d.strftime("%Y%m%d")
        total = 0
        for path in sorted(files_dir.glob(f"ThingsAlive_CallSheet_*{suffix}*.csv")):
            try:
                with path.open(newline="", encoding="utf-8-sig") as fh:
                    total += sum(1 for _ in csv.DictReader(fh))
            except Exception:
                continue
        counts[d.isoformat()] = total
    return counts


def day_label(d: date) -> str:
    return d.strftime("%a %b ") + str(d.day) + d.strftime(", %Y")


def followup_day(now: datetime | None = None) -> date:
    """The follow-up day for a call made today (Deepak, Nov 2 2026 —
    "give gap for next follow for todays made call we can do after a
    week"): call date + 7 calendar days, rolled forward past any
    weekend to the next working day. Replaces the Oct 30
    next-working-day proposal."""
    d = (now or datetime.now(CT)).astimezone(CT).date() + timedelta(days=7)
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d


def build_proposals(
    now: datetime | None = None, files_dir: Path = GOAL_FILES_DIR
) -> list[dict]:
    """The one-week follow-up day for a call made today, plus the two
    working days after it as alternates, with their scheduled-dial
    counts; the one-week day is the recommended reschedule day."""
    now = now or datetime.now(CT)
    first = followup_day(now)
    anchor = datetime(first.year, first.month, first.day, tzinfo=CT)
    days = [first, *next_working_days(anchor, count=2)]
    counts = scheduled_dial_counts(days, files_dir)
    return [
        {
            "date": d.isoformat(),
            "label": day_label(d),
            "weekday": d.strftime("%A"),
            "scheduled_dials": counts.get(d.isoformat(), 0),
            "recommended": i == 0,
        }
        for i, d in enumerate(days)
    ]


def ct_time_label(ts_iso: str) -> str:
    """'1:34 PM CT' from an ISO timestamp."""
    try:
        dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return ts_iso
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    ct = dt.astimezone(CT)
    return ct.strftime("%I:%M %p").lstrip("0") + " CT"


def guard_message(name: str, first_call: dict, proposals: list[dict]) -> str:
    """The refusal, in Deepak's operationalized words."""
    who = name or "This contact"
    rec = next((p for p in proposals if p.get("recommended")), proposals[0] if proposals else None)
    nxt = f" Next follow-up (one-week gap): {rec['label']}." if rec else ""
    return (
        f"Already called {who} today at {ct_time_label(first_call['first_ts'])} "
        f"({first_call['outcome']}) — one call per contact per day.{nxt}"
    )
