"""Speech-text cleaning (Dec 9, 2026 — handover Issue 2).

On the 8 Dec machine-lane test call the agent read Markdown bold
aloud as "star star". Nothing in the speech path cleaned text: what
a model or a packet field held went to the voice as-is. The prompt
rule (prompts.PLAIN_SPEECH_RULE) asks the model not to emit
Markdown; this module is what makes it impossible on every path
where Vani itself holds the text before it is spoken — the greeting,
say_exactly injections, the voicemail <Say> text, and the platform's
/ask answers before the model sees them.

What it cannot reach: on the Deepgram Voice Agent leg the think
model's free-form replies go from the LLM to Deepgram's TTS inside
Deepgram, and Vani only sees them afterwards as ConversationText.
Closing that gap needs a Vani-hosted think endpoint (Deepgram's
think.endpoint setting) that cleans the stream before Deepgram
speaks it — see the handover report. Until then the prompt rule is
the only control on that leg.

Normal punctuation, numbers, and units (°, %, °C) are spoken as
they are; the cleaning removes only what a voice would read out as
symbols.
"""
from __future__ import annotations

import re

# Emoji and pictographs: whole blocks a voice either reads by name
# ("red circle") or as noise. Ranges, not a list, so a new emoji in
# the same block is caught too. Deliberately excludes Latin-1 and
# letterlike symbols (°, ℃, µ) — those are units.
_EMOJI = re.compile(
    "["
    "\U0001F000-\U0001FAFF"  # mahjong .. symbols & pictographs ext-A
    "\U00002600-\U000027BF"  # misc symbols, dingbats (✓ ✗ ☀ ⚠)
    "\U00002B00-\U00002BFF"  # arrows & shapes (⬆ ⭐)
    "\U0000FE00-\U0000FE0F"  # variation selectors
    "\U0000200D"             # zero-width joiner
    "\U000020E3"             # combining keycap
    "]+"
)

_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_FENCE = re.compile(r"```[a-zA-Z0-9_-]*")
_BOLD = re.compile(r"(\*\*|__)(.+?)\1", re.S)
# Single-marker emphasis. The underscore form must not sit inside a
# word, or an identifier like coolant_temp_c loses its middle.
_ITALIC_STAR = re.compile(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", re.S)
_ITALIC_UNDER = re.compile(r"(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])", re.S)
_STRIKE = re.compile(r"~~(.+?)~~", re.S)
_LINE_MARKER = re.compile(
    r"^\s*(?:#{1,6}\s+|>+\s*|[-*+•·▪◦‣]\s+|\d{1,3}[.)]\s+)", re.M
)
_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$", re.M)
# Runs of the same symbol (***, ---, ===, ###, >>>) are layout, not
# language. Two or more hyphens alone are a dash and become one.
_SYMBOL_RUN = re.compile(r"([*#=_~^`|<>+])\1+")
_DASH_RUN = re.compile(r"\s*-{2,}\s*")
_STRAY = re.compile(r"[*`#^|\\]")
_TERMINAL = (".", "!", "?", ":", ";", ",")


def _join_lines(text: str) -> str:
    """Lines become sentences: a list item or heading with no closing
    punctuation gets a full stop, so the voice pauses between items
    instead of running them together."""
    out = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if not line.endswith(_TERMINAL) and len(text.splitlines()) > 1:
            line += "."
        out.append(line)
    return " ".join(out)


def clean_for_speech(text: str) -> str:
    """Return `text` as plain spoken words: no Markdown emphasis,
    headings, bullets, code marks, links, emoji, or symbol runs.
    Idempotent — cleaning clean text changes nothing."""
    if not text:
        return ""
    t = str(text)
    t = _LINK.sub(r"\1", t)
    t = _FENCE.sub("", t)
    t = _TABLE_RULE.sub("", t)
    t = _BOLD.sub(r"\2", t)
    t = _STRIKE.sub(r"\1", t)
    t = _ITALIC_STAR.sub(r"\1", t)
    t = _ITALIC_UNDER.sub(r"\1", t)
    t = _LINE_MARKER.sub("", t)
    t = _EMOJI.sub("", t)
    # A star between two numbers is arithmetic, not emphasis.
    t = re.sub(r"(?<=\d)\s*\*\s*(?=\d)", " times ", t)
    t = _SYMBOL_RUN.sub(" ", t)
    t = _DASH_RUN.sub(" — ", t)
    # A '#' before a number is "number"; anywhere else it is noise.
    t = re.sub(r"#\s?(?=\d)", "number ", t)
    t = _STRAY.sub(" ", t)
    # An identifier's underscores are read aloud as "underscore".
    t = re.sub(r"(?<=\w)_(?=\w)", " ", t)
    t = t.replace("_", " ")
    t = _join_lines(t) if "\n" in t else t
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\s+([.,;:!?])", r"\1", t)
    t = re.sub(r"([.!?])\.+(?=\s|$)", r"\1", t)
    return t.strip()
