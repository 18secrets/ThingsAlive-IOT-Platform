"""Machine lane — the Vani side of the Things Alive IoT Platform
alert pipeline (spec: files/ThingsAlive_Vani_MachineLane_Spec_
20261103.md, Deepak's design Nov 3, 2026; built Nov 3, 2026).

One Vani, two lanes. The SDR lane's context packet is the contact
dossier; this lane's is the MACHINE packet the platform pushes with
a trigger. This module holds everything that is data + policy (no
telephony, no conversation):

  * CustomerRegistry — data/customers.json, the hand-registration
    store (§2). Deliberately NOT folded into data/contacts.json:
    that index is auto-rebuilt from call sheets/history and a
    rebuild would erase hand-registered customers. The registered
    number is the identity key in BOTH directions.
  * RulesStore — data/machine_rules.json, the machine route rules
    the service evaluates at trigger time (§3.6 decision slots,
    seeded with the spec's recommended defaults — the values are
    policy and stay editable from the Command Center's Admin tab).
  * AlertLedger — data/alert_calls.jsonl, append-only state rows
    per trigger (received / dialing / deferred / settled / held /
    suppressed). Alert calls keep their OWN ledger: they never
    consume SDR attempt counts (app.py + dayguard.py skip rows
    marked lane="machine" in the shared call history).
  * SnapshotStore — data/account_snapshots.json, the pushed
    account/machine snapshots the inbound review speaks from
    (§4.1 Option A — push for v1; pull is the target).
  * evaluate_trigger — the pure route-rules decision: given the
    rules, the account, the severity and the clock, dial now,
    defer to the next open window, hold for inbound review, or
    suppress. Every outcome is explicit and logged by the caller;
    nothing is ever silently dropped.

All stores take their data_dir at construction so tests bind them
to temp dirs; the app binds one MachineLane facade to the service's
live data dir.
"""
from __future__ import annotations

import json
import logging
import os
import threading
from datetime import datetime, time as dtime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

from .config import proxy_url_for
from .contacts import normalize_phone

log = logging.getLogger("vani.machine_lane")

CUSTOMERS_FILENAME = "customers.json"
RULES_FILENAME = "machine_rules.json"
ALERT_LEDGER_FILENAME = "alert_calls.jsonl"
SNAPSHOTS_FILENAME = "account_snapshots.json"

SEVERITIES = ("critical", "warning", "info")
SEVERITY_ACTIONS = ("call_now", "call_business_hours", "no_call")
ACCOUNT_STATUSES = ("active", "alert_calls_off")

# The spec §3.6 recommended defaults (Deepak decision slots — these
# seed the store; the Admin tab edits them, and an edit is a new
# rules version, never a silent in-place change).
DEFAULT_RULES: dict = {
    "severity_actions": {
        "critical": "call_now",
        "warning": "call_business_hours",
        "info": "no_call",
    },
    "business_hours": {"start": "08:00", "end": "20:00", "basis": "customer_timezone"},
    "quiet_hours": {
        "start": "20:00",
        "end": "08:00",
        "basis": "customer_timezone",
        "exempt_severities": ["critical"],
    },
    "retry": {"max_attempts": 2, "gap_minutes": 45, "voicemail_on_final": True},
    "storm_caps": {"per_machine_per_day": 3, "per_account_per_day": 6},
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _parse_hhmm(value: str) -> dtime:
    hh, mm = str(value).split(":")
    return dtime(int(hh), int(mm))


def _valid_hhmm(value) -> bool:
    if not isinstance(value, str):
        return False
    try:
        t = _parse_hhmm(value)
    except (ValueError, TypeError):
        return False
    return 0 <= t.hour <= 23 and 0 <= t.minute <= 59


# ---------------------------------------------------------------------------
# Customer registry (§2)
# ---------------------------------------------------------------------------


class RegistryError(ValueError):
    """A registration/validation failure the API answers 422."""


def validate_account(raw: dict, *, existing_ids: set[str] | None = None,
                     number_owner: dict[str, str] | None = None,
                     self_id: str | None = None) -> dict:
    """Validate + normalize one account record. Raises RegistryError
    with a specific message on any problem (the API surfaces it as
    the 422 error). `number_owner` maps every already-registered
    number -> owning account_id: a number claimed by ANOTHER account
    is a collision, never a silent overwrite."""
    if not isinstance(raw, dict):
        raise RegistryError("account must be a JSON object")
    account_id = str(raw.get("account_id") or "").strip()
    if not account_id:
        raise RegistryError("account_id is required")
    if existing_ids is not None and account_id in existing_ids and account_id != self_id:
        raise RegistryError(f"account_id {account_id!r} is already registered")
    account_name = str(raw.get("account_name") or "").strip()
    contact_name = str(raw.get("contact_name") or "").strip()
    if not account_name:
        raise RegistryError("account_name is required")
    if not contact_name:
        raise RegistryError("contact_name is required")

    numbers_raw = raw.get("registered_numbers")
    if not isinstance(numbers_raw, list) or not numbers_raw:
        raise RegistryError("registered_numbers must be a non-empty list")
    numbers: list[dict] = []
    seen: set[str] = set()
    for entry in numbers_raw:
        name = ""
        if isinstance(entry, str):
            number, primary = entry, False
        elif isinstance(entry, dict):
            number, primary = entry.get("number"), bool(entry.get("primary"))
            # Who answers on this number, when it is not the account's
            # contact: one account, several people, each greeted by name.
            name = str(entry.get("contact_name") or "").strip()
        else:
            raise RegistryError("each registered number must be a string or {number, primary}")
        normalized = normalize_phone(str(number or ""))
        if not normalized:
            raise RegistryError(f"registered number {number!r} is not a valid phone number")
        if normalized in seen:
            raise RegistryError(f"registered number {normalized} is listed twice")
        seen.add(normalized)
        owner = (number_owner or {}).get(normalized)
        if owner is not None and owner != (self_id or account_id):
            raise RegistryError(
                f"registered number {normalized} already belongs to account {owner!r}"
            )
        numbers.append({"number": normalized, "primary": primary, **({"contact_name": name} if name else {})})
    if not any(n["primary"] for n in numbers):
        numbers[0]["primary"] = True

    machines: list[dict] = []
    machine_ids: set[str] = set()
    for entry in raw.get("machines") or []:
        if not isinstance(entry, dict):
            raise RegistryError("each machine must be an object {machine_id, name, type, site}")
        machine_id = str(entry.get("machine_id") or "").strip()
        name = str(entry.get("name") or "").strip()
        if not machine_id or not name:
            raise RegistryError("each machine needs a machine_id and a spoken name")
        if machine_id in machine_ids:
            raise RegistryError(f"machine_id {machine_id!r} is listed twice")
        machine_ids.add(machine_id)
        machines.append({
            "machine_id": machine_id,
            "name": name,
            "type": str(entry.get("type") or "").strip(),
            "site": str(entry.get("site") or "").strip(),
        })

    tz_name = str(raw.get("timezone") or "America/Chicago").strip()
    try:
        ZoneInfo(tz_name)
    except Exception:
        raise RegistryError(f"timezone {tz_name!r} is not a valid IANA timezone")

    status = str(raw.get("status") or "active").strip()
    if status not in ACCOUNT_STATUSES:
        raise RegistryError(f"status must be one of {ACCOUNT_STATUSES}, got {status!r}")

    callback_url = str(raw.get("callback_url") or "").strip()
    if callback_url and not callback_url.lower().startswith(("https://", "http://")):
        raise RegistryError("callback_url must be an http(s) URL")

    prefs = raw.get("alert_preferences")
    if prefs is not None and not isinstance(prefs, dict):
        raise RegistryError("alert_preferences must be an object")

    return {
        "account_id": account_id,
        "account_name": account_name,
        "contact_name": contact_name,
        "registered_numbers": numbers,
        "machines": machines,
        "timezone": tz_name,
        "alert_preferences": prefs or {},
        "callback_url": callback_url,
        "status": status,
        "language": str(raw.get("language") or "").strip(),
    }


class CustomerRegistry:
    """data/customers.json — hand-maintained, thread-safe, saved on
    every write (registrations are rare and precious; a crash must
    never lose one)."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / CUSTOMERS_FILENAME
        self._lock = threading.Lock()
        self._accounts: list[dict] = []
        self._load()

    def _load(self) -> None:
        if not self._path.exists():
            self._accounts = []
            return
        try:
            payload = json.loads(self._path.read_text(encoding="utf-8"))
        except Exception as exc:
            log.error("customers registry unreadable (%s) — starting empty", exc)
            self._accounts = []
            return
        rows = payload.get("accounts") if isinstance(payload, dict) else payload
        self._accounts = [r for r in (rows or []) if isinstance(r, dict)]

    def _save(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps({"accounts": self._accounts}, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        tmp.replace(self._path)

    def __len__(self) -> int:
        with self._lock:
            return len(self._accounts)

    def list_accounts(self) -> list[dict]:
        with self._lock:
            return [json.loads(json.dumps(a)) for a in self._accounts]

    def get(self, account_id: str) -> dict | None:
        with self._lock:
            for a in self._accounts:
                if a.get("account_id") == account_id:
                    return json.loads(json.dumps(a))
            return None

    def _indexes(self) -> tuple[set[str], dict[str, str]]:
        ids = {a.get("account_id") for a in self._accounts}
        owner: dict[str, str] = {}
        for a in self._accounts:
            for n in a.get("registered_numbers") or []:
                owner[n.get("number")] = a.get("account_id")
        return ids, owner

    def create(self, raw: dict) -> dict:
        with self._lock:
            ids, owner = self._indexes()
            account = validate_account(raw, existing_ids=ids, number_owner=owner)
            account["registered_at"] = _now_iso()
            self._accounts.append(account)
            self._save()
            return json.loads(json.dumps(account))

    def update(self, account_id: str, raw: dict) -> dict | None:
        """Full replace of the mutable fields; account_id comes from
        the path and cannot change. None when the account is unknown."""
        with self._lock:
            idx = next(
                (i for i, a in enumerate(self._accounts) if a.get("account_id") == account_id),
                None,
            )
            if idx is None:
                return None
            body = dict(raw or {})
            body["account_id"] = account_id
            ids, owner = self._indexes()
            account = validate_account(
                body, existing_ids=ids, number_owner=owner, self_id=account_id
            )
            account["registered_at"] = self._accounts[idx].get("registered_at") or _now_iso()
            account["updated_at"] = _now_iso()
            self._accounts[idx] = account
            self._save()
            return json.loads(json.dumps(account))

    def lookup_by_phone(self, phone: str) -> dict | None:
        """The inbound identity resolution: a registered number
        resolves to its account (a copy — callers must not mutate
        the store), as seen from that number."""
        key = normalize_phone(phone or "")
        if not key:
            return None
        with self._lock:
            for a in self._accounts:
                for n in a.get("registered_numbers") or []:
                    if n.get("number") == key:
                        return self.seen_from(json.loads(json.dumps(a)), key)
            return None

    @staticmethod
    def seen_from(account: dict, phone: str) -> dict:
        """The account with the contact name of whoever is on this
        number, when the number names one: the greeting and the prompt
        say the account's contact_name, and on a shared account that
        greeted every caller as the first person registered."""
        key = normalize_phone(phone or "")
        for n in account.get("registered_numbers") or []:
            if key and n.get("number") == key and n.get("contact_name"):
                return {**account, "contact_name": n["contact_name"]}
        return account

    @staticmethod
    def primary_number(account: dict) -> str:
        for n in account.get("registered_numbers") or []:
            if n.get("primary"):
                return n.get("number") or ""
        numbers = account.get("registered_numbers") or []
        return (numbers[0].get("number") if numbers else "") or ""


# ---------------------------------------------------------------------------
# Route rules (§3.6 slots, as editable config)
# ---------------------------------------------------------------------------


def validate_rules(raw: dict) -> dict:
    """Validate + normalize a full rules document. Raises
    RegistryError (422) on anything out of shape — the panel editor
    writes whole documents, never partial patches."""
    if not isinstance(raw, dict):
        raise RegistryError("rules must be a JSON object")
    out: dict = {}
    actions = raw.get("severity_actions")
    if not isinstance(actions, dict):
        raise RegistryError("severity_actions must be an object")
    cleaned_actions = {}
    for sev in SEVERITIES:
        action = actions.get(sev)
        if action not in SEVERITY_ACTIONS:
            raise RegistryError(
                f"severity_actions.{sev} must be one of {SEVERITY_ACTIONS}, got {action!r}"
            )
        cleaned_actions[sev] = action
    out["severity_actions"] = cleaned_actions

    for block_name in ("business_hours", "quiet_hours"):
        block = raw.get(block_name)
        if not isinstance(block, dict) or not _valid_hhmm(block.get("start")) or not _valid_hhmm(block.get("end")):
            raise RegistryError(f"{block_name} needs start/end as HH:MM")
        cleaned = {"start": block["start"], "end": block["end"],
                   "basis": str(block.get("basis") or "customer_timezone")}
        if block_name == "quiet_hours":
            exempt = block.get("exempt_severities") or []
            if not isinstance(exempt, list) or any(s not in SEVERITIES for s in exempt):
                raise RegistryError("quiet_hours.exempt_severities must be a list of severities")
            cleaned["exempt_severities"] = list(exempt)
        out[block_name] = cleaned

    retry = raw.get("retry")
    if not isinstance(retry, dict):
        raise RegistryError("retry must be an object")
    max_attempts = retry.get("max_attempts")
    gap = retry.get("gap_minutes")
    if not isinstance(max_attempts, int) or not (1 <= max_attempts <= 3):
        raise RegistryError("retry.max_attempts must be an integer 1..3")
    if not isinstance(gap, (int, float)) or not (5 <= gap <= 240):
        raise RegistryError("retry.gap_minutes must be 5..240")
    out["retry"] = {
        "max_attempts": max_attempts,
        "gap_minutes": gap,
        "voicemail_on_final": bool(retry.get("voicemail_on_final", True)),
    }

    caps = raw.get("storm_caps")
    if not isinstance(caps, dict):
        raise RegistryError("storm_caps must be an object")
    for key in ("per_machine_per_day", "per_account_per_day"):
        val = caps.get(key)
        if not isinstance(val, int) or not (1 <= val <= 50):
            raise RegistryError(f"storm_caps.{key} must be an integer 1..50")
    out["storm_caps"] = {
        "per_machine_per_day": caps["per_machine_per_day"],
        "per_account_per_day": caps["per_account_per_day"],
    }
    return out


class RulesStore:
    """data/machine_rules.json — seeded with the spec defaults on
    first read; every save bumps `version` and stamps `updated_at`,
    so the panel can show exactly which rules a trigger ran under."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / RULES_FILENAME
        # Reentrant: save() reads the current version through load()
        # while holding the lock. A plain Lock deadlocked there on
        # every valid save, and the Admin endpoint is async, so the
        # whole service — live calls included — froze with it.
        self._lock = threading.RLock()

    def load(self) -> dict:
        with self._lock:
            if self._path.exists():
                try:
                    payload = json.loads(self._path.read_text(encoding="utf-8"))
                    return {
                        "version": int(payload.get("version") or 1),
                        "updated_at": payload.get("updated_at") or "",
                        "rules": validate_rules(payload.get("rules") or {}),
                    }
                except Exception as exc:
                    log.error("machine rules unreadable (%s) — serving defaults", exc)
            return {"version": 1, "updated_at": "", "rules": json.loads(json.dumps(DEFAULT_RULES))}

    def save(self, raw_rules: dict) -> dict:
        rules = validate_rules(raw_rules)
        with self._lock:
            current = self.load()
            payload = {
                "version": current["version"] + 1,
                "updated_at": _now_iso(),
                "rules": rules,
            }
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self._path)
            return payload


# ---------------------------------------------------------------------------
# Account snapshots (§4.1 Option A — push)
# ---------------------------------------------------------------------------


class SnapshotStore:
    """Newest pushed snapshot per account. The inbound review reads
    these and speaks their generated_at honestly — a snapshot is
    what Vani KNEW, never a live read."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / SNAPSHOTS_FILENAME
        self._lock = threading.Lock()

    def _load_all(self) -> dict:
        if not self._path.exists():
            return {}
        try:
            payload = json.loads(self._path.read_text(encoding="utf-8"))
            return payload if isinstance(payload, dict) else {}
        except Exception:
            return {}

    def save(self, account_id: str, snapshot: dict) -> dict:
        with self._lock:
            all_snaps = self._load_all()
            stored = {
                "account_id": account_id,
                "generated_at": str(snapshot.get("generated_at") or ""),
                "machines": snapshot.get("machines") or [],
                "received_at": _now_iso(),
            }
            all_snaps[account_id] = stored
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(all_snaps, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self._path)
            return stored

    def get(self, account_id: str) -> dict | None:
        with self._lock:
            return self._load_all().get(account_id)


# ---------------------------------------------------------------------------
# Alert ledger + the route-rules evaluation
# ---------------------------------------------------------------------------


class AlertLedger:
    """data/alert_calls.jsonl — append-only state rows per trigger.
    The current state of a trigger is its LAST row; caps count the
    'dialing' rows (a dial is a fact, not a state)."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / ALERT_LEDGER_FILENAME
        self._lock = threading.Lock()

    def append(self, row: dict) -> dict:
        row = {"ts": _now_iso(), **row}
        with self._lock:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with self._path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
        return row

    def rows(self) -> list[dict]:
        if not self._path.exists():
            return []
        out = []
        for line in self._path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(row, dict):
                out.append(row)
        return out

    def find_by_event(self, event_id: str, account_id: str) -> dict | None:
        """The FIRST row ever written for this (event_id, account) —
        the idempotency anchor: a duplicate POST reads the original
        acceptance from it (spec §3.2)."""
        for row in self.rows():
            if row.get("event_id") == event_id and row.get("account_id") == account_id:
                return row
        return None

    def trigger_states(self) -> dict[str, dict]:
        """trigger_id -> latest row (the trigger's current state)."""
        states: dict[str, dict] = {}
        for row in self.rows():
            tid = row.get("trigger_id")
            if tid:
                states[tid] = row
        return states

    def dial_counts(self, account: dict, machine_id: str, now: datetime) -> tuple[int, int]:
        """(per-machine, per-account) DIALS so far on the account's
        LOCAL day containing `now` — the storm-cap evidence. A dial
        counts when its 'dialing' row was written, whatever the call
        later did; dry-run registrations never dialed and never
        wrote one."""
        try:
            tz = ZoneInfo(str(account.get("timezone") or "America/Chicago"))
        except Exception:
            tz = ZoneInfo("America/Chicago")
        local_day = now.astimezone(tz).date()
        per_machine = per_account = 0
        for row in self.rows():
            if row.get("state") != "dialing" or row.get("account_id") != account.get("account_id"):
                continue
            ts = row.get("ts") or ""
            try:
                when = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            except ValueError:
                continue
            if when.astimezone(tz).date() != local_day:
                continue
            per_account += 1
            if row.get("machine_id") == machine_id:
                per_machine += 1
        return per_machine, per_account


def _in_window(local_dt: datetime, start: str, end: str) -> bool:
    """Is local_dt's wall time inside [start, end)? Windows may wrap
    midnight (quiet hours 20:00–08:00)."""
    t = local_dt.time()
    s, e = _parse_hhmm(start), _parse_hhmm(end)
    if s <= e:
        return s <= t < e
    return t >= s or t < e


def next_window_open(rules: dict, tz: ZoneInfo, now: datetime) -> datetime:
    """The next instant (searching forward in 15-minute steps, up to
    3 days) at which a business-hours call may be placed: inside
    business hours AND outside quiet hours, customer-local."""
    bh, qh = rules["business_hours"], rules["quiet_hours"]
    candidate = now.astimezone(tz).replace(second=0, microsecond=0)
    for _ in range(3 * 24 * 4):
        candidate += timedelta(minutes=15)
        if _in_window(candidate, bh["start"], bh["end"]) and not _in_window(
            candidate, qh["start"], qh["end"]
        ):
            return candidate.astimezone(timezone.utc)
    return (now + timedelta(days=3)).astimezone(timezone.utc)


def evaluate_trigger(
    rules: dict,
    account: dict,
    severity: str,
    now: datetime,
    *,
    machine_dials_today: int = 0,
    account_dials_today: int = 0,
) -> dict:
    """The route-rules decision for one trigger. Pure — the caller
    supplies the cap evidence and acts on the result. Returns:
      {action: "dial"}                                — place it now
      {action: "defer", due_at, reason}               — window closed
      {action: "hold", reason, policy_outcome}        — no call; held
      {action: "suppress", reason, policy_outcome}    — no call; off
    `policy_outcome` is the spec §3.4 enum the outcome callback
    reports for a terminal no-dial decision."""
    if (account.get("status") or "active") != "active":
        return {
            "action": "suppress",
            "reason": "alert calls are off for this account (opt-out)",
            "policy_outcome": "suppressed_by_policy",
        }
    action = rules["severity_actions"][severity]
    if action == "no_call":
        return {
            "action": "hold",
            "reason": f"severity {severity!r} does not earn a call under the route rules",
            "policy_outcome": "held_for_inbound_review",
        }
    try:
        tz = ZoneInfo(str(account.get("timezone") or "America/Chicago"))
    except Exception:
        tz = ZoneInfo("America/Chicago")
    local_now = now.astimezone(tz)
    if action == "call_business_hours":
        bh, qh = rules["business_hours"], rules["quiet_hours"]
        in_business = _in_window(local_now, bh["start"], bh["end"])
        in_quiet = _in_window(local_now, qh["start"], qh["end"]) and (
            severity not in (qh.get("exempt_severities") or [])
        )
        if not in_business or in_quiet:
            due = next_window_open(rules, tz, now)
            why = "quiet hours" if in_quiet and in_business else "outside business hours"
            return {
                "action": "defer",
                "reason": f"{why} for the customer ({local_now:%H:%M} local) — deferred to the next open window",
                "due_at": due.isoformat(timespec="seconds"),
            }
    # call_now (critical): exempt from both windows by the seeded
    # rules — the severity_actions map IS the policy; quiet-hours
    # exemption above governs the business-hours path.
    caps = rules["storm_caps"]
    if machine_dials_today >= caps["per_machine_per_day"]:
        return {
            "action": "suppress",
            "reason": f"storm cap reached for this machine ({caps['per_machine_per_day']} calls today)",
            "policy_outcome": "suppressed_by_policy",
        }
    if account_dials_today >= caps["per_account_per_day"]:
        return {
            "action": "suppress",
            "reason": f"storm cap reached for this account ({caps['per_account_per_day']} calls today)",
            "policy_outcome": "suppressed_by_policy",
        }
    return {"action": "dial", "reason": "route rules: dial now"}


# ---------------------------------------------------------------------------
# Outcome mapping + callback (§3.4)
# ---------------------------------------------------------------------------

OUTCOME_COMPLETED = "completed_spoke_with_customer"
OUTCOME_VM_DROPPED = "voicemail_dropped"
OUTCOME_VM_NOT_DELIVERED = "voicemail_not_delivered"
OUTCOME_NO_ANSWER = "no_answer"
OUTCOME_FAILED = "failed"


def map_session_outcome(session_outcome: str, *, spoke: bool) -> str:
    """Map the conversation layer's outcome vocabulary onto the
    spec §3.4 platform enum. `spoke` = the customer actually said
    something (a final prospect segment exists in the transcript) —
    a completed call with no customer speech was not a conversation,
    however it ended."""
    o = session_outcome or ""
    if o == "Voicemail dropped":
        return OUTCOME_VM_DROPPED
    if o in ("Voicemail unavailable — mailbox full", "Voicemail not delivered — unconfirmed"):
        return OUTCOME_VM_NOT_DELIVERED
    if o.startswith("Booked") or o == "Escalated to Deepak":
        return OUTCOME_COMPLETED
    if o in ("Engine connect failed", "No engine available", "Engine error — call ended"):
        return OUTCOME_FAILED
    if o.startswith("Place failed") or o.startswith("Blocked"):
        # Infrastructure failure before any conversation existed —
        # reported as failed, never as a customer no-answer.
        return OUTCOME_FAILED
    if o.startswith("Stopped from the panel"):
        return OUTCOME_FAILED
    if spoke:
        return OUTCOME_COMPLETED
    return OUTCOME_NO_ANSWER


def outcome_summary(enum: str, session_outcome: str, *, attempt: int, machine_name: str) -> str:
    """The one-line §3.4 summary — written for the platform's alert
    history, deterministic, no invented content."""
    if enum == OUTCOME_COMPLETED:
        if session_outcome.startswith("Booked"):
            return f"Customer spoke with Vani about {machine_name} and agreed a follow-up; booking recorded."
        if session_outcome == "Escalated to Deepak":
            return f"Customer spoke with Vani about {machine_name} and was connected to a human."
        return f"Customer answered and spoke with Vani about {machine_name}; no follow-up booked."
    if enum == OUTCOME_VM_DROPPED:
        return f"Voicemail left for the customer about {machine_name} (attempt {attempt})."
    if enum == OUTCOME_VM_NOT_DELIVERED:
        if "mailbox full" in session_outcome:
            return f"The customer's mailbox was full — no message could be left about {machine_name} (attempt {attempt})."
        return f"A mailbox answered about {machine_name} but no message was confirmed delivered (attempt {attempt})."
    if enum == OUTCOME_NO_ANSWER:
        return f"No answer and no conversation about {machine_name} (attempt {attempt})."
    return f"The alert call about {machine_name} failed: {session_outcome or 'unknown error'} (attempt {attempt})."


async def post_outcome_callback(url: str, payload: dict, secret: str | None = None) -> bool:
    """POST the §3.4 outcome callback. Fire-and-forget with exactly
    ONE retry (the spec: a bounded number of retries; the platform
    dedupes on event_id). Returns True when any attempt landed a
    2xx. Never raises — a dead platform endpoint must not wedge the
    call pipeline; the caller logs the result either way.

    `secret` goes out as X-Vani-Secret (agreed 5 Nov). The platform
    refuses a callback without it, and on 8 Dec every one was
    refused: the header had never been sent at all. When no secret is
    passed it is read from VANI_CALLBACK_SECRET, the same variable
    Settings reads, so the call signature the app (and its tests' stubs)
    use is unchanged."""
    if secret is None:
        secret = os.environ.get("VANI_CALLBACK_SECRET", "").strip()
    headers = {"X-Vani-Secret": secret} if secret else {}
    if not secret:
        log.error(
            "outcome callback to %s sent WITHOUT X-Vani-Secret — "
            "VANI_CALLBACK_SECRET is unset; the platform will refuse it", url,
        )
    for attempt in range(2):
        try:
            async with httpx.AsyncClient(
                timeout=10, proxy=proxy_url_for(url)
            ) as client:
                resp = await client.post(url, json=payload, headers=headers)
            if 200 <= resp.status_code < 300:
                return True
            if resp.status_code in (401, 403):
                # A retry with the same secret gets the same answer.
                log.error(
                    "outcome callback to %s refused %s — X-Vani-Secret is wrong or "
                    "missing; the outcome stays in the alert ledger for replay",
                    url, resp.status_code,
                )
                return False
            log.warning(
                "outcome callback to %s answered %s (attempt %d)",
                url, resp.status_code, attempt + 1,
            )
        except Exception as exc:
            log.warning("outcome callback to %s failed (attempt %d): %s", url, attempt + 1, exc)
    return False


class MachineLane:
    """One facade over the four machine-lane stores, bound to a
    data dir. The app holds one for the live data dir; tests bind
    their own to temp dirs."""

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.registry = CustomerRegistry(self.data_dir)
        self.rules = RulesStore(self.data_dir)
        self.ledger = AlertLedger(self.data_dir)
        self.snapshots = SnapshotStore(self.data_dir)

    def triggers_today(self, ct_tz: ZoneInfo) -> dict:
        """Today's (America/Chicago) trigger dispositions for the
        admin status: a trigger counts as DIALED if it ever dialed,
        else by its current state (deferred / held / suppressed)."""
        today = datetime.now(ct_tz).date()
        first_seen: dict[str, dict] = {}
        states = self.ledger.trigger_states()
        dialed_ids: set[str] = set()
        for row in self.ledger.rows():
            tid = row.get("trigger_id")
            if not tid:
                continue
            first_seen.setdefault(tid, row)
            if row.get("state") == "dialing":
                dialed_ids.add(tid)
        counts = {"dialed": 0, "deferred": 0, "suppressed": 0}
        for tid, first in first_seen.items():
            ts = first.get("ts") or ""
            try:
                when = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            except ValueError:
                continue
            if when.astimezone(ct_tz).date() != today:
                continue
            if tid in dialed_ids:
                counts["dialed"] += 1
            elif (states.get(tid) or {}).get("state") == "deferred":
                counts["deferred"] += 1
            elif (states.get(tid) or {}).get("state") in ("held", "suppressed"):
                counts["suppressed"] += 1
        return counts

    def alert_calls_today(self, ct_tz: ZoneInfo) -> int:
        today = datetime.now(ct_tz).date()
        n = 0
        for row in self.ledger.rows():
            if row.get("state") != "dialing":
                continue
            ts = row.get("ts") or ""
            try:
                when = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            except ValueError:
                continue
            if when.astimezone(ct_tz).date() == today:
                n += 1
        return n
