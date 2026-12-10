#!/usr/bin/env python3
"""Lane override control plane — Deepak's "Assign to Vani" (Oct 30).

A founder-lane (hand-worked Tier-1) contact normally never reaches
Vani's arming path. Deepak can deliberately override that per contact:
"Vani takes this one." The assignment is explicit and auditable —
who assigned it and when — and reversible ("Return to founder lane").

Storage (both durable, both survive contacts-index rebuilds):
  data/lane_overrides.json — {phone: {lane: "vani", assigned_by,
      assigned_at, research_written, research_prev}} — the single
      source of truth for lane. The dossier feed surfaces it as
      `lane_override`; the Command Center's brief + schedule read it
      from there, so brief, schedule, and dossier never disagree.
  data/manual_contacts.json — the Vani research note written through
      this flow rides the existing manual-contacts pattern (merged
      last into the index, fills the record's empty research_note).
      The override record remembers what the manual research_note was
      before the flow wrote it (usually nothing) so clear-research
      restores the exact prior state.

Usage (JSON result to stdout either way; exit 0 on success):
  python3 scripts/lane_override.py assign --phone +1... [--by Deepak]
  python3 scripts/lane_override.py return --phone +1...
  python3 scripts/lane_override.py set-research --phone +1... --text-file F
  python3 scripts/lane_override.py clear-research --phone +1...
  python3 scripts/lane_override.py status --phone +1...

Runs fully offline: no service, no network, no secrets.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
sys.path.insert(0, str(ROOT))

from vani.contacts import normalize_phone, write_store  # noqa: E402

OVERRIDES_FILENAME = "lane_overrides.json"
MANUAL_FILENAME = "manual_contacts.json"


def _load_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _save_json(path: Path, payload) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _load_overrides() -> dict:
    data = _load_json(DATA / OVERRIDES_FILENAME, {})
    return data if isinstance(data, dict) else {}


def _load_manual() -> list:
    data = _load_json(DATA / MANUAL_FILENAME, [])
    if isinstance(data, dict):
        return [data]
    return data if isinstance(data, list) else []


def _manual_entry(entries: list, phone: str) -> dict | None:
    for e in entries:
        if isinstance(e, dict) and normalize_phone(e.get("phone") or "") == phone:
            return e
    return None


def _rebuild() -> None:
    write_store(DATA)


def _index_research_note(phone: str) -> str:
    payload = _load_json(DATA / "contacts.json", {})
    rec = (payload.get("records") or {}).get(phone) or {}
    return rec.get("research_note", "") or ""


def cmd_assign(args) -> dict:
    phone = normalize_phone(args.phone)
    if not phone:
        return {"ok": False, "error": "phone required"}
    overrides = _load_overrides()
    rec = {
        "lane": "vani",
        "assigned_by": args.by,
        "assigned_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "research_written": bool(overrides.get(phone, {}).get("research_written", False)),
        "research_prev": overrides.get(phone, {}).get("research_prev"),
    }
    overrides[phone] = rec
    _save_json(DATA / OVERRIDES_FILENAME, overrides)
    return {"ok": True, "phone": phone, "lane_override": {
        "lane": rec["lane"], "assigned_by": rec["assigned_by"],
        "assigned_at": rec["assigned_at"]}}


def cmd_return(args) -> dict:
    phone = normalize_phone(args.phone)
    overrides = _load_overrides()
    existed = overrides.pop(phone, None) is not None
    if existed:
        _save_json(DATA / OVERRIDES_FILENAME, overrides)
    return {"ok": True, "phone": phone, "returned": existed}


def cmd_set_research(args) -> dict:
    phone = normalize_phone(args.phone)
    text = Path(args.text_file).read_text(encoding="utf-8").strip()
    if not phone or not text:
        return {"ok": False, "error": "phone and non-empty research text required"}
    entries = _load_manual()
    entry = _manual_entry(entries, phone)
    overrides = _load_overrides()
    ov = overrides.get(phone)
    prev = entry.get("research_note") if entry else None
    if ov is not None and not ov.get("research_written"):
        ov["research_prev"] = prev
        ov["research_written"] = True
        overrides[phone] = ov
        _save_json(DATA / OVERRIDES_FILENAME, overrides)
    if entry is None:
        entry = {"phone": phone, "research_note": text}
        entries.append(entry)
    else:
        entry["research_note"] = text
    _save_json(DATA / MANUAL_FILENAME, entries)
    _rebuild()
    return {"ok": True, "phone": phone, "research_note_len": len(text),
            "effective_research_note": _index_research_note(phone)}


def cmd_clear_research(args) -> dict:
    phone = normalize_phone(args.phone)
    overrides = _load_overrides()
    ov = overrides.get(phone) or {}
    prev = ov.get("research_prev")
    entries = _load_manual()
    entry = _manual_entry(entries, phone)
    changed = False
    if entry is not None:
        if prev:
            entry["research_note"] = prev
        elif set(entry.keys()) <= {"phone", "research_note"}:
            entries.remove(entry)  # flow-created entry: drop it whole
        else:
            entry.pop("research_note", None)
        changed = True
        _save_json(DATA / MANUAL_FILENAME, entries)
    if ov:
        ov["research_written"] = False
        ov["research_prev"] = None
        overrides[phone] = ov
        _save_json(DATA / OVERRIDES_FILENAME, overrides)
    if changed:
        _rebuild()
    return {"ok": True, "phone": phone, "cleared": changed,
            "effective_research_note": _index_research_note(phone)}


def cmd_status(args) -> dict:
    phone = normalize_phone(args.phone)
    overrides = _load_overrides()
    ov = overrides.get(phone)
    entries = _load_manual()
    entry = _manual_entry(entries, phone)
    return {
        "ok": True,
        "phone": phone,
        "lane_override": ({"lane": ov["lane"], "assigned_by": ov.get("assigned_by", ""),
                           "assigned_at": ov.get("assigned_at", "")} if ov else None),
        "manual_research_present": bool(entry and (entry.get("research_note") or "").strip()),
        "index_research_note": _index_research_note(phone),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("assign", "return", "set-research", "clear-research", "status"):
        p = sub.add_parser(name)
        p.add_argument("--phone", required=True)
        if name == "assign":
            p.add_argument("--by", default="Deepak")
        if name == "set-research":
            p.add_argument("--text-file", required=True)
    args = ap.parse_args()
    fn = {"assign": cmd_assign, "return": cmd_return,
          "set-research": cmd_set_research, "clear-research": cmd_clear_research,
          "status": cmd_status}[args.cmd]
    result = fn(args)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
