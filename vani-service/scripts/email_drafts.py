#!/usr/bin/env python3
"""Follow-up email drafts control plane — the Command Center's
surface for the auto-draft-on-voicemail-failure step (Deepak, Nov 2
2026: "auto-draft on voicemail failure, I approve each send").

Drafts are CREATED only by the service trigger (a Vani outbound call
ending with no voicemail landed — see vani/email_drafts.py). This
CLI is how everyone else touches the store:

  list        Drafts, optionally filtered (--state
              draft|approved|sent|discarded|pending, --phone).
  show        One draft by id.
  count       How many drafts are pending (draft + approved —
              approved still needs its send executed).
  approve     Deepak's approval: records who/when and snapshots the
              final subject+body. State becomes APPROVED — AWAITING
              SEND. It never claims the email was sent.
  edit        Deepak's in-panel text edit (draft state only,
              re-validated; --subject inline, body via --body-file,
              the lane_override.py convention).
  mark-sent   The send writeback: called ONLY after the Apollo send
              was executed and confirmed; --evidence carries the
              confirmation (e.g. the Apollo activity timestamp).
              Refuses without evidence, and from any state but
              approved.
  discard     Drop a pending draft.

Usage (JSON result to stdout; exit 0 on success):
  python3 scripts/email_drafts.py list [--state pending] [--phone +1...]
  python3 scripts/email_drafts.py show --id ed_...
  python3 scripts/email_drafts.py count
  python3 scripts/email_drafts.py approve --id ed_... [--by Deepak]
  python3 scripts/email_drafts.py edit --id ed_... [--subject "..."] [--body-file path]
  python3 scripts/email_drafts.py mark-sent --id ed_... --evidence "..."
  python3 scripts/email_drafts.py discard --id ed_...

Runs fully offline. The data dir defaults to the service's data/
(VANI_DATA_DIR overrides it, the same convention as vani/config.py —
the test suites use it to work in a temp dir).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get("VANI_DATA_DIR") or (ROOT / "data"))
sys.path.insert(0, str(ROOT))

from vani import email_drafts  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("list")
    p.add_argument("--state", default="")
    p.add_argument("--phone", default="")

    p = sub.add_parser("show")
    p.add_argument("--id", required=True)

    sub.add_parser("count")

    p = sub.add_parser("approve")
    p.add_argument("--id", required=True)
    p.add_argument("--by", default="Deepak")

    p = sub.add_parser("edit")
    p.add_argument("--id", required=True)
    p.add_argument("--subject", default=None)
    p.add_argument("--body-file", default=None)

    p = sub.add_parser("mark-sent")
    p.add_argument("--id", required=True)
    p.add_argument("--evidence", required=True)

    p = sub.add_parser("discard")
    p.add_argument("--id", required=True)

    args = ap.parse_args()
    if args.cmd == "list":
        result = {"ok": True, "drafts": email_drafts.list_drafts(DATA, state=args.state, phone=args.phone)}
    elif args.cmd == "show":
        draft = email_drafts.get_draft(DATA, args.id)
        result = (
            {"ok": True, "draft": draft}
            if draft is not None
            else {"ok": False, "error": f"no email draft with id {args.id}", "draft": None}
        )
    elif args.cmd == "count":
        result = {"ok": True, "pending": email_drafts.pending_count(DATA)}
    elif args.cmd == "approve":
        result = email_drafts.approve_draft(DATA, args.id, by=args.by)
    elif args.cmd == "edit":
        body = None
        if args.body_file:
            body = Path(args.body_file).read_text(encoding="utf-8")
        result = email_drafts.update_draft(DATA, args.id, subject=args.subject, body=body)
    elif args.cmd == "mark-sent":
        result = email_drafts.mark_sent(DATA, args.id, args.evidence)
    else:  # discard
        result = email_drafts.discard_draft(DATA, args.id)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
