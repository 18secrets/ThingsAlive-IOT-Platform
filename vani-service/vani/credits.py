"""Credit state + usage logging (CREDITS_LEDGER.md policy).

- credits_state.json mirrors the ledger's Deepgram signup-credit
  balance ($200 verified live Oct 28, 2026). It is SEEDED from the
  ledger values on first use; update it when balances are re-verified
  (campaign start / on request — no background re-verification).
- usage_log.md gets one markdown row per completed call, in exactly
  the table format of CREDITS_LEDGER.md's "Usage log" section:
  | Date | Engine | Calls | Minutes | Est. cost | Credit source | Notes |
"""
from __future__ import annotations

import json
import threading
from datetime import datetime
from pathlib import Path

from .config import (
    CREDIT_SOURCE_LABELS,
    DEEPGRAM_CREDIT_LABEL,
    ENGINE_RATE_PER_MIN,
)

USAGE_LOG_HEADER = (
    "# Vani — Usage log (mirrors CREDITS_LEDGER.md format)\n\n"
    "| Date | Engine | Calls | Minutes | Est. cost | Credit source | Notes |\n"
    "|---|---|---|---|---|---|---|\n"
)


class CreditsState:
    """Thread-safe Deepgram credit balance + persistence."""

    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / "credits_state.json"
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        if self._path.exists():
            self._state = json.loads(self._path.read_text(encoding="utf-8"))
        else:
            # Seeded from CREDITS_LEDGER.md (verified Oct 28, 2026).
            self._state = {
                "deepgram_signup_credit_usd": 200.00,
                "deepgram_credit_used_usd": 0.00,
                "deepgram_credit_last_verified": "Oct 28, 2026 (console)",
                "deepgram_startup_program": "APPLICATION PENDING",
            }
            self._save()

    def _save(self) -> None:
        self._path.write_text(json.dumps(self._state, indent=2), encoding="utf-8")

    @property
    def deepgram_credit_remaining(self) -> float:
        with self._lock:
            return max(
                0.0,
                self._state["deepgram_signup_credit_usd"]
                - self._state["deepgram_credit_used_usd"],
            )

    def attribute_cost(self, engine: str, est_cost: float) -> str:
        """Return the credit-source label for a call and, for Deepgram,
        draw down the signup-credit balance first (ledger policy:
        burn expiring credits before any paid meter)."""
        if engine != "deepgram":
            return CREDIT_SOURCE_LABELS.get(engine, "n/a (mock/test)")
        with self._lock:
            remaining = (
                self._state["deepgram_signup_credit_usd"]
                - self._state["deepgram_credit_used_usd"]
            )
            if remaining >= est_cost:
                self._state["deepgram_credit_used_usd"] += est_cost
                self._save()
                return DEEPGRAM_CREDIT_LABEL
            if remaining > 0:
                self._state["deepgram_credit_used_usd"] += remaining
                self._save()
                return f"{DEEPGRAM_CREDIT_LABEL} + paid meter"
            return CREDIT_SOURCE_LABELS["deepgram"]


class UsageLogger:
    def __init__(self, data_dir: Path):
        self._path = Path(data_dir) / "usage_log.md"
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        if not self._path.exists():
            self._path.write_text(USAGE_LOG_HEADER, encoding="utf-8")

    @property
    def path(self) -> Path:
        return self._path

    def append_call(
        self,
        *,
        engine: str,
        minutes: float,
        credit_source: str,
        notes: str = "",
        when: datetime | None = None,
    ) -> dict:
        est_cost = round(minutes * ENGINE_RATE_PER_MIN.get(engine, 0.0), 4)
        date_str = (when or datetime.now()).strftime("%b %d, %Y")
        notes_clean = notes.replace("|", "/").replace("\n", " ")
        row = (
            f"| {date_str} | {engine} | 1 | {minutes:.2f} | ${est_cost:.2f} "
            f"| {credit_source} | {notes_clean} |\n"
        )
        with self._lock:
            with self._path.open("a", encoding="utf-8") as f:
                f.write(row)
        return {"est_cost": est_cost, "row": row.strip()}
