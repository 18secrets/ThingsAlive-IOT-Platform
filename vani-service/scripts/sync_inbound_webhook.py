#!/usr/bin/env python3
"""Point the Twilio number's inbound voice webhook at the CURRENT
PUBLIC_BASE_URL (/voice-inbound), and record the result in
data/inbound_sync.json. Called by scripts/sync_inbound_webhook.sh,
which start_vani.sh invokes on every fresh service start — the
tunnel URL is ephemeral, so the webhook must be re-pointed whenever
the service (re)starts with a new base URL.

Read-back verified: after any update, the number resource is
fetched again and its voice_url compared. Exit 0 = in sync (or
updated + verified). Exit 1 = could not sync (service start treats
this as a warning — outbound still works; inbound won't until a
sync succeeds).
"""
from __future__ import annotations

import asyncio
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vani.config import Settings
from vani.telephony import fetch_account, fetch_own_number, update_number_webhooks


async def _run() -> int:
    settings = Settings.from_env()
    if not settings.status()["twilio_configured"]:
        print("sync skipped: Twilio not configured")
        return 0
    if not settings.public_base_url:
        print("sync skipped: PUBLIC_BASE_URL not set")
        return 0
    desired = f"{settings.public_base_url}/voice-inbound"
    desired_sms = f"{settings.public_base_url}/sms-inbound"
    last_exc: Exception | None = None
    for attempt in range(3):
        try:
            number = await fetch_own_number(settings)
            changed = number["voice_url"] != desired or number.get("sms_url") != desired_sms
            if changed:
                await update_number_webhooks(settings, number["sid"], desired, desired_sms)
                number = await fetch_own_number(settings)  # read-back
            account = await fetch_account(settings)
            record = {
                "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "number_sid": number["sid"],
                "voice_url": number["voice_url"],
                "desired_voice_url": desired,
                # in_sync keeps its original meaning (voice) — the
                # Command Center's session_live verdict rides on it;
                # SMS sync is reported on its own key.
                "in_sync": number["voice_url"] == desired,
                "sms_url": number.get("sms_url"),
                "desired_sms_url": desired_sms,
                "sms_in_sync": number.get("sms_url") == desired_sms,
                "updated_this_run": changed,
                "account_type": account["type"],
                "account_status": account["status"],
            }
            out = settings.data_dir / "inbound_sync.json"
            out.write_text(json.dumps(record, indent=2), encoding="utf-8")
            print(
                f"inbound webhook {' updated ->' if changed else ' already'} {number['voice_url']} "
                f"(account type={account['type']}, in_sync={record['in_sync']}, "
                f"sms_in_sync={record['sms_in_sync']})"
            )
            return 0 if record["in_sync"] else 1
        except Exception as exc:  # proxy flakiness observed Oct 29 — retry
            last_exc = exc
            await asyncio.sleep(3 * (attempt + 1))
    print(f"sync FAILED after retries: {last_exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_run()))
