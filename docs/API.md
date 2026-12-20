# API

Machine-readable contract: [openapi.yaml](openapi.yaml) (OpenAPI 3.0.3). Routes are in `backend/src/http.mjs`. A test checks that every OpenAPI path routes to a handler.

* **Base:** AWS: `https://<api-id>.execute-api.ap-south-1.amazonaws.com` · local: `http://127.0.0.1:8787/api`. Every route works with or without the `/v1` prefix; the original unprefixed paths are kept for compatibility.
* **Auth:** `Authorization: Bearer <token>`. Tokens are returned once when a shift or team is created and are stored only as SHA-256 hashes. A wrong, missing or revoked token gets **404** (the shift looks absent); an expired shift gets **410**.
* **Roles:** `rider` (rider token), `contact` and `contact2` (their link tokens), `supervisor` (team token). Riders cannot subscribe to or acknowledge alerts. Contacts cannot check in, end or revoke.
* **Limits:** JSON bodies ≤ 2 KB (frames ≤ 16 KB); API Gateway throttle 10 req/s, burst 20; label length ≤ 24.
* **Errors:** `{ "error": "<code>", "message": "<human text>" }`. No stack traces or internals.

## Shifts

| Method & path | Who | Purpose |
|---|---|---|
| `POST /v1/sessions` | anyone | Start a shift. Body: `riderLabel, contactLabel, contact2Label?, intervalMin (1–120), zone?, clothing?, clo?, activity?, lang?, tz?, shareMotion?, team?: {id, code}, shareWithTeam?, startTempC?`. Returns ids, `riderToken`, `contactToken`, `contact2Token?`, `deadline`, `scheduled`, `monitoring`. |
| `GET /v1/sessions/{id}` (alias `/history`) | rider, contacts | Timeline: `state`, `session`, `events[]` (each with `source` and `outcome` where relevant), `monitoring`, `notifications`, `telemetry`, `summary` (rider, after the end). |
| `POST /v1/sessions/{id}/checkins` | rider | Body `{key (8–64 url-safe chars), tappedAt?, feel?: ok\|cold\|very_cold}`. Idempotent per key: a retry returns the original receipt with `status: "duplicate"`. |
| `POST /v1/sessions/{id}/end` | rider | End the shift. Revokes every alert subscription. |
| `POST /v1/sessions/{id}/revoke` | rider | Body `{role: contact\|contact2}`. That link stops working at once. |

`notifications` never contains an email address or a push endpoint. It holds:
* `channels`: which channels this server offers.
* `readiness.contact` and `readiness.contact2`: `{exists, revoked, active[{channel, since}], pending[], failed[]}`. Only `active` counts as "on". An email is `pending` until the provider confirms it and its filter policy matches.
* `latest`: the escalation for the most recent missed deadline, `{ver, dueAt, overdueAt, ackAt, ackRole, resolvedAt, closedBy (receipt|end), closedAt, secondaryAt, escalateAt, exhaustedAt, secondaryBlocked, attempts[{step, role, channel, status, detail, at}]}`. `status` is `sending`, `accepted` (handed to the provider; not proof of display), `retrying`, `failed`, `gone` or `not_sent` (with the reason). A deadline that a check-in found already missed, before any alert could go out, is never listed here.
* `ackWindowMin`, and `mine` (the caller's own subscriptions, contacts only).

Notification events in `events[]` use the outcomes `accepted`, `failed`, `gone`, `no_subscription`, `not_sent`, `exhausted` (retries used up) and `gave_up` (outbox retries used up).

## Telemetry (never a check-in)

| Method & path | Who | Purpose |
|---|---|---|
| `POST /v1/sessions/{id}/heartbeat` | rider | "Page is open" signal, at most once a minute. Body: `sensor, visible, wakeLock`. Reply has `isCheckIn: false`. |
| `POST /v1/sessions/{id}/frames` | rider | ≤ 15 `kanpan.frame.v2` feature frames, at least 4 s apart, only if the shift started with `shareMotion: true`. Server re-classifies with the shared rules. No raw samples are accepted. |
| `GET /v1/sessions/{id}/state` | rider, contacts | Latest heartbeat and motion summary (motion only if shared). |

## Alerts

| Method & path | Who | Purpose |
|---|---|---|
| `GET /v1/notifications/config` | anyone | Which channels this server offers (`webPush.publicKey`, `email`, `local`), the acknowledgement window, consent version. |
| `POST /v1/sessions/{id}/notifications/subscribe` | contact, contact2 | Body `{channel: webpush\|email\|local, consent: true, subscription? (webpush), email? (email), lang?, test?}`. At most 3 per contact. Email waits for the SNS confirmation email. |
| `POST /v1/sessions/{id}/notifications/unsubscribe` | contact, contact2 | Body `{subId}`. |
| `GET /v1/sessions/{id}/notifications` | contact, contact2 | Own subscriptions and their status. |
| `POST /v1/sessions/{id}/acknowledge` (alias `/notifications/acknowledge`) | contact, contact2 | "I've seen this" for the current overdue. Once per overdue; conditional write. |
| `POST /v1/sessions/{id}/notifications/viewed` | contact, contact2 | Recorded when Kanpan is opened from an alert. |

Attempt outcomes: `accepted` (provider took it), `failed`, `gone` (subscription expired), `no_subscription`, `not_sent` (a late check-in or the end arrived first). **Device delivery is never reported**, because Web Push and email give no receipt.

## Environment

| Method & path | Purpose |
|---|---|
| `GET /v1/zones` | Zones of the demonstration city, provider name, attribution. |
| `GET /v1/weather?zone=` | `status` current/stale/stale_refresh_failed/unavailable, `ageMin`, `reading` (temperature, wind, humidity, observedAt, source, kind live/fixture), `windChillC` or `windChillReason`, `attribution` (live data only). |
| `GET /v1/exposure?zone=&clothing=&clo=&activity=&met=&air=&elapsedMin=` | Experimental estimate (see ENVIRONMENT_MODEL.md) plus a disclaimer. Bounds: clo 0.3–4.5, met 40–450, air 0–30 m/s. |
| `GET /v1/waypoints?zone=` | Verified warm places for the zone, other count, source, verification date, staleness, limits. |
| `GET /v1/sessions/{id}/advisory?kind=` | Deterministic message (en/hi) for `checkinRequest`, `overdue`, `environment` or `motion`; optionally rephrased by Bedrock and then verified. |

## Teams

| Method & path | Who | Purpose |
|---|---|---|
| `POST /v1/teams` | anyone | Body `{name, retentionDays (1–90, default 30)}`. Returns `teamId`, `supervisorToken`, `joinCode` once. |
| `GET /v1/teams/{teamId}` (alias `GET /v1/supervisor?team=`) | supervisor | Riders who joined and agreed to share: status, deadlines, heartbeat, escalation, recent events; motion only if the rider shares it. No tokens, contact names or raw data. |
| `GET /v1/teams/{teamId}/analytics?format=csv` (alias `GET /v1/analytics?team=`) | supervisor | Weekly rows per zone × clothing; cells with fewer than 3 distinct riders hidden. |

## Mapping to the endpoint list in the brief

| Brief | Implemented as |
|---|---|
| `POST /v1/frames` | `POST /v1/sessions/{id}/frames` |
| `POST /v1/heartbeat` | `POST /v1/sessions/{id}/heartbeat` |
| `GET /v1/weather`, `GET /v1/exposure`, `GET /v1/waypoints` | as listed |
| `GET /v1/state` | `GET /v1/sessions/{id}/state` |
| `POST /v1/acknowledge` | `POST /v1/sessions/{id}/acknowledge` |
| `POST /v1/notifications/subscribe`, `…/acknowledge` | `POST /v1/sessions/{id}/notifications/…` |
| `GET /v1/history` | `GET /v1/sessions/{id}/history` |
| `GET /v1/supervisor`, `GET /v1/analytics` | as listed with `?team=`, or `/v1/teams/{id}[/analytics]` |

Session-scoped paths keep authorization simple: every request names the shift its token belongs to.

## Local-only

`GET /api/dev/outbox` returns what the local alert sink "sent". It exists only in the local server, and nothing in it reached a person.
