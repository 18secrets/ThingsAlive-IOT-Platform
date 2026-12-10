"""Resolve the meeting-time phrases Vani offers on calls into real
datetimes.

The think model cannot be trusted to convert "tomorrow at 2:30 PM CT"
into a timestamp: on call b5d62efd7423 (Oct 29, 2026) it emitted
"2023-11-29T14:30:00-06:00" — wrong year, wrong offset — and the stub
booking swallowed it silently. Resolution therefore happens here, in
code, against the CURRENT date in America/Chicago:

- relative phrases: "today" / "tomorrow" / weekday names ("Friday") /
  explicit dates ("Friday, October 30", "October 30, 2026", "10/30")
- clock times: "2:30 PM", "10:00 AM" (CT/CST/CDT suffixes are accepted
  and ignored — everything resolves in America/Chicago, and zoneinfo
  supplies the correct UTC offset for the resolved date)
- ISO input is accepted only if it carries a time and resolves to the
  future; a stale-year or past ISO string fails loudly.

A resolved datetime in the past raises ValueError — booking must fail
loudly in the tool result, never silently book a stale time.
"""
from __future__ import annotations

import re
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

CT = ZoneInfo("America/Chicago")

_WEEKDAYS = {
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
    "friday": 4, "saturday": 5, "sunday": 6,
}
_MONTHS = {
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5,
    "june": 6, "july": 7, "august": 8, "september": 9, "october": 10,
    "november": 11, "december": 12,
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "jun": 6, "jul": 7,
    "aug": 8, "sep": 9, "sept": 9, "oct": 10, "nov": 11, "dec": 12,
}

_CLOCK_RE = re.compile(r"(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?", re.IGNORECASE)
_ISO_RE = re.compile(
    r"^\s*(\d{4})-(\d{2})-(\d{2})"
    r"(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2})?)?\s*$"
)
_NUMERIC_DATE_RE = re.compile(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?\b")


def _parse_clock(text: str) -> time:
    m = _CLOCK_RE.search(text)
    if not m:
        raise ValueError(f"no time of day found in {text!r}")
    hour = int(m.group(1)) % 12
    if m.group(3).lower() == "p":
        hour += 12
    return time(hour, int(m.group(2) or 0))


def _date_part(text: str) -> str:
    """The input with the clock, 'at', and timezone tokens removed."""
    part = _CLOCK_RE.sub(" ", text)
    part = re.sub(r"\b(at|ct|cst|cdt|central)\b", " ", part, flags=re.IGNORECASE)
    return " ".join(part.replace(",", " ").split()).lower()


def resolve_meeting_time(chosen_time: str, now: datetime | None = None) -> datetime:
    """Resolve a spoken meeting-time phrase to an aware datetime in
    America/Chicago. Raises ValueError when the phrase cannot be
    resolved or resolves into the past."""
    now = now or datetime.now(CT)
    if now.tzinfo is None:
        now = now.replace(tzinfo=CT)
    now = now.astimezone(CT)
    raw = (chosen_time or "").strip()
    if not raw:
        raise ValueError("empty chosen_time")

    iso = _ISO_RE.match(raw)
    if iso:
        year, month, day = int(iso.group(1)), int(iso.group(2)), int(iso.group(3))
        if iso.group(4) is None:
            raise ValueError(f"ISO date without a time of day: {raw!r}")
        hh, mm, ss = int(iso.group(4)), int(iso.group(5)), int(iso.group(6) or 0)
        offset = iso.group(7)
        if offset in (None, ""):
            dt = datetime(year, month, day, hh, mm, ss, tzinfo=CT)
        elif offset == "Z":
            from datetime import timezone

            dt = datetime(year, month, day, hh, mm, ss, tzinfo=timezone.utc).astimezone(CT)
        else:
            from datetime import timezone

            sign = 1 if offset[0] == "+" else -1
            digits = offset[1:].replace(":", "")
            delta = timedelta(hours=int(digits[:2]), minutes=int(digits[2:]))
            dt = datetime(
                year, month, day, hh, mm, ss, tzinfo=timezone(sign * delta)
            ).astimezone(CT)
    else:
        clock = _parse_clock(raw)
        part = _date_part(raw)
        today = now.date()
        resolved_date = None

        numeric = _NUMERIC_DATE_RE.search(part)
        month_match = None
        for name, num in _MONTHS.items():
            m = re.search(rf"\b{name}\s+(\d{{1,2}})\b", part)
            if m:
                month_match = (num, int(m.group(1)))
                break
        if month_match:
            month, day = month_match
            ym = re.search(r"\b(20\d{2})\b", part)
            year = int(ym.group(1)) if ym else today.year
            resolved_date = datetime(year, month, day).date()
        elif numeric:
            month, day = int(numeric.group(1)), int(numeric.group(2))
            year = int(numeric.group(3)) if numeric.group(3) else today.year
            if year < 100:
                year += 2000
            resolved_date = datetime(year, month, day).date()
        elif "tomorrow" in part:
            resolved_date = today + timedelta(days=1)
        elif "today" in part:
            resolved_date = today
        else:
            for name, weekday in _WEEKDAYS.items():
                if re.search(rf"\b{name}\b", part):
                    ahead = (weekday - today.weekday()) % 7
                    resolved_date = today + timedelta(days=ahead)
                    break
        if resolved_date is None:
            raise ValueError(f"could not resolve a date from {chosen_time!r}")
        dt = datetime.combine(resolved_date, clock, tzinfo=CT)
        # A weekday named for today whose time has already passed means
        # the next occurrence of that weekday.
        if dt <= now and resolved_date == today and any(
            re.search(rf"\b{name}\b", part) for name in _WEEKDAYS
        ):
            dt = dt + timedelta(days=7)

    if dt <= now:
        raise ValueError(
            f"resolved meeting time {dt.isoformat()} is in the past "
            f"(resolved from {chosen_time!r} against {now.date().isoformat()})"
        )
    return dt
