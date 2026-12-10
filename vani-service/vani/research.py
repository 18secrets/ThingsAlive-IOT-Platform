"""IMIG research step — the intake half of the Apollo → research →
callable pipeline (Deepak, Nov 2 2026: "the step call will be sdr
command center, research will be imig").

Deepak's doctrine: we never call a customer blind. A contact becomes
callable only when research exists. IMIG (his tenant of the IMIG
Operator console) is the research engine: a company name goes in, a
company research brief + LinkedIn-sourced decision makers come out.
This module is the durable store + state machine for that step; it is
shared by the helper CLI (scripts/research.py), the dossier feed
(scripts/contact_dossier.py), and the tests, so the Command Center
and the service can never disagree about a contact's research state.

Stores (all under the service data dir):
  research_requests.jsonl — append-only audit log. One row per event:
      {ts, company, phone, requested_by, status, source_file?}
      status ∈ requested | running | drafted | verified.
  research_drafts.json — {key: draft}; key is the contact's E.164
      phone when the pack is tied to a contact, else "company:<slug>".
      A draft is IMIG's output prepared into a research pack:
      company_brief claims WITH their IMIG source labels, decision
      makers (verify_flag forced true — the Oct 29 IMIG analysis
      found its people data recycles names and contradicts its own
      relevance scores, so person facts are unverified until Deepak
      marks the pack verified), a composed draft research note and
      spoken hook clause, run cost/time, and — after verification —
      who verified it, when, and what was promoted.

State machine (per contact/company, latest event wins):
  not_researched → requested → running → drafted → verified.
A draft NEVER satisfies the research gate: drafts live in their own
store and never enter contacts.json. Only `promote_draft` — Deepak's
explicit "Mark verified" — writes the draft's research note + hook
clause + email hook into data/manual_contacts.json (the store the
dossier reads) and rebuilds the contacts index. That write is the
one moment a contact flips callable through this step.

Ingest file schema (drop at data/research_inbox/<name>.json, ingest
with scripts/research.py ingest --file <path> | ingest-inbox):
  {
    "company": "Veeco",                          (required)
    "phone": "+15127058492",                      (optional — ties the
                                                   pack to a contact)
    "contact_name": "Marty Price",               (optional)
    "run_at": "2026-11-02T19:00:00+00:00",       (optional)
    "run_cost_usd": 0.12,                         (optional)
    "synthetic": false,                           (optional; test data
                                                   must set true)
    "company_brief": [{"claim": "...", "source": "IMIG · web"}],
    "decision_makers": [{"name": "...", "title": "...",
                          "linkedin": "https://...", "relevance": "85%"}],
    "draft_research_note": "...",                 (optional — composed
    "draft_hook_clause": "...",                    from the brief when
    "draft_email_hook": "...",                     absent)
    "sources": ["..."]
  }

The REAL IMIG run export (first seen: the Veeco run, Nov 2 2026)
differs in shape and is normalised at ingest:
    "company_brief_claims" instead of "company_brief";
    "run": {"date": "2026-11-02", "cost_usd": 0.0655, ...} instead of
        the flat run_at / run_cost_usd;
    "decision_makers" as an OBJECT:
        {"provenance": "...", "rows": [{name, title,
         relevance_pct, note?}], "known_discrepancy": "..."}
    with NO phone/contact_name — the pack then ties to a contact by
    exact company match against the contacts index when exactly one
    contact carries that company.
PROVENANCE RULE (parent, Nov 2): when the export states its people
list is AI-suggested (the Veeco run states verbatim that IMIG's
LinkedIn API is not wired in that environment and the LinkedIn
session had expired — no LinkedIn URLs, a duplicate row, four
"CTO"s, and the real contact absent), the provenance + discrepancy
strings are stored ON the draft (people_provenance /
people_discrepancy) and surfaced PROMINENTLY in the panel — stronger
than the per-row verify flag. Every person row keeps
verify_flag=true regardless. Brief claims are ingested verbatim with
their source labels; claims IMIG truncated stay truncated — ingest
never completes them.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

from .contacts import _clip, normalize_phone, write_store

REQUESTS_FILENAME = "research_requests.jsonl"
DRAFTS_FILENAME = "research_drafts.json"
MANUAL_FILENAME = "manual_contacts.json"
INBOX_DIRNAME = "research_inbox"

STATUSES = ("not_researched", "requested", "running", "drafted", "verified")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def company_key(company: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (company or "").strip().lower()).strip("-")
    return f"company:{slug or 'unknown'}"


def draft_key(phone: str = "", company: str = "") -> str:
    phone = normalize_phone(phone or "")
    return phone if phone else company_key(company)


# --------------------------------------------------------------------------
# loaders / savers (tolerant, atomic — same discipline as lane_override.py)
# --------------------------------------------------------------------------

def _load_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _save_json(path: Path, payload) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def load_requests(data_dir: Path) -> list[dict]:
    path = Path(data_dir) / REQUESTS_FILENAME
    if not path.exists():
        return []
    rows: list[dict] = []
    dec = json.JSONDecoder()
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        idx = 0
        while idx < len(line):
            try:
                obj, end = dec.raw_decode(line, idx)
            except json.JSONDecodeError:
                break
            if isinstance(obj, dict):
                rows.append(obj)
            idx = end
            while idx < len(line) and line[idx] in " \t":
                idx += 1
    return rows


def append_request(data_dir: Path, row: dict) -> dict:
    row = {"ts": _now(), **row}
    path = Path(data_dir) / REQUESTS_FILENAME
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return row


def load_drafts(data_dir: Path) -> dict:
    data = _load_json(Path(data_dir) / DRAFTS_FILENAME, {})
    return data if isinstance(data, dict) else {}


def save_drafts(data_dir: Path, drafts: dict) -> None:
    _save_json(Path(data_dir) / DRAFTS_FILENAME, drafts)


def _load_manual(data_dir: Path) -> list:
    data = _load_json(Path(data_dir) / MANUAL_FILENAME, [])
    if isinstance(data, dict):
        return [data]
    return data if isinstance(data, list) else []


def _index_record(data_dir: Path, phone: str) -> dict:
    payload = _load_json(Path(data_dir) / "contacts.json", {})
    rec = (payload.get("records") or {}).get(phone)
    return rec if isinstance(rec, dict) else {}


# --------------------------------------------------------------------------
# state derivation — latest event wins, drafts are evidence not status
# --------------------------------------------------------------------------

def _matches(row: dict, phone: str, company: str) -> bool:
    rphone = normalize_phone(row.get("phone") or "")
    if phone and rphone and rphone == phone:
        return True
    if company and (row.get("company") or "").strip().lower() == company.strip().lower():
        # company-keyed rows (no phone of their own) belong to every
        # lookup for that company; two different phones never merge.
        return not rphone or not phone
    return False


def research_state(data_dir: Path, phone: str = "", company: str = "") -> dict:
    """The effective IMIG research state for a contact (by phone) or a
    company. Shape mirrors what the dossier feed surfaces verbatim."""
    phone = normalize_phone(phone or "")
    drafts = load_drafts(data_dir)
    draft = None
    if phone:
        draft = drafts.get(phone)
    if draft is None and company:
        draft = drafts.get(company_key(company))
    if draft is None and phone:
        # a company-keyed draft for this contact's company still counts
        rec_company = _index_record(data_dir, phone).get("company", "")
        if rec_company:
            draft = drafts.get(company_key(rec_company))
    reqs = [r for r in load_requests(data_dir) if _matches(r, phone, company)]
    latest_req = max(reqs, key=lambda r: r.get("ts", ""), default=None)

    events: list[tuple[str, str]] = []
    for r in reqs:
        if r.get("status") in ("requested", "running", "drafted", "verified"):
            events.append((r.get("ts", ""), r["status"]))
    status = "not_researched"
    if events:
        status = max(events)[1]
    if draft is not None:
        # the draft's own lifecycle is an event too (ingest/verify also
        # append log rows, so this only matters for hand-seeded stores)
        dstamp = draft.get("verified_at") or draft.get("run_at") or ""
        dstatus = "verified" if draft.get("status") == "verified" else "drafted"
        if not events or dstamp >= max(events)[0]:
            status = dstatus

    out = {
        "status": status,
        "company": (draft or {}).get("company") or company
        or (latest_req or {}).get("company", ""),
        "requested_by": (latest_req or {}).get("requested_by", ""),
        "requested_at": (latest_req or {}).get("ts", "") if latest_req else "",
        "draft": None,
        "verified_by": (draft or {}).get("verified_by", ""),
        "verified_at": (draft or {}).get("verified_at", ""),
    }
    if draft is not None:
        out["draft"] = {
            "company": draft.get("company", ""),
            "phone": draft.get("phone", ""),
            "contact_name": draft.get("contact_name", ""),
            "company_brief": draft.get("company_brief", []),
            "decision_makers": draft.get("decision_makers", []),
            "draft_research_note": draft.get("draft_research_note", ""),
            "draft_hook_clause": draft.get("draft_hook_clause", ""),
            "draft_email_hook": draft.get("draft_email_hook", ""),
            "people_provenance": draft.get("people_provenance", ""),
            "people_discrepancy": draft.get("people_discrepancy", ""),
            "sources": draft.get("sources", []),
            "run_cost_usd": draft.get("run_cost_usd"),
            "run_at": draft.get("run_at", ""),
            "synthetic": bool(draft.get("synthetic")),
            "promoted": draft.get("promoted"),
        }
    return out


# --------------------------------------------------------------------------
# request — records Deepak's ask; fabricates nothing
# --------------------------------------------------------------------------

def record_request(data_dir: Path, company: str, phone: str = "",
                   by: str = "Deepak") -> dict:
    company = (company or "").strip()
    phone = normalize_phone(phone or "")
    if not company and phone:
        company = _index_record(data_dir, phone).get("company", "")
    if not company:
        return {"ok": False, "error": "company name required to request IMIG research"}
    append_request(data_dir, {
        "company": company, "phone": phone,
        "requested_by": by or "Deepak", "status": "requested",
    })
    return {"ok": True, "company": company, "phone": phone,
            "research": research_state(data_dir, phone=phone, company=company)}


# --------------------------------------------------------------------------
# ingest — IMIG output → DRAFT pack (never callable on its own)
# --------------------------------------------------------------------------

def _boundary_clip(text: str, limit: int) -> str:
    text = " ".join((text or "").split())
    if len(text) <= limit:
        return text
    window = text[:limit]
    best = -1
    for sep in (". ", "! ", "? "):
        idx = window.rfind(sep)
        if idx > best:
            best = idx
    if best >= limit // 3:
        return window[: best + 1].strip()
    idx = window.rfind(" ")
    return (window[:idx] if idx > 0 else window).strip()


def _compose_draft(payload: dict, record: dict) -> tuple[str, str, str]:
    """Compose (research_note, hook_clause, email_hook) drafts from the
    brief when the ingest file doesn't carry them. Mechanical on
    purpose: company claims in order, then the tied contact's role
    context, then the decision-maker list — provenance stays in the
    draft metadata, never baked into the note's prose."""
    company = payload.get("company", "")
    claims = [c.get("claim", "").strip() for c in payload.get("company_brief", [])
              if isinstance(c, dict) and (c.get("claim") or "").strip()]
    email_hook = (payload.get("draft_email_hook") or "").strip()
    note = (payload.get("draft_research_note") or "").strip()
    if not note:
        parts: list[str] = []
        if claims:
            parts.append(" ".join(claims[:4]))
        name = payload.get("contact_name") or record.get("name", "")
        title = payload.get("contact_title") or record.get("title", "")
        if name and title:
            parts.append(f"{name} is {title} at {company}.")
        elif name:
            parts.append(f"Contact: {name} at {company}.")
        makers = [m for m in payload.get("decision_makers", []) if isinstance(m, dict)]
        if makers:
            listed = "; ".join(
                f"{m.get('name', '').strip()} — {m.get('title', '').strip()}".strip(" —")
                for m in makers[:5] if (m.get("name") or "").strip())
            if listed:
                parts.append(f"Decision makers per IMIG (unverified): {listed}.")
        note = "\n\n".join(p for p in parts if p)
    hook = (payload.get("draft_hook_clause") or "").strip()
    if not hook:
        if email_hook:
            hook = f"Deepak wanted me to follow up on his note about {email_hook}"
        elif claims:
            hook = _boundary_clip(claims[0], 160)
    return note, hook, email_hook


def _resolve_phone_by_company(data_dir: Path, company: str) -> tuple[str, dict]:
    """Tie a phone-less ingest to a contact by exact company match —
    ONLY when exactly one index record carries that company. Zero or
    multiple matches leave the pack company-keyed (never guessed)."""
    payload = _load_json(Path(data_dir) / "contacts.json", {})
    records = payload.get("records") or {}
    hits = [(p, r) for p, r in records.items()
            if isinstance(r, dict)
            and (r.get("company") or "").strip().lower() == company.strip().lower()]
    if len(hits) == 1:
        return hits[0][0], hits[0][1]
    return "", {}


def _normalize_makers(raw) -> tuple[list[dict], str, str]:
    """Accept BOTH maker shapes: a flat list, and the real IMIG
    export's object {provenance, rows, known_discrepancy}. Returns
    (makers, people_provenance, people_discrepancy). Rows keep any
    per-row note (e.g. IMIG's own duplicate marker); relevance_pct
    becomes the relevance string; verify_flag is FORCED true."""
    provenance = ""
    discrepancy = ""
    rows = raw
    if isinstance(raw, dict):
        provenance = (raw.get("provenance") or "").strip()
        discrepancy = (raw.get("known_discrepancy") or "").strip()
        rows = raw.get("rows") or raw.get("people") or raw.get("items") or []
    makers = []
    for m in rows or []:
        if not isinstance(m, dict):
            continue
        relevance = str(m.get("relevance") or "").strip()
        if not relevance and m.get("relevance_pct") is not None:
            relevance = f"{m['relevance_pct']}%"
        makers.append({
            "name": (m.get("name") or "").strip(),
            "title": (m.get("title") or "").strip(),
            "linkedin": (m.get("linkedin") or "").strip(),
            "relevance": relevance,
            "note": (m.get("note") or "").strip(),
            # Person facts are unverified until Deepak marks the pack
            # verified — forced here, never trusted from the input.
            "verify_flag": True,
        })
    return makers, provenance, discrepancy


def ingest_payload(data_dir: Path, payload: dict, source_file: str = "") -> dict:
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ingest payload must be a JSON object"}
    company = (payload.get("company") or "").strip()
    if not company:
        return {"ok": False, "error": "ingest payload requires a company name"}
    phone = normalize_phone(payload.get("phone") or "")
    tied_by_company = False
    record = _index_record(data_dir, phone) if phone else {}
    if not phone:
        phone, record = _resolve_phone_by_company(data_dir, company)
        tied_by_company = bool(phone)
    # Normalise BOTH export shapes into the working payload the
    # composer + draft builder share.
    work = dict(payload)
    if not work.get("company_brief") and work.get("company_brief_claims"):
        work["company_brief"] = work["company_brief_claims"]
    makers, provenance, discrepancy = _normalize_makers(payload.get("decision_makers"))
    work["decision_makers"] = makers
    run = payload.get("run") if isinstance(payload.get("run"), dict) else {}
    run_cost = payload.get("run_cost_usd")
    if run_cost is None:
        run_cost = run.get("cost_usd")
    run_at = (payload.get("run_at") or run.get("date") or _now())
    note, hook, email_hook = _compose_draft(work, record)
    brief = []
    for c in work.get("company_brief", []) or []:
        if isinstance(c, dict) and (c.get("claim") or "").strip():
            # claims ingest VERBATIM with their source labels — a
            # claim IMIG truncated stays truncated, never completed.
            brief.append({"claim": c["claim"].strip(),
                          "source": (c.get("source") or "IMIG").strip()})
        elif isinstance(c, str) and c.strip():
            brief.append({"claim": c.strip(), "source": "IMIG"})
    sources = [str(s) for s in (payload.get("sources") or [])]
    if not sources:
        sources = sorted({b["source"] for b in brief})
    if payload.get("imig_company_url"):
        sources.append(f"IMIG company page: {payload['imig_company_url']}")
    key = draft_key(phone, company)
    drafts = load_drafts(data_dir)
    prev = drafts.get(key) or {}
    draft = {
        "company": company,
        "phone": phone,
        "contact_name": (payload.get("contact_name") or record.get("name", "") or "").strip(),
        "status": "drafted",
        "company_brief": brief,
        "decision_makers": makers,
        "people_provenance": (payload.get("people_provenance") or provenance or "").strip(),
        "people_discrepancy": (payload.get("people_discrepancy") or discrepancy or "").strip(),
        "draft_research_note": note,
        "draft_hook_clause": hook,
        "draft_email_hook": email_hook,
        "sources": sources,
        "run_cost_usd": run_cost,
        "run_at": run_at,
        "synthetic": bool(payload.get("synthetic")),
        "source_file": source_file,
        "tied_by_company_match": tied_by_company,
        # a re-ingest is a NEW draft: any earlier verification does not
        # carry over to output nobody has verified.
        "verified_by": "",
        "verified_at": "",
        "promoted": None,
    }
    if prev.get("status") == "verified":
        draft["supersedes_verified_at"] = prev.get("verified_at", "")
    drafts[key] = draft
    save_drafts(data_dir, drafts)
    append_request(data_dir, {
        "company": company, "phone": phone, "requested_by": "IMIG ingest",
        "status": "drafted", "source_file": source_file,
    })
    return {"ok": True, "company": company, "phone": phone, "key": key,
            "research": research_state(data_dir, phone=phone, company=company)}


def ingest_file(data_dir: Path, path: Path) -> dict:
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception as exc:
        return {"ok": False, "error": f"ingest file unreadable: {exc}", "file": str(path)}
    return ingest_payload(data_dir, payload, source_file=Path(path).name)


def ingest_inbox(data_dir: Path) -> dict:
    """Ingest every not-yet-ingested *.json in data/research_inbox/.
    A file counts as ingested when a stored draft names it as its
    source_file; files stay in place as the audit trail."""
    inbox = Path(data_dir) / INBOX_DIRNAME
    done = {(d or {}).get("source_file") for d in load_drafts(data_dir).values()}
    results = []
    if inbox.exists():
        for f in sorted(inbox.glob("**/*.json")):
            if f.name in done:
                results.append({"file": f.name, "skipped": "already ingested"})
                continue
            results.append({"file": f.name, **ingest_file(data_dir, f)})
    return {"ok": all(r.get("ok", True) for r in results), "results": results}


# --------------------------------------------------------------------------
# verify → callable — the ONLY door from draft to live research
# --------------------------------------------------------------------------

def promote_draft(data_dir: Path, phone: str, by: str = "Deepak",
                  files_dir: Path | None = None) -> dict:
    phone = normalize_phone(phone or "")
    if not phone:
        return {"ok": False, "error": "phone required to verify a research pack"}
    drafts = load_drafts(data_dir)
    draft = drafts.get(phone)
    if draft is None:
        # a company-keyed draft for this contact's company can be
        # promoted onto the contact explicitly verifying it.
        rec_company = _index_record(data_dir, phone).get("company", "")
        if rec_company:
            draft = drafts.get(company_key(rec_company))
    if draft is None:
        return {"ok": False, "error": "no IMIG research draft exists for this contact"}
    if not (draft.get("draft_research_note") or "").strip():
        return {"ok": False, "error": "the draft carries no research note — nothing to promote"}
    record = _index_record(data_dir, phone)
    entries = _load_manual(data_dir)
    entry = next((e for e in entries
                  if isinstance(e, dict)
                  and normalize_phone(e.get("phone") or "") == phone), None)
    if entry is None:
        entry = {"phone": phone}
        entries.append(entry)
    for field, value in (
        ("name", draft.get("contact_name") or record.get("name", "")),
        ("company", draft.get("company") or record.get("company", "")),
        ("title", record.get("title", "")),
    ):
        if value and not entry.get(field):
            entry[field] = value
    entry["research_note"] = draft["draft_research_note"]
    if (draft.get("draft_hook_clause") or "").strip():
        entry["hook_clause"] = draft["draft_hook_clause"]
    if (draft.get("draft_email_hook") or "").strip():
        entry["email_hook"] = draft["draft_email_hook"]
    _save_json(Path(data_dir) / MANUAL_FILENAME, entries)
    if files_dir is not None:
        write_store(data_dir, files_dir)
    else:
        write_store(data_dir)
    effective = _index_record(data_dir, phone)
    draft["status"] = "verified"
    draft["verified_by"] = by or "Deepak"
    draft["verified_at"] = _now()
    for m in draft.get("decision_makers", []):
        m["verify_flag"] = False
    # The contacts store boundary-clips every merged field (400 chars)
    # — the promoted note lands in that stored form, so effectiveness
    # is judged against the clipped form, and the clip is reported.
    stored_note = _clip(draft["draft_research_note"])
    draft["promoted"] = {
        "research_note": (effective.get("research_note") or "") == stored_note,
        "research_note_clipped_to_store_cap": len(stored_note) < len(draft["draft_research_note"]),
        "hook_clause": (effective.get("hook_clause") or "") == _clip(draft.get("draft_hook_clause") or ""),
        "email_hook": (effective.get("email_hook") or "") == _clip(draft.get("draft_email_hook") or ""),
        "effective_research_note_len": len(effective.get("research_note") or ""),
    }
    # persist under the phone key so the contact's state reads verified
    drafts[phone] = draft
    save_drafts(data_dir, drafts)
    append_request(data_dir, {
        "company": draft.get("company", ""), "phone": phone,
        "requested_by": draft["verified_by"], "status": "verified",
    })
    return {"ok": True, "phone": phone, "promoted": draft["promoted"],
            "research": research_state(data_dir, phone=phone,
                                        company=draft.get("company", ""))}
