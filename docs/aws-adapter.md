# Proposed AWS adapter (not deployed)

> **Status: proposal only.** This repository deploys no AWS resources, sends no messages and has produced no AWS logs. The frontend runs against a local demo adapter (`web/demo-store.js`). This document does not satisfy any hackathon AWS requirement on its own.

## Why a server at all

A phone alarm only reminds the rider. A deadline kept **off the phone** can still notice a missed check-in when the phone is dead, offline or closed. The local demo simulates that service inside the browser. A browser timer does not survive a closed tab, and the demo doesn't pretend otherwise.

## What the frontend already expects

`web/checkin.js` models two sides of one session:

| Demo function | Real service equivalent |
|---|---|
| `tap()` creates a check-in with an idempotency key | Phone stores `{key, tappedAt}` locally until acknowledged |
| `transport.send(sessionId, key)` in `demo-store.js` | `POST /sessions/{id}/checkins` with `{key, tappedAt}` |
| `deliver()` records a receipt once per key | Lambda conditional write; response carries `receivedAt` |
| `advance()` flags `overdue` once per deadline | Step Functions (or EventBridge Scheduler) fires at the deadline |
| `contactView()` reads server events only | `GET /sessions/{id}/timeline` with a contact share token |

The rider UI shows **Received** only after the adapter returns an acknowledgement. Swapping the adapter means replacing `transport` and loading `server` state from the timeline endpoint instead of local storage.

## Sketch

```
Phone ──HTTPS──▶ API Gateway (HTTP API)
                   ├─ POST /sessions                 → Lambda startSession
                   ├─ POST /sessions/{id}/checkins   → Lambda recordCheckIn
                   └─ GET  /sessions/{id}/timeline   → Lambda readTimeline (contact)
Lambda ──▶ DynamoDB  table kanpan-sessions
             PK = SESSION#{id}
             SK = META               { intervalMin, deadline, deadlineVersion, ttl }
             SK = EVENT#{iso}#{key}  { type: received|overdue|started, tappedAt, late, dueAt }
             SK = KEY#{key}          (written with attribute_not_exists → idempotent retries)
Step Functions (Standard): Wait until deadline → Lambda checkDeadline
             if META.deadlineVersion unchanged and no receipt ≤ deadline:
               write one OVERDUE event (conditional), optionally notify
```

* **Idempotency.** `recordCheckIn` uses a DynamoDB transaction: put `KEY#{key}` with `attribute_not_exists(SK)`, then append the event and move the deadline. A retry of the same key returns the original `receivedAt`. That matches the demo's "Try again. It won't be counted twice."
* **Deadlines.** Each accepted check-in increments `deadlineVersion` and starts a new wait. An older execution wakes, sees a newer version, and exits. EventBridge Scheduler one-time schedules are a cheaper alternative to one execution per deadline.
* **Late receipts.** A check-in arriving after the overdue event is appended with `late: true`. The overdue event is never rewritten.
* **Optional notification channel.** SNS (SMS), SES (email) or a messaging provider. Wording stays factual: "No check-in from Arjun reached Kanpan by 05:20." No inference about cause, safety or health.
* **Data kept.** Session id, interval, event times, idempotency keys. No location, motion samples, contacts list or device telemetry. TTL removes items after the shift.

## Open questions before building

* Contact authentication: share link with an expiring token, or OTP to the contact.
* Clock trust: show `tappedAt` as "the phone recorded", never as a verified time (the demo already does).
* Cost and abuse limits on notifications; opt-in by the contact before any message is sent.
