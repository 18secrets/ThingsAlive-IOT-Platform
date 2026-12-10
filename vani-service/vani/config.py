"""Configuration for the Vani service.

ALL secrets come from environment variables (see .env.example).
Nothing is hardcoded. Engine order, rates, and credit policy mirror
../CREDITS_LEDGER.md and blueprint v1.3.2 (Gemini -> Deepgram -> OpenAI).
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _sanitize_no_proxy() -> None:
    """Work around an httpx parsing bug: a no_proxy value containing
    bracketed IPv6 entries (e.g. '[::1]') makes httpx raise InvalidURL
    when the Deepgram SDK builds its client. Strip bracketed entries;
    plain hosts still bypass the proxy exactly as intended."""
    for var in ("no_proxy", "NO_PROXY"):
        val = os.environ.get(var)
        if val and "[" in val:
            kept = [p for p in val.split(",") if "[" not in p]
            os.environ[var] = ",".join(kept)


_sanitize_no_proxy()


def proxy_url_for(url: str) -> str | None:
    """Outbound HTTP proxy for `url`, from the standard proxy env vars.

    This sandbox routes ALL egress through an HTTP CONNECT proxy
    (https_proxy & friends) and sinkholes direct DNS — a direct TLS
    attempt lands on a plain-HTTP sinkhole and dies with
    SSL WRONG_VERSION_NUMBER (the Deepgram agent connect failure of
    Oct 29, 2026). httpx/curl honor the env vars on their own; the
    websockets *legacy* client used by the Deepgram SDK does not, so
    websocket code must ask here and pass the proxy explicitly.

    Returns None when no proxy is configured or the target host is
    covered by no_proxy (callers then connect directly — the normal
    behavior on an unrestricted network). NEVER log the return value:
    proxy URLs may embed credentials."""
    from urllib.parse import urlparse

    host = (urlparse(url).hostname or "").lower()
    if not host:
        return None
    no_proxy = os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or ""
    for entry in no_proxy.split(","):
        e = entry.strip().strip("[]").split(":")[0].lower()
        if e and (host == e or host.endswith("." + e)):
            return None
    for var in ("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"):
        val = os.environ.get(var)
        if val:
            return val
    return None

BASE_DIR = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = BASE_DIR / "data"

# --- Router policy (blueprint v1.3.2 + CREDITS_LEDGER.md) -------------------
ENGINE_ORDER: list[str] = ["gemini", "deepgram", "openai"]

# All-in $/min from CREDITS_LEDGER.md "Paid meters". OpenAI is a range
# ($0.04-0.07); the midpoint is used for estimates only.
ENGINE_RATE_PER_MIN: dict[str, float] = {
    "gemini": 0.04,
    "deepgram": 0.09,
    "openai": 0.055,
}

CREDIT_SOURCE_LABELS: dict[str, str] = {
    "gemini": "Gemini paid meter",
    "deepgram": "Deepgram paid meter",
    "openai": "OpenAI paid meter",
}
DEEPGRAM_CREDIT_LABEL = "Deepgram signup credit"


@dataclass
class Settings:
    # Twilio
    twilio_account_sid: str = ""
    twilio_auth_token: str = ""
    twilio_number: str = ""  # Grapevine TX 817 number, CNAM "Things Alive AI"
    public_base_url: str = ""  # https tunnel/domain Twilio can reach
    deepak_forward_number: str = "+12012031340"  # escalation <Dial> target
    # TEST CONTACT (Deepak's directive, Oct 30 2026): Deepak's own
    # number. Arms to it are TRIAL calls — flagged trial in history,
    # snapshots and status; exempt from the one-call-per-day guard;
    # never counted as prospect attempts anywhere.
    test_contact_phone: str = "+12012031340"

    # Engine API keys
    gemini_api_key: str = ""
    deepgram_api_key: str = ""
    openai_api_key: str = ""

    # Engine model/voice selection
    gemini_model: str = "gemini-3.8-live"  # per ledger; override via env
    gemini_voice: str = "Aoede"  # warm female prebuilt voice
    deepgram_think_model: str = "gpt-4o-mini"  # think provider inside agent
    deepgram_speak_model: str = "aura-2-thalia-en"
    # Flux (Deepgram V2 listen API) model for English calls. The
    # model must be a 3-part Flux name ("flux-general-en"); the old
    # Nova-3 name is rejected live with INVALID_SETTINGS (Oct 30
    # 2026). Non-US locales switch to flux-general-multi with
    # language_hints — see vani/engines/deepgram.listen_settings_for.
    deepgram_listen_model: str = "flux-general-en"
    openai_model: str = "gpt-realtime-mini"
    openai_voice: str = "marin"  # warm female realtime voice

    # Booking backend: "logging" (default — bookings are held in
    # bookings.jsonl, invite_status "pending"), "google_calendar"
    # (real events + invites via the connector CLI) or "microsoft"
    # (real events + invites via the outlook-calendar connector CLI —
    # Deepak's calendar is Microsoft/Teams, decided Oct 29). Real
    # backends are used only when their connector actually reports
    # connected; see vani.booking.
    booking_backend: str = "logging"
    calendar_id: str = "primary"
    gws_cli_path: str = "/opt/hatch/bin/hatch_gws_cli"
    outlook_cli_path: str = "/opt/hatch/bin/outlook-calendar"

    # Typed email capture by SMS (section D1): OFF by default. US SMS
    # from a local number needs A2P 10DLC registration — the Oct 29
    # proof text to Deepak's own number was carrier-filtered
    # (Twilio error 30034, undelivered). Enable (VANI_SMS_CAPTURE_ENABLED=1)
    # only once the A2P campaign is registered and a proof text lands.
    sms_capture_enabled: bool = False

    # IoT Platform integration (Dec 9, 2026 handover, Issues 3 and 4).
    # The platform refuses every call from Vani — outcome callbacks
    # and /ask questions alike — that does not carry this shared
    # secret in X-Vani-Secret; the 8 Dec callbacks were 401s because
    # nothing sent it. The value moves only through environment
    # configuration, never through code, documents or chat.
    vani_callback_secret: str = ""
    # Where /api/v1/vani/ask lives, no trailing slash and no path —
    # Development and production are different hosts. Unset (or no
    # secret) means the ask_platform tool is not offered at all, so
    # the agent never reaches for a tool that cannot answer.
    platform_api_base_url: str = ""

    data_dir: Path = field(default_factory=lambda: DEFAULT_DATA_DIR)

    @classmethod
    def from_env(cls) -> "Settings":
        data_dir = os.environ.get("VANI_DATA_DIR", "").strip()
        return cls(
            twilio_account_sid=os.environ.get("TWILIO_ACCOUNT_SID", "").strip(),
            twilio_auth_token=os.environ.get("TWILIO_AUTH_TOKEN", "").strip(),
            twilio_number=os.environ.get("TWILIO_NUMBER", "").strip(),
            public_base_url=os.environ.get("PUBLIC_BASE_URL", "").strip().rstrip("/"),
            deepak_forward_number=os.environ.get("DEEPAK_FORWARD_NUMBER", "+12012031340").strip(),
            test_contact_phone=os.environ.get("VANI_TEST_CONTACT_PHONE", "+12012031340").strip(),
            gemini_api_key=os.environ.get("GEMINI_API_KEY", "").strip(),
            deepgram_api_key=os.environ.get("DEEPGRAM_API_KEY", "").strip(),
            openai_api_key=os.environ.get("OPENAI_API_KEY", "").strip(),
            gemini_model=os.environ.get("GEMINI_MODEL", "gemini-3.8-live").strip(),
            gemini_voice=os.environ.get("GEMINI_VOICE", "Aoede").strip(),
            deepgram_think_model=os.environ.get("DEEPGRAM_THINK_MODEL", "gpt-4o-mini").strip(),
            deepgram_speak_model=os.environ.get("DEEPGRAM_SPEAK_MODEL", "aura-2-thalia-en").strip(),
            deepgram_listen_model=os.environ.get("DEEPGRAM_LISTEN_MODEL", "flux-general-en").strip(),
            openai_model=os.environ.get("OPENAI_MODEL", "gpt-realtime-mini").strip(),
            openai_voice=os.environ.get("OPENAI_VOICE", "marin").strip(),
            booking_backend=os.environ.get("VANI_BOOKING_BACKEND", "logging").strip().lower() or "logging",
            calendar_id=os.environ.get("VANI_CALENDAR_ID", "primary").strip() or "primary",
            gws_cli_path=os.environ.get("VANI_GWS_CLI", "/opt/hatch/bin/hatch_gws_cli").strip(),
            outlook_cli_path=os.environ.get("VANI_OUTLOOK_CLI", "/opt/hatch/bin/outlook-calendar").strip(),
            sms_capture_enabled=os.environ.get("VANI_SMS_CAPTURE_ENABLED", "").strip() in ("1", "true", "yes"),
            vani_callback_secret=os.environ.get("VANI_CALLBACK_SECRET", "").strip(),
            platform_api_base_url=os.environ.get("PLATFORM_API_BASE_URL", "").strip().rstrip("/"),
            data_dir=Path(data_dir) if data_dir else DEFAULT_DATA_DIR,
        )

    def engine_key_present(self, engine: str) -> bool:
        return {
            "gemini": bool(self.gemini_api_key),
            "deepgram": bool(self.deepgram_api_key),
            "openai": bool(self.openai_api_key),
        }.get(engine, False)

    def status(self) -> dict:
        """Non-secret status snapshot for /health. Never returns values."""
        return {
            "twilio_configured": bool(
                self.twilio_account_sid and self.twilio_auth_token and self.twilio_number
            ),
            "public_base_url_set": bool(self.public_base_url),
            "engine_keys_present": {
                e: self.engine_key_present(e) for e in ENGINE_ORDER
            },
            "booking_backend": self.booking_backend,
            "sms_capture_enabled": self.sms_capture_enabled,
            # Booleans only — /health never shows the secret or the URL.
            "callback_secret_set": bool(self.vani_callback_secret),
            "platform_ask_configured": self.platform_ask_ready,
        }

    @property
    def platform_ask_ready(self) -> bool:
        """True when the ask_platform tool can reach the platform:
        it needs both the base URL and the secret the platform checks."""
        return bool(self.platform_api_base_url and self.vani_callback_secret)
