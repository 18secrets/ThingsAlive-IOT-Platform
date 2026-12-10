#!/usr/bin/env python3
"""Build data/session_status.json — the Vani session snapshot read by
the SDR Command Center (Start/Stop buttons + live status panel).

Design rules:
- Safe to run at any time, including when the service is down: every
  probe is wrapped, and a down service simply reports up=false.
- Atomic write: the snapshot is written to a temp file in data/ and
  os.replace()d into place, so readers never see a partial file.
- The Twilio balance is cached inside the snapshot itself and only
  re-fetched when the cached value is older than 5 minutes (the
  balance endpoint is not hammered on every status build).
- Secrets are read from .env and never printed.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SNAPSHOT = DATA / "session_status.json"
CT = ZoneInfo("America/Chicago")
LOCAL_HEALTH = "http://127.0.0.1:8080/health"
BALANCE_CACHE_MAX_AGE_S = 300  # 5 minutes


def _sanitize_no_proxy() -> None:
    """Same workaround as vani/config.py: a no_proxy value containing
    bracketed IPv6 entries (e.g. '[::1]') makes httpx raise InvalidURL
    when it builds a client. Strip bracketed entries; plain hosts
    still bypass the proxy exactly as intended."""
    for var in ("no_proxy", "NO_PROXY"):
        val = os.environ.get(var)
        if val and "[" in val:
            kept = [p for p in val.split(",") if "[" not in p]
            os.environ[var] = ",".join(kept)


_sanitize_no_proxy()


# ----------------------------------------------------------------- helpers

def load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def http_get_json(url: str, *, timeout: float, direct: bool = False,
                  auth: tuple[str, str] | None = None):
    """GET url and return (ok, parsed_json_or_None). Uses httpx so the
    sandbox egress proxy env vars are honored for public URLs; `direct`
    bypasses proxies for loopback."""
    import httpx

    client_kwargs: dict = {"timeout": timeout, "follow_redirects": True}
    if direct:
        client_kwargs["trust_env"] = False
    try:
        with httpx.Client(**client_kwargs) as client:
            resp = client.get(url, auth=auth)
    except Exception:
        return False, None
    if resp.status_code != 200:
        return False, None
    try:
        return True, resp.json()
    except Exception:
        return True, None  # reachable, just not JSON (still "up")


def chicago_today_strs() -> set[str]:
    """Date strings used by usage_log.md ('Oct 29, 2026')."""
    now = datetime.now(CT)
    return {now.strftime("%b %d, %Y"), now.strftime("%b %-d, %Y")}


# ----------------------------------------------------------------- probes

def probe_local_health() -> dict | None:
    ok, payload = http_get_json(LOCAL_HEALTH, timeout=4, direct=True)
    if not ok or not isinstance(payload, dict):
        return None
    return payload


def probe_public_health(public_url: str | None) -> bool:
    if not public_url:
        return False
    ok, _ = http_get_json(f"{public_url}/health", timeout=8)
    return ok


def read_public_url() -> str | None:
    url_file = DATA / "public_url.txt"
    if url_file.exists():
        url = url_file.read_text(encoding="utf-8").strip()
        if url:
            return url
    return None


def read_inbound_sync(public_url: str | None) -> bool:
    """In sync only if the recorded voice_url matches the CURRENT
    public URL — a record pointing at a stale tunnel counts as out of
    sync even if its own in_sync flag says true."""
    sync_file = DATA / "inbound_sync.json"
    if not sync_file.exists() or not public_url:
        return False
    try:
        record = json.loads(sync_file.read_text(encoding="utf-8"))
    except Exception:
        return False
    return bool(record.get("in_sync")) and \
        record.get("voice_url") == f"{public_url}/voice-inbound"


def fetch_twilio_balance(env: dict[str, str], now_utc: datetime):
    """Return (balance_usd_or_None, fetched_at_iso_or_None). Serves the
    cached value from the previous snapshot when it is <5 min old."""
    cached_balance, cached_at = None, None
    if SNAPSHOT.exists():
        try:
            prev = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
            tw = prev.get("twilio") or {}
            cached_balance = tw.get("balance_usd")
            cached_at = tw.get("fetched_at")
        except Exception:
            pass
    if cached_balance is not None and cached_at:
        try:
            fetched = datetime.fromisoformat(cached_at)
            age = (now_utc - fetched.astimezone(timezone.utc)).total_seconds()
            if 0 <= age < BALANCE_CACHE_MAX_AGE_S:
                return cached_balance, cached_at
        except Exception:
            pass

    sid, token = env.get("TWILIO_ACCOUNT_SID"), env.get("TWILIO_AUTH_TOKEN")
    if not sid or not token:
        return cached_balance, cached_at
    try:
        ok, payload = http_get_json(
            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Balance.json",
            timeout=12, auth=(sid, token))
        if ok and isinstance(payload, dict) and payload.get("balance") is not None:
            fetched_at = datetime.now(CT).isoformat(timespec="seconds")
            return float(payload["balance"]), fetched_at
    except Exception:
        pass
    # Fetch failed: keep the stale cache (and its old timestamp, so the
    # next build retries) rather than reporting a null balance.
    return cached_balance, cached_at


def count_today() -> dict:
    today = datetime.now(CT).date()
    calls = 0
    usage = DATA / "usage_log.md"
    if usage.exists():
        date_strs = chicago_today_strs()
        for line in usage.read_text(encoding="utf-8").splitlines():
            cells = [c.strip() for c in line.split("|")]
            # | Date | Engine | Calls | ... -> cells[1]=date, cells[3]=calls
            if len(cells) > 3 and cells[1] in date_strs:
                try:
                    calls += int(cells[3])
                except ValueError:
                    pass
    escalations = 0
    failed_escalation = False
    esc_file = DATA / "escalations.jsonl"
    if esc_file.exists():
        for line in esc_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
                ts = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
            except Exception:
                continue
            if ts.astimezone(CT).date() != today:
                continue
            escalations += 1
            # Only dial_result rows are final outcomes; 'initiated' rows
            # are start markers and always precede a dial_result.
            if row.get("trigger") == "dial_result" and \
                    row.get("outcome") != "connected":
                failed_escalation = True
    return {"calls": calls, "escalations": escalations,
            "_failed_escalation": failed_escalation}


def recent_errors(limit: int = 5) -> list[dict]:
    log_file = DATA / "vani-service.log"
    found: list[dict] = []
    if log_file.exists():
        for line in log_file.read_text(encoding="utf-8", errors="replace").splitlines():
            if "ERROR" in line or "WARNING" in line:
                level = "ERROR" if "ERROR" in line else "WARNING"
                found.append({"ts": None, "level": level,
                              "message": line.strip()[:240]})
    return found[-limit:]


# ----------------------------------------------------------------- main

def build_snapshot() -> dict:
    now_ct = datetime.now(CT)
    now_utc = datetime.now(timezone.utc)
    env = load_env()

    health = probe_local_health()
    service_up = health is not None
    router = (health or {}).get("router") or {}
    benched = list(router.get("benched") or [])
    deepgram_credit = router.get("deepgram_credit_remaining_usd") if service_up else None

    public_url = read_public_url()
    public_ok = probe_public_health(public_url) if service_up or public_url else False
    in_sync = read_inbound_sync(public_url)
    session_live = bool(service_up and public_ok and in_sync)

    balance, balance_fetched_at = fetch_twilio_balance(env, now_utc)
    today = count_today()
    failed_escalation = today.pop("_failed_escalation")

    hour = now_ct.hour
    window = {"open_now": 8 <= hour < 20, "opens": "08:00", "closes": "20:00"}

    issues: list[dict] = []
    if not service_up:
        issues.append({
            "severity": "down",
            "problem": "Vani service is not running",
            "action": "Press Start — or Restart if it was running",
        })
    else:
        if not public_ok:
            issues.append({
                "severity": "down",
                "problem": "Public tunnel is down — the number cannot be reached",
                "action": "Press Restart — it rebuilds the tunnel and re-points the number",
            })
        elif not in_sync:
            issues.append({
                "severity": "down",
                "problem": "Twilio number points at a stale address",
                "action": "Press Restart — it re-syncs the number",
            })
        if "deepgram" in benched:
            issues.append({
                "severity": "down",
                "problem": "Deepgram connection failed and the engine is benched",
                "action": "Press Restart; if it repeats, check Deepgram status",
            })
    if deepgram_credit is not None and deepgram_credit < 20:
        issues.append({
            "severity": "warn",
            "problem": "Deepgram credit is low",
            "action": "Top up at console.deepgram.com",
        })
    if balance is not None and balance < 3:
        issues.append({
            "severity": "warn",
            "problem": "Twilio balance is low",
            "action": "Add funds in the Twilio console",
        })
    if failed_escalation:
        issues.append({
            "severity": "warn",
            "problem": "An escalation to Deepak did not connect today",
            "action": "Check data/escalations.jsonl",
        })

    return {
        "ts": now_ct.isoformat(timespec="seconds"),
        "service": {
            "up": service_up,
            "dry_run": (health or {}).get("dry_run") if service_up else None,
            "pending_calls": (health or {}).get("pending_calls") if service_up else None,
            # Live call lifecycle, straight from the running service's
            # registry at snapshot time (Queued / In progress /
            # Completed-with-outcome) — never frozen call state: this
            # snapshot is rebuilt on every panel read, and /health
            # computes these from the in-memory registry at request
            # time.
            "live_calls": (health or {}).get("live_calls") if service_up else None,
            "recent_completed": (health or {}).get("recent_completed") if service_up else None,
            "next_engine": router.get("next_engine") if service_up else None,
            "benched_engines": benched if service_up else [],
            "booking_backend": (
                ((health or {}).get("config") or {}).get("booking_backend")
                or env.get("VANI_BOOKING_BACKEND")
                or "logging"
            ),
        },
        "tunnel": {"public_url": public_url, "public_ok": public_ok},
        "inbound_webhook_in_sync": in_sync,
        "session_live": session_live,
        "deepgram": {"credit_remaining_usd": deepgram_credit},
        "twilio": {"balance_usd": balance, "fetched_at": balance_fetched_at},
        "today": today,
        "window": window,
        "errors": recent_errors(),
        "issues": issues,
    }


def main() -> int:
    snapshot = build_snapshot()
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = DATA / ".session_status.json.tmp"
    tmp.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
    os.replace(tmp, SNAPSHOT)
    print(f"snapshot: {SNAPSHOT} session_live={snapshot['session_live']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
