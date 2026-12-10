"""Credit-driven engine router (blueprint v1.3.1/v1.3.2).

Order (Deepak, Oct 28): Gemini -> Deepgram -> OpenAI.
- Gemini is the standing default once credits are accounted.
- Deepgram's signup credit burns before any paid meter on its leg
  (handled by CreditsState.attribute_cost).
- An engine error benches that engine for the rest of the service
  session; the NEXT call shifts down the order. A live call never
  migrates mid-call (blueprint routing policy #5).
- Every completed call is recorded: credit attribution + usage row.
"""
from __future__ import annotations

import logging

from .config import ENGINE_ORDER
from .credits import CreditsState, UsageLogger

log = logging.getLogger("vani.router")


class NoEngineAvailable(RuntimeError):
    pass


class EngineRouter:
    def __init__(self, credits: CreditsState, usage: UsageLogger):
        self._credits = credits
        self._usage = usage
        self._benched: set[str] = set()

    @property
    def benched(self) -> list[str]:
        return sorted(self._benched)

    def bench(self, engine: str, reason: str = "") -> None:
        if engine in ENGINE_ORDER and engine not in self._benched:
            self._benched.add(engine)
            log.warning("Engine benched for session: %s (%s)", engine, reason)

    def select(self) -> str:
        """Pick the engine for the next call: highest-priority engine
        that is not benched this session."""
        for engine in ENGINE_ORDER:
            if engine not in self._benched:
                return engine
        raise NoEngineAvailable(f"all engines benched: {sorted(self._benched)}")

    def record_call(
        self,
        *,
        engine: str,
        minutes: float,
        notes: str = "",
    ) -> dict:
        """Attribute cost to a credit source and append the usage row.
        Returns {est_cost, credit_source, row}."""
        from .config import ENGINE_RATE_PER_MIN

        est_cost = round(minutes * ENGINE_RATE_PER_MIN.get(engine, 0.0), 4)
        credit_source = self._credits.attribute_cost(engine, est_cost)
        result = self._usage.append_call(
            engine=engine, minutes=minutes, credit_source=credit_source, notes=notes
        )
        result["credit_source"] = credit_source
        return result

    def status(self) -> dict:
        return {
            "engine_order": ENGINE_ORDER,
            "benched": self.benched,
            "next_engine": next(
                (e for e in ENGINE_ORDER if e not in self._benched), None
            ),
            "deepgram_credit_remaining_usd": round(
                self._credits.deepgram_credit_remaining, 2
            ),
        }
