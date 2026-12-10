"""ask_platform — the analysis tool (Phase 6, D61, approved 5 Nov;
built Dec 9, 2026 — handover Issue 4).

On a machine-lane call the agent speaks from the packet (outbound)
or the pushed snapshot (inbound). When the customer asks something
neither holds — a live reading, history, another machine on their
account — the agent asks the IoT Platform, which answers as the
person on the phone (their account, their machines, their access)
and returns only the words to say. Vani never sees platform data.

The 8 Dec test call never reached /ask because no such tool existed:
the agent's function list had four tools and anything else was
"unknown tool".

Contract (platform side: POST {PLATFORM_API_BASE_URL}/api/v1/vani/ask):
  headers  X-Vani-Secret (the same secret as the outcome callback)
  body     account_id, conversation_id, caller_phone (E.164),
           question (<= 500 chars), machine_id, event_id (a platform
           UUID, or absent), turn_id (makes a retry safe: the platform
           replays the answer it already gave for that turn)
  answer   {conversation_id, status: answered|refused, answer,
            reason?, machine?: {machine_id, name}}

A caller is never left in silence waiting on this: one attempt,
bounded at ASK_TIMEOUT_S end to end. On a timeout, a 503 (busy, or
the platform has /ask switched off) or any other failure the tool
says so, and the agent falls back to the packet or offers the team's
follow-up.
"""
from __future__ import annotations

import asyncio
import logging
import re
import uuid

import httpx

from .config import proxy_url_for
from .speech import clean_for_speech

log = logging.getLogger("vani.platform_ask")

ASK_PATH = "/api/v1/vani/ask"
# Long enough for one assistant round on the platform, short enough
# that a caller hears an answer or a fallback, never dead air.
ASK_TIMEOUT_S = 10.0
MAX_QUESTION_CHARS = 500
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_E164 = re.compile(r"^\+[1-9][0-9]{6,14}$")

ASK_PLATFORM_TOOL = {
    "name": "ask_platform",
    "description": (
        "Ask the Things Alive IoT Platform a question on the customer's "
        "behalf and get back the answer to speak. Use it when the customer "
        "asks something the machine packet or account data you were given "
        "does not cover — a live or current reading, a machine's history, "
        "another of the customer's own machines — instead of guessing. Pass their "
        "question in their own words. Before calling, say a short line such "
        "as \"Let me check that on the platform.\" Speak the answer the "
        "result gives in your own natural words without adding to it. If the "
        "result says the platform could not answer, say so briefly and offer "
        "the team's follow-up; never invent the answer."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "question": {
                "type": "string",
                "description": "The customer's question, in their own words.",
            },
        },
        "required": ["question"],
    },
}

FALLBACK_NOTE = (
    "The platform could not answer just now. Answer from the machine packet or "
    "account data if it covers the question; otherwise say you don't have that "
    "here and that the team will follow up. Do not guess."
)


def ask_available(packet, settings) -> bool:
    """The tool is offered only on machine-lane calls (an outbound
    alert packet or a recognised customer inbound) and only when the
    platform URL and the secret are configured — an agent offered a
    tool that cannot answer stalls the call for nothing."""
    if getattr(packet, "script", None):
        return False
    lane = bool(getattr(packet, "machine_packet", None) or getattr(packet, "customer", None))
    return lane and bool(getattr(settings, "platform_ask_ready", False))


def build_ask_body(packet, question: str, *, turn_id: str, machine_id: str | None = None) -> dict:
    """The /ask body for this call. machine_id defaults to the alert's
    machine on an outbound alert call; event_id is sent only when it
    is a platform UUID, because the platform refuses the whole
    question (400) for an event id that is not one of its own."""
    mp = getattr(packet, "machine_packet", None) or {}
    customer = getattr(packet, "customer", None) or {}
    account_id = str(mp.get("account_id") or customer.get("account_id") or "")
    if machine_id is None:
        machine_id = str((mp.get("machine") or {}).get("machine_id") or "") or None
    event_id = str(mp.get("event_id") or "")
    body = {
        "account_id": account_id,
        "conversation_id": str(getattr(packet, "call_id", "") or ""),
        "caller_phone": str(getattr(packet, "phone", "") or ""),
        "question": " ".join(str(question or "").split())[:MAX_QUESTION_CHARS],
        "machine_id": machine_id,
        "event_id": event_id if _UUID.match(event_id) else None,
        "turn_id": turn_id,
    }
    return body


async def ask_platform(settings, body: dict, *, timeout_s: float = ASK_TIMEOUT_S) -> dict:
    """POST one question. Returns the tool result handed back to the
    model: {answered, answer?, note, machine?}. Never raises."""
    if not body.get("question"):
        return {"answered": False, "note": "Ask the customer what they would like to know first."}
    if not body.get("account_id") or not _E164.match(body.get("caller_phone") or ""):
        log.warning("ask_platform skipped: account_id or E.164 caller_phone missing on call %s",
                    body.get("conversation_id"))
        return {"answered": False, "note": FALLBACK_NOTE}
    url = settings.platform_api_base_url + ASK_PATH
    try:
        async with httpx.AsyncClient(timeout=timeout_s, proxy=proxy_url_for(url)) as client:
            resp = await asyncio.wait_for(
                client.post(url, json=body, headers={"X-Vani-Secret": settings.vani_callback_secret}),
                timeout=timeout_s,
            )
    except (asyncio.TimeoutError, httpx.TimeoutException):
        log.warning("ask_platform timed out after %.1fs on call %s", timeout_s, body.get("conversation_id"))
        return {"answered": False, "note": FALLBACK_NOTE}
    except Exception as exc:
        log.warning("ask_platform failed on call %s: %s", body.get("conversation_id"), exc)
        return {"answered": False, "note": FALLBACK_NOTE}
    if resp.status_code != 200:
        level = logging.ERROR if resp.status_code in (401, 403) else logging.WARNING
        log.log(level, "ask_platform answered %s on call %s: %s",
                resp.status_code, body.get("conversation_id"), resp.text[:200])
        return {"answered": False, "note": FALLBACK_NOTE}
    try:
        data = resp.json()
    except ValueError:
        return {"answered": False, "note": FALLBACK_NOTE}
    answer = clean_for_speech(str(data.get("answer") or ""))
    if not answer:
        return {"answered": False, "note": FALLBACK_NOTE}
    result: dict = {
        "answered": data.get("status") == "answered",
        "answer": answer,
        "note": (
            "Speak this answer to the customer in plain words; it is the platform's own."
            if data.get("status") == "answered"
            else "The platform declined, and this is the reason to give the customer, as it is."
        ),
    }
    if isinstance(data.get("machine"), dict) and data["machine"].get("machine_id"):
        result["machine"] = {
            "machine_id": str(data["machine"]["machine_id"]),
            "name": str(data["machine"].get("name") or ""),
        }
    return result


def new_turn_id() -> str:
    return uuid.uuid4().hex
