# Architecture

Kanpan is a static, dependency-free web app (also an installable PWA) and a small serverless backend. The backend core knows nothing about AWS; storage, timers and notification channels are injected, so the same code runs on a laptop (in-memory store, Node timers, local alert sink) and on AWS (DynamoDB, EventBridge Scheduler, Web Push, SNS).

> **Evidence:** everything below is implemented and tested **locally**. The AWS stack has been validated and built with SAM but **never deployed**. See [AWS_EVIDENCE.md](AWS_EVIDENCE.md).

## System

```mermaid
flowchart LR
  subgraph Phone["Rider's phone (PWA, browser tab)"]
    UI[Rider screens<br/>live-ui.js · shift-ui.js]
    OB[(Verified localStorage<br/>outbox: one pending check-in)]
    SENS[sensor.js → dsp.js → lib/evidence.js<br/>runs in the tab only]
    KN[knock.js<br/>glove knocks → confirm screen]
    UI <--> OB
    SENS --> UI
    KN --> UI
  end
  subgraph Contact["Contact's device"]
    W[Contact screen<br/>#/watch]
    SW[sw.js<br/>push → notification]
  end
  subgraph AWS["AWS (template only; not deployed)"]
    APIGW[API Gateway HTTP API<br/>throttled, CORS to one origin]
    API[ApiFunction<br/>Lambda arm64]
    DDB[(DynamoDB single table<br/>conditional transactions, TTL)]
    SCH[EventBridge Scheduler<br/>one-time timers + 1-min sweeper<br/>+ weather poll]
    WK[DeadlineFunction<br/>worker Lambda]
    SNS[SNS topic<br/>email, filter by shift+role]
    DLQ[(SQS DLQ)]
    CW[CloudWatch logs + alarms]
  end
  WP[Browser push service<br/>FCM / Mozilla / Apple]
  OM[Open-Meteo<br/>forecast API]
  BR[Bedrock<br/>optional rephrasing, off by default]

  UI -- check-ins, heartbeat,<br/>feature frames (opt-in) --> APIGW --> API --> DDB
  API -- arm timer --> SCH
  W -- poll timeline, subscribe, acknowledge --> APIGW
  SCH -- fires --> WK
  SCH -. failed invocations .-> DLQ
  WK --> DDB
  WK -- VAPID + RFC 8291 --> WP --> SW
  WK --> SNS
  WK --> OM
  WK -.-> BR
  API --> CW
  WK --> CW
```

### Local equivalent

| AWS piece | Local stand-in | File |
|---|---|---|
| API Gateway + ApiFunction | Node `http` server calling the same `handleHttp` | `backend/local/server.mjs`, `backend/src/http.mjs` |
| DynamoDB | in-memory store with the same conditional semantics | `backend/src/mem-store.mjs` (AWS: `ddb-store.mjs`) |
| EventBridge Scheduler | `setTimeout` per timer, same names and versions | `createLocalScheduler` |
| Sweeper schedule | `setInterval` every 60 s | `startLocal` |
| Web Push / SNS | local sink (`GET /api/dev/outbox`) | `escalation.mjs` `createLocalSink` |
| Open-Meteo | labelled fixture provider (Open-Meteo only with `KANPAN_WEATHER=open-meteo`) | `web/lib/weather.js` |
| Bedrock | not called; deterministic templates | `web/lib/advisory.js` |

## Backend modules

```mermaid
flowchart TB
  http[http.mjs<br/>routing, validation, body limits, JSON logs without secrets]
  plat[platform.mjs<br/>composes hooks]
  core[core.mjs<br/>sessions, check-ins, deadlines, overdue, sweeper]
  esc[escalation.mjs<br/>subscriptions, alerts, ack, secondary]
  tel[telemetry.mjs<br/>heartbeat, feature frames]
  env[environment.mjs<br/>weather, exposure, waypoints]
  teams[teams.mjs<br/>supervisor, analytics]
  adv[advisory.mjs<br/>templates, optional Bedrock check]
  shared[shared/*.cjs<br/>copied from web/lib/]
  http --> plat --> core
  plat --> esc & tel & env & teams & adv
  env & tel & adv --> shared
```

* `core.mjs` owns the **deadline ledger**: every check-in moves `deadline` and bumps `deadlineVer` in one conditional write. An overdue is recorded at most once per version (`overdueVer`) with its **source**: `scheduler`, `sweeper`, `read` (read-repair when someone opens the timeline), `checkin` (a late check-in found it first) or `end`. Only `scheduler` proves that EventBridge ran.
* Hooks (`outboxItems`, `onNotify`, `onTimer`, `onRevoke`, `timelineExtra`, `validateStart`) let the other modules extend the core without touching its transactions. `outboxItems` is pure: it returns extra items that the core writes **inside** its own transaction.

## Notification outbox (transactional)

Every state change that may need a notification writes its notification work in the **same DynamoDB transaction** as the change itself:

| Change (one `TransactWriteItems`) | Also written atomically | Work tag |
|---|---|---|
| overdue recorded (`recordOverdue`) | `SWEEP / <lease>#notify#<sid>#<ver>#o` + `N#<sid> / ESC#<ver>` (open) | `overdue` |
| check-in that finds the deadline already missed | outbox entry + ESC created **quiet and closed** (no alert is ever sent for it) | `overdue` (source `checkin`) |
| late check-in after a recorded overdue | outbox entry `…#r<key>` | `receipt` |
| end of shift | outbox entry `…#x` | `end` |

After the commit the core runs the work inline (`onNotify`). The entry is deleted only when `onNotify` reports it finished. If the Lambda dies, the provider fails, or DynamoDB rejects a later write, the entry stays. The sweeper picks it up once its 30 s lease has passed, retries every minute (`tries` counted), and after 60 tries logs `outbox_exhausted` and writes a `notification` event with outcome `gave_up`. Nothing is lost silently, and the timeline keeps every event.

`onNotify` is a **reconciler**, not a one-shot sender. It reads the authoritative state (META versions, ledger events, ESC, attempts) and converges:

* Deadline still missed and not closed: alert the first contact (one attempt record per version/step/target, put-if-absent); arm the escalation timer once.
* Closed by a receipt or end: mark ESC closed. Unsent `failed_transient` attempts become `not_sent`. **If an alert was already accepted by a provider**, send exactly one follow-up (“check-in arrived” or “shift ended”) to those roles. If nothing was ever sent, record that the alert was suppressed.
* A sender that already claimed an attempt re-reads META → ESC → subscription **in that order** just before calling the provider, and records `not_sent` with the reason (`rider_checked_in`, `shift_ended`, `acknowledged`, `link_revoked`, `subscription_removed`) when the alert has become obsolete.

**Guarantees and honest limits.** Kanpan guarantees that every recorded overdue leads to an alert attempt or a recorded reason why none was made (at-least-once processing, idempotent effects). It cannot guarantee delivery. A provider's “accepted” is not “shown on a phone”, and neither is “read”. A warning accepted just before a check-in arrives cannot be recalled; Kanpan then sends a follow-up, which can arrive before, after or without the warning. Web Push `topic` lets a newer message replace an unseen older one on some browsers. Email filter-policy changes on the shared SNS topic take up to 15 minutes to propagate, which is why email stays off by default (see SECURITY.md).
* Shared pure logic lives once in `web/lib/` and is copied to `backend/src/shared/` by `scripts/sync-shared.mjs`. A test fails if the copies drift.

## Timers

| Timer | Name | When | On fire |
|---|---|---|---|
| deadline | `kp-<sid>-<ver>` | deadline + 1 s | record overdue once; start escalation |
| early re-arm | `kp-<sid>-<ver>-r<clock>` | if fired early | re-check |
| escalate | `kp-<sid>-e<ver·100+round>` | overdue + 3 min (then 1/2/4 min backoff) | retry primary, then alert second contact |
| heartbeat | `kp-<sid>-h<ver>` | last heartbeat + 4 min | record `heartbeat_missing` (missing data, no reason inferred) |
| sweep | recurring, 1 min | always | recover deadlines whose timer could not be set; retry notification outbox entries past their lease |
| weather | recurring, configurable | if enabled | refresh every zone once (shared by all riders in a zone) |

All one-time schedules use `ActionAfterCompletion: DELETE`, a retry policy and the DLQ. Creating a schedule that already exists is treated as success (idempotent).

## Data model (single DynamoDB table)

| pk | sk | What | TTL |
|---|---|---|---|
| `S#<sid>` | `META` | shift: labels, token hashes, deadline, versions, profile | expiresAt + 24 h (DynamoDB deletes lazily, typically within days) |
| `S#<sid>` | `E#<time>#…` | timeline events | same |
| `S#<sid>` | `R#<key>` | idempotency record per check-in key | same |
| `N#<sid>` | `SUB#…`, `ESC#<ver>`, `A#<ver>#<step>#<target>` | alert subscriptions (`active`, `pending_confirmation`, `failed`, `gone`, `revoked`), escalation state per missed deadline (ack, closure, secondary, exhaustion), one attempt record per target and step | same |
| `L#<sid>` | … | latest heartbeat / motion summary | same |
| `W#<zone>` | `CUR` | latest weather reading for a zone | hours |
| `T#<team>` | `META`, `M#<sid>`, `SUM#<endedAt>#<sid>` | team (hashed codes), members, shift summaries | team retention (1–90 days) |
| `SWEEP` | `<due>#<kind>#<sid>#<ver>` | timers that could not be scheduled, and **notification outbox entries** (`kind = notify`) | shift TTL |

The sweeper reads `SWEEP` with a key condition `sk <= :hi` (no lower bound: DynamoDB key conditions cannot use an empty string), paginated.

Tokens are stored only as SHA-256 hashes. Raw motion is never stored.

## Frontend modules

| File | Role |
|---|---|
| `app.js` | hash router (works from `file://`) |
| `checkin.js`, `checkin-ui.js`, `demo-store.js` | the original fictional demo (`#/rider`, `#/contact`) |
| `live-model.js` | pure state machine of the live rider/contact screens |
| `live-ui.js` | live rider loop (outbox, retries, receipts) and contact polling |
| `shift-ui.js` | assessment, weather, motion, heartbeat, Pocket Guard, glove confirmation, waypoints, contact alerts |
| `supervisor-ui.js` | team view (`#/supervisor`) |
| `lab.js`, `evidence-ui.js` | evidence lab: original 3 Hz/6 Hz demo, knock lab, full DSP diagnostics, recorder |
| `storage.js` | verified writes, quota/blocked/corrupt handling |
| `sensor.js`, `dsp.js`, `motion-sim.js` | acquisition, signal processing, seeded simulator |
| `lib/*.js` | shared with the backend: evidence rules, weather, environment model, assessment, advisory, waypoints |
| `i18n.js`, `prefs.js` | English/Hindi strings; large text, contrast, reduced motion, read-aloud |
| `sw.js`, `pwa.js`, `manifest.webmanifest` | offline shell, update prompt, push display, alert hand-off. The cache `VERSION` is a fingerprint of the shell files (`scripts/sw-version.mjs`; a test fails if it is stale) |

## Concurrency budget (account limit: 10)

No reserved concurrency is set (reserving would subtract from the account's 10). Work per shift is small: page refreshes (rider every 20 s, contact every 10 s, only while open), one API call per check-in, one heartbeat per minute while the rider page is open, one frames batch per 10 s only with motion sharing, one timer per deadline. At about 100 ms per call, even 100 simultaneous worst-case shifts need about 3 concurrent executions. The binding limit is the API Gateway throttle of 10 req/s (burst 20): roughly 36 worst-case or 120 typical shifts at once. The worker's Scheduler retries absorb throttling (`MaximumRetryAttempts` and age limits, then the DLQ). See [COST.md](COST.md) for the arithmetic.
