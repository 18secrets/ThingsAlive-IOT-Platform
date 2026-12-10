"""Auto-draft follow-up emails on voicemail failure (Deepak, Nov 2
2026: "Build it — auto-draft on voicemail failure, I approve each
send").

When a Vani OUTBOUND call ends with no voicemail landed — outcome
"Voicemail not delivered — unconfirmed" or "Voicemail unavailable —
mailbox full" — exactly one follow-up email draft is composed for the
contact and stored here. The drafting is automatic; the SEND is
never automatic: a draft moves draft → approved only on Deepak's
explicit approval in the SDR Command Center (which snapshots the
final text), and approved → sent only when the Apollo send has
actually been executed and confirmed, written back through
scripts/email_drafts.py mark-sent. Nothing in this module sends
email, and no state ever claims a send that has not been evidenced.

Composition is DETERMINISTIC TEMPLATING — no LLM, no invented facts.
The shape is the five follow-ups Deepak approved by hand on Nov 2
2026 (Marty Price, Rich Remmes, Heather Trombley, Mike Scorzelli,
Jason Baur), generalised:

  subject  "Tried you today, {First}" — or, for BP with a short
           topical email hook, "Tried you today — the {hook} thread".
  body     "{First} — my team tried to reach you by phone earlier
           today[, following up on my note about {hook}]. {picture}
           The question I'd put to you: {question} {ask}"
           · picture — the call's own clean picture text
             (prompts.render_picture: the armed picture verbatim, or
             the note-fact frame, or the track's standard picture —
             never the raw research note).
           · question — extracted from the call's armed voicemail
             text ("Deepak asks operations leaders one question: …
             He answers it himself"), re-voiced to Deepak's first
             person; falls back to the track's voicemail question.
           · ask — the 20-minute, pressure-free, map-yours-either-way
             close. BP and TRUCKING carry the fixed-price pilot line
             (their standing offer framing); MI names no price, ever.
           No sign-off line is stored: Apollo appends Deepak's
           signature when the send is executed.

A composed draft is validated with the same empty-slot discipline as
voicemail text (prompts.voicemail_text_artifact) plus residue and
completeness checks; a draft that fails validation is still stored —
flagged needs_attention with the reason — never presented as ready.

Guards (all in maybe_create_for_session, the trigger entry):
outbound only · failure outcomes only · never on "Voicemail dropped"
(the message landed) · never on human conversations · never on
trial calls (the test contact) · dedupe — one pending
(draft|approved) draft per contact at a time; a second failure
while one is pending creates nothing. (Dry-run registrations never
reach a session finalize — app.py ends them without a media
session — so they can never draft.)

Store: data/email_drafts.json — {"drafts": [draft, ...]} in creation
order. Shared by the session trigger, the dossier feed
(scripts/contact_dossier.py), the helper CLI
(scripts/email_drafts.py), and the tests, so every surface reads the
same truth.
"""
from __future__ import annotations

import json
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .contacts import normalize_phone
from .context import ContextPacket
from .prompts import (
    VOICEMAIL_QUESTIONS,
    render_picture,
    voicemail_text_artifact,
)

DRAFTS_FILENAME = "email_drafts.json"

OUTCOME_VM_UNCONFIRMED = "Voicemail not delivered — unconfirmed"
OUTCOME_VM_MAILBOX_FULL = "Voicemail unavailable — mailbox full"
FAILURE_OUTCOMES = (OUTCOME_VM_UNCONFIRMED, OUTCOME_VM_MAILBOX_FULL)

STATES = ("draft", "approved", "sent", "discarded")
PENDING_STATES = ("draft", "approved")

# The armed voicemail text carries the question in third person
# ("Deepak asks operations leaders one question: where does …
# He answers it himself in a 20-minute call …"). The email asks it
# in Deepak's own first person, exactly as his approved Nov 2
# follow-ups do ("The question I'd put to you: …").
_QUESTION_RE = re.compile(
    r"one question:\s*(.+?)\s*He answers it himself", re.DOTALL
)

# A hook earns the ", following up on my note about …" bridge (and
# the BP subject thread) only when it is a TOPIC — the email's own
# subject matter ("totalop billing", "the rakon deal", "13
# factories"). Call-log fragments that ride the hook field on some
# records ("callback owed", "phone tag since his Wed callback") are
# not topics; slotting them after "about" would produce nonsense,
# so the bridge is cleanly omitted for them.
_NON_TOPIC_HOOK_MARKERS = (
    "callback", "owed", "phone tag", "voicemail", "attempt",
    "no answer", "missed",
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _clean_hook(hook: str) -> str:
    return " ".join((hook or "").split()).strip().rstrip(".")


def _topic_hook(hook: str) -> str:
    """The hook when it is a short speakable topic, else ""."""
    hook = _clean_hook(hook)
    if not hook:
        return ""
    low = hook.lower()
    if any(marker in low for marker in _NON_TOPIC_HOOK_MARKERS):
        return ""
    if len(hook) > 40 or len(hook.split()) > 6:
        return ""
    return hook


# ---------------------------------------------------------------------------
# composition — deterministic, from the call's own materials only
# ---------------------------------------------------------------------------

_ASK = {
    "MI": (
        "Twenty minutes with me, no pitch — I'll draw the map with "
        "you, and it's yours to keep either way. Just reply with a "
        "time that suits you."
    ),
    "BP": (
        "Twenty minutes and I'll show you exactly how we'd take it "
        "off your team's plate — scoped as a fixed-price pilot, no "
        "open-ended engagement. The map is yours either way. Just "
        "reply with a time that suits you."
    ),
    "TRUCKING": (
        "Twenty minutes and I'll show you exactly how we'd take it "
        "off dispatch's plate — scoped as a fixed-price pilot on "
        "one flow, no open-ended engagement. The map is yours "
        "either way. Just reply with a time that suits you."
    ),
}


def _extract_question(vm_text: str, track: str) -> str:
    m = _QUESTION_RE.search(vm_text or "")
    if m:
        q = " ".join(m.group(1).split()).strip()
        if q:
            return q
    return VOICEMAIL_QUESTIONS.get(track, VOICEMAIL_QUESTIONS["MI"])


def validate_draft_text(subject: str, body: str) -> list[str]:
    """The problems that keep a draft from being presented as ready
    (empty list = clean). Same empty-slot fingerprints as voicemail
    text, plus template residue and completeness checks."""
    problems: list[str] = []
    artifact = voicemail_text_artifact(f"{subject}\n{body}")
    if artifact:
        problems.append(f"empty-slot artifact in text: {artifact!r}")
    if "{" in body or "}" in body or "{" in subject or "}" in subject:
        problems.append("unfilled template slot ({...}) in text")
    if not subject.strip():
        problems.append("subject is empty")
    if not body.strip():
        problems.append("body is empty")
    elif len(body.strip()) < 80:
        problems.append("body is suspiciously short — a piece failed to compose")
    return problems


def compose_followup_email(
    pkt: ContextPacket, vm_text: str
) -> tuple[str, str, list[str]]:
    """Compose (subject, body, problems) for a failed-voicemail
    follow-up. Deterministic: the contact's own dossier materials
    (via the packet) and the call's armed voicemail text only."""
    first = pkt.first_name
    hook = _topic_hook(pkt.email_hook)
    picture = " ".join(render_picture(pkt).split()).strip()
    question = _extract_question(vm_text, pkt.track)
    if question and question[-1] not in "?.!":
        question += "?"

    if pkt.track == "BP" and hook:
        subject = f"Tried you today — the {hook} thread"
    else:
        subject = f"Tried you today, {first}"

    opener = f"{first} — my team tried to reach you by phone earlier today"
    if hook:
        opener += f", following up on my note about {hook}"
    opener += "."
    parts = [opener]
    if picture:
        parts.append(picture)
    if question:
        parts.append(f"The question I'd put to you: {question}")
    parts.append(_ASK.get(pkt.track, _ASK["MI"]))
    body = " ".join(parts)

    problems = validate_draft_text(subject, body)
    if not first or not pkt.company:
        problems.append("contact identity incomplete (name/company)")
    if not picture:
        problems.append("no picture available for the contact")
    return subject, body, problems


# ---------------------------------------------------------------------------
# store (tolerant load, atomic save — same discipline as research.py)
# ---------------------------------------------------------------------------

def _load_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _save_json(path: Path, payload) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def load_drafts(data_dir: Path) -> list[dict]:
    data = _load_json(Path(data_dir) / DRAFTS_FILENAME, {})
    drafts = data.get("drafts") if isinstance(data, dict) else None
    return drafts if isinstance(drafts, list) else []


def save_drafts(data_dir: Path, drafts: list[dict]) -> None:
    _save_json(Path(data_dir) / DRAFTS_FILENAME, {"drafts": drafts})


def get_draft(data_dir: Path, draft_id: str) -> dict | None:
    for d in load_drafts(data_dir):
        if d.get("id") == draft_id:
            return d
    return None


def pending_draft_for(data_dir: Path, phone: str) -> dict | None:
    """The contact's pending draft (state draft|approved), newest
    first — the dedupe rule guarantees at most one exists."""
    phone = normalize_phone(phone or "")
    for d in reversed(load_drafts(data_dir)):
        if normalize_phone(d.get("phone") or "") == phone and d.get("state") in PENDING_STATES:
            return d
    return None


def pending_count(data_dir: Path) -> int:
    return sum(1 for d in load_drafts(data_dir) if d.get("state") in PENDING_STATES)


def list_drafts(
    data_dir: Path, state: str = "", phone: str = ""
) -> list[dict]:
    out = load_drafts(data_dir)
    if state == "pending":
        out = [d for d in out if d.get("state") in PENDING_STATES]
    elif state:
        out = [d for d in out if d.get("state") == state]
    if phone:
        phone = normalize_phone(phone)
        out = [d for d in out if normalize_phone(d.get("phone") or "") == phone]
    return out


# ---------------------------------------------------------------------------
# creation — the trigger
# ---------------------------------------------------------------------------

def create_draft(
    data_dir: Path,
    *,
    pkt: ContextPacket,
    call_id: str,
    outcome: str,
    vm_text: str,
    synthetic: bool = False,
) -> dict:
    """Create the follow-up draft for one failed-voicemail call.
    Dedupe: a contact with a pending draft gets no second one.
    Returns {"ok", "created", "reason", "draft"}."""
    phone = normalize_phone(pkt.phone or "")
    existing = pending_draft_for(data_dir, phone)
    if existing is not None:
        return {
            "ok": True,
            "created": False,
            "reason": f"a pending draft already exists for this contact ({existing.get('id')})",
            "draft": existing,
        }
    subject, body, problems = compose_followup_email(pkt, vm_text)
    draft = {
        "id": "ed_" + uuid.uuid4().hex[:12],
        "call_id": call_id or pkt.call_id or "",
        "phone": phone,
        "contact_name": pkt.contact_name,
        "company": pkt.company,
        "track": pkt.track,
        "call_outcome": outcome,
        "subject": subject,
        "body": body,
        "state": "draft",
        "needs_attention": bool(problems),
        "attention_reason": "; ".join(problems),
        "edited": False,
        "created_at": _now(),
        "approved_at": "",
        "approved_by": "",
        "approved_subject": "",
        "approved_body": "",
        "sent_at": "",
        "send_evidence": "",
        "discarded_at": "",
        "synthetic": bool(synthetic),
    }
    drafts = load_drafts(data_dir)
    drafts.append(draft)
    save_drafts(data_dir, drafts)
    return {"ok": True, "created": True, "reason": "", "draft": draft}


def maybe_create_for_session(
    data_dir: Path,
    *,
    pkt: ContextPacket,
    call_id: str,
    outcome: str,
    vm_text: str,
    is_trial: bool,
) -> dict:
    """The session-finalize trigger, with every guard in one place:
    outbound only, voicemail-failure outcomes only, never trials.
    (Dry-run registrations need no guard here: app.py ends them
    without ever running a media session, so they never reach a
    session finalize. Reading the process env instead would be a
    false-suppression trap — the offline suites set VANI_DRY_RUN
    for unrelated webhook tests in the same process.)
    Returns a result dict; "created" False with a reason is a
    normal, expected outcome."""
    if pkt.direction != "outbound":
        return {"ok": True, "created": False, "reason": "inbound call", "draft": None}
    if outcome not in FAILURE_OUTCOMES:
        return {"ok": True, "created": False, "reason": f"outcome is not a voicemail failure: {outcome}", "draft": None}
    if is_trial:
        return {"ok": True, "created": False, "reason": "trial call (test contact)", "draft": None}
    if not normalize_phone(pkt.phone or ""):
        return {"ok": True, "created": False, "reason": "no phone on the packet", "draft": None}
    return create_draft(
        data_dir, pkt=pkt, call_id=call_id, outcome=outcome, vm_text=vm_text
    )


# ---------------------------------------------------------------------------
# state machine — approval is Deepak's; sent is Apollo's evidence only
# ---------------------------------------------------------------------------

def _mutate(data_dir: Path, draft_id: str, fn) -> dict:
    drafts = load_drafts(data_dir)
    for d in drafts:
        if d.get("id") == draft_id:
            result = fn(d)
            if result.get("ok"):
                save_drafts(data_dir, drafts)
            return result
    return {"ok": False, "error": f"no email draft with id {draft_id}", "draft": None}


def approve_draft(data_dir: Path, draft_id: str, by: str = "Deepak") -> dict:
    """Deepak's approval: state draft → approved, with the FINAL
    text snapshot recorded. Approved means APPROVED — AWAITING SEND;
    it never claims the email was sent."""

    def _do(d: dict) -> dict:
        if d.get("state") != "draft":
            return {"ok": False, "error": f"draft is {d.get('state')}, not draft — only a draft can be approved", "draft": d}
        problems = validate_draft_text(d.get("subject", ""), d.get("body", ""))
        if problems:
            return {"ok": False, "error": "draft text is not clean: " + "; ".join(problems), "draft": d}
        d["state"] = "approved"
        d["approved_at"] = _now()
        d["approved_by"] = by or "Deepak"
        d["approved_subject"] = d.get("subject", "")
        d["approved_body"] = d.get("body", "")
        d["needs_attention"] = False
        d["attention_reason"] = ""
        return {"ok": True, "draft": d}

    return _mutate(data_dir, draft_id, _do)


def update_draft(
    data_dir: Path, draft_id: str, subject: str | None = None, body: str | None = None
) -> dict:
    """Deepak's in-panel edit. Draft state only — an approved draft's
    text is the approval snapshot and is never silently rewritten;
    discard and let the next failure re-draft instead. The edit is
    re-validated: a holed edit flags the draft needs_attention."""

    def _do(d: dict) -> dict:
        if d.get("state") != "draft":
            return {"ok": False, "error": f"draft is {d.get('state')} — only an unapproved draft can be edited", "draft": d}
        if subject is not None:
            d["subject"] = subject
        if body is not None:
            d["body"] = body
        d["edited"] = True
        problems = validate_draft_text(d.get("subject", ""), d.get("body", ""))
        d["needs_attention"] = bool(problems)
        d["attention_reason"] = "; ".join(problems)
        return {"ok": True, "draft": d}

    return _mutate(data_dir, draft_id, _do)


def mark_sent(data_dir: Path, draft_id: str, evidence: str) -> dict:
    """The send writeback: state approved → sent, ONLY with the
    Apollo confirmation evidence recorded. Called by whoever
    executed the send (scripts/email_drafts.py mark-sent)."""

    def _do(d: dict) -> dict:
        if d.get("state") != "approved":
            return {"ok": False, "error": f"draft is {d.get('state')}, not approved — only an approved draft can be marked sent", "draft": d}
        if not (evidence or "").strip():
            return {"ok": False, "error": "send evidence is required — a send is recorded only when Apollo confirms it", "draft": d}
        d["state"] = "sent"
        d["sent_at"] = _now()
        d["send_evidence"] = evidence.strip()
        return {"ok": True, "draft": d}

    return _mutate(data_dir, draft_id, _do)


def discard_draft(data_dir: Path, draft_id: str) -> dict:
    def _do(d: dict) -> dict:
        if d.get("state") not in PENDING_STATES:
            return {"ok": False, "error": f"draft is {d.get('state')} — only a pending draft can be discarded", "draft": d}
        d["state"] = "discarded"
        d["discarded_at"] = _now()
        return {"ok": True, "draft": d}

    return _mutate(data_dir, draft_id, _do)
