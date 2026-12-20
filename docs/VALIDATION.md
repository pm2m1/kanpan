# Validation

What has been checked, with which kind of evidence, and what has not.

| Label | Meaning | Present? |
|---|---|---|
| SYNTHETIC | seeded simulator output (`web/knock-sim.js`, `web/motion-sim.js`) | yes |
| LOCAL | this laptop: Node 24, headless Chromium 1243 via `playwright-core`, in-memory store, mocked AWS SDK clients, SAM validate/build | yes |
| DEVICE | a real phone held by a person | **no** |
| AWS | a deployed stack, real Scheduler/Lambda/DynamoDB/SNS | **no** |
| HUMAN | data from participants under the protocol | **no** |

## Automated tests (LOCAL)

`node --test --test-timeout=60000` on 20 Dec 2026, after the refinement pass: **189 tests, 189 pass, 0 fail** (157 before it). The refinement pass changed two existing tests to fit its design, and neither was loosened:
* `platform.test.mjs` "crash recovery" now simulates the crash by failing `onNotify`, because the `onOverdue` hook was replaced by the outbox. It additionally asserts that the outbox entry is durably stored.
* `frontend.test.mjs` checks the event descriptions for two more outcomes (`exhausted`, `gave_up`).

All 59 baseline tests are kept. Four of their assertions were edited to match the new behaviour, and none was loosened (`git diff tests/backend.test.mjs`):
* scheduled and cancelled timers now carry `kind: 'deadline'`;
* an early worker now returns `early_rescheduled`, and the test additionally asserts that nothing was recorded;
* read-repair now also asserts the durable `monitoring_degraded` event and `source: 'read'`.

`glove-preview.test.mjs` gained fakes for `CustomEvent` and `dispatchEvent`. It now asserts additionally that a knock pattern emits only a preview event.

| File | Tests | Covers |
|---|---|---|
| `backend.test.mjs` | 24 | original backend contract: tokens, receipts, idempotency, races (incl. 40 random interleavings), read-repair, auth, expiry, clock distrust, validation, HTTP layer, DynamoDB transaction shape, Scheduler expression, local end-to-end |
| `reliability.test.mjs` | 15 | early-fire re-arm, failed scheduling → degraded + sweeper, production Scheduler/IAM wiring, template cycle check |
| `platform.test.mjs` | 19 | escalation, ack, secondary, retries, gone, crash recovery, consent, revocation, Web Push RFC 8291 vector, VAPID, SNS adapter, heartbeat, frames, teams, analytics, environment API, mocked Bedrock, OpenAPI routing, shared-module sync, loopback-only dev outbox, push-endpoint allow-list, heartbeat spacing |
| `checkin.test.js`, `live.test.mjs` | 13 + 9 | original rider/contact models |
| `storage.test.js` | 6 | quota, blocked, mismatch, corrupt quarantine, duplicate ack, delivery vocabulary, expiry |
| `dsp.test.js` | 14 | FFT, Parseval, 3 Hz vs 6 Hz, rotation/gravity invariance, jitter, anti-aliasing, FIR response, Nyquist handling, quality gates, frame contract |
| `evidence.test.js` | 8 | classes, abstention, calibration, hysteresis, sensor stop → UNAVAILABLE |
| `sensor.test.js` | 6 | engine states, permission denial, insecure context, stalls, visibility, no synthetic substitution |
| `environment.test.js` | 11 | ECCC wind-chill vectors, IREQ residual/monotonicity, DLE, clamps, Open-Meteo parsing, cache, fixture labels, waypoints |
| `assessment.test.js` | 7 | dimensions, missing data, replay, NO_CHANNEL |
| `knock.test.js`, `glove-preview.test.mjs` | 7 + 1 | detector behaviour; a knock pattern only asks, never sends |
| `motion.test.js` | 5 | original lab analysis |
| `frontend.test.mjs` | 10 | service-worker cache scope, push payload, manifest, i18n coverage, Hindi view, event descriptions, overdue source wording, privacy copy, no automatic check-ins |
| `validation-tools.test.mjs` | 2 | evaluator metrics |
| `outbox.test.mjs` | 17 | **failure injection**: overdue committed + ESC write failing (the reported loss); Lambda killed between commit and notify; provider failing until retry exhaustion (`gave_up`, logged); concurrent workers; process restart; scheduler re-delivery; late check-in between overdue and ESC (the reported stale warning); check-in after an accepted warning (exactly one follow-up); acknowledgement vs secondary; end of shift and revocation mid-send; DynamoDB sweeper `sk <= :hi` and pagination against the production adapter with a mocked client |
| `refinement.test.mjs` | 15 | weather provider config and the six weather states; zone start without a provider; never "now" for a missed deadline; overdue duration and late history on the contact view; pending email never counted; revoked-link wording; two-column layout hooks; service-worker fingerprint; uncalibrated abstention; handling vs walking on development seeds; least-privilege DynamoDB actions; unsubscribe role scoping; alarm actions; no geolocation |

## Infrastructure (LOCAL)

* `sam validate --region ap-south-1 --lint` (credentials disabled): **valid**.
* `sam build`: **Build Succeeded**. The artifact contains `src/shared/*.cjs`; `src/aws.mjs` imports without credentials.
* The template is parsed in tests: no dependency cycles, Scheduler role scoped to the worker, worker named so schedules can target it without a cycle.

## End-to-end, real time (LOCAL)

`node scripts/demo-local.mjs` runs the 12-step scenario against the real local HTTP server and Node timers, with a 1-minute interval. Nobody makes a request during the outage. Result ([transcript](results/local-demo.txt)):
* exactly one `overdue_recorded` with `source=scheduler` (lag ≈ 1.5 s);
* one primary alert in the local sink;
* two sends of one key → one late receipt;
* the overdue stays in the timeline; the escalation is marked resolved and a follow-up is sent.

## Browser (LOCAL, headless Chromium)

[Results](results/browser-checks.txt):
* Rider ↔ contact over the local server: start, share link, contact opt-in (local sink), feel + check-in, contact sees "Said they feel cold".
* Glove confirmation opens and cancels without sending; Pocket Guard ignores a stray touch and exits only after a 2 s hold.
* Offline: tap → "saved on this phone"; reload while offline (shell and `config.js` from the service worker) → still pending; second tab adopts it; back online → exactly **1** server receipt.
* Storage full (simulated `QuotaExceededError`) → "Not received, not saved … only in this open page".
* Evidence lab: synthetic 7 Hz scene → POSSIBLE_TREMOR (experimental); walking and vehicle → NO_PATTERN; "This phone" in headless (no sensor) → "Monitoring unavailable … nothing is substituted".
* Viewport sweep at 320, 360, 390, 430, 768, 1024, 1440 and 1920 px across home, live, watch, supervisor and lab: **no horizontal overflow, no console errors** (after fixing one overflow in the setup form).
* Screenshots were inspected for the rider session (390 px), contact (390), glove confirm, Pocket Guard, supervisor (1440), lab diagnostics (1440) and home (1440).

### Refinement pass (LOCAL, headless Chromium, [results](results/browser-checks.txt))

An in-process local server with a clock the script controls. Timers fire through the real `timerFired` path. 57 flow checks, 11 lab checks, 1 weather check and a contrast check pass. They cover:
* all eight widths with no horizontal overflow; the check-in button is at least 72 px; at 1440 px it is above the fold;
* keyboard order, 200 % zoom and reduced motion;
* contrast of at least 4.5:1 for key text on both the night rider page and the cream contact page;
* overdue clocks and the acknowledgement countdown;
* the secondary contact, late receipt (history kept), acknowledgement, a revoked link, no zone, no channel, and the weather provider unavailable;
* offline duplicate taps followed by a reload, giving one receipt;
* a service-worker update offered while a check-in is pending: after updating only the new cache remains and the check-in is delivered once;
* the lab: an uncalibrated detector shown as abstaining, and the details collapsed by default.

Screenshots (before and after, at 320–1920 px) are kept outside the repository.

Not yet done in a browser: a real screen reader (VoiceOver/TalkBack), keyboard-only walkthrough of every screen, contrast measurement of the new components with a tool, Firefox and WebKit engines.

## Signal processing (SYNTHETIC)

* Knock detector v2: 300/400 on the fresh held-out synthetic split (v1: 254/400); false patterns per 40 min: handling 0, screen taps 3 (without touch suppression), four-knock scenes 1 per 4 min. [Full table](results/knock-eval-v2.txt).
* Evidence pipeline self-test: 0 false POSSIBLE_TREMOR episodes in 12 synthetic recordings. [Output](results/evidence-eval-synthetic.txt).
  * Handling windows labelled walking: before 80/84, after 11/84; handling itself 70/84. Walking stays 84/84 and vehicle 84/84.
  * The walking rule (Q ≥ 2) was set on simulator development seeds 1–30, not on these evaluation seeds (D-26).
  * About 40 % of still windows remain *unknown* (simulator tilt; see KNOWN_LIMITATIONS).
  * Time spent abstaining is 79 %, because recordings that never hold still now abstain as `not_calibrated` instead of reporting "no pattern".
* DSP compute: ≈ 0.8 ms per 4 s window (Node), up to ≈ 4 ms in headless Chromium.

## Defects found by validation and fixed

| Found by | Defect | Fix |
|---|---|---|
| platform tests | early re-arm reused the running schedule's name (would be `ConflictException` on AWS) | new name suffix; conflict = existing |
| platform tests | `validateStart` errors swallowed: bad zone or team accepted | called directly by core |
| browser offline run | offline restart lost the API address, so the saved check-in never sent | `config.js` network-first with cache fallback; shift remembers its API |
| browser lab run | switching to "This phone" left synthetic results on screen | every source change clears every panel; phone without data shows "Monitoring unavailable" |
| browser lab run | jitter histogram empty | read `count` from histogram bins |
| screenshot review | simulator's 7 Hz "steady" line drifted to 6–9 Hz (frequency modulated without integrating phase) | phase integrated; label corrected |
| assessment review | overdue with no subscribed contact shown as "your contact is being alerted" | new `NO_CHANNEL` state |
| viewport sweep | long select options overflowed the 320–430 px setup form | controls constrained to the container |
| docs review | UI said data is "deleted about a day later" | wording matches DynamoDB TTL behaviour |
| security review | local `/api/dev/outbox` readable from the LAN with `HOST=0.0.0.0` | loopback callers only (test) |
| security review | any `https:` Web Push endpoint accepted (server-side request forgery surface) | IP literals and private names rejected; production allow-list of browser push services (test) |
| security review | unlimited heartbeat writes | identical heartbeats within 15 s not stored (test) |
| privacy review | public page said email addresses are stored "only by the email service" and did not mention team-summary retention | copy corrected (test) |
| final screenshot review | collapsed "Warm places" card looked empty (grid layout hid the disclosure marker) | visible Show/Hide control |
| final screenshot review | contact's "Alerts on" count stayed 0 for up to 10 s after subscribing | timeline refreshed immediately after (un)subscribing |
| final browser run | lab "This phone" panel blank for ~3 s before the stall was reported | explicit "Waiting for this phone's sensor" state |
| independent failure injection | overdue committed, then the ESC write failed: the worker returned `recorded`, the sweep found nothing, no alert was ever sent | transactional outbox: notification work is written in the overdue transaction and retried until done or `gave_up` (`outbox.test.mjs`) |
| independent failure injection | late check-in between the overdue commit and the ESC write: stale warning sent, no follow-up | receipt closes the ESC in its own transaction; the sender re-reads META → ESC → subscription before calling the provider; an accepted warning always gets one follow-up (`outbox.test.mjs`) |
| independent review | DynamoDB sweeper used `BETWEEN '' AND :hi` (DynamoDB rejects empty key values) | `sk <= :hi` when there is no prefix; production-adapter contract test |
| independent review | lab said "No persistent pattern" while also saying the detector was uncalibrated and abstaining | uncalibrated → `INSUFFICIENT` (`not_calibrated`); summary panel separates abstention from findings |
| synthetic evaluation | 80/84 handling windows labelled walking | classifier periodicity rule (D-26) |
| refinement browser run | rider "Contacts" said nobody had been alerted after an earlier alert | text scoped to the current deadline |
| refinement browser run | overdue deadline displayed "now" | overdue clock "Check-in overdue by m:ss" |
| refinement browser run | "Link copied" and "switched off" notes never cleared | auto-clear after 4 s and 6 s |
| refinement browser run | `navigator.vibrate` called before any user gesture (blocked, console warning) | gated on user activation |
| refinement browser run | contact and rider panels stuck on "Loading" for up to 20 s after a shift started | timeline fetched right after start and after each receipt |
| weather trace | "No weather for your zone yet" covered six different situations (no zone, loading, offline, no provider, provider error, unavailable). A failed non-network fetch left "Loading weather…" on screen forever. The AWS adapter hard-coded Open-Meteo, so on-demand fetches ignored the polling switch, and a provider failure meant no weather at all. Zone validation also depended on the provider | six distinct, worded states (`assessment.js` `environmentWhy`, `shift-ui.js` `envState`); the last good reading kept with a stale label and retried every 30 s; `WeatherProvider` parameter (`none`/`fixture`/`open-meteo`); static zone list |

## Still required (cannot be done here)

* **DEVICE:** sensor census on ≥ 6 phones; iOS motion permission; Wake Lock; Pocket Guard; glove knocks; PWA install; Web Push on Android and iOS (Home Screen); offline recovery on a real network; screen readers.
* **AWS:** deploy to a test account; Scheduler fires the worker (`overdue_recorded source=scheduler` in CloudWatch); failed-schedule path and sweeper; SNS confirmation and delivery; Web Push from Lambda; Open-Meteo polling from Lambda; alarms; cost check. See [AWS_EVIDENCE.md](AWS_EVIDENCE.md).
* **HUMAN:** everything in [EXPERIMENT_PROTOCOL.md](EXPERIMENT_PROTOCOL.md). No physiological claim is possible before it.
