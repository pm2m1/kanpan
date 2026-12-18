# Kanpan deadline service on AWS

> **Status:** implemented in `backend/`, unit- and integration-tested locally (`node --test`), built with `sam build`, and linted with `cfn-lint`. **Not yet deployed by the project team** at the time of writing: deploy it with `docs/DEPLOY.md`. No SMS, calls or push messages are sent.

## Why a server at all

A phone can only remind its owner. On a cold morning the phone itself is often what fails: lithium-ion batteries can shut a phone down in the cold, signal drops, a browser tab gets closed. A deadline kept on the phone dies with the phone. Kanpan keeps the deadline on AWS. If nothing arrives by then, **the server records it**, and the contact sees it whatever happened to the rider's phone.

## Architecture (the smallest that does the job)

```
Rider phone (browser)                    Contact (any browser, share link)
  outbox in localStorage                    polls every 10 s; shows data age
  key fixed at tap; retries same key        alerts on this device while open
        │  POST /sessions/{id}/checkins            │  GET /sessions/{id}
        ▼                                          ▼
   API Gateway HTTP API ──► Lambda  api  (Node 22, arm64) ──► DynamoDB (one partition per shift)
                                 │  CreateSchedule at(deadline+1s)              ▲
                                 ▼                                              │
                       EventBridge Scheduler (one-time, auto-delete) ──► Lambda deadline
```

Step Functions was considered and **not used**. One wait per deadline is exactly what a one-time Scheduler schedule does, at a lower cost and with less code. Bedrock was also considered and not used: no step here needs language generation, and wording that matters for safety stays deterministic.

## Data model (single table)

| sk | Contents |
|---|---|
| `META` | token hashes (SHA-256), names, interval, `deadline`, `deadlineVer`, `overdueVer`, `endedAt`, `expiresAt`, `ttl` |
| `K#<key>` | the receipt for one idempotency key (returned unchanged to any retry) |
| `E#<ms>#<rank><kind>#<id>` | timeline events: `1S` start, `2O` overdue (id `v<ver>`, deterministic), `3R` received, `4X` end |

Tokens are 192-bit random values. Only their hashes are stored, and they are compared in constant time. A wrong token and a missing session both return 404. The contact's token sits in the URL **fragment**, which browsers never send to servers or in `Referer` headers.

## The race this design is built around

*A late check-in can reach the server after its deadline but before the deadline worker runs.*

Three writers can record a missed deadline:

1. the **scheduled worker**;
2. the **late check-in** itself;
3. **read-repair**, when anyone loads the timeline.

Every write is a DynamoDB transaction conditioned on the META pair `(deadlineVer, overdueVer)` that the writer read:

* A late check-in that sees `now > deadline` and `overdueVer ≠ deadlineVer` writes, in **one transaction**, the overdue event for that deadline, its own receipt, and the new deadline (`deadlineVer + 1`, `overdueVer = old deadlineVer`).
* The worker, invoked with `{sessionId, ver}`, exits if `deadlineVer ≠ ver` (stale) or `overdueVer = ver` (already done). Otherwise it writes the overdue event and sets `overdueVer`.
* Whoever loses the race gets a conditional failure, re-reads, and finds nothing left to do.

The resulting history is **identical in either order**: `started, …, overdue(at = deadline), received(late)`. Tests: `tests/backend.test.mjs` covers both orders, plus 40 random interleavings of worker, late check-in, read-repair and a duplicate retry. Each run must produce exactly one overdue event and one receipt.

## Other failure cases handled

| Case | Behaviour |
|---|---|
| Lost reply (server stored it, phone never heard) | Phone shows **Not confirmed** and retries with the **same key**. The server returns the original receipt (HTTP 200, `status: duplicate`). |
| Double tap / concurrent duplicates | One outstanding check-in per phone. Concurrent same-key requests: `K#` conditional put, so one wins. |
| Browser closed during deadline | The worker records overdue independently. The outbox survives in `localStorage` and sends on reopen. |
| Reload mid-send | Resumes as **Not confirmed**, never as received. |
| Phone clock wrong | Server time decides everything. A `tappedAt` more than 2 min in the future, or before the shift, is dropped and flagged. |
| Scheduler call fails | Receipt still stored. Read-repair records the overdue event on the next timeline read. The failure is logged. |
| Worker fires early | Records nothing and reschedules. |
| Stale schedule after a newer check-in | The worker sees `deadlineVer ≠ ver` and exits. The old schedule is also deleted best-effort. |
| Shift ended | Later check-ins get 409. Retries of old keys still get their receipt. The worker exits. |
| Expiry | After 16 h every request gets 410. DynamoDB TTL deletes items about a day later. |
| Abuse | HTTP API throttle 10 rps / burst 20; 2 KB body limit; 400 events per shift. |

## Not built (deliberately)

* **Notifications** (SMS, voice, email, push). No paid services. The contact page alerts on its own device while open. Web Push (VAPID) is the next step, and it would be shown as "sent to your browser", never as "Meera saw it".
* **Accounts.** A shift is the unit; links expire.
* **Location, motion, phone numbers.** Never sent to the server.
