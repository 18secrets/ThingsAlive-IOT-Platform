"""Twilio telephony helpers (REST via httpx — no Twilio SDK needed).

Outbound calls are placed with answering-machine detection in async
mode: the /amd callback receives AnsweredBy while the media stream
starts; CallSession checks the verdict before choosing live vs
voicemail mode. CNAM "Things Alive AI" and the Grapevine 817 number
are configured in Twilio itself (Trust Hub), not here.
"""
from __future__ import annotations

import logging

import httpx

from .config import Settings

log = logging.getLogger("vani.telephony")

API_BASE = "https://api.twilio.com/2010-04-01"


def build_stream_twiml(public_base_url: str, call_id: str) -> str:
    ws_url = public_base_url.replace("https://", "wss://").replace("http://", "ws://")
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        "<Response><Connect>"
        f'<Stream url="{ws_url}/media-stream">'
        f'<Parameter name="call_id" value="{call_id}"/>'
        "</Stream></Connect></Response>"
    )


def build_fallback_twiml(line: str) -> str:
    """Engine-independent failure TwiML: Twilio's own <Say> speaks the
    line, then the call ends cleanly. Used when no conversation engine
    could start — the caller hears an honest apology, never silence."""
    import html

    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f"<Response><Say>{html.escape(line)}</Say><Hangup/></Response>"
    )


def build_sms_reply_twiml(text: str) -> str:
    """Messaging TwiML: reply to an inbound SMS with one message."""
    import html

    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f"<Response><Message>{html.escape(text)}</Message></Response>"
    )


# The voice of the deterministic voicemail drop (Nov 3): Twilio's
# own neural TTS. Vani's Deepgram voice stays on live conversations;
# a voicemail drop is spoken by the carrier so the message can never
# depend on the generative model again (see vani.session).
VM_DROP_VOICE = "Polly.Joanna-Neural"


def build_vm_twiml(text: str, pause_s: float = 0.0) -> str:
    """Voicemail-drop TwiML: Twilio's own <Say> speaks the armed
    voicemail text, then the call hangs up. `pause_s` inserts a
    <Pause> BEFORE the <Say> — used only on the bounded-wait drop
    path (no AMD end-of-greeting event), where a greeting tail may
    still be playing and the head of the message must not land on
    it. An empty text serves a hangup-only response: the /voice-vm
    endpoint answers unknown or unarmed call ids this way, so the
    public URL can never be used as a text-to-speech oracle."""
    import html

    if not text or not text.strip():
        return '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>'
    pause = ""
    if pause_s and pause_s >= 1:
        pause = f'<Pause length="{int(round(pause_s))}"/>'
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f"<Response>{pause}"
        f'<Say voice="{VM_DROP_VOICE}">{html.escape(text)}</Say>'
        "<Hangup/></Response>"
    )


async def place_outbound_call(settings: Settings, to_number: str, call_id: str) -> str:
    """Place the call; returns Twilio's CallSid. Raises on HTTP error."""
    url = f"{API_BASE}/Accounts/{settings.twilio_account_sid}/Calls.json"
    data = {
        "To": to_number,
        "From": settings.twilio_number,
        "Url": f"{settings.public_base_url}/voice?call_id={call_id}",
        "MachineDetection": "Enable",
        "AsyncAmd": "true",
        "AsyncAmdStatusCallback": f"{settings.public_base_url}/amd?call_id={call_id}",
        "AsyncAmdStatusCallbackMethod": "POST",
        "StatusCallback": f"{settings.public_base_url}/status?call_id={call_id}",
        "StatusCallbackMethod": "POST",
    }
    async with httpx.AsyncClient(timeout=30) as client:
        resp = await client.post(
            url, data=data, auth=(settings.twilio_account_sid, settings.twilio_auth_token)
        )
        resp.raise_for_status()
        sid = resp.json()["sid"]
    log.info("Placed call %s (vani call_id=%s) to %s", sid, call_id, to_number)
    return sid


async def hangup_call(settings: Settings, twilio_call_sid: str) -> None:
    url = f"{API_BASE}/Accounts/{settings.twilio_account_sid}/Calls/{twilio_call_sid}.json"
    async with httpx.AsyncClient(timeout=30) as client:
        resp = await client.post(
            url,
            data={"Status": "completed"},
            auth=(settings.twilio_account_sid, settings.twilio_auth_token),
        )
        resp.raise_for_status()


async def _get(settings: Settings, path: str, params: dict | None = None) -> dict:
    url = f"{API_BASE}/Accounts/{settings.twilio_account_sid}/{path}"
    async with httpx.AsyncClient(timeout=60) as client:
        resp = await client.get(
            url, params=params, auth=(settings.twilio_account_sid, settings.twilio_auth_token)
        )
        resp.raise_for_status()
        return resp.json()


async def _post(settings: Settings, path: str, data: dict) -> dict:
    url = f"{API_BASE}/Accounts/{settings.twilio_account_sid}/{path}"
    async with httpx.AsyncClient(timeout=60) as client:
        resp = await client.post(
            url, data=data, auth=(settings.twilio_account_sid, settings.twilio_auth_token)
        )
        resp.raise_for_status()
        return resp.json()


async def fetch_account(settings: Settings) -> dict:
    """Read the account resource. Trial accounts report type='Trial';
    upgraded (paid) accounts report type='Full'."""
    url = f"{API_BASE}/Accounts/{settings.twilio_account_sid}.json"
    async with httpx.AsyncClient(timeout=60) as client:
        resp = await client.get(
            url, auth=(settings.twilio_account_sid, settings.twilio_auth_token)
        )
        resp.raise_for_status()
        acct = resp.json()
    return {
        "status": acct.get("status"),
        "type": acct.get("type"),
        "friendly_name": acct.get("friendly_name"),
    }


async def fetch_balance(settings: Settings) -> dict:
    """The account balance (GET Accounts/{sid}/Balance.json) — read
    by the admin status endpoint (Nov 3, 2026) so the Command
    Center's Admin tab can show the Twilio balance next to the
    webhook state. Returns Twilio's own fields; currency included."""
    data = await _get(settings, "Balance.json")
    return {
        "balance": data.get("balance"),
        "currency": data.get("currency"),
    }


async def fetch_own_number(settings: Settings) -> dict:
    """The IncomingPhoneNumber resource for settings.twilio_number."""
    data = await _get(
        settings, "IncomingPhoneNumbers.json", {"PhoneNumber": settings.twilio_number}
    )
    numbers = data.get("incoming_phone_numbers", [])
    if not numbers:
        raise RuntimeError(f"number {settings.twilio_number} not found on the account")
    n = numbers[0]
    return {
        "sid": n["sid"],
        "phone_number": n.get("phone_number"),
        "voice_url": n.get("voice_url"),
        "voice_method": n.get("voice_method"),
        "sms_url": n.get("sms_url"),
        "sms_method": n.get("sms_method"),
        "capabilities": n.get("capabilities"),
    }


async def update_number_voice_url(settings: Settings, number_sid: str, voice_url: str) -> dict:
    """Point the number's inbound voice webhook at `voice_url` (POST)."""
    n = await _post(
        settings,
        f"IncomingPhoneNumbers/{number_sid}.json",
        {"VoiceUrl": voice_url, "VoiceMethod": "POST"},
    )
    return {"sid": n.get("sid"), "voice_url": n.get("voice_url"), "voice_method": n.get("voice_method")}


async def update_number_webhooks(
    settings: Settings, number_sid: str, voice_url: str, sms_url: str
) -> dict:
    """Point BOTH webhooks at the current base (voice + messaging,
    section D1) in one number-resource update."""
    n = await _post(
        settings,
        f"IncomingPhoneNumbers/{number_sid}.json",
        {
            "VoiceUrl": voice_url,
            "VoiceMethod": "POST",
            "SmsUrl": sms_url,
            "SmsMethod": "POST",
        },
    )
    return {
        "sid": n.get("sid"),
        "voice_url": n.get("voice_url"),
        "sms_url": n.get("sms_url"),
    }


async def send_sms(settings: Settings, to_number: str, body: str) -> dict:
    """Send an SMS from the Twilio number. Returns Twilio's own
    verdict: {sid, status, error_code, error_message}. Raises only on
    transport/HTTP failure — a carrier-filtered message still returns
    a resource (status mutates asynchronously; poll fetch_message)."""
    msg = await _post(
        settings,
        "Messages.json",
        {"To": to_number, "From": settings.twilio_number, "Body": body},
    )
    return {
        "sid": msg.get("sid"),
        "status": msg.get("status"),
        "error_code": msg.get("error_code"),
        "error_message": msg.get("error_message"),
    }


async def fetch_message(settings: Settings, message_sid: str) -> dict:
    """Read back one message's delivery status (for the A2P proof:
    queued/sent is not delivered — undelivered + error_code is the
    carrier's answer)."""
    msg = await _get(settings, f"Messages/{message_sid}.json")
    return {
        "sid": msg.get("sid"),
        "status": msg.get("status"),
        "error_code": msg.get("error_code"),
        "error_message": msg.get("error_message"),
        "to": msg.get("to"),
    }


async def redirect_call_to_url(settings: Settings, twilio_call_sid: str, url: str) -> None:
    """Redirect a live, in-progress call to a new TwiML URL (used by
    the escalation bridge: the live inbound call is sent to
    /dial-bridge, which answers with <Dial> to Deepak)."""
    await _post(
        settings,
        f"Calls/{twilio_call_sid}.json",
        {"Url": url, "Method": "POST"},
    )
    log.info("Redirected live call %s to %s", twilio_call_sid, url)
