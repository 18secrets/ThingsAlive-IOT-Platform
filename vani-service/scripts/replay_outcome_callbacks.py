#!/usr/bin/env python3
"""Replay refused outcome callbacks from the alert ledger (Dec 9,
2026 handover, Issue 3).

Every settled alert-call outcome is written to data/alert_calls.jsonl
BEFORE its callback is attempted, so a callback the platform refused
(the 8 Dec 401s: X-Vani-Secret was never sent) is not lost — it can
be rebuilt from the ledger and sent again once VANI_CALLBACK_SECRET
is set. The platform dedupes on event_id + attempt, so replaying an
outcome it already holds is harmless.

Only call outcomes (state "settled") are replayed; each goes to the
callback URL recorded on its own refused callback row. Nothing is
sent unless --send is given — the default is a dry run that prints
the payloads.

Usage (run where the service's data dir lives, with its env loaded):
  python3 scripts/replay_outcome_callbacks.py --event <event_id>           # dry run
  python3 scripts/replay_outcome_callbacks.py --event <event_id> --send
  python3 scripts/replay_outcome_callbacks.py --all-refused [--send]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vani.config import Settings  # noqa: E402
from vani.machine_lane import AlertLedger, post_outcome_callback  # noqa: E402


def refused_outcomes(rows: list[dict], event_id: str | None) -> list[tuple[str, dict]]:
    """(callback_url, payload) for each settled outcome whose
    callback never landed. A later successful callback for the same
    (event, call, outcome) — a replay that already worked — removes
    it from the list."""
    # Callback rows written since this fix carry call_id; older ones
    # (8 Dec) carry only event_id + outcome, so both keys are kept.
    def keys(r: dict) -> list[tuple]:
        ks = [(r.get("event_id"), r.get("outcome"))]
        if r.get("call_id"):
            ks.append((r.get("event_id"), r.get("call_id")))
        return ks

    landed: set[tuple] = set()
    refused_url: dict[tuple, str] = {}
    for r in rows:
        if r.get("state") != "callback":
            continue
        for k in keys(r):
            if r.get("callback_ok"):
                landed.add(k)
            else:
                refused_url[k] = r.get("callback_url") or ""
    dialed_at = {
        r.get("call_id"): r.get("ts")
        for r in rows
        if r.get("state") == "dialing" and r.get("call_id")
    }
    out = []
    for r in rows:
        if r.get("state") != "settled":
            continue
        if event_id and r.get("event_id") != event_id:
            continue
        by_call = (r.get("event_id"), r.get("call_id"))
        by_outcome = (r.get("event_id"), r.get("outcome"))
        key = by_call if by_call in refused_url or by_call in landed else by_outcome
        if key in landed or not refused_url.get(key):
            continue
        payload = {
            "event_id": r.get("event_id"),
            "call_id": r.get("call_id"),
            "account_id": r.get("account_id"),
            "machine_id": r.get("machine_id"),
            "outcome": r.get("outcome"),
            "summary": r.get("summary"),
            "duration_s": r.get("duration_s"),
            "attempt": r.get("attempt"),
            "called_at": dialed_at.get(r.get("call_id")) or r.get("ts"),
        }
        out.append((refused_url[key], payload))
    return out


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    which = ap.add_mutually_exclusive_group(required=True)
    which.add_argument("--event", help="replay this event_id's refused outcomes")
    which.add_argument("--all-refused", action="store_true", help="replay every refused outcome")
    ap.add_argument("--send", action="store_true", help="actually POST (default: dry run)")
    args = ap.parse_args()

    settings = Settings.from_env()
    ledger = AlertLedger(settings.data_dir)
    todo = refused_outcomes(ledger.rows(), args.event)
    if not todo:
        print(json.dumps({"replayed": 0, "note": "no refused outcomes found"}))
        return 0
    if args.send and not settings.vani_callback_secret:
        print("VANI_CALLBACK_SECRET is unset — the platform would refuse every replay.", file=sys.stderr)
        return 2
    results = []
    for url, payload in todo:
        if not args.send:
            results.append({"url": url, "payload": payload, "sent": False})
            continue
        ok = await post_outcome_callback(url, payload, settings.vani_callback_secret)
        ledger.append({
            "event_id": payload["event_id"], "account_id": payload["account_id"],
            "machine_id": payload["machine_id"], "state": "callback",
            "outcome": payload["outcome"], "call_id": payload["call_id"],
            "attempt": payload["attempt"], "callback_ok": ok, "callback_url": url,
            "replay": True,
        })
        results.append({"url": url, "payload": payload, "sent": True, "ok": ok})
    print(json.dumps({"replayed": len(results), "results": results}, indent=2))
    return 0 if all(r.get("ok", True) for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
