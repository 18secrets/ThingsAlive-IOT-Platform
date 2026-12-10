"""Per-call context packet (blueprint Section 3, step 2).

Fed to the agent before each dial: who the prospect is, which track,
the email's own hook, where we are in the attempt sequence, and the
one vivid true picture for this company/track.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

TRACKS = ("MI", "BP", "TRUCKING")

# Audience lanes (Deepak's experience strategy, Oct 29): content on a
# call is chosen by WHO the contact is, not only by track. Engineering
# roles get test cases, quality improvement and diagnostics, in
# engineering language; operations/plant leadership gets availability,
# unplanned downtime, OEE and fuel. Derivation rule (documented, and
# deliberately simple): an explicit lane — on the packet, or on the
# contact record — ALWAYS wins. Otherwise the title decides: a title
# containing engineer/engineering, quality, R&D (or "research and
# development") or design is ENGINEERING; operations, plant,
# production, manufacturing, supply-chain and maintenance titles —
# and anything else, including an empty or unknown title — fall to
# OPERATIONS, the default lane.
LANES = ("engineering", "operations")

_ENGINEERING_TITLE_HINTS = (
    "engineer",
    "engineering",
    "quality",
    "r&d",
    "research and development",
    "design",
)


def derive_audience_lane(title: str = "", explicit: str = "") -> str:
    """Resolve the audience lane for a contact. `explicit` (a lane
    already set on the packet or the contact record) wins when it is
    a valid lane; otherwise the title decides; operations is the
    default for everything the engineering hints don't claim."""
    lane = (explicit or "").strip().lower()
    if lane in LANES:
        return lane
    text = (title or "").lower()
    if any(hint in text for hint in _ENGINEERING_TITLE_HINTS):
        return "engineering"
    return "operations"


@dataclass
class ContextPacket:
    contact_name: str  # first name is used in the script
    company: str
    title: str = ""
    track: str = "BP"  # MI | BP | TRUCKING
    email_hook: str = ""  # the subject line / hook of the email step sent
    research_note: str = ""  # INTERNAL background — never read aloud (Nov 2 fix)
    # The short SPOKEN clause for the opener's "because ..." slot
    # (Nov 2 fix, after the Marty Price call read the internal
    # research brief aloud): supplied by the arming side / panel when
    # set; otherwise prompts.spoken_hook_clause derives it from the
    # email hook, else a neutral follow-up line. The research_note
    # itself NEVER reaches the greeting again.
    hook_clause: str = ""
    hook_detail: str = ""  # BP picture detail ("with [HOOK DETAIL], ...")
    # Beat 3 (ONE TRUE PICTURE) input, filled by the ARMING side from
    # the contact's dossier research notes: their industry, equipment /
    # installed base, and known bottleneck in their units — including
    # a proof story ONLY where the notes genuinely carry one (e.g. the
    # kiln-bearing story for cement / heavy-process / rotating-
    # equipment contacts). When set, the picture beat speaks this
    # verbatim (tier 1 of Deepak's Nov 2 picture hierarchy); when
    # empty, the beat composes a bottleneck frame FROM the research
    # notes (tier 2 — fact clauses only, never the raw log-style note)
    # or, with no usable note facts, the track's standard pitch
    # picture (tier 3), always with NO invented proof claim. The
    # prompt builder never auto-inserts a proof story.
    picture: str = ""
    # The prospect's timezone, spoken aloud with the offered meeting
    # times ("tomorrow at 10:00 AM (Eastern Time — your local time)").
    # The arming side sets it; POST /calls defaults it from the
    # contact record's timezone when the packet omits it.
    prospect_tz: str = ""
    email: str = ""  # prospect email, confirmed aloud on booking
    phone: str = ""  # E.164 number to dial
    step_number: int = 1  # Apollo sequence step that triggered this call
    attempt_number: int = 1  # 1..3, ever (blueprint: max 3 attempts)
    prior_outcomes: list[str] = field(default_factory=list)
    time_a: str = ""  # two concrete meeting times offered on the call
    time_b: str = ""
    retry_day: str = ""  # e.g. "Thursday" — used in voicemail + gatekeeper lines
    call_id: str = ""  # assigned by the service when the call is queued
    direction: str = "outbound"  # "outbound" | "inbound"
    # Speech-recognition locale for this call (Oct 29, section D3):
    # "en-IN" when the caller base/dossier indicates Indian-English
    # speakers (contacts record or explicit flag), "" = engine
    # default (en-US). ASR accuracy for non-native speakers depends
    # on hearing the caller's English, not the office's.
    language: str = ""
    # Audience lane for the experience strategy: "engineering" |
    # "operations" | "" (unset). When unset, the lane is derived from
    # the title at prompt-build time (see derive_audience_lane and
    # the `lane` property); an explicitly set value always wins.
    # Chandra-style script overrides are exempt — their packet.script
    # carries its own full context and never reaches the lane walks.
    audience_lane: str = ""
    # Inbound only: the merged caller-recognition record (vani.contacts
    # ContactRecord as a dict) for the person who called in, and how a
    # resumed segment should open after an escalation attempt.
    contact: dict | None = None
    inbound_resume: str = ""  # "" | "no_answer" | "connected"
    # Per-call script override (custom one-off calls, e.g. the Oct 29
    # white-label test): {"greeting": str, "system_prompt": str,
    # "voicemail": str}. When set, CallSession uses these VERBATIM
    # instead of the standard campaign prompt assembly, and the app
    # wires the escalation bridge for the call. Absent/None = standard
    # behavior, unchanged.
    script: dict | None = None
    # MACHINE LANE (Nov 3, 2026 — spec: ThingsAlive_Vani_MachineLane_
    # Spec_20261103.md). Outbound alert calls carry the machine
    # packet the IoT Platform pushed with the trigger: {account_id,
    # account_name, machine{machine_id, name, type, site},
    # trigger{kind, severity, title, fired_at}, context{...}}.
    # When set, the session speaks the alert flow (prompts.build_
    # alert_system_prompt) and the voicemail drop speaks the
    # packet-composed alert text — never the SDR campaign script.
    machine_packet: dict | None = None
    # MACHINE LANE, inbound: the registered CUSTOMER account this
    # caller resolved to (registry record from data/customers.json),
    # and the newest pushed account snapshot (§4.1 Option A) when one
    # exists. When customer is set, the inbound session runs the
    # recognized-account fork instead of the SDR callback flow.
    customer: dict | None = None
    account_snapshot: dict | None = None
    # True when packet.script was EDITED per-call by Deepak in the
    # SDR Command Center schedule row (as opposed to the contact's
    # standing override armed as-displayed). Carried only so the
    # armed-script snapshot (app.py) can record which version she
    # was armed with; the session itself ignores it.
    script_edited: bool = False

    def validate(self) -> None:
        if self.track not in TRACKS:
            raise ValueError(f"track must be one of {TRACKS}, got {self.track!r}")
        if self.direction not in ("outbound", "inbound"):
            raise ValueError(f"direction must be outbound|inbound, got {self.direction!r}")
        if not (1 <= self.attempt_number <= 3):
            raise ValueError("attempt_number must be 1..3 (blueprint: max 3 attempts, ever)")
        if self.audience_lane and self.audience_lane.strip().lower() not in LANES:
            raise ValueError(f"audience_lane must be one of {LANES} or empty, got {self.audience_lane!r}")
        if not self.contact_name or not self.company:
            raise ValueError("contact_name and company are required")

    @property
    def lane(self) -> str:
        """The resolved audience lane for this call: the packet's own
        audience_lane when set, else derived from the title."""
        return derive_audience_lane(self.title, self.audience_lane)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ContextPacket":
        known = {f for f in cls.__dataclass_fields__}
        pkt = cls(**{k: v for k, v in d.items() if k in known})
        pkt.validate()
        return pkt

    def to_dict(self) -> dict[str, Any]:
        from dataclasses import asdict

        return asdict(self)

    @property
    def first_name(self) -> str:
        return self.contact_name.split()[0] if self.contact_name else ""
