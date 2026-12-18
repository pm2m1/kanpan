# Kanpan · कंपन

**A check-in for winter night shifts that keeps its deadline off your phone.**

A parked delivery rider or security guard taps **Check in**. A local server or a deployed AWS stack holds the deadline. If nothing arrives in time, the server records it, even if the phone's battery has died in the cold, the signal has dropped or the browser was closed. The rider's chosen contact opens one link and sees *received*, *overdue* and *unknown*, kept apart. No location, phone numbers or accounts.

WeMakeDevs × AWS Winter Hacks 2026.

| | What it is | Status |
|---|---|---|
| **Live shift** `#/live`, `#/watch/…` | A real rider and contact on two devices. Deadlines are kept by the Kanpan service. | Works against the local server; AWS stack builds and lints. **You deploy it** (`docs/DEPLOY.md`) |
| **Glove mode** | Experimental triple-knock preview. Motion never sends a receipt. | Tested on synthetic, held-out scenes. **Not yet measured on real phones** (`docs/SIGNAL.md`) |
| **Demo** `#/rider`, `#/contact` | The same story with fictional people and a simulator, offline, from `file://` | Works |
| **Motion lab** `#/lab` | Why 3 Hz reads as 6 Hz, and the knock detector's view | Works |

**Not a safety device.** Kanpan sends no SMS, calls or push messages. It never claims anyone is safe, cold or shivering.

## Run it

```sh
open web/index.html                 # demo + lab, no server, works offline
node backend/local/server.mjs       # + live shifts, in memory: http://localhost:8787/#/live
node --test                         # all tests (Node 20+, no packages)
node tools/knock-eval.mjs           # knock detector evaluation table (~1 min)
```

AWS deployment, cost, cleanup and rollback: **[docs/DEPLOY.md](docs/DEPLOY.md)**.

## Three-minute demo (sound off)

1. Phone: `#/live`, start a shift with **2 min**, and **Share…** the link to a laptop.
2. Phone: **Check in**. Both screens show it, and the laptop says "Updated … from Kanpan".
3. Phone: airplane mode on, **Check in** again: **Not received yet** (saved on this phone). Close the browser.
4. The deadline passes. The laptop shows **Check-in overdue**, recorded by the server with no phone involved. Show the CloudWatch log line and the DynamoDB item.
5. Phone: airplane mode off, reopen. **Exactly one** late check-in arrives, next to the overdue event.
6. Phone: turn on **Glove preview** while parked. A detected pattern requires a separate button press to check in.
7. Lab: the knock detector refusing to listen while "walking", and the 3 Hz → 6 Hz trap it avoids.

## How it works

```
Rider phone ── outbox (localStorage, key fixed at tap) ── POST /checkins ──┐
Contact ────────────────────────────────────────────── GET /sessions/{id} ─┤
                            API Gateway HTTP API ─► Lambda ─► DynamoDB ◄─────┘
                                                      │ one-time schedule per deadline
                                   EventBridge Scheduler ─► Lambda: record overdue once
```

The hard part is the race between a late check-in and the deadline worker. Both, plus read-repair, write conditionally on a version pair, so the history comes out identical in either order. See [docs/aws-adapter.md](docs/aws-adapter.md).

## Tests

`node --test` runs 59 tests:

* demo model (13)
* backend (24): idempotency, concurrent duplicates, both race orders plus 40 random interleavings, read-repair, auth, expiry, clock manipulation, validation, HTTP layer, DynamoDB transaction mapping, Scheduler expression, local server over real HTTP
* live client model (9), including the full demo against the real service code
* knock detector (7) and preview isolation (1)
* motion lab (5)

`tools/e2e_live.py` runs the demo in two real browsers against the local server.

## Files

```
web/               static site (no build, no dependencies)
  index.html         all screens, hash-routed
  checkin.js         demo model            demo-store.js / checkin-ui.js  demo screens
  live-model.js      live outbox + views   live-ui.js                     live screens
  knock.js           knock detector        knock-sim.js                   seeded sensor simulator
  motion.js lab.js chart.js site.js app.js config.js styles/
backend/           SAM template, Lambda code (core.mjs is AWS-free), local server
tests/             node:test suites
tools/             knock-eval.mjs, e2e_live.py
scripts/smoke.sh   API smoke test (local or deployed)
docs/              DEPLOY, aws-adapter, SIGNAL, DESIGN, REVIEW
```

## Privacy

Kanpan stores the two names you type, check-in times, the phone-reported tap time (if plausible), idempotency keys and SHA-256 hashes of the two access tokens. Access expires after 16 hours. DynamoDB items become eligible for asynchronous TTL deletion 24 hours later. Local development data lives in memory until shutdown. Motion is processed in the browser and never sent.
