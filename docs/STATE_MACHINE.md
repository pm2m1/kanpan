# State machine

Kanpan keeps **separate dimensions** and never folds them into one risk score. Code: `web/lib/assessment.js` (display), `backend/src/core.mjs` and `escalation.mjs` (server truth), `web/lib/evidence.js` (motion), `web/live-model.js` (rider delivery).

## Dimensions

| Dimension | States | Decided by | Kind |
|---|---|---|---|
| Environment | UNKNOWN · STALE · MONITORING · ENVIRONMENTAL_REMINDER | weather freshness, experimental exposure progress ≥ 60 % | experimental |
| Motion | UNAVAILABLE · INSUFFICIENT · NO_PATTERN · POSSIBLE_TREMOR | evidence tracker on the phone | experimental |
| Delivery (rider's last tap) | none · saved_locally · memory_only · sending · unconfirmed · received · rejected | rider outbox + server replies | product rule |
| Deadline | UNKNOWN · CHECK_IN_REQUIRED · DUE_SOON · OVERDUE · ENDED | server deadline (server clock) | agreed rule |
| Escalation | NONE · NO_CHANNEL · ESCALATION_PENDING · ESCALATED · ACKNOWLEDGED · RESOLVED | server escalation record and attempts | agreed rule |
| Heartbeat (page open) | none · fresh · missing | last heartbeat vs 4 min | missing data only |

The rider's **headline** is the first match in this priority list: ENDED, ESCALATED, ESCALATION_PENDING, OVERDUE, DUE_SOON (shown as CHECK_IN_REQUIRED), POSSIBLE_TREMOR, ENVIRONMENTAL_REMINDER, UNKNOWN deadline, and otherwise MONITORING. The headline only chooses what to speak or vibrate. The screen always lists every dimension.

## Thresholds

| Threshold | Value | Status | Where |
|---|---|---|---|
| Check-in interval | 1–120 min via the API; the app offers 15, 30, 45 or 60 min | **agreed** between rider and contact | `core.mjs` LIMITS |
| Due-soon warning | 60 s before the deadline | product rule | `assessment.js` |
| Acknowledgement window before the second contact | 3 min | agreed (shown to the contact) | `escalation.mjs` |
| Escalation retries | up to 4 rounds, backoff 1/2/4 min | engineering | `escalation.mjs` |
| Missing heartbeat | 4 min without a "page open" signal | engineering; reported as missing data only | `telemetry.mjs` |
| Environmental reminder | 60 % of the model's DLE | **experimental** (original proposal) | `assessment.js` |
| Motion evidence | ≥ 20 s candidate in a rolling 30 s, ≥ 80 % usable | **experimental** (original proposal) | `evidence.js` |
| Motion de-escalation | 60 s without a candidate | **experimental** hysteresis | `evidence.js` |
| Shift access | 16 h | product rule | `core.mjs` |

## Server transitions (deadline and escalation)

```mermaid
stateDiagram-v2
  [*] --> Open: start (deadline = now + interval, ver 1, timer armed)
  Open --> Open: check-in before deadline (ver+1, new deadline, new timer)
  Open --> Overdue: timer fires after deadline (source = scheduler)
  Open --> Overdue: sweeper (timer could not be set) / page read (read-repair) / late check-in / end
  Overdue --> Alerting: contact subscriptions exist → primary alerts
  Overdue --> NoChannel: nobody subscribed (event: notification no_subscription)
  Alerting --> Acknowledged: contact presses "I've seen this"
  Alerting --> Secondary: 3 min, no acknowledgement → second contact alerted
  Alerting --> Resolved: late check-in (follow-up "check-in arrived" message)
  Secondary --> Acknowledged
  Secondary --> Resolved
  Overdue --> Open: late check-in (receipt marked late; overdue event kept)
  Open --> Ended: rider ends shift
  Overdue --> Ended
  Ended --> [*]
```

### Transition table

| From | Event | Guard | To | Recorded |
|---|---|---|---|---|
| — | `POST /sessions` | valid input | Open (ver 1) | `started`; timer, or `monitoring_degraded` + SWEEP item |
| Open | check-in key K | K new, shift not ended | Open (ver+1) | `received` (late=false), receipt K |
| any | check-in key K again | K seen | unchanged | original receipt returned (`status: duplicate`) |
| Open | deadline timer (ver v) | now ≥ deadline, `overdueVer < v`, `deadlineVer = v` | Overdue | `overdue` source=scheduler (exactly once per v) |
| Open | deadline timer early | now < deadline | Open | timer re-armed under a new name |
| Open | timer for an old ver | `deadlineVer ≠ v` | unchanged | nothing (stale job) |
| Open | timeline read after deadline | `overdueVer < deadlineVer` | Overdue | `overdue` source=read: **never shown as timer proof** |
| Overdue | — | subscriptions | Alerting | `notification` accepted / failed / gone per target |
| Overdue | — | none | NoChannel | `notification` outcome=no_subscription |
| Alerting | contact ack | first ack for v | Acknowledged | `contact_ack` |
| Alerting | escalate timer | no ack, contact2 exists | Secondary | `notification` step=secondary |
| Overdue/Alerting | late check-in | — | Open (ver+1), escalation Resolved | `received` late=true; follow-up to those alerted |
| Open | late check-in found first | deadline passed, no overdue yet | Open | `overdue` source=checkin **and** `received` late=true, both kept; no alert sent (`not_sent`) |
| any | end | rider token | Ended | `ended`; subscriptions revoked; timers become no-ops |
| Open | heartbeat timer | no heartbeat for 4 min | unchanged | `heartbeat_missing` (no reason inferred) |

| Overdue | overdue recorded but notification work interrupted | outbox entry in the same transaction | Overdue | `recorded_notify_deferred`; the sweeper retries after a 30 s lease; after 60 tries `notification gave_up` |
| Overdue | late check-in races the first alert | receipt committed before the sender's re-read | Open (ver+1) | attempt → `not_sent` (`rider_checked_in`); no alert, no follow-up |
| Overdue | late check-in after an alert was accepted | — | Open (ver+1) | exactly one follow-up per alerted role (outbox `receipt` work) |
| Alerting | rider ends shift | — | Ended | follow-up kind `ended` to alerted roles; subscriptions revoked |
| Alerting | contact acknowledges while the secondary is being sent | ack committed before the sender's re-read | Acknowledged | secondary attempt `not_sent` (`acknowledged`) |

### Notification attempts

```mermaid
stateDiagram-v2
  [*] --> sending: attempt claimed (put-if-absent per ver/step/target)
  sending --> not_sent: re-read shows check-in, end, ack, revoked link or removed subscription
  sending --> accepted: provider accepted (not proof of display)
  sending --> failed_transient: provider error that may pass (shown as "retrying")
  sending --> failed: permanent rejection
  sending --> gone: subscription expired / unsubscribed at the provider
  failed_transient --> sending: escalation round retry (max 4 rounds, then `exhausted`)
  failed_transient --> not_sent: deadline closed before the retry
```

A subscription counts towards readiness only when `active`. An email address is `pending_confirmation` until the provider reports it confirmed **and** its filter policy is exactly this shift and role; a mismatch makes it `failed` and it is unsubscribed.

Concurrency: every transition is a conditional write on `deadlineVer`/`overdueVer`. The race tests run late-receipt-before-worker, worker-before-late-receipt, simultaneous workers, and 40 random interleavings. They always end with exactly one overdue event and one receipt.

## Rules that are never broken

1. Missing data (no weather, no sensor, no heartbeat, no reply) never produces MONITORING, NO_PATTERN or "received".
2. A heartbeat or a motion frame is never a check-in.
3. A knock pattern or motion pattern never sends a check-in. Only an explicit press does.
4. An acknowledgement by a contact never says the rider is fine; it records that the contact saw the alert.
5. A later check-in never deletes an earlier overdue event.
6. An abstention (`INSUFFICIENT`, `UNAVAILABLE`) is never shown as a negative finding. Without a calibrated noise floor the motion tracker is `INSUFFICIENT` with reason `not_calibrated`, never `NO_PATTERN`.
7. A contact is never told someone was alerted unless a provider accepted the alert; with no usable channel the screens say so.
8. Notification failures never remove timeline events.

## Replay

`assessment.replay(steps)` and `createAssessor()` record every dimension change as `{at, dimension, from, to, reason}`, so a shift can be replayed deterministically from its inputs (`tests/assessment.test.js`). The server timeline is the durable history: events are append-only, each with time, source and outcome.
