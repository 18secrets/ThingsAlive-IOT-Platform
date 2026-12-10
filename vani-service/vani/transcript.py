"""Full transcript capture per call (blueprint Section 3, step 7:
Deepak reviews transcripts before scale-up).

Writes two files per call under <data_dir>/transcripts/:
  <date>_<call_id>.jsonl  — machine-readable event stream
  <date>_<call_id>.md     — human-readable transcript for review
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path

from .context import ContextPacket


def _ts() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def tail_transcript_segments(
    data_dir: Path, call_id: str, *, limit: int = 30, per_line_chars: int = 400
) -> list[dict]:
    """Final transcript segments for a call, read from its JSONL
    event log — the same file the recorder appends to and flushes
    DURING the call, so this works mid-call (the Command Center's
    live console) and after it (the completed "what happened" view).
    Returns [{role, text, ts}] oldest-first, capped at the last
    `limit` segments; a segment longer than per_line_chars is cut
    for display only (the stored record is untouched)."""
    import glob as _glob

    segs: list[dict] = []
    for path in sorted(_glob.glob(str(Path(data_dir) / "transcripts" / f"*{call_id}.jsonl"))):
        try:
            lines = Path(path).read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("kind") != "transcript" or not ev.get("final"):
                continue
            text = " ".join(str(ev.get("text") or "").split())
            if not text:
                continue
            if len(text) > per_line_chars:
                text = text[:per_line_chars].rstrip() + "…"
            segs.append(
                {"role": ev.get("role") or "", "text": text, "ts": ev.get("ts") or ""}
            )
    return segs[-limit:] if limit else segs


class TranscriptRecorder:
    def __init__(self, data_dir: Path, call_id: str, packet: ContextPacket, engine: str):
        self.call_id = call_id
        self.packet = packet
        self.engine = engine
        self.outcome: str = "in-progress"
        self._lock = threading.Lock()
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        tdir = Path(data_dir) / "transcripts"
        tdir.mkdir(parents=True, exist_ok=True)
        self.jsonl_path = tdir / f"{stamp}_{call_id}.jsonl"
        self.md_path = tdir / f"{stamp}_{call_id}.md"
        self._jsonl = self.jsonl_path.open("a", encoding="utf-8")
        self._md = self.md_path.open("a", encoding="utf-8")
        self._md.write(
            f"# Vani call transcript — {packet.contact_name} ({packet.company})\n\n"
            f"- Call ID: {call_id}\n"
            f"- Engine: {engine}\n"
            f"- Direction: {packet.direction}\n"
            f"- Track: {packet.track} | Step {packet.step_number} | "
            f"Attempt {packet.attempt_number} of 3\n"
            f"- Email hook: {packet.email_hook}\n"
            f"- Started: {_ts()}\n\n---\n\n"
        )
        self._md.flush()
        self.record_event(
            "call_started",
            {"engine": engine, "packet": packet.to_dict()},
        )

    def record_event(self, kind: str, data: dict) -> None:
        with self._lock:
            self._jsonl.write(
                json.dumps({"ts": _ts(), "kind": kind, **data}, ensure_ascii=False) + "\n"
            )
            self._jsonl.flush()

    def record_line(self, role: str, text: str, final: bool = True) -> None:
        """role: 'vani' | 'prospect'"""
        self.record_event("transcript", {"role": role, "text": text, "final": final})
        if final:
            with self._lock:
                label = "VANI" if role == "vani" else "PROSPECT"
                self._md.write(f"**{label}:** {text}\n\n")
                self._md.flush()

    def record_tool(self, name: str, args: dict, result: dict) -> None:
        self.record_event("tool_call", {"name": name, "args": args, "result": result})
        with self._lock:
            self._md.write(f"_[tool: {name} → {json.dumps(result, ensure_ascii=False)}]_\n\n")
            self._md.flush()

    def close(self, outcome: str, minutes: float, est_cost_usd: float, credit_source: str) -> None:
        self.outcome = outcome
        self.record_event(
            "call_ended",
            {
                "outcome": outcome,
                "minutes": round(minutes, 3),
                "est_cost_usd": round(est_cost_usd, 4),
                "credit_source": credit_source,
            },
        )
        with self._lock:
            self._md.write(
                f"---\n\n**Outcome:** {outcome} | **Duration:** {minutes:.2f} min | "
                f"**Est. cost:** ${est_cost_usd:.2f} ({credit_source})\n"
            )
            self._md.close()
            self._jsonl.close()
