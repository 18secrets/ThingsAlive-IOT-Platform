"""Escalation: live forward of an inbound call to Deepak.

Flow (requirement, Oct 29): for questions Vani cannot answer — or
when the caller asks for a human / for Deepak — she says the
bridging line and the live call is redirected (Twilio call update)
to /dial-bridge, which answers with <Dial> to Deepak's number
(caller-ID = the Things Alive 817 number, timeout ~25s). The Dial
action callback (/dial-result) logs the outcome and either ends
Vani's part (connected) or returns the caller to Vani, who
apologizes and offers the two meeting times / takes a message.

Every escalation is appended to data/escalations.jsonl:
{ts, call_id, caller_phone, recognized, caller_name, trigger,
 reason, outcome: initiated|connected|no-answer|failed, dial_status}
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path

# Deepak's number — also the callback number in the approved
# voicemail script (prompts.VOICEMAIL_TEMPLATE). Env-overridable.
DEFAULT_FORWARD_NUMBER = "+12012031340"
DIAL_TIMEOUT_SECONDS = 25

_lock = threading.Lock()


def _ts() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def log_escalation(data_dir: Path, entry: dict) -> dict:
    """Append one escalation event; returns the record written."""
    record = {"ts": _ts(), **entry}
    path = Path(data_dir) / "escalations.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with _lock:
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
    return record


def build_dial_twiml(public_base_url: str, call_id: str, forward_number: str, from_number: str) -> str:
    """TwiML that bridges the live inbound call to Deepak."""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<Response><Dial callerId="{from_number}" timeout="{DIAL_TIMEOUT_SECONDS}" '
        f'action="{public_base_url}/dial-result?call_id={call_id}" method="POST">'
        f"<Number>{forward_number}</Number>"
        "</Dial></Response>"
    )


def build_resume_twiml(public_base_url: str, call_id: str) -> str:
    """After the Dial ends without a connection (or after a connected
    wrap-up), hand the caller back to Vani's media stream."""
    from .telephony import build_stream_twiml

    return build_stream_twiml(public_base_url, call_id)
