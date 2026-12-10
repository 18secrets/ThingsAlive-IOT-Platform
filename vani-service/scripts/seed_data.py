#!/usr/bin/env python3
"""Seed-data export/import for moving Vani's state between instances.

The service keeps ALL state under its data dir (Settings.data_dir,
$VANI_DATA_DIR). Railway's filesystem is ephemeral, so the hosted
instance mounts a Railway Volume at the data path and the volume is
seeded ONCE from the VM's live data with this tool:

  VM side (at deploy time, so the snapshot is fresh):
      python3 scripts/seed_data.py --export            # -> seed-data/

  Hosted side (inside the container, e.g. via `railway ssh`):
      VANI_DATA_DIR=/data python3 scripts/seed_data.py --import seed-data

The bundle is code-shaped, not a raw data/ copy: per-instance runtime
files (pid files, logs, the current tunnel URL, the session snapshot,
the inbound-sync record) are EXCLUDED — the hosted instance must
regenerate those against its own URL and process, never inherit the
VM's. Import REFUSES to overwrite a data dir that already holds a
contacts.json (the sign of a live instance) unless --force is given.

See RAILWAY_DEPLOY.md for the full runbook.
"""
from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BUNDLE = ROOT / "seed-data"

# State that must survive the move. Missing files are skipped (some
# stores are created lazily, e.g. email_drafts.json).
SEED_FILES = [
    "contacts.json",
    "manual_contacts.json",
    "lane_overrides.json",
    "contact_dossiers.json",
    "credits_state.json",
    "usage_log.md",
    "call_history.jsonl",
    "armed_scripts.jsonl",
    "bookings.jsonl",
    "escalations.jsonl",
    "research_drafts.json",
    "research_requests.jsonl",
    "email_drafts.json",
]
SEED_DIRS = ["transcripts", "research_inbox"]


def data_dir() -> Path:
    env = os.environ.get("VANI_DATA_DIR", "").strip()
    return Path(env) if env else ROOT / "data"


def do_export(bundle: Path) -> int:
    src = data_dir()
    if not src.is_dir():
        print(f"export: data dir not found: {src}", file=sys.stderr)
        return 1
    bundle.mkdir(parents=True, exist_ok=True)
    copied, skipped = [], []
    for name in SEED_FILES:
        f = src / name
        if f.is_file():
            shutil.copy2(f, bundle / name)
            copied.append(name)
        else:
            skipped.append(name)
    for name in SEED_DIRS:
        d = src / name
        if d.is_dir():
            shutil.copytree(d, bundle / name, dirs_exist_ok=True)
            copied.append(name + "/")
        else:
            skipped.append(name + "/")
    print(f"exported {len(copied)} items from {src} -> {bundle}")
    for name in copied:
        print(f"  + {name}")
    for name in skipped:
        print(f"  - {name} (absent, skipped)")
    return 0


def do_import(bundle: Path, force: bool) -> int:
    if not bundle.is_dir():
        print(f"import: bundle not found: {bundle}", file=sys.stderr)
        return 1
    dst = data_dir()
    dst.mkdir(parents=True, exist_ok=True)
    if (dst / "contacts.json").exists() and not force:
        print(
            f"import REFUSED: {dst}/contacts.json already exists — this "
            "looks like a live instance. Re-run with --force only if you "
            "really mean to overwrite its state.",
            file=sys.stderr,
        )
        return 2
    copied = []
    for name in SEED_FILES:
        f = bundle / name
        if f.is_file():
            shutil.copy2(f, dst / name)
            copied.append(name)
    for name in SEED_DIRS:
        d = bundle / name
        if d.is_dir():
            shutil.copytree(d, dst / name, dirs_exist_ok=True)
            copied.append(name + "/")
    print(f"imported {len(copied)} items from {bundle} -> {dst}")
    for name in copied:
        print(f"  + {name}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--export", action="store_true", help="data dir -> bundle")
    g.add_argument("--import", dest="do_import", action="store_true",
                   help="bundle -> data dir (refuses to overwrite live state)")
    ap.add_argument("--bundle", default=str(DEFAULT_BUNDLE),
                    help=f"bundle directory (default: {DEFAULT_BUNDLE})")
    ap.add_argument("--force", action="store_true",
                    help="allow --import to overwrite an existing data dir")
    args = ap.parse_args()
    bundle = Path(args.bundle)
    if args.export:
        return do_export(bundle)
    return do_import(bundle, args.force)


if __name__ == "__main__":
    raise SystemExit(main())
