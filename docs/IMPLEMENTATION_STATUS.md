# Implementation status and traceability

Updated 20 Dec 2026, branch `feat/kanpan-complete-platform` (uncommitted working tree on top of 772fd0e).

**Status words** (from the brief): Not started · In progress · Implemented · Locally tested · Requires real-device verification · Requires AWS verification · Research blocked · Explicitly deferred by user.
"Locally tested" means automated tests and/or a local browser run passed **on this laptop**. It never means a phone, a person or AWS was involved. Several rows carry two statuses: locally tested *and* still requiring device or AWS evidence.

**Evidence labels used everywhere:** SYNTHETIC (seeded simulator) · LOCAL (laptop: Node, headless Chromium, in-memory store, mocked AWS SDK) · DEVICE (a real phone, none yet) · AWS (a deployed stack, none yet).

## Totals

| Check | Result (20 Dec 2026) |
|---|---|
| `node --test --test-timeout=60000` | **189 tests, 189 pass, 0 fail** (baseline 59, all kept; 157 before the refinement pass) |
| Refinement browser flows (headless Chromium, 8 widths) | 57 + 11 + 1 checks pass, contrast ≥ 4.5:1 on both themes · [results](results/browser-checks.txt) |
| `sam validate --region ap-south-1 --lint` | valid |
| `sam build` | Build Succeeded |
| Local 12-step demo (`node scripts/demo-local.mjs`) | all steps as specified · [transcript](results/local-demo.txt) |
| Browser sweep (8 widths × 5 surfaces, headless Chromium) | no horizontal overflow, no console errors · [results](results/browser-checks.txt) |
| AWS deployment | **not performed** (forbidden in this task) |
| Real-phone measurements | **none** |

## Traceability

Paths are relative to the repository root. Tests named `file › title` are `node:test` tests.

### Phase 1: reliability

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R1.1 | Deadline worker early-fire recovery, correct env/role, no circular deps | `backend/src/core.mjs` (`deadlineFired`, early re-arm with suffix), `backend/src/aws.mjs` (`createAwsScheduler`, ConflictException = existing), `backend/template.yaml` (`SchedulerRole`, worker `FunctionName` by name) | `reliability.test.mjs` (template cycle check, production adapter config), `backend.test.mjs › a worker that fires early…` | Locally tested · Requires AWS verification | One real early/late Scheduler invocation in CloudWatch | Re-arm uses a new schedule name (`…-r<clock>`) because the running schedule's name is still taken |
| R1.2 | Persisted ≠ scheduled; durable degraded state; recovery without a page open | `core.mjs` (`monitoring_degraded` event, `SWEEP` item), `SweepSchedule` (rate 1 min) | `reliability.test.mjs`, `backend.test.mjs › scheduling errors surface independently…` | Locally tested · Requires AWS verification | Sweeper run in AWS | — |
| R1.3 | Offline persistence failures never claimed as saved | `web/storage.js` (verified write, quota/blocked/corrupt), `web/live-model.js` (`memory_only`) , `web/live-ui.js` | `storage.test.js` (6), browser quota check in `results/browser-checks.txt` | Locally tested · Requires real-device verification | iOS private mode, Android low storage | — |
| R1.4 | Duplicate ack does not reset scheduling status | `live-model.js` `ackLive` | `storage.test.js › duplicate ack…` | Locally tested | — | — |
| R1.5 | Races: late receipt vs worker, simultaneous workers, end during pending, duplicates, stale jobs, partial failure | `core.mjs` conditional transactions on `deadlineVer`/`overdueVer`, `escalation.mjs` attempt dedup | `backend.test.mjs` (race orders, 40 random interleavings), `platform.test.mjs` (crash recovery, retries) | Locally tested · Requires AWS verification | DynamoDB conditional failures under real concurrency | — |
| R1.6 | Separate delivery states | `live-model.js` `deliveryState`, `escalation.mjs` outcomes, `live-model.js` event descriptions | `storage.test.js`, `frontend.test.mjs › every event type…` | Locally tested | — | "Delivered" and "viewed" are not claimed: Web Push/email give no delivery receipt; "viewed" is recorded only when a contact opens Kanpan from an alert |
| R1.8 | Durable notification recovery (overdue committed, later write fails) | `core.mjs` outbox items written in the overdue/receipt/end transaction (`hooks.outboxItems`), `runNotify`/`sweepNotify` with lease, retry count, `outbox_exhausted` + `gave_up` | `outbox.test.mjs` (failure injection at every write, kill between commit and notify, restart, concurrent workers, scheduler re-delivery) | Locally tested · Requires AWS verification | A11, A12 | Outbox in the table, not Streams/SQS (D-21) |
| R1.9 | Stale-alert race (late check-in between overdue and ESC write) | `escalation.mjs` `onNotify` reconciler, `closureOf`/`close`, `stillWanted` re-read before each provider call, one follow-up after an accepted alert | `outbox.test.mjs` (both interleavings, ack vs secondary, end and revoke mid-send) | Locally tested · Requires AWS verification | A13 | Accepted alerts cannot be recalled (D-23) |
| R1.10 | DynamoDB sweeper key condition | `ddb-store.mjs` `query`: `begins_with` / `sk <= :hi` / `BETWEEN` | `outbox.test.mjs` production-adapter contract (mocked client, pagination, limit, order) | Locally tested · Requires AWS verification | A11 | — |
| R1.11 | Notification integrity (pending ≠ active, isolation, revocation, secondary eligibility, accepted ≠ delivered ≠ acknowledged, retry exhaustion visible) | `escalation.mjs` `roleState`, SNS `GetSubscriptionAttributes` check, `timelineExtra.readiness/latest`, `shift-ui.js` `renderReach`/`renderContacts` | `outbox.test.mjs`, `refinement.test.mjs`, `platform.test.mjs`, browser flows | Locally tested · Requires AWS verification | A6, A7, A14 | Email off by default (shared-topic propagation) |
| R1.7 | Privacy statements match behaviour | `web/index.html` limits section, setup "Kept by Kanpan" box, `docs/PRIVACY.md` | `frontend.test.mjs › public privacy copy…` | Locally tested | — | — |

### Phase 2: sensor engine and Pocket Guard

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R2.1 | DeviceMotion, permission, compatibility, secure context, timestamps, rate, jitter, median/P95, gaps, invalid values, ring buffer, lifecycle, visibility, Wake Lock, explicit unavailable states | `web/sensor.js` | `sensor.test.js` (6) | Locally tested · Requires real-device verification | iOS permission prompt, Android rates, Wake Lock behaviour | — |
| R2.2 | Phone / replay / synthetic behind one interface; never substitute synthetic | `sensor.js` (`feed` forbidden for phone), `web/evidence-ui.js` (panels cleared on source change) | `sensor.test.js`, browser lab check | Locally tested | — | — |
| R2.3 | Pocket Guard: black screen, touch protection, deliberate exit, Wake Lock status, battery, interruption warning | `index.html` `[data-pocket]`, `web/shift-ui.js` (hold-2-s exit, keyboard confirm), `styles/platform.css` | browser run (stray touch ignored, hold exits) | Locally tested · Requires real-device verification | Pocket use on a phone | Background sensing is not promised; the overlay says sensing stops if the screen locks |

### Phase 3: DSP

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R3.1–3.25 | Baseline/gravity, timestamp validation, resampling, anti-alias, 50 Hz, 4 s, 50 %, Hann, FFT, PSD, per-axis sum, RMS, peak, prominence, sharpness, entropy, ratios, persistence, noise floor, quality gates, artifacts, spectrogram, timing | `web/dsp.js` (`analyzeWindow`, `featureFrame`, `spectrogramRow`), `web/lib/evidence.js` | `dsp.test.js` (14), `motion.test.js` (5, original) | Locally tested (SYNTHETIC) · Requires real-device verification | Real phone rates/jitter | Total band ends at 22 Hz, not 30 Hz: 30 Hz is above the 25 Hz Nyquist limit of a 50 Hz grid. SNR is "tremor-band power over a calibrated stationary floor", not a generic SNR |
| R3.26 | Diagnostic screen | `index.html` `.diag`, `web/evidence-ui.js` | browser lab check (screenshots) | Locally tested | Phone source on a device | — |
| R3.27 | Web Worker if justified | not used | timing in `dsp.test.js` | Implemented (decision) | Phone timing | ≈0.8–3.7 ms per 4 s window every 2 s on the laptop; see DECISIONS D-07 |

### Phase 4: activity and experimental tremor evidence

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R4.1 | Classes, features, R_shiver, R_gait (div-by-zero safe) | `web/lib/evidence.js` `classify`, `dsp.js` ratios | `evidence.test.js` (8) | Locally tested (SYNTHETIC) | — | — |
| R4.2 | 20-of-30 s, rolling windows, context thresholds, calibration, hysteresis, abstention, no probabilities | `evidence.js` `createTracker` | `evidence.test.js`, `validation-tools.test.mjs` | Locally tested (SYNTHETIC) · Research blocked for physiology | Ethically collected human data | Never labelled "shivering"; label is "Possible repetitive tremor (experimental)" |
| R4.3 | Pattern may prompt, never send/certify | `shift-ui.js` (banner with explicit button) | `frontend.test.mjs › motion and knock features can never create a check-in` | Locally tested | — | — |

### Phase 5–6: weather and exposure

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R5.1 | Zones, manual selection, no GPS, fixture + Open-Meteo, cache, freshness, stale/missing, shared per zone, EventBridge polling | `web/lib/weather.js`, `backend/src/environment.mjs`, `WeatherSchedule` | `environment.test.js`, `platform.test.mjs › environment API` | Locally tested · Requires AWS verification | Live Open-Meteo call from Lambda | Optional explicit location permission not built: zone choice by hand only (`nearestZone` helper exists, unused in UI) |
| R5.2 | Wind chill, sourced, applicability, shown separately | `web/lib/environment.js` `windChill` | ECCC table vectors in `environment.test.js` | Locally tested | — | — |
| R5.3 | Vehicle speed ≠ wind | `estimate` `airSpeedUsed.kind`; UI says riding airflow is not modelled | `environment.test.js` | Implemented | — | Relative air speed is accepted only as an explicit input |
| R6.1 | Clothing presets, editable clo, activity, IREQ, DLE, progression, sources, vectors, boundaries | `environment.js` `ireq`, `exposureProgress`, `estimate` | `environment.test.js` (heat-balance residual, monotonicity, clamps) | Locally tested · Research blocked | Comparison against the official ISO 11079:2007 text and its reference program | Experimental implementation after ISO/TR 11079:1993 structure; **no compliance claim**; see ENVIRONMENT_MODEL.md |

### Phase 7: state machine

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R7.1 | Separate dimensions, display states, reason codes, timestamps, explanations, replay | `web/lib/assessment.js` | `assessment.test.js` (7) | Locally tested | — | Added `NO_CHANNEL` (overdue, nobody subscribed) so the UI never says "your contact is being alerted" when nobody can be |
| R7.2 | Original thresholds documented, physiological ones experimental | `assessment.js` `THRESHOLDS`, `docs/STATE_MACHINE.md` | — | Implemented | — | — |

### Phase 8: glove interaction and accessibility

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R8.1 | Investigate 127/200; improve on dev data; fresh held-out | `web/knock.js` v2, `tools/knock-eval.mjs` | `knock.test.js`, `results/knock-eval-v2.txt` | Locally tested (SYNTHETIC) | Real knocks, gloves, phones | old-test split re-labelled as development after inspection |
| R8.2 | Large targets, vibration, visible confirmation, spoken prompt, hi/en, TTS, large text, reduced motion, contrast, screen reader | `index.html` `[data-gconfirm]`, `shift-ui.js`, `web/i18n.js`, `web/prefs.js`, `styles/platform.css` | `glove-preview.test.mjs`, `frontend.test.mjs` (i18n, Hindi view), browser run | Locally tested · Requires real-device verification | Screen-reader pass with VoiceOver/TalkBack | Spoken *acknowledgement* (speech recognition) not built: see DECISIONS D-10 |
| R8.3 | Volume-button acknowledgement | not built | — | Research blocked | — | Mobile browsers do not deliver hardware volume keys to web pages; see KNOWN_LIMITATIONS |

### Phase 9: notifications and escalation

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R9.1 | Opt-in, consent, SNS email, Web Push VAPID, preferences, retry, dedup, ack, secondary, history, cancel, revoke, status, provider failure | `backend/src/escalation.mjs`, `webpush.mjs`, `aws.mjs` `createSnsEmailChannel`, `web/shift-ui.js`, `web/sw.js` | `platform.test.mjs` (escalation flow, retries, gone, crash recovery, consent, RFC 8291 vector, SNS adapter) | Locally tested · Requires AWS verification · Requires real-device verification | Real push to a phone; SNS confirmation email | Step Functions not used (DECISIONS D-04) |
| R9.2 | Missing heartbeat monitoring, never interpreted, never a check-in | `backend/src/telemetry.mjs` | `platform.test.mjs › heartbeat` | Locally tested | — | — |
| R9.3 | No real notification during this task | local sink only | `demo-local.mjs` | Locally tested | — | — |

### Phase 10: AWS backend and API

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R10.1 | IaC, least privilege, no account ids/credentials, Scheduler role, invoke permissions, no cycles, bounded retries, idempotency, DLQ, log retention, alarms, throttling, validation, CORS, parameters | `backend/template.yaml`, `http.mjs` | `reliability.test.mjs` (template), `backend.test.mjs` (HTTP layer) | Locally tested · Requires AWS verification | Deployed IAM evaluation | — |
| R10.2 | Endpoints listed in the brief, OpenAPI | `http.mjs`, `docs/openapi.yaml`, `docs/API.md` | `platform.test.mjs › OpenAPI routing contract` | Locally tested | — | Session-scoped paths (`/sessions/{id}/…`); top-level aliases where listed |
| R10.3 | Feature-frame contract, batching, no raw data, cost measured | `dsp.js` `featureFrame`, `telemetry.mjs`, `docs/COST.md` | `dsp.test.js › frame contract`, `platform.test.mjs › frames` | Locally tested | Phone battery | — |

### Phase 11–12: advisory and waypoints

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R11.1 | Provider interface, deterministic en/hi, Bedrock adapter, validation, timeout, mocked tests | `web/lib/advisory.js`, `backend/src/advisory.mjs` | `platform.test.mjs › advisory with a mocked Bedrock` | Locally tested · Requires AWS verification | Model access in ap-south-1 | Off by default (`BedrockModelId` empty). Strands Agents not used (D-11) |
| R12.1 | Verified waypoints, sources, dates, stale handling, no invented data | `web/lib/waypoints.js` (20 DUSIB shelters) | `environment.test.js` / `platform.test.mjs › environment API` | Implemented | Coordinates and opening hours are not published by the source | No distances (no coordinates in source); map link is a text search |

### Phase 13–16: frontend, PWA, analytics, validation toolkit

| ID | Requirement | Implementation | Tests | Status | Remaining evidence | Deviation |
|---|---|---|---|---|---|---|
| R13.A | Public site sections | `web/index.html` (hero, receipt, signal, cold, alerts, aws, limits, footer) | `frontend.test.mjs` (copy), sweep | Locally tested | — | Interactive environment/notification demos are text + the existing rider/contact demo, not new animations |
| R13.B | Rider app | `index.html` `#/live`, `live-ui.js`, `shift-ui.js` | browser run, `glove-preview.test.mjs` | Locally tested · Requires real-device verification | — | Break mode not built (see KNOWN_LIMITATIONS); "resume shift" = reopening Kanpan restores the stored shift |
| R13.C | Contact app | `#/watch`, `live-ui.js`, `shift-ui.js` | browser run | Locally tested | Push on a phone | — |
| R13.D | Supervisor dashboard | `#/supervisor`, `web/supervisor-ui.js`, `backend/src/teams.mjs` | `platform.test.mjs › teams/analytics`, browser run | Locally tested | — | Live spectrogram for supervisors not built (raw motion is never uploaded) |
| R13.E | Evidence lab | `#/lab`, `web/lab.js`, `web/evidence-ui.js` | browser run | Locally tested | Phone source on a device | — |
| R14 | PWA: manifest, icons, SW, versioned cache, safe update, outbox persistence, restart recovery, background sync, indicators | `web/manifest.webmanifest`, `web/icons/`, `scripts/make-icons.mjs`, `web/sw.js`, `web/pwa.js` | `frontend.test.mjs` (SW scope, push, manifest), browser offline run | Locally tested · Requires real-device verification | Install on Android/iOS | Outbox stays in verified localStorage, not IndexedDB (D-12) |
| R15 | Analytics, CSV, k-anonymity-style suppression, retention, consent | `teams.mjs`, `supervisor-ui.js` | `platform.test.mjs › aggregate` | Locally tested | — | — |
| R16 | Recorder, consent, pseudonyms, labels, metadata, export, manifest, replay, evaluation, held-out, confusion, false/h, abstention, latency | `evidence-ui.js` recorder, `tools/evidence-eval.mjs`, `docs/EXPERIMENT_PROTOCOL.md` | `validation-tools.test.mjs`, `results/evidence-eval-synthetic.txt` | Locally tested (SYNTHETIC) | All human/device measurements | — |

### Phase 17–21

| ID | Requirement | Where | Status |
|---|---|---|---|
| R17 | Security review | `docs/SECURITY.md` | Implemented (findings fixed or documented) |
| R18 | Comprehensive testing | `tests/`, `docs/VALIDATION.md`, `docs/ACCEPTANCE_TESTS.md` | Locally tested |
| R19 | Demo design | `docs/DEMO_SCRIPT.md`, `docs/SHOT_LIST.md`, `docs/AWS_EVIDENCE.md`, `scripts/demo-local.mjs` | Implemented · Requires AWS verification |
| R20 | Playbook review | `private/PLAYBOOK_REVIEW.md` (gitignored: strategy) | Implemented |
| R21 | Documentation | this folder, `README.md`, `TOOLS.md`, `docs/FINAL_AUDIT.md` | Implemented |
