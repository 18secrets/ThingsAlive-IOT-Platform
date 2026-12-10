"""Booking interface (blueprint Section 3, step 4) — honest edition.

book_meeting() contract, enforced in BookingService for ALL backends:

- SPELL-BACK GATE: the caller's name and email must have been spelled
  back letter-by-letter and explicitly confirmed on the call
  (name_confirmed / email_confirmed). An unconfirmed booking is
  REFUSED with a tool result instructing Vani to spell back first —
  ASR turned "Punitha" into "Anita" and her email into
  "tonita.chaudhry@gmail.com" on call b5d62efd7423.
- DATE RESOLUTION: chosen_time is resolved in code against the
  current date in America/Chicago (vani.timeparse). A resolution in
  the past — or a stale ISO string like the model's hallucinated
  "2023-11-29T14:30:00-06:00" — fails loudly in the result.
- INVITE HONESTY: the result carries invite_status "sent" ONLY when
  a real calendar event was created and the invite email actually
  went out. Otherwise invite_status is "pending": the time is held
  in the booking log and the invite is confirmed by email afterwards.
  Nothing here fabricates a sent invite.

Backends:
- LoggingBookingService (live default): appends the booking to
  <data_dir>/bookings.jsonl; invite_status always "pending".
- GoogleCalendarBookingService: creates the event through the
  google_calendar connector CLI (hatch_gws_cli calendar events
  insert, sendUpdates=all so Google itself emails the invite to the
  prospect). Selected only when VANI_BOOKING_BACKEND=google_calendar
  AND the connector reports connected — make_booking_service probes
  the connector and falls back to the logging backend (loudly) when
  it is not connected, so the live behavior is never a fake invite.
- MicrosoftCalendarBookingService: creates the event through the
  outlook_calendar connector CLI (outlook-calendar create with
  --attendee; Microsoft Graph emails the invitation to attendees on
  event creation). Deepak's calendar is Microsoft (Outlook/Teams) —
  decided Oct 29, 2026 ("calendar is teams") — so this is the real
  invite path. Selected only when VANI_BOOKING_BACKEND=microsoft AND
  the connector reports connected; same probe-and-fallback discipline.
  NOTE: the connector cannot attach a Teams/online meeting link to
  created events (documented connector limitation), so invites carry
  no join link until that changes.
"""
from __future__ import annotations

import asyncio
import json
import logging
import subprocess
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from pathlib import Path

from .timeparse import resolve_meeting_time

log = logging.getLogger("vani.booking")

ATTENDEE_LABEL = "Deepak Panguluri (CTO, Things Alive)"


class BookingService(ABC):
    """Template: gate + date resolution in book_meeting(); backends
    implement _create() with an already-resolved start datetime."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / "bookings.jsonl"
        self._path.parent.mkdir(parents=True, exist_ok=True)

    async def book_meeting(
        self,
        *,
        prospect_name: str,
        prospect_email: str,
        company: str,
        chosen_time: str,
        duration_minutes: int = 20,
        notes: str = "",
        name_confirmed: bool = False,
        email_confirmed: bool = False,
        field_verification: dict | None = None,
    ) -> dict:
        """Book the meeting. Returns a dict with at least:
        {"booked": bool, "event_id": str, "time": str, "email": str,
         "invite_status": "sent" | "pending"}
        On refusal/failure: {"booked": False, "error": str, ...} —
        the agent then follows the instruction in the result."""
        if not name_confirmed or not email_confirmed:
            missing = [
                label
                for label, ok in (
                    ("name", name_confirmed),
                    ("email", email_confirmed),
                )
                if not ok
            ]
            return {
                "booked": False,
                "error": "spell-back confirmation missing for: " + ", ".join(missing),
                "action_required": "spell_back",
                "note": (
                    "Do NOT book yet. Spell the caller's name and email back "
                    "letter-by-letter (for example 'P-U-N-I-T-H-A' and the "
                    "email spelled out), ask for an explicit yes on each, "
                    "then call book_meeting again with the confirmed name "
                    "as prospect_name and name_confirmed/email_confirmed "
                    "set to true."
                ),
            }
        try:
            start = resolve_meeting_time(chosen_time)
        except ValueError as exc:
            return {
                "booked": False,
                "error": f"could not resolve the chosen time: {exc}",
                "action_required": "re_offer_times",
                "note": (
                    "The time could not be resolved to a real future "
                    "datetime. Re-offer the two offered times and call "
                    "book_meeting again with the chosen time in the exact "
                    "words offered (e.g. 'tomorrow at 2:30 PM CT')."
                ),
            }
        return await self._create(
            prospect_name=prospect_name,
            prospect_email=prospect_email,
            company=company,
            chosen_time=chosen_time,
            start=start,
            duration_minutes=duration_minutes,
            notes=notes,
            field_verification=field_verification,
        )

    @abstractmethod
    async def _create(
        self,
        *,
        prospect_name: str,
        prospect_email: str,
        company: str,
        chosen_time: str,
        start: datetime,
        duration_minutes: int,
        notes: str,
        field_verification: dict | None = None,
    ) -> dict:
        raise NotImplementedError

    # -- shared record keeping -------------------------------------------

    def _next_counter(self) -> int:
        try:
            return sum(1 for _ in self._path.open(encoding="utf-8")) + 1
        except FileNotFoundError:
            return 1

    def _append_record(self, record: dict) -> None:
        with self._path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")


class LoggingBookingService(BookingService):
    """Logs the intended booking to bookings.jsonl and reports the
    time as HELD with invite_status "pending" — no calendar is
    touched and no invite is claimed."""

    async def _create(
        self,
        *,
        prospect_name: str,
        prospect_email: str,
        company: str,
        chosen_time: str,
        start: datetime,
        duration_minutes: int,
        notes: str,
        field_verification: dict | None = None,
    ) -> dict:
        event_id = f"log-{datetime.now().strftime('%Y%m%d')}-{self._next_counter():04d}"
        record = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "event_id": event_id,
            "backend": "logging",
            "stub": True,
            "invite_status": "pending",
            "prospect_name": prospect_name,
            "prospect_email": prospect_email,
            "company": company,
            "chosen_time": chosen_time,
            "resolved_time": start.isoformat(),
            "duration_minutes": duration_minutes,
            "attendee": ATTENDEE_LABEL,
            "notes": notes,
        }
        if field_verification is not None:
            record["field_verification"] = field_verification
        self._append_record(record)
        log.info("Booking logged (invite pending): %s", record)
        return {
            "booked": True,
            "event_id": event_id,
            "time": start.isoformat(),
            "chosen_time": chosen_time,
            "email": prospect_email,
            "invite_status": "pending",
            "note": (
                "Time held and logged. NO invite has been sent yet — "
                "the invite will be confirmed by email."
            ),
        }


# --- Google Calendar backend (config-gated) ---------------------------------


def _default_cli_runner(cli_path: str, args: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(
        [cli_path, "calendar", *args],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return proc.returncode, proc.stdout, proc.stderr


def calendar_connector_status(cli_path: str, runner=None) -> tuple[str, str]:
    """Probe the google_calendar connector. Returns (status, detail)
    where status is the connector's own word ("connected",
    "not_connected", or "error"). Never raises."""
    runner = runner or _default_cli_runner
    try:
        rc, out, err = runner(cli_path, ["status"])
        payload = json.loads(out) if out.strip() else {}
        status = str(payload.get("status") or ("ok" if rc == 0 else "error"))
        return status, (payload.get("reason") or err or out)[:300]
    except Exception as exc:
        return "error", str(exc)[:300]


class GoogleCalendarBookingService(BookingService):
    """Creates the real event through the google_calendar connector
    CLI with sendUpdates=all — Google Calendar itself emails the
    invite to the prospect, so a success means invite_status "sent"
    truthfully. Any CLI failure degrades to a logged, invite-pending
    booking (the meeting is never lost, and no invite is claimed)."""

    def __init__(
        self,
        data_dir: Path,
        *,
        cli_path: str = "/opt/hatch/bin/hatch_gws_cli",
        calendar_id: str = "primary",
        runner=None,
    ):
        super().__init__(data_dir)
        self._cli_path = cli_path
        self._calendar_id = calendar_id
        self._runner = runner or _default_cli_runner

    async def _create(
        self,
        *,
        prospect_name: str,
        prospect_email: str,
        company: str,
        chosen_time: str,
        start: datetime,
        duration_minutes: int,
        notes: str,
        field_verification: dict | None = None,
    ) -> dict:
        from datetime import timedelta

        # Section D5 gate: never auto-send a calendar invite to an
        # email that verification could not confirm (misheard ASR
        # captures are exactly how invites die). Hold for review.
        if field_verification is not None and not (
            field_verification.get("email") or {}
        ).get("verified", False):
            fallback_id = f"log-{datetime.now().strftime('%Y%m%d')}-{self._next_counter():04d}"
            self._append_record(
                {
                    "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "event_id": fallback_id,
                    "backend": "google_calendar",
                    "invite_status": "pending",
                    "invite_hold": "pending — needs review (email not verified)",
                    "prospect_name": prospect_name,
                    "prospect_email": prospect_email,
                    "company": company,
                    "chosen_time": chosen_time,
                    "resolved_time": start.isoformat(),
                    "duration_minutes": duration_minutes,
                    "attendee": ATTENDEE_LABEL,
                    "notes": notes,
                    "field_verification": field_verification,
                }
            )
            log.warning(
                "Invite held for review — unverified email %s (booking %s)",
                prospect_email, fallback_id,
            )
            return {
                "booked": True,
                "event_id": fallback_id,
                "time": start.isoformat(),
                "chosen_time": chosen_time,
                "email": prospect_email,
                "invite_status": "pending",
                "note": (
                    "Time held. The email could not be verified, so the "
                    "invite is held for a quick review and will be "
                    "confirmed by email."
                ),
            }

        end = start + timedelta(minutes=duration_minutes)
        title = f"Call with {prospect_name} — Deepak Panguluri (Things Alive)"
        body = {
            "summary": title,
            "description": (
                f"Booked by Vani (Things AI voice agent) for {prospect_name}"
                + (f" ({company})" if company and company != "Unknown" else "")
                + f".\n{notes}"
            ),
            "start": {"dateTime": start.isoformat(), "timeZone": "America/Chicago"},
            "end": {"dateTime": end.isoformat(), "timeZone": "America/Chicago"},
            "attendees": [{"email": prospect_email}],
        }
        params = {"calendarId": self._calendar_id, "sendUpdates": "all"}
        args = [
            "events", "insert",
            "--params", json.dumps(params),
            "--json", json.dumps(body),
        ]
        rc, out, err = -1, "", ""
        try:
            rc, out, err = await asyncio.to_thread(self._runner, self._cli_path, args)
        except Exception as exc:  # CLI missing / timeout — degrade, don't crash
            err = str(exc)
        event_id = ""
        if rc == 0:
            try:
                payload = json.loads(out) if out.strip() else {}
                event = payload.get("event") or payload.get("result") or payload
                event_id = str(event.get("id") or "")
            except Exception:
                event_id = ""
        base_record = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "backend": "google_calendar",
            "prospect_name": prospect_name,
            "prospect_email": prospect_email,
            "company": company,
            "chosen_time": chosen_time,
            "resolved_time": start.isoformat(),
            "duration_minutes": duration_minutes,
            "attendee": ATTENDEE_LABEL,
            "notes": notes,
        }
        if field_verification is not None:
            base_record["field_verification"] = field_verification
        if rc == 0 and event_id:
            self._append_record({**base_record, "event_id": event_id, "invite_status": "sent"})
            log.info("Calendar event created + invite sent: %s", event_id)
            return {
                "booked": True,
                "event_id": event_id,
                "time": start.isoformat(),
                "chosen_time": chosen_time,
                "email": prospect_email,
                "invite_status": "sent",
                "note": "Calendar event created; Google Calendar emailed the invite.",
            }
        # Calendar write failed — keep the booking, claim nothing.
        fallback_id = f"log-{datetime.now().strftime('%Y%m%d')}-{self._next_counter():04d}"
        self._append_record(
            {
                **base_record,
                "event_id": fallback_id,
                "invite_status": "pending",
                "calendar_error": (err or out or f"cli rc={rc}")[:300],
            }
        )
        log.error(
            "Google Calendar insert failed (rc=%s): %s — booking logged as invite-pending",
            rc, (err or out)[:300],
        )
        return {
            "booked": True,
            "event_id": fallback_id,
            "time": start.isoformat(),
            "chosen_time": chosen_time,
            "email": prospect_email,
            "invite_status": "pending",
            "note": (
                "Time held and logged. The calendar invite could not be "
                "sent just now — it will be confirmed by email."
            ),
        }


# --- Microsoft (Outlook) Calendar backend (config-gated) ---------------------


def _default_outlook_runner(cli_path: str, args: list[str]) -> tuple[int, str, str]:
    """Unlike the gws CLI, outlook-calendar takes its subcommand
    directly (no 'calendar' prefix): outlook-calendar create ..."""
    proc = subprocess.run(
        [cli_path, *args],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return proc.returncode, proc.stdout, proc.stderr


def outlook_connector_status(cli_path: str, runner=None) -> tuple[str, str]:
    """Probe the outlook_calendar connector. Returns (status, detail)
    where status is the connector's own word ("connected",
    "not_connected", or "error"). Never raises."""
    runner = runner or _default_outlook_runner
    try:
        rc, out, err = runner(cli_path, ["--status"])
        payload = json.loads(out) if out.strip() else {}
        status = str(payload.get("status") or ("ok" if rc == 0 else "error"))
        return status, (payload.get("reason") or err or out)[:300]
    except Exception as exc:
        return "error", str(exc)[:300]


class MicrosoftCalendarBookingService(BookingService):
    """Creates the real event on Deepak's Microsoft calendar through
    the outlook_calendar connector CLI. The CLI's `create --attendee`
    makes Microsoft Graph email the invitation to the attendee on
    event creation, so a confirmed create means invite_status "sent"
    truthfully. Any CLI failure degrades to a logged, invite-pending
    booking (the meeting is never lost, and no invite is claimed).

    The connector cannot add a Teams/online meeting link to created
    events (documented limitation), so invites go out without a join
    link; the event description says the call details instead."""

    def __init__(
        self,
        data_dir: Path,
        *,
        cli_path: str = "/opt/hatch/bin/outlook-calendar",
        runner=None,
    ):
        super().__init__(data_dir)
        self._cli_path = cli_path
        self._runner = runner or _default_outlook_runner

    async def _create(
        self,
        *,
        prospect_name: str,
        prospect_email: str,
        company: str,
        chosen_time: str,
        start: datetime,
        duration_minutes: int,
        notes: str,
        field_verification: dict | None = None,
    ) -> dict:
        from datetime import timedelta

        base_record = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "backend": "microsoft",
            "prospect_name": prospect_name,
            "prospect_email": prospect_email,
            "company": company,
            "chosen_time": chosen_time,
            "resolved_time": start.isoformat(),
            "duration_minutes": duration_minutes,
            "attendee": ATTENDEE_LABEL,
            "notes": notes,
        }
        if field_verification is not None:
            base_record["field_verification"] = field_verification

        # Section D5 gate: never auto-send a calendar invite to an
        # email that verification could not confirm (misheard ASR
        # captures are exactly how invites die). Hold for review —
        # the CLI is never invoked.
        if field_verification is not None and not (
            field_verification.get("email") or {}
        ).get("verified", False):
            fallback_id = f"log-{datetime.now().strftime('%Y%m%d')}-{self._next_counter():04d}"
            self._append_record(
                {
                    **base_record,
                    "event_id": fallback_id,
                    "invite_status": "pending",
                    "invite_hold": "pending — needs review (email not verified)",
                }
            )
            log.warning(
                "Invite held for review — unverified email %s (booking %s)",
                prospect_email, fallback_id,
            )
            return {
                "booked": True,
                "event_id": fallback_id,
                "time": start.isoformat(),
                "chosen_time": chosen_time,
                "email": prospect_email,
                "invite_status": "pending",
                "note": (
                    "Time held. The email could not be verified, so the "
                    "invite is held for a quick review and will be "
                    "confirmed by email."
                ),
            }

        end = start + timedelta(minutes=duration_minutes)
        title = f"Call with {prospect_name} — Deepak Panguluri (Things Alive)"
        description = (
            f"Booked by Vani (Things AI voice agent) for {prospect_name}"
            + (f" ({company})" if company and company != "Unknown" else "")
            + f".\n{notes}"
        )
        args = [
            "create",
            "--summary", title,
            "--start", start.isoformat(),
            "--end", end.isoformat(),
            "--timezone", "America/Chicago",
            "--attendee", prospect_email,
            "--description", description,
        ]
        rc, out, err = -1, "", ""
        try:
            rc, out, err = await asyncio.to_thread(self._runner, self._cli_path, args)
        except Exception as exc:  # CLI missing / timeout — degrade, don't crash
            err = str(exc)
        event_id = ""
        web_link = ""
        if rc == 0:
            try:
                payload = json.loads(out) if out.strip() else {}
                event_id = str(payload.get("event_id") or "")
                web_link = str(payload.get("web_link") or "")
            except Exception:
                event_id = ""
        if rc == 0 and event_id:
            record = {**base_record, "event_id": event_id, "invite_status": "sent"}
            if web_link:
                record["web_link"] = web_link
            self._append_record(record)
            log.info("Outlook Calendar event created + invite sent: %s", event_id)
            return {
                "booked": True,
                "event_id": event_id,
                "time": start.isoformat(),
                "chosen_time": chosen_time,
                "email": prospect_email,
                "invite_status": "sent",
                "note": "Calendar event created; Microsoft emailed the invite to the attendee.",
            }
        # Calendar write failed — keep the booking, claim nothing.
        fallback_id = f"log-{datetime.now().strftime('%Y%m%d')}-{self._next_counter():04d}"
        self._append_record(
            {
                **base_record,
                "event_id": fallback_id,
                "invite_status": "pending",
                "calendar_error": (err or out or f"cli rc={rc}")[:300],
            }
        )
        log.error(
            "Outlook Calendar create failed (rc=%s): %s — booking logged as invite-pending",
            rc, (err or out)[:300],
        )
        return {
            "booked": True,
            "event_id": fallback_id,
            "time": start.isoformat(),
            "chosen_time": chosen_time,
            "email": prospect_email,
            "invite_status": "pending",
            "note": (
                "Time held and logged. The calendar invite could not be "
                "sent just now — it will be confirmed by email."
            ),
        }


def make_booking_service(settings) -> BookingService:
    """Factory used by the app. A real calendar backend is used ONLY
    when the config selects it AND the connector probe says connected;
    otherwise the honest logging backend is the live behavior."""
    backend = (getattr(settings, "booking_backend", "logging") or "logging").lower()
    if backend == "microsoft":
        cli_path = getattr(settings, "outlook_cli_path", "/opt/hatch/bin/outlook-calendar")
        status, detail = outlook_connector_status(cli_path)
        if status == "connected":
            log.info("Booking backend: microsoft (Outlook Calendar connector connected)")
            return MicrosoftCalendarBookingService(
                settings.data_dir,
                cli_path=cli_path,
            )
        log.warning(
            "VANI_BOOKING_BACKEND=microsoft but the outlook_calendar "
            "connector is not connected (status=%s: %s) — falling back to "
            "the logging backend; invites will be reported as PENDING.",
            status, detail,
        )
    if backend == "google_calendar":
        status, detail = calendar_connector_status(settings.gws_cli_path)
        if status == "connected":
            log.info("Booking backend: google_calendar (connector connected)")
            return GoogleCalendarBookingService(
                settings.data_dir,
                cli_path=settings.gws_cli_path,
                calendar_id=settings.calendar_id,
            )
        log.warning(
            "VANI_BOOKING_BACKEND=google_calendar but the google_calendar "
            "connector is not connected (status=%s: %s) — falling back to "
            "the logging backend; invites will be reported as PENDING.",
            status, detail,
        )
    log.info("Booking backend: logging (invite_status pending)")
    return LoggingBookingService(settings.data_dir)
