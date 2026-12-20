# Final audit

20 Dec 2026, branch `feat/kanpan-complete-platform`, uncommitted on top of `772fd0e`. Nothing is committed, pushed or deployed.

## Verdict

Kanpan is now one coherent product: a winter shift companion whose check-in deadline is kept by the server, with weather, an experimental exposure estimate, glove interaction, honest delivery states, contact alerts, a supervisor view, a PWA shell and an evidence lab.
* Every phase of the brief has been implemented or explicitly decided against with a recorded reason.
* Everything runs locally and passes 189 automated tests (157 before the refinement pass), SAM validation with lint, and SAM build.

**It is not validated.**
* No real phone has been measured.
* No AWS resource exists.
* No person has used it.
* The motion "possible tremor" indicator and the IREQ/DLE estimate are experimental instrumentation, not findings.

## Refinement pass (second brief, 20 Dec 2026)

An independent review reproduced two notification failures outside the test suite. Both are fixed, with failure-injection tests:
* **Lost alert:** the overdue was committed, then the ESC write failed. The sweep found nothing, and no alert was ever sent. *Fix:* a transactional outbox (ARCHITECTURE.md, D-21, D-22).
* **Stale warning with no follow-up:** a late check-in landed between the overdue and the ESC write. *Fix:* the receipt closes the escalation in its own transaction, the sender re-reads META → ESC → subscription before each provider call, and an alert that was already accepted always gets a follow-up (D-23).

Also fixed:
* the sweeper's invalid empty-string `BETWEEN`;
* email "pending" counted as alerts-on;
* the uncalibrated detector reporting "No persistent pattern";
* handling labelled walking (80/84 → 11/84, rule chosen on development seeds only);
* one catch-all weather message, and "Loading" forever after a provider error;
* overdue shown as "now";
* the rider's narrow 520 px desktop column;
* the contact's imprecise alert status.

Hardening:
* explicit DynamoDB actions instead of `DynamoDBCrudPolicy`;
* the `WeatherProvider` parameter;
* an optional `OperatorAlarmTopicArn` for every alarm;
* a service-worker cache name fingerprinted from the shell;
* `geolocation=()` in the local Permissions-Policy;
* exact hosting headers in DEPLOY.md.

Evidence: VALIDATION.md (LOCAL and SYNTHETIC only).

## Status by category

### Implemented and locally verified
* **Reliability:**
  * server-time deadlines;
  * race-safe overdue and receipts;
  * early-fire re-arm;
  * degraded-monitoring state plus the sweeper;
  * overdue source attribution;
  * honest delivery vocabulary;
  * storage-failure honesty (quota, private mode, corruption, multiple tabs);
  * duplicate-ack fix.
* **Notifications and escalation:**
  * consented subscriptions (Web Push / SNS email / local sink);
  * dedup per target;
  * retries with backoff;
  * three-minute acknowledgement window, then the second contact;
  * cancellation on a late check-in, with a follow-up message;
  * revocation;
  * crash recovery;
  * `NO_CHANNEL` state.
* **Heartbeat** monitoring as missing data only. Frames API with consent, validation, batching and spacing.
* **DSP:** resampling with anti-aliasing, Hann/FFT/PSD, per-axis power sum, features, quality gates, frame contract.
* **Experimental evidence:** rules, calibration floor, 20-of-30 s persistence, 60 s hysteresis, abstention.
* **Weather:** fixture and Open-Meteo providers, zone cache, staleness. Wind chill within its domain.
* **Exposure model:** experimental IREQ/DLE, with clamps and assumptions shown.
* **State machine:** separate dimensions, reason codes, replay.
* **Advisory:** deterministic en/hi. The Bedrock adapter has been tested only with mocks.
* **Warm places:** 20 DUSIB shelters from one public source, staleness handling.
* **Supervisor:** teams with consent and k ≥ 3 suppression, CSV.
* **PWA:** manifest, icons, versioned shell cache that never caches the API, update bar, offline restart recovery (browser run: exactly 1 receipt).
* **Validation toolkit:** recorder, export, manifest, replay, evaluator with held-out participant support.
* **Security fixes:** loopback-only dev outbox, push-endpoint SSRF guard, heartbeat spacing.
* **Infrastructure:** SAM template (validate + build), OpenAPI contract tested against the router.
* **UI:** 8 widths × 5 surfaces without overflow or console errors; screenshots reviewed.

### Implemented but requires a real device
* The phone sensor engine (rates, jitter, iOS permission, suspension).
* Pocket Guard and Wake Lock.
* Glove knocks through real gloves.
* Vibration and read-aloud.
* PWA install.
* Web Push receipt on Android and iOS (Home Screen).
* Background Sync.
* Offline recovery on a real network.
* Screen readers (VoiceOver/TalkBack).
* Battery cost.

### Implemented but requires AWS
* EventBridge Scheduler firing the worker (`overdue_recorded source=scheduler` in CloudWatch).
* The DynamoDB transactions and TTL.
* SNS email confirmation and delivery.
* Web Push sent from Lambda.
* Weather polling schedule.
* Alarms and the DLQ.
* Bedrock (optional).
* Amplify hosting.
* Cost.

See AWS_EVIDENCE.md.

### Experimental and unvalidated
* Possible-repetitive-tremor evidence and its thresholds.
* Activity classes (handling is confused with walking on synthetic data).
* IREQ/DLE and the 60 % reminder.
* Clothing and activity presets.
* Knock detector parameters, which come from a physical simulator.

### Blocked by external evidence
* Physiological validity of phone-based tremor or shivering detection. This needs an ethics-approved study with a physiological reference; we will not induce cold.
* Official ISO 11079 reference outputs. The standard was not accessible.
* Opening hours and coordinates of shelters. They are not published by the source.
* Ved Thakar's original playbook text. Not found; the brief's summary was used.
* Competitor details beyond their public write-ups.

### Not implemented (with reasons)
* Break mode: a forgotten pause disables the safety net (D-20).
* Volume-button acknowledgement: not available to web pages.
* Speech recognition: privacy and false-check-in risk (D-10).
* Supervisor live spectrogram: surveillance risk, and no raw upload.
* Location permission and "nearest" places.
* Strands Agents and Step Functions: not justified (D-04, D-11).
* IndexedDB outbox: localStorage with verified writes was kept (D-12).
* SMS and calls.
* A per-IP abuse limit, and the VAPID key in a secrets store (documented as required before production).

## Security and reliability findings

See SECURITY.md.

**Fixed in this task:**
* the Scheduler re-arm name conflict;
* swallowed start validation;
* the LAN-readable dev outbox;
* the push-endpoint SSRF surface;
* unbounded heartbeat writes;
* inaccurate privacy copy.

**Fixed in the refinement pass:** the lost-alert and stale-warning failures (outbox and reconciler); the sweeper key condition; pending email counted as on; unscoped `DynamoDBCrudPolicy` (now 6 explicit actions); alarms that could notify nobody (optional topic); stale service-worker cache names.

**Open:**
* the VAPID private key sits in a Lambda env var;
* no per-IP limit on shift and team creation (WAF cannot attach to an HTTP API; it needs CloudFront);
* no CSP at the host until the DEPLOY.md headers are applied;
* `AllowedOrigin` defaults to `*`;
* point-in-time recovery is off;
* email on a shared SNS topic: filter-policy propagation takes up to 15 minutes (email is off by default);
* the API throttle bounds capacity to about 36 worst-case simultaneous shifts.

## Changes

* 21 tracked files modified (+1,781 / −487 lines).
* 68 new files (≈ 8,400 lines of source, tests and docs; `backend/src/shared/` holds generated copies of `web/lib/`).
* New icons and saved result transcripts.

Backend dependencies added:
* `@aws-sdk/client-sns`;
* `@aws-sdk/client-bedrock-runtime`.

Both are AWS SDK v3 clients, already available in the Lambda runtime. No frontend dependency was added.

## Readiness

* **For a local demonstration:** ready. Use the labelled local version of DEMO_SCRIPT.
* **For deployment to a test AWS account:** ready to *attempt*, with Web Push only and email off. The template validates (with lint) and builds, the IAM is scoped to explicit actions, and the notification path recovers from injected failures locally. Expect first-deploy issues that local mocks cannot reveal; capture AWS_EVIDENCE A1–A14.
* **For use by real workers:** not ready. It needs the AWS evidence, the device census, the security items above, and conversations with riders and families.
