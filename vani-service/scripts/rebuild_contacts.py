#!/usr/bin/env python3
"""Rebuild the caller-recognition store (data/contacts.json) from the
call-sheet CSVs + the service's own history. Run after call sheets
change; the app also rebuilds automatically when sources are newer
than the store.

Usage: python scripts/rebuild_contacts.py [--json]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vani.config import Settings
from vani.contacts import write_store


def main() -> int:
    settings = Settings.from_env()
    payload = write_store(settings.data_dir)
    if "--json" in sys.argv:
        print(json.dumps({"total_contacts": payload["total_contacts"], **payload["stats"]}, indent=2))
    else:
        print(f"contacts store rebuilt: {payload['total_contacts']} contacts")
        for k, v in payload["stats"].items():
            print(f"  {k}: {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
