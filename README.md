# Kanpan · कंपन

**A winter shift companion whose check-in deadline lives off the phone.**

On a cold North Indian morning, a delivery rider taps **Check in**. If the next check-in doesn't arrive in time, Kanpan's server notices on its own timer and alerts the person the rider chose. It works even if the phone has died in the cold, lost signal, or the browser was closed. Around that core:
* the rider sees the zone's weather and an *experimental* cold-exposure estimate;
* gloved hands can knock instead of aiming at the screen;
* the phone's motion sensor can, experimentally, *suggest* a check-in.

No phone numbers, no GPS, no accounts.

WeMakeDevs × AWS Winter Hacks 2026. **Not deployed yet. Not a safety or medical device.** It never says anyone is safe, cold or shivering.

## What's here

| Surface | Route | Status |
|---|---|---|
| Public site: story, how it works, cold, alerts, AWS, limits | `#/` | works |
| Rider app: setup (zone, clothing, activity, contacts), check-in with "how cold do you feel", independent status dimensions, weather and exposure card, phone sensor, Pocket Guard, glove confirmation, warm places, shift summary | `#/live` | works locally · **real phones untested** |
| Trusted contact: live status, alerts (Web Push, email via SNS, local test sink), "I've seen this", history | `#/watch/…` | works locally · Web Push/SNS **need AWS** |
| Supervisor: consenting riders only, outstanding check-ins, weekly aggregates, CSV | `#/supervisor` | works locally |
| Evidence lab: raw x/y/z, spectrogram, band powers, jitter, decisions, recorder, replay, export | `#/lab` | works · motion evidence is **experimental** |
| Offline demo with fictional people | `#/rider`, `#/contact` | works from `file://` |

Evidence labels used everywhere: **SYNTHETIC** (simulator) · **LOCAL** (this laptop) · **DEVICE** (real phone: none yet) · **AWS** (deployed: none yet).

## Run it

```sh
node --test --test-timeout=60000          # 189 tests, no packages needed (Node 22+)
node backend/local/server.mjs             # http://localhost:8787  (in memory, local alert sink, demo weather)
node scripts/demo-local.mjs               # the whole missed-check-in scenario on real timers (~2 min)
node tools/knock-eval.mjs                 # glove-knock evaluation (synthetic)
node tools/evidence-eval.mjs --synthetic  # motion-evidence evaluator self-test (synthetic)
open web/index.html                       # offline demo and lab without a server
```

To try live weather: `KANPAN_WEATHER=open-meteo node backend/local/server.mjs`. This makes requests to Open-Meteo, whose free API is non-commercial only. To test with a phone on your Wi-Fi: `HOST=0.0.0.0`. Sensors and the service worker need HTTPS on a phone.

## How it works

```mermaid
flowchart LR
  R[Rider phone<br/>outbox · sensor · DSP] -- check-ins, heartbeats,<br/>opt-in feature frames --> API[API Gateway HTTP API]
  C[Contact] -- status, subscribe, acknowledge --> API
  S[Supervisor] -- team view --> API
  API --> L[Lambda: api]
  L --> D[(DynamoDB)]
  L -- one-time schedule per deadline --> ES[EventBridge Scheduler]
  ES --> W[Lambda: worker]
  W -- conditional write: overdue once --> D
  W -- alerts --> P[Web Push / SNS email]
  SW[Sweeper every minute] --> W
```

* **Reliability.** Deadlines are server-time only. Every write is conditional on a version pair, so a late check-in and the timer can race in either order and still leave exactly one overdue event and one receipt. If a timer can't be created, the shift is marked degraded and a sweeper takes over. The timeline always says who recorded an overdue: `scheduler`, `sweeper`, `read`, `checkin` or `end`.
* **Honest delivery states.** Saved on this phone ≠ sending ≠ received by Kanpan ≠ handed to the push service ≠ seen by the contact.
* **Signal processing.** Anti-aliased resampling to 50 Hz, 4 s Hann windows with 50 % overlap, per-axis spectra summed as P_x + P_y + P_z (never the vector magnitude, which doubles frequencies), band powers, prominence, sharpness, entropy and quality gates. Explainable rules that abstain when unsure. [docs/SIGNAL.md](docs/SIGNAL.md)
* **Environment.** Wind chill only where the index is defined. IREQ/DLE after the published ISO/TR 11079 model, labelled experimental, never a safe time. [docs/ENVIRONMENT_MODEL.md](docs/ENVIRONMENT_MODEL.md)

## Documentation

| | |
|---|---|
| Plan and status | [MASTER_PLAN](docs/MASTER_PLAN.md) · [IMPLEMENTATION_STATUS](docs/IMPLEMENTATION_STATUS.md) · [ACCEPTANCE_TESTS](docs/ACCEPTANCE_TESTS.md) · [FINAL_AUDIT](docs/FINAL_AUDIT.md) |
| Design | [ARCHITECTURE](docs/ARCHITECTURE.md) · [DECISIONS](docs/DECISIONS.md) · [STATE_MACHINE](docs/STATE_MACHINE.md) · [API](docs/API.md) · [openapi.yaml](docs/openapi.yaml) · [DESIGN](docs/DESIGN.md) · [aws-adapter](docs/aws-adapter.md) |
| Science | [RESEARCH](docs/RESEARCH.md) · [SIGNAL](docs/SIGNAL.md) · [ENVIRONMENT_MODEL](docs/ENVIRONMENT_MODEL.md) · [VALIDATION](docs/VALIDATION.md) · [EXPERIMENT_PROTOCOL](docs/EXPERIMENT_PROTOCOL.md) |
| Operating | [DEPLOY](docs/DEPLOY.md) · [ROLLBACK](docs/ROLLBACK.md) · [COST](docs/COST.md) · [SECURITY](docs/SECURITY.md) · [PRIVACY](docs/PRIVACY.md) · [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md) |
| Demo | [DEMO_SCRIPT](docs/DEMO_SCRIPT.md) · [SHOT_LIST](docs/SHOT_LIST.md) · [AWS_EVIDENCE](docs/AWS_EVIDENCE.md) |

## Files

```
web/            static PWA, no build step, no dependencies
  lib/            pure shared logic: evidence, weather, environment, assessment, advisory, waypoints
  sensor.js dsp.js motion-sim.js     sensor engine, DSP, synthetic signals
  live-*.js shift-ui.js supervisor-ui.js evidence-ui.js   app screens
  knock.js knock-sim.js motion.js lab.js                  glove knocks, original lab
  sw.js pwa.js manifest.webmanifest icons/ i18n.js prefs.js storage.js
backend/        SAM template, AWS-free core, adapters, local server
  src/shared/     copies of web/lib (node scripts/sync-shared.mjs)
tests/          node:test suites
tools/          knock-eval, evidence-eval, e2e_live.py
scripts/        demo-local, smoke.sh, sync-shared, make-icons
docs/           see above; docs/results/ holds saved outputs
```

## Privacy in one paragraph

Kanpan stores:
* the labels you type;
* check-in times and the optional "how cold" answer;
* your chosen zone, clothing and activity;
* hashes of access tokens;
* alert subscriptions, which are removed when the shift ends.

Access expires after 16 hours, and the shift is deleted by TTL about a day later. Raw motion never leaves the phone; summaries go to the server only if you switch them on. Team summaries are kept only if a rider joins a team and agrees, for at most 90 days. Details: [docs/PRIVACY.md](docs/PRIVACY.md).

Tools and AI assistance used to build this: [TOOLS.md](TOOLS.md).
