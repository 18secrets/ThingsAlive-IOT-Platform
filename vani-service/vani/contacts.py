"""Caller-recognition store for inbound calls (two-way calling).

Merges two sources into one lookup keyed by E.164 phone number:

  (a) SERVICE HISTORY — the service's own record of who Vani has
      called: data/call_history.jsonl (one JSON object per outbound
      attempt, appended by the /calls route), prior transcripts under
      data/transcripts/, and bookings in data/bookings.jsonl.
  (b) CAMPAIGN CONTACT LIST — the founder call-sheet CSVs in the
      goal's files/ directory (ThingsAlive_CallSheet_*.csv and the
      merged/trucking sheets): name, company, title, track, the
      email hook, attempt info and outcome notes.

The merged index lives at data/contacts.json and is (re)built by
scripts/rebuild_contacts.py (also auto-built on app start when
missing or older than the sources). Lookup is a plain dict read —
the inbound /voice webhook must answer Twilio in well under a
second, so no I/O-heavy work happens per call beyond loading the
JSON once and mtime-checking it.

Phone normalization: US-centric. Any digit string that reduces to
10 digits gets +1; 11 digits starting with 1 gets +; anything
already in +<digits> form is kept. Unparseable values are skipped.
"""
from __future__ import annotations

import csv
import json
import logging
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path

from .context import derive_audience_lane

log = logging.getLogger("vani.contacts")

GOAL_FILES_DIR = Path(__file__).resolve().parent.parent.parent.parent
STORE_FILENAME = "contacts.json"
HISTORY_FILENAME = "call_history.jsonl"
# Hand-added contacts (one-off test calls, corrections) that are NOT
# on any call sheet: a JSON list of record dicts in the data dir,
# merged by build_index so a rebuild never wipes them.
MANUAL_FILENAME = "manual_contacts.json"

# Sheets whose columns carry a usable Phone field. The trucking sheet
# is included for completeness — its Phone column is currently empty
# (Apollo pull pending), so it contributes zero contacts today.
CALL_SHEET_GLOBS = ("ThingsAlive_CallSheet_*.csv",)
EXTRA_SHEETS = (
    "ThingsAlive_Merged_CallSheet_Oct27-29_20261025.csv",
    "ThingsAlive_Trucking_CallSheet_20261024.csv",
)


def normalize_phone(raw: str | None) -> str:
    """Normalize a phone string to E.164 (+1XXXXXXXXXX for US)."""
    if not raw:
        return ""
    raw = str(raw).strip()
    if not raw:
        return ""
    digits = re.sub(r"\D", "", raw)
    if raw.startswith("+") and len(digits) >= 10:
        return "+" + digits
    if len(digits) == 11 and digits.startswith("1"):
        return "+" + digits
    if len(digits) == 10:
        return "+1" + digits
    return ""


def _norm_track(raw: str | None) -> str:
    """Call sheets carry free-text track values ('MI — ATTEMPT 3 ...').
    Reduce to the packet enum where recognizable."""
    t = (raw or "").strip().upper()
    if t.startswith("MI"):
        return "MI"
    if t.startswith("BP"):
        return "BP"
    if t.startswith("TRUCK"):
        return "TRUCKING"
    return ""


@dataclass
class HistoryEntry:
    when: str = ""
    direction: str = "outbound"
    outcome: str = ""
    summary: str = ""  # hook / what was said / attempt context
    source: str = ""  # call_history | transcript | booking | call_sheet


@dataclass
class ContactRecord:
    phone: str  # E.164, the index key
    name: str = ""
    company: str = ""
    title: str = ""
    email: str = ""
    track: str = ""  # MI | BP | TRUCKING | ""
    email_hook: str = ""
    research_note: str = ""
    # Spoken hook clause + hook detail (IMIG research step, Nov 2):
    # a verified research pack promotes its hook clause into the
    # record through manual_contacts.json; the dossier's pitch reads
    # them from here (spoken_hook_clause prefers the explicit clause).
    hook_clause: str = ""
    hook_detail: str = ""
    language: str = ""  # ASR locale hint, e.g. "en-IN" (section D3)
    # Audience lane (experience strategy): "engineering" |
    # "operations" | "" while unbuilt. build_index derives it from
    # the title for every record (an explicitly set lane — e.g. from
    # manual_contacts.json — always wins; see derive_audience_lane).
    audience_lane: str = ""
    timezone: str = ""  # prospect timezone label, e.g. "Eastern Time"
    # (call sheets carry a "Prospect TZ" column; outbound packets
    # default their spoken-times timezone from this record)
    sources: list[str] = field(default_factory=list)
    history: list[HistoryEntry] = field(default_factory=list)

    @property
    def first_name(self) -> str:
        return self.name.split()[0] if self.name else ""


def _clip(text: str | None, limit: int = 400) -> str:
    """Whitespace-normalize and cap a stored field. The cut is
    BOUNDARY-CLEAN — never mid-word: the pre-fix hard slice shipped
    Marty's research note as "...If Deepak did dial Friday u" and
    that fragment was read aloud on a live call (Nov 2, 2026).
    Prefer a sentence end inside the window, else the last word
    boundary; space-less strings (timestamps, ids) keep the hard cut."""
    text = " ".join((text or "").split())
    if len(text) <= limit:
        return text
    window = text[:limit]
    best = -1
    for sep in (". ", "! ", "? "):
        idx = window.rfind(sep)
        if idx > best:
            best = idx
    if best >= limit // 3:
        return window[: best + 1].strip()
    idx = window.rfind(" ")
    if idx > 0:
        return window[:idx].strip().rstrip(",;:—–-")
    return window


def _merge_into(rec: ContactRecord, src: dict, source_label: str) -> None:
    for key in ("name", "company", "title", "email", "email_hook", "research_note", "hook_clause", "hook_detail", "language", "timezone", "audience_lane"):
        val = _clip(src.get(key))
        if val and not getattr(rec, key):
            setattr(rec, key, val)
    track = _norm_track(src.get("track")) or src.get("track", "")
    if track in ("MI", "BP", "TRUCKING") and not rec.track:
        rec.track = track
    if source_label not in rec.sources:
        rec.sources.append(source_label)


def _index_call_sheets(index: dict[str, ContactRecord], files_dir: Path) -> int:
    count = 0
    paths: list[Path] = []
    for glob in CALL_SHEET_GLOBS:
        paths.extend(sorted(files_dir.glob(glob)))
    for name in EXTRA_SHEETS:
        p = files_dir / name
        if p.exists():
            paths.append(p)
    for path in paths:
        try:
            with path.open(newline="", encoding="utf-8-sig") as fh:
                rows = list(csv.DictReader(fh))
        except Exception as exc:
            log.warning("contacts: could not read %s: %s", path.name, exc)
            continue
        for row in rows:
            phone = normalize_phone(row.get("Phone"))
            if not phone:
                continue
            rec = index.setdefault(phone, ContactRecord(phone=phone))
            _merge_into(
                rec,
                {
                    "name": row.get("Name"),
                    "company": row.get("Company"),
                    "title": row.get("Title"),
                    "track": row.get("Track"),
                    "email_hook": row.get("EmailHook") or row.get("EmailHook (E1 subject)"),
                    "timezone": row.get("Prospect TZ") or row.get("Timezone") or row.get("TZ"),
                },
                f"call_sheet:{path.name}",
            )
            count += 1
            outcome = _clip(row.get("Outcome"), 500)
            notes = _clip(row.get("Notes"), 300)
            attempt = _clip(row.get("Attempt"), 60)
            if outcome or attempt:
                rec.history.append(
                    HistoryEntry(
                        when=_clip(row.get("CallDate"), 40),
                        direction="outbound (founder)",
                        outcome=outcome,
                        summary="; ".join(x for x in [f"attempt {attempt}" if attempt else "", notes] if x),
                        source=f"call_sheet:{path.name}",
                    )
                )
    return count


def _index_call_history(index: dict[str, ContactRecord], data_dir: Path) -> int:
    path = Path(data_dir) / HISTORY_FILENAME
    count = 0
    if not path.exists():
        return 0
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec_raw = json.loads(line)
        except json.JSONDecodeError:
            continue
        phone = normalize_phone(rec_raw.get("phone"))
        if not phone:
            continue
        count += 1
        rec = index.setdefault(phone, ContactRecord(phone=phone))
        _merge_into(
            rec,
            {
                "name": rec_raw.get("name") or rec_raw.get("contact_name"),
                "company": rec_raw.get("company"),
                "title": rec_raw.get("title"),
                "email": rec_raw.get("email"),
                "track": rec_raw.get("track"),
                "email_hook": rec_raw.get("email_hook"),
                "research_note": rec_raw.get("research_note"),
            },
            "call_history",
        )
        rec.history.append(
            HistoryEntry(
                when=_clip(rec_raw.get("ts"), 40),
                direction=rec_raw.get("direction", "outbound"),
                outcome=_clip(rec_raw.get("outcome"), 300),
                summary="; ".join(
                    x
                    for x in [
                        f"email hook: {rec_raw['email_hook']}" if rec_raw.get("email_hook") else "",
                        f"step {rec_raw['step_number']}" if rec_raw.get("step_number") else "",
                        f"attempt {rec_raw['attempt_number']}" if rec_raw.get("attempt_number") else "",
                        _clip(rec_raw.get("research_note"), 200),
                    ]
                    if x
                ),
                source="call_history",
            )
        )
    return count


def _index_transcripts(index: dict[str, ContactRecord], data_dir: Path) -> int:
    tdir = Path(data_dir) / "transcripts"
    count = 0
    if not tdir.exists():
        return 0
    for path in sorted(tdir.glob("*.jsonl")):
        phone = ""
        lines_out: list[str] = []
        outcome = ""
        when = ""
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("kind") == "call_started":
                    pkt = ev.get("packet") or {}
                    phone = normalize_phone(pkt.get("phone"))
                    if not when:
                        when = _clip(ev.get("ts"), 40)
                elif ev.get("kind") == "transcript" and ev.get("final"):
                    role = "Vani" if ev.get("role") == "vani" else "Caller"
                    lines_out.append(f"{role}: {_clip(ev.get('text'), 160)}")
                elif ev.get("kind") == "call_ended":
                    outcome = _clip(ev.get("outcome"), 200)
        except Exception as exc:
            log.warning("contacts: transcript %s unreadable: %s", path.name, exc)
            continue
        if not phone:
            continue
        count += 1
        rec = index.setdefault(phone, ContactRecord(phone=phone))
        rec.history.append(
            HistoryEntry(
                when=when,
                direction="call (transcript)",
                outcome=outcome,
                summary=" | ".join(lines_out[:4]),
                source=f"transcript:{path.name}",
            )
        )
        if "transcripts" not in rec.sources:
            rec.sources.append("transcripts")
    return count


def _index_bookings(index: dict[str, ContactRecord], data_dir: Path) -> int:
    path = Path(data_dir) / "bookings.jsonl"
    count = 0
    if not path.exists():
        return 0
    # Bookings carry no phone; match by name+company onto existing records.
    by_key: dict[tuple[str, str], ContactRecord] = {}
    for rec in index.values():
        if rec.name:
            by_key[(rec.name.strip().lower(), rec.company.strip().lower())] = rec
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            b = json.loads(line)
        except json.JSONDecodeError:
            continue
        key = ((b.get("prospect_name") or "").strip().lower(), (b.get("company") or "").strip().lower())
        rec = by_key.get(key)
        if rec is None:
            continue
        count += 1
        rec.history.append(
            HistoryEntry(
                when=_clip(b.get("ts"), 40),
                direction="booking",
                outcome=f"Meeting booked for {b.get('chosen_time', '')}".strip(),
                summary=_clip(b.get("notes"), 200),
                source="bookings",
            )
        )
        if "bookings" not in rec.sources:
            rec.sources.append("bookings")
    return count


def _index_manual(index: dict[str, ContactRecord], data_dir: Path) -> int:
    """Hand-added contacts from data/manual_contacts.json (a JSON list
    of record dicts: phone, name, company, title, email, track,
    email_hook, research_note). Merged last so a manual entry fills
    any field the other sources left empty, and survives rebuilds."""
    path = Path(data_dir) / MANUAL_FILENAME
    count = 0
    if not path.exists():
        return 0
    try:
        entries = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        log.warning("contacts: manual file unreadable: %s", exc)
        return 0
    if isinstance(entries, dict):
        entries = [entries]
    for src in entries:
        if not isinstance(src, dict):
            continue
        phone = normalize_phone(src.get("phone"))
        if not phone:
            continue
        rec = index.setdefault(phone, ContactRecord(phone=phone))
        _merge_into(rec, src, "manual")
        count += 1
    return count


def build_index(data_dir: Path, files_dir: Path = GOAL_FILES_DIR) -> dict:
    """Build the merged index; returns {phone: record-dict} plus stats."""
    index: dict[str, ContactRecord] = {}
    stats = {
        "call_sheet_rows": _index_call_sheets(index, files_dir),
        "call_history_rows": _index_call_history(index, data_dir),
        "transcript_calls": _index_transcripts(index, data_dir),
        "booking_rows": _index_bookings(index, data_dir),
        "manual_rows": _index_manual(index, data_dir),
    }
    # Audience lane derivation (experience strategy): resolve every
    # record's lane from its final merged title; a lane explicitly
    # set by a source (manual contacts) always wins.
    for rec in index.values():
        rec.audience_lane = derive_audience_lane(rec.title, rec.audience_lane)
    return {
        "records": {phone: asdict(rec) for phone, rec in sorted(index.items())},
        "stats": stats,
        "total_contacts": len(index),
    }


def write_store(data_dir: Path, files_dir: Path = GOAL_FILES_DIR) -> dict:
    payload = build_index(data_dir, files_dir)
    out = Path(data_dir) / STORE_FILENAME
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    log.info("contacts store written: %s (%s)", out, payload["stats"])
    return payload


class ContactStore:
    """Read-side lookup used by the inbound flow. Loads contacts.json
    once and reloads when the file's mtime changes."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / STORE_FILENAME
        self._mtime: float = 0.0
        self._records: dict[str, dict] = {}
        self.stats: dict = {}
        self._reload()

    def _reload(self) -> None:
        try:
            mtime = self._path.stat().st_mtime
        except FileNotFoundError:
            self._records, self.stats, self._mtime = {}, {}, 0.0
            return
        if mtime == self._mtime:
            return
        payload = json.loads(self._path.read_text(encoding="utf-8"))
        self._records = payload.get("records", {})
        self.stats = payload.get("stats", {})
        self._mtime = mtime

    def __len__(self) -> int:
        self._reload()
        return len(self._records)

    def all_records(self) -> list[dict]:
        """Copies of every indexed record (field verification scans
        these; callers must not mutate the cache)."""
        self._reload()
        return [dict(r) for r in self._records.values()]

    def lookup(self, phone: str) -> ContactRecord | None:
        self._reload()
        key = normalize_phone(phone)
        raw = self._records.get(key)
        if raw is None:
            return None
        raw = dict(raw)  # copy — never mutate the cached store
        hist = [HistoryEntry(**h) for h in raw.pop("history", [])]
        rec = ContactRecord(**raw)
        rec.history = hist
        # Stores built before the lane existed carry no lane (or a
        # stale one): resolve it here so callers always see a lane.
        rec.audience_lane = derive_audience_lane(rec.title, rec.audience_lane)
        return rec


def append_call_history(data_dir: Path, record: dict) -> None:
    """Append one attempt to data/call_history.jsonl (the service's own
    durable registry — the in-memory `pending` dict does not survive
    restarts, and recognition must)."""
    path = Path(data_dir) / HISTORY_FILENAME
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")
