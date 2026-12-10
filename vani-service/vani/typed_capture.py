"""Typed email capture (Oct 29, section D1) — the highest-impact ASR
fix: instead of spelling an email aloud letter-by-letter (ASR turned
punitha.chowdary@gmail.com into "tonita.chaudhry@gmail.com"), Vani
texts the caller from the Twilio number and the caller replies with
the address TYPED. The typed address is the primary capture; voice
spell-back is the fallback.

Store: <data_dir>/typed_captures.json, keyed by normalized phone:
{phone: {"email": str|None, "raw_body": str, "ts": iso, "call_id": str}}
The /sms-inbound webhook writes; CallSession reads before booking.

Delivery honesty: US SMS from a local number requires A2P 10DLC
registration. Sends go through the real Twilio API and the tool
result reports exactly what Twilio said — a filtered/failed send is
reported as failed, never papered over.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path

from .contacts import normalize_phone

STORE_FILENAME = "typed_captures.json"
CAPTURE_TTL_S = 24 * 3600  # a typed reply is fresh for a day

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def extract_email(text: str) -> str | None:
    """First plausible email address in a text body, or None."""
    m = _EMAIL_RE.search(text or "")
    if not m:
        return None
    return m.group(0).strip(".,;<>").lower()


def _path(data_dir: Path) -> Path:
    return Path(data_dir) / STORE_FILENAME


def _load(data_dir: Path) -> dict:
    p = _path(data_dir)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def record_capture(
    data_dir: Path, phone: str, body: str, call_id: str = ""
) -> dict | None:
    """Record an inbound SMS body against the sender's phone. Returns
    the stored record, or None when the phone can't be normalized."""
    key = normalize_phone(phone)
    if not key:
        return None
    store = _load(data_dir)
    record = {
        "email": extract_email(body),
        "raw_body": (body or "")[:500],
        "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "call_id": call_id,
    }
    store[key] = record
    p = _path(data_dir)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(store, indent=2, ensure_ascii=False), encoding="utf-8")
    return record


def get_capture(data_dir: Path, phone: str) -> dict | None:
    """The freshest capture for a phone, if within the TTL and it
    actually contains an email address."""
    key = normalize_phone(phone)
    if not key:
        return None
    record = _load(data_dir).get(key)
    if not record or not record.get("email"):
        return None
    try:
        ts = datetime.fromisoformat(record["ts"])
        age = (datetime.now(timezone.utc) - ts).total_seconds()
        if age > CAPTURE_TTL_S:
            return None
    except Exception:
        pass
    return record


def build_capture_sms_body(*, company_named: bool = True) -> str:
    """The text Vani sends when a caller accepts the typed option.
    White-label (script-override) calls get the company-free variant."""
    if company_named:
        return (
            "Hi, this is Vani from Things Alive. Please reply to this "
            "text with your email address, typed out, and I'll use "
            "exactly that for the meeting invite. Thank you!"
        )
    return (
        "Hi, this is Vani, Deepak Panguluri's AI assistant. Please "
        "reply to this text with your email address, typed out, and "
        "I'll use exactly that for the meeting invite. Thank you!"
    )
