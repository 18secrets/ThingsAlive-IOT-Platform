# Vani on Railway — deploy runbook & control-plane design

**Nov 3, 2026 (evening): MACHINE LANE deployed on both services** —
the Vani service gained the customer registry, the platform trigger
contract (POST /platform/alert-call under its own VANI_PLATFORM_TOKEN,
set on both Railway services; operator copy at data/platform_token.txt,
chmod 600), the route-rules engine (data/machine_rules.json, seeded
with the spec defaults), the alert-call flow with its own ledger
(data/alert_calls.jsonl) + deferred/retry scheduler, push account
snapshots, and GET /admin/status. The panel gained the Admin tab
(status cards, rules editor, registry manager, test trigger) proxying
that surface server-side. Verified live after deploy: /admin/status
200 (Twilio in sync, balance read, platform gate set, rules v1),
trigger auth matrix correct (401/401/422), panel admin routes 200
through real login. NO live alert call placed yet — pending Deepak's
trial (see the machine-lane spec's status line).

Status: **DEPLOYED Nov 3, 2026 (Phase A complete)** — live at
https://vani-service-production.up.railway.app, seeded state verified,
in-container settings harness ACCEPTED (en-US + en-IN), connect stress
30/30 on first attempts. **Phase B executed Nov 3 ~13:07 CT:** Twilio
voice + SMS webhooks repointed to the Railway URL (read-back verified);
the VM session crons (vani-session-on/off) are DISABLED so a VM service
restart cannot steal the webhooks back. The VM instance remains as
fallback. Pending: Deepak's Phase B trial calls, then Phase C (panel
repoint, booking backend, session-window decision).
**Nov 3 (later): deterministic voicemail drop deployed** — the hosted
trial be03f774a0f0 proved the Deepgram say_exactly drop still depended
on the muted model (it generated a wrapped blob of the greeting
instead of the message; mailbox empty). On Deepak's approval the drop
moved to a Twilio redirect: on an AMD machine verdict the hosted
service redirects the live call to /voice-vm and Twilio's own <Say>
(Polly.Joanna-Neural) speaks the armed text; "Voicemail dropped" is
claimed only on the redirect + post-redirect duration evidence. Live
conversations are unchanged (Deepgram). Same code deployed to the VM
copy (not restarted — fallback only). Awaiting Deepak's voicemail
trial on the hosted path.
**Nov 3 (later still): call control token-gated** — on Deepak's
approval ("Gate the hosted /calls endpoint with a token before any
prospect use"), POST /calls and POST /calls/{id}/end|stop|takeover on
the hosted service now require `Authorization: Bearer <token>`
(env var `VANI_API_TOKEN`, set on the Railway production service;
constant-time compare; missing/wrong → 401). The gate applies ONLY
where the env var is set: unset = documented local-trust mode, so the
VM instance and the Command Center's localhost contracts keep working
untouched (the VM's .env deliberately does NOT carry the var). The
operator copy of the token lives at `data/hosted_api_token.txt` in the
service dir (chmod 600; data/ is gitignored + railwayignored, never
deployed). Twilio webhooks and the read-only GETs (/health, /usage,
/credits) stay ungated by design. Verified live after deploy:
health 200; /calls no-token 401; wrong-token 401; correct-token +
invalid packet 422 (gate passed, validation answered, no call
placed); /calls/{id}/stop no-token 401. Suites: test_fixes 325,
test_outbound 219, smoke 16 — all green (new section R covers the
gate).
**Nov 3 (evening): Command Center Start/Restart/Refresh restored** —
at Deepak's word ("van start restart and refresh buttons are
missing"), the Railway panel's Vani card again carries the trio,
wired to real hosted controls. New on this service: `POST
/admin/restart` behind the same token gate — answers 202, then exits
the process with code 1 on a 1s timer; the ON_FAILURE restart policy
revives it (a clean exit would stay down). `/health` now exposes
`process_started_at` (captured at import) so a restart is PROVEN by
the boot marker changing. Panel semantics: Refresh = uncached status
read; Restart = the admin call + UI polling until the marker changes
(90s bound, honest failure surfaces); Start = "already running"
no-op when she answers, the same restart attempt when she doesn't,
and a plain "Railway shows it down" report when the call itself
can't reach her. Proven live Nov 3 (CT): direct restart boot
02:28:58Z → 02:29:16Z; panel-driven restart returned
{state: restarting, previous_boot: 02:29:16Z} and a new boot
(02:31:18Z) was answering within ~4s — externally observed downtime
was under the 2s poll resolution both times. Suites: test_fixes 330
(new section S), test_outbound 219, smoke 16 — all green. Residual
found the same evening (pre-existing, NOT caused by the restart):
the hosted caller-recognition index sits at 15, not the seeded 28 —
at boot the store rebuilds from in-container sources only
(call_sheet_rows 0: the call-sheet CSVs don't exist on Railway), so
sheet-only contacts drop out of the HOSTED index (the VM store still
holds all 28; nothing is destroyed). Worth a follow-up decision now
that panel restarts make hosted boots routine.

Why: Deepgram connects from the VM traverse the sandbox HTTP CONNECT
proxy, which intermittently returns a malformed handshake
("invalid Connection header: close"). On call f1c2d2b8b597
(Jeremy Winterrowd, Nov 3 2026 11:47 CT) both the first attempt and
the fresh-transport retry failed in the same burst; only the fallback
line played. Stress tests minutes later pass 10/10 — the fault is
bursty and lives in the proxy path. A hosted deployment with direct
egress removes the fault class entirely, and a stable URL removes the
~60-minute Pinggy tunnel expiry problem.

---

## 1. The gate — the one thing Deepak must do

The Railway CLI (v5.71.0) is installed at `~/.railway/bin/railway` but
is **not logged in** (`railway whoami` → "Unauthorized").

**Deepak: run `railway login` once** (from any terminal on this VM, or
approve the browser flow it opens). That single browser login is the
only manual step. Everything in §6 then runs automatically.

Deepak already operates another Railway app (IMIG), so the account and
plan exist; no signup is expected. No Railway plan/cost facts were
observed during packaging (nothing was reachable pre-login) — the
project's plan and any volume cost will be read off the account at
deploy time, not guessed here.

---

## 2. Packaging (done, in place, local run unbroken)

| File | Change |
|---|---|
| `run.py` | Port is now `$PORT` when set, else 8080 — Railway injects `$PORT`; every VM script (start_vani.sh, vani_ctl.sh, vani_status.py, the panel's arm-call curl) assumes 8080 and is unaffected. |
| `requirements.txt` | Already fully pinned (fastapi 0.162.0, uvicorn 0.54.0, deepgram-sdk 7.16.0, websockets 17.3, …). Unchanged. |
| `.python-version` | New: `3.12` — matches the proven build environment (Python 3.12.3). |
| `railway.json` | New: Nixpacks builder, start `python run.py`, healthcheck on `/health` (120s), restart ON_FAILURE ×10. |
| `Procfile` | New: `web: python run.py` (belt-and-braces if config is ignored). |
| `.railwayignore` | New: excludes `.env`, `data/`, caches — secrets and live state never ride the code upload. |
| `scripts/seed_data.py` | New: state export/import for the volume (§4). |

**Proxy auto-disable — verified, not assumed.** The Deepgram engine
installs `vani/proxy_transport.py`'s factory, which asks
`vani.config.proxy_url_for()` per URL. Tested Nov 3: with the sandbox
proxy env stripped, it returns `None` (the websockets client then
connects directly); with the sandbox env present, a proxy is returned.
Railway sets no proxy env vars, so the hosted instance connects
directly and the whole proxy code path is inert. httpx-based calls
(Twilio) honor proxy env the same way — direct on Railway. No code
change was needed.

**Standalone boot — verified Nov 3.** A code-only copy (exactly what
Railway receives after `.railwayignore`; no `.env`, no `data/`) was
seeded via `seed_data.py --import` and booted with `PORT=18099` and
proxy env stripped: `/health` answered HTTP 200, config correctly
reported "nothing configured" (no env vars in the sim), and the seeded
state was live (Deepgram credit $198.78 and the real call history read
back from the imported files). The VM production service was not
touched and still answers `/health` 200 on :8080.

**Local-only assumptions found in the code (complete list):**
1. **Booking backend.** `.env` sets `VANI_BOOKING_BACKEND=microsoft`,
   which shells out to `/opt/hatch/bin/outlook-calendar` — a VM-only
   connector CLI that does not exist on Railway. `vani/booking.py`'s
   `make_booking_service` probes the connector and, when it isn't
   connected, **falls back to the logging backend loudly** (bookings
   recorded in `bookings.jsonl`, `invite_status: "pending"`, no real
   invite). So the hosted instance degrades gracefully — but a meeting
   "booked" on Railway produces **no calendar invite** until §5's
   booking item is solved. Acceptable for a Deepak trial (the record
   still lands); not acceptable silently for prospect calls.
2. **No `load_dotenv` anywhere** — env comes from the process
   environment (the VM's `start_vani.sh` sources `.env`). Railway's
   platform env vars are the exact equivalent. Nothing to change.
3. Everything else (Twilio, engines, AMD, day-guard, dossier stores)
   is env- and data-dir-driven only. A grep confirms no hardcoded
   `data/` paths in `vani/*.py` — all state goes through
   `Settings.data_dir` (`$VANI_DATA_DIR`).

---

## 3. Environment inventory (NAMES ONLY — values never printed)

Set on Railway exactly as in the VM `.env` (copy values from `.env`
file-to-tool at deploy time; never echo them):

**Required secrets**
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `GEMINI_API_KEY`
- `DEEPGRAM_API_KEY`
- `OPENAI_API_KEY`

**Required config**
- `TWILIO_NUMBER` — the +1 817 number ("Things Alive AI")
- `PUBLIC_BASE_URL` — two-pass: deploy first, generate the Railway
  domain, then set this to `https://<service>.up.railway.app` and
  redeploy (§6). The service builds every Twilio callback URL from it.
- `VANI_DATA_DIR=/data` — the volume mount path (§4)
- `VANI_BOOKING_BACKEND` — set `microsoft` to mirror the VM (it will
  probe, fail, and fall back to logging per §2.1); or set `logging`
  explicitly to make the hosted behavior intentional rather than a
  fallback. Recommendation: `logging` on Railway until §5 lands.
- `VANI_SMS_CAPTURE_ENABLED` — mirror the VM value (currently off;
  A2P 10DLC still pending)

**IoT Platform integration** (Dec 9, 2026 handover, Issues 3 and 4)
- `VANI_CALLBACK_SECRET` — secret. Sent as `X-Vani-Secret` on every
  outcome callback and every `/ask` question; the platform refuses both
  without it (the 8 Dec 401s). The value is the one the platform team
  handed over on 19 Nov; it moves through environment configuration
  only.
- `PLATFORM_API_BASE_URL` — the platform API host, no path, no
  trailing slash (Development: `https://api-development-154e.up.railway.app`).
  With this or the secret unset, the `ask_platform` tool is simply not
  offered on calls. `/health` reports `callback_secret_set` and
  `platform_ask_configured` as booleans, never the values.

**Optional overrides** (present but commented out in `.env`; defaults
in `vani/config.py` are the live behavior — set only to change them):
`GEMINI_MODEL`, `GEMINI_VOICE`, `DEEPGRAM_THINK_MODEL`,
`DEEPGRAM_SPEAK_MODEL`, `DEEPGRAM_LISTEN_MODEL`, `OPENAI_MODEL`,
`OPENAI_VOICE`, `DEEPAK_FORWARD_NUMBER`, `VANI_TEST_CONTACT_PHONE`,
`VANI_CALENDAR_ID`.

**Do NOT set on Railway**
- `VANI_DRY_RUN` — must stay unset (it is read once at import in
  `vani/app.py`; `1` would register call packets without dialing).
- `VANI_GWS_CLI`, `VANI_OUTLOOK_CLI` — VM paths (`/opt/hatch/bin/…`);
  meaningless on Railway, leave at defaults.
- `PORT` — Railway injects it; never pin it.

**Railway-provided**: `PORT`, `RAILWAY_PUBLIC_DOMAIN` (and friends) —
read by the platform/runbook, not by the app (the app takes
`PUBLIC_BASE_URL`, set manually per above so the value is stable and
explicit).

---

## 4. Data plan — Railway Volume + one-time seed

- The service reads/writes **only** under `Settings.data_dir`
  (contacts, dossiers, call history, transcripts, drafts, bookings,
  usage, credits). Current size: **2.5 MB total** — a minimal volume
  is ample (transcripts are the only growing part, ~260 KB today).
- **Attach a Railway Volume mounted at `/data`** and set
  `VANI_DATA_DIR=/data`. The container filesystem outside the volume
  is ephemeral; nothing else in the app writes outside the data dir.
- **Seeding** (tool built + round-trip-verified Nov 3):
  `scripts/seed_data.py --export` on the VM at deploy time (fresh
  snapshot) → bundle ships with the code (it is a state snapshot, not
  under `data/`, so `.railwayignore` doesn't strip it — delete the
  bundle from the repo after seeding) → inside the container:
  `railway ssh -- python scripts/seed_data.py --import seed-data`
  with `VANI_DATA_DIR=/data`.
  The bundle carries the 14 state items (contacts, manual contacts,
  lane overrides, dossiers, credits, usage log, call/armed/bookings/
  escalations history, research drafts+requests, email drafts,
  transcripts/, research_inbox/) and **excludes per-instance files**
  (pid/log files, `public_url.txt`, `session_status.json`,
  `inbound_sync.json`, tunnel files) — the hosted instance regenerates
  those against its own URL. Import **refuses** to overwrite a data
  dir that already holds `contacts.json` (exit 2) unless `--force`.
  Verified Nov 3: export→import round-trip reproduces `contacts.json`
  byte-identical and the full 56-line call history.
  Fallback if `railway ssh` is unavailable in the deployed plan:
  `tar` pipe over `railway ssh`, or temporarily enable a one-shot
  authenticated seed endpoint — decide at deploy time; ssh is the
  primary path.
- **Split-brain warning**: after the seed, VM `data/` and the volume
  are independent copies. Whichever instance Twilio's webhooks point
  at is the only one that receives/produces call state (§5). Never run
  both as "live" at once; the VM copy freezes as the fallback the
  moment webhooks move.

---

## 5. Control-plane design (design only — nothing changed)

**How the panel reaches Vani today** (found in
`ts-spaces/sdr-command-center/server/src/privileged.ts`, Nov 3):
there is **no panel base-URL config**. The contracts hardcode the VM:
- Data plane (dossiers, schedule, research, email drafts, lane
  overrides, bookings): the handlers **run the VM-local scripts**
  (`scripts/contact_dossier.py`, `scripts/research.py`,
  `scripts/email_drafts.py`, `scripts/lane_override.py`) and read
  VM-local `data/*.json` files under the absolute `VANI_DIR` path.
- Call plane: `vaniArmCall` / `vaniCallControl` curl
  `http://127.0.0.1:8080/calls` (and the stop/takeover endpoints).
- Session state: `vani_status.py` builds `session_status.json` from
  the local process, local `/health`, `data/public_url.txt`, and the
  inbound-sync record; panel Start/Stop/Restart buttons shell out to
  `scripts/vani_ctl.sh`.

**Consequence**: hosting the service does NOT repoint the panel by
flipping a value — there is no value to flip. Three phases:

- **Phase A — prove the pipe (this deploy).** Railway instance live on
  its own URL, seeded, webhooks still on the VM. Verification is
  hosted-side (§7): settings harness + connect stress executed
  *inside* the container (`railway ssh`), where egress is direct.
  Panel and crons untouched; VM stays the operating instance.
- **Phase B — trial.** Point Twilio voice/SMS webhooks at the Railway
  URL (the existing `scripts/sync_inbound_webhook.py`, run with
  `PUBLIC_BASE_URL=https://<railway-url>` — it only needs Twilio
  creds and the desired URL, works from the VM unchanged, and reads
  back to verify). Deepak's trial call(s) run on Railway. Known
  limits during the trial, all by design: the panel's Live view and
  session panel still describe the VM instance (the trial is
  coordinated in chat, per standing practice); trial call records
  land on the volume, not in the panel; bookings fall back to
  logging (no invite, §2.1). Reverting is the same sync run with the
  VM's tunnel URL — under a minute.
- **Phase C — full cutover (separate task, Deepak's go).** Repoint
  the panel properly: make the service base URL a panel-side config
  (the arm/call-control contracts are already HTTP-shaped — they just
  hardcode 127.0.0.1:8080), and give the data plane a hosted path —
  recommended: small authenticated read endpoints on the service
  serving the dossier feed + session status, generated on the volume
  by the same scripts, with the panel falling back to VM files when
  unset. The booking backend needs its own decision in this phase
  (hosted→VM booking bridge vs. direct calendar API) — flagged, not
  solved here.

**Session on/off crons** — `vani-session-on` (Mon–Fri 08:00 CT) and
`vani-session-off` (Mon–Fri 20:00 CT), goal-owned Muse crons that
drive `vani_ctl.sh` on the VM. On always-on Railway there is nothing
to start or stop; the *window* was the point (Vani answers only in
business hours). Options for Phase C: (a) retire both crons and let
the hosted number ring 24/7 — changes the answering posture, Deepak's
call; (b) keep the window in-service (time gate in `/voice-inbound`);
(c) keep the crons but retarget them to flip the Twilio webhooks
between the Railway URL (on) and a closed-hours endpoint (off).
Recommendation: (b) eventually, (c) as the no-code interim. Until
Phase C the crons stay exactly as they are — they operate the VM
fallback.

**vani_ctl mapping**: VM `vani_ctl.sh` remains the fallback control
plane (start/stop/restart/status of the VM instance + tunnel +
webhook sync). The hosted equivalents are the Railway CLI itself
(`railway status`, `railway logs`, `railway restart`, `railway ssh`)
plus `sync_inbound_webhook.py` for the number. No new tooling needed.

**Retires at full cutover**: Pinggy tunnel (`start_tunnel.sh`,
`data/public_url.txt` rotation, tunnel health checks in
`vani_status.py`), the proxy transport's raison d'être (code stays —
it is inert without proxy env), `vani_ctl` start/stop for the primary
instance.
**Stays as fallback**: the complete VM instance (startable in ~1 min
via `vani_ctl.sh restart`, webhooks re-syncable to a fresh tunnel
URL), all panel contracts until Phase C replaces them, both session
crons until the Phase C window decision.

---

## 6. Post-login runbook (runs automatically once §1 is done)

```bash
export PATH="$HOME/.railway/bin:$PATH"
cd ~/workspace/goals/usa-sdr-customer-push-hardware-iot-platform/files/things-ai/vani-service

railway whoami                      # gate check — must print the account
python3 scripts/seed_data.py --export   # fresh state snapshot -> seed-data/
railway init                        # new project (or link Deepak's existing one)
railway add --service vani-service  # service from this directory
railway volume add --mount-path /data   # state volume (name it vani-data)

# Env vars: values copied from .env file-to-tool, never printed.
# (railway variables --set KEY=... per §3; PUBLIC_BASE_URL comes after
# the domain exists — see below.)

railway up                          # first deploy
railway domain                      # generate <service>.up.railway.app
# set PUBLIC_BASE_URL=https://<that domain> (§3), then:
railway up                          # redeploy with the final URL baked in

railway ssh -- sh -c 'cd /app && VANI_DATA_DIR=/data python3 scripts/seed_data.py --import seed-data'
```

(Exact subcommand spellings to be confirmed against `railway --help`
at run time; CLI is v5.71.0.)

## 7. Verification (Phase A/B, no calls placed)

1. Hosted `/health` answers 200 from the public internet.
2. Inside the container (`railway ssh`): `scripts/test_deepgram_settings.py`
   ACCEPTED for en-US and en-IN.
3. Inside the container: `scripts/test_deepgram_connect_stress.py`
   ×30 connects — target **30/30** (vs. the VM's bursty ~11/12). This
   is the proof the proxy fault class is gone; a VM-side run proves
   nothing (it would traverse the proxy again).
4. Phase B only: `sync_inbound_webhook.py` pointed at the Railway URL;
   read-back shows voice + SMS URLs on the Railway domain.
5. Panel status check: the panel still reads the VM instance in
   Phase A/B (by design, §5) — "panel against hosted URL" applies in
   Phase C. What IS checked now: VM panel session_live stays true and
   undisturbed throughout.
6. **No calls are placed by the deploy process.** The first hosted
   call is Deepak's trial, coordinated with him in chat.

---

*Packaging + verification performed Nov 3, 2026. VM service left
running and untouched (read-only `/health` checks only).*
