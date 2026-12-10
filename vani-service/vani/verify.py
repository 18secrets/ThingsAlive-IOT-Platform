"""Post-capture field verification (Oct 29, section D5).

The name/company/email captured on a call are fuzzy-matched against
the caller-recognition index (data/contacts.json records). Each
field gets a verdict: verified (an exact typed capture, an exact
index email match, or a fuzzy name/company match at/above the
threshold) or unverified. The verdicts land on the booking record;
once the real calendar invite path is live, an UNVERIFIED email
holds the invite as "pending — needs review" instead of sending to
a possibly-misheard address.
"""
from __future__ import annotations

from difflib import SequenceMatcher

NAME_THRESHOLD = 0.85
COMPANY_THRESHOLD = 0.80
_PLACEHOLDERS = {"", "unknown", "unknown company", "inbound caller", "caller"}


def _ratio(a: str, b: str) -> float:
    return SequenceMatcher(None, (a or "").strip().lower(), (b or "").strip().lower()).ratio()


def _best_fuzzy(value: str, candidates: list[str]) -> tuple[float, str]:
    best, best_src = 0.0, ""
    for cand in candidates:
        if not cand:
            continue
        r = _ratio(value, cand)
        if r > best:
            best, best_src = r, cand
    return best, best_src


def verify_fields(
    records: list[dict],
    *,
    name: str,
    company: str,
    email: str,
    phone: str = "",
    typed_email: str | None = None,
) -> dict:
    """records: contact-index record dicts (vani.contacts shape).
    Returns {field: {"value", "verified", "score", "source"}}."""
    by_phone = next(
        (r for r in records if phone and r.get("phone") == phone), None
    )
    ordered = ([by_phone] if by_phone else []) + [r for r in records if r is not by_phone]

    # --- email: exactness only; typed beats everything --------------
    email_l = (email or "").strip().lower()
    if typed_email and email_l and email_l == typed_email.strip().lower():
        email_v = {"value": email, "verified": True, "score": 1.0, "source": "typed_sms"}
    elif email_l and any(
        (r.get("email") or "").strip().lower() == email_l for r in ordered
    ):
        email_v = {"value": email, "verified": True, "score": 1.0, "source": "contacts_index"}
    else:
        email_v = {"value": email, "verified": False, "score": 0.0, "source": ""}

    # --- name / company: fuzzy against the index ----------------------
    def _fuzzy(value: str, key: str, threshold: float) -> dict:
        if (value or "").strip().lower() in _PLACEHOLDERS:
            return {"value": value, "verified": False, "score": 0.0, "source": ""}
        score, src = _best_fuzzy(value, [r.get(key) or "" for r in ordered])
        return {
            "value": value,
            "verified": score >= threshold,
            "score": round(score, 3),
            "source": "contacts_index" if score >= threshold else "",
            "matched": src if score >= threshold else "",
        }

    return {
        "name": _fuzzy(name, "name", NAME_THRESHOLD),
        "company": _fuzzy(company, "company", COMPANY_THRESHOLD),
        "email": email_v,
    }
