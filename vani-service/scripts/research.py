#!/usr/bin/env python3
"""IMIG research control plane — the Command Center's research step
(Deepak, Nov 2 2026: "the step call will be sdr command center,
research will be imig").

The pipeline is Apollo (contacts) → IMIG (research) → callable list →
Vani, and we never call a customer blind. This CLI is how the Command
Center drives the step; all state lives in the stores owned by
vani/research.py (research_requests.jsonl + research_drafts.json +
manual_contacts.json on promotion):

  request       Deepak asks for research on a company (+ optional
                contact phone). Records the request ONLY — no result
                is fabricated; the state reads "requested" until a
                real IMIG run is ingested.
  ingest        A completed IMIG run, as a JSON file in the schema
                documented in vani/research.py, becomes a DRAFT pack
                on the contact. Person facts land flagged unverified.
                A draft never satisfies the research gate.
  ingest-inbox  Ingest every not-yet-ingested *.json dropped in
                data/research_inbox/ (the file-drop convention).
  verify        Deepak's explicit "Mark verified": promotes the
                draft's research note + hook clause + email hook into
                data/manual_contacts.json and rebuilds the contacts
                index — the one moment the contact flips callable.
  status        The effective research state for a phone/company.

Usage (JSON result to stdout; exit 0 on success):
  python3 scripts/research.py request --company Veeco [--phone +1...] [--by Deepak]
  python3 scripts/research.py ingest --file data/research_inbox/veeco.json
  python3 scripts/research.py ingest-inbox
  python3 scripts/research.py verify --phone +1... [--by Deepak]
  python3 scripts/research.py status --phone +1... | --company Veeco

Runs fully offline: no service, no network, no secrets. Running IMIG
itself is a browser task done outside this CLI; its output arrives
through ingest.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
sys.path.insert(0, str(ROOT))

from vani import research  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("request")
    p.add_argument("--company", default="")
    p.add_argument("--phone", default="")
    p.add_argument("--by", default="Deepak")

    p = sub.add_parser("ingest")
    p.add_argument("--file", required=True)

    sub.add_parser("ingest-inbox")

    p = sub.add_parser("verify")
    p.add_argument("--phone", required=True)
    p.add_argument("--by", default="Deepak")

    p = sub.add_parser("status")
    p.add_argument("--phone", default="")
    p.add_argument("--company", default="")

    args = ap.parse_args()
    if args.cmd == "request":
        result = research.record_request(DATA, args.company, args.phone, args.by)
    elif args.cmd == "ingest":
        result = research.ingest_file(DATA, Path(args.file))
    elif args.cmd == "ingest-inbox":
        result = research.ingest_inbox(DATA)
    elif args.cmd == "verify":
        result = research.promote_draft(DATA, args.phone, args.by)
    else:  # status
        result = {"ok": True, "research": research.research_state(
            DATA, phone=args.phone, company=args.company)}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
