# Kanpan master plan

Living document. Status of every requirement lives in [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md); this file records scope, order and the rules we work under.

## Product in one sentence

**A winter shift companion whose check-in deadline lives off the phone:** the rider sees the weather and an experimental exposure estimate, the phone listens for motion evidence only as a *prompt*, and if no check-in reaches the server in time, AWS records it and tells the trusted contact, even when the phone is dead.

The original pitch, "The standard says you have 45 minutes. His body said 18.", is an **illustrative concept**, never a measured result. Kanpan never says it has detected shivering, cold strain or safety.

## Ground rules (from the brief)

* Nothing is deployed, no AWS resource is touched, no real notification is sent, no credentials are read.
* No commit, push or merge without an explicit instruction.
* No wearable band, no firmware, no paid APIs, no training infrastructure.
* Synthetic, local, physical-device and deployed-AWS evidence are labelled separately everywhere.
* Missing data is never evidence that someone is fine.
* Physiological thresholds stay experimental until humans collect real data under an ethical protocol.

## Baseline (20 Dec 2026, commit 772fd0e, branch feat/kanpan-complete-platform)

| Check | Result |
|---|---|
| `node --test` | 59/59 pass |
| `sam validate --lint` (credentials disabled) | valid |
| `sam build` | Build Succeeded |
| Working tree | clean |

## Phases and order

| # | Phase | Depends on | Notes |
|---|---|---|---|
| 1 | Reliability defects | — | Scheduler wiring, degraded monitoring, sweeper, storage honesty, duplicate acks, status vocabulary |
| 2 | Sensor engine | — | `web/sensor.js`: phone / replay / synthetic sources behind one interface |
| 3 | DSP | 2 | `web/dsp.js`: FFT, resampling with anti-alias, Welch/STFT, features |
| 4 | Activity + experimental tremor evidence | 3 | `web/lib/evidence.js`: explainable rules, abstention, hysteresis |
| 5 | Weather | — | `web/lib/weather.js` + backend poller; fixture and Open-Meteo providers |
| 6 | Exposure model | 5 | `web/lib/environment.js`: wind chill (valid domain only) + experimental IREQ/DLE |
| 7 | State machine | 4, 6, 9 | `web/lib/assessment.js`: independent dimensions, reason codes, replay |
| 8 | Glove interaction + accessibility | 2 | knock detector investigation, i18n (en/hi), TTS, large text, contrast |
| 9 | Notifications + escalation | 1 | Web Push (VAPID, RFC 8291), SNS email, local sink, ack, secondary contact |
| 10 | AWS backend + API | 1, 9 | `/v1` routes, OpenAPI, frames, heartbeat, teams, IaC |
| 11 | Advisory (AI optional) | 5, 6 | deterministic en/hi; Bedrock adapter mocked only |
| 12 | Warm waypoints | — | DUSIB-sourced, verified subset, no invented hours or coordinates |
| 13 | Frontend | all | rider, contact, supervisor, evidence lab, public site |
| 14 | PWA | 13 | manifest, icons, service worker; outbox stays in verified localStorage (D-12) |
| 15 | Analytics | 10 | team weekly summaries, CSV, consent and retention |
| 16 | Validation toolkit | 2, 3, 4 | recorder, manifest, evaluation scripts, protocol |
| 17 | Security review | all | documented findings + regression tests |
| 18 | Testing | all | node tests, Playwright screenshots, SAM validate/build |
| 19 | Demo design | all | DEMO_SCRIPT, SHOT_LIST, AWS_EVIDENCE |
| 20 | Playbook review | all | honest product review |
| 21 | Docs + final audit | all | FINAL_AUDIT.md |

## Architecture decisions taken up front

See [DECISIONS.md](DECISIONS.md) for the reasoning. In short:

* Keep the zero-dependency static frontend (UMD modules, hash router) and the AWS-free backend core.
* Shared pure logic (exposure, weather maths, evidence rules, state machine, advisory templates) is written once in `web/lib/` and copied byte-for-byte into `backend/src/shared/` by `scripts/sync-shared.mjs`; a test fails if they drift.
* One durable timer mechanism (EventBridge Scheduler one-time schedules) for deadlines, escalation steps and heartbeat checks, plus a sweeper for timers that could not be created. Step Functions was evaluated and not adopted (DECISIONS D-04).
* Notifications: Web Push implemented directly on `node:crypto` (RFC 8291/8292, tested against the RFC test vector); SNS email for contacts who prefer email (AWS sends the confirmation, which is the consent step); a local sink everywhere during development.

## Where it ended (20 Dec 2026)

All 21 phases have been worked through. Every requirement has a status in [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md); the gate is in [ACCEPTANCE_TESTS.md](ACCEPTANCE_TESTS.md) and the summary in [FINAL_AUDIT.md](FINAL_AUDIT.md).
* 189 automated tests pass (59 baseline kept; 157 before the refinement pass).
* SAM validates and builds.
* Nothing is deployed, committed or pushed.

What remains needs a real phone, a person or an AWS account: [VALIDATION.md](VALIDATION.md) "Still required".
