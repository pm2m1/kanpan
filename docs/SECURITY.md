# Security and reliability review

A defensive review of Kanpan's own code (Phase 17), done locally. Nothing was tested against external systems. Findings marked **fixed** have a regression test.

## Model

| Role | Holds | Can |
|---|---|---|
| Rider | rider token (192-bit, in the shift link fragment and localStorage) | check in, heartbeat, frames, end, revoke links, read timeline |
| Contact / second contact | own link token (192-bit) | read timeline/state, subscribe/unsubscribe own alerts, acknowledge, mark viewed |
| Supervisor | team id (96-bit) + supervisor token (192-bit) | read members who consented, analytics |
| Joining rider | team join code (72-bit) | attach their own shift to the team (with consent) |
| Scheduler | IAM role allowed to invoke only the deadline worker | fire deadline / escalation / heartbeat jobs |

* Tokens are random (`crypto.randomBytes`), returned once, stored as SHA-256 hashes and compared in constant time.
* A wrong, revoked or missing token gets 404 ("no such shift"). An expired shift gets 410. Role checks are in the service layer, not the UI.
* Session ids are unguessable (96-bit). Knowing one grants nothing without a token. The supervisor dashboard needs both team id and token: nothing is reachable from a guessable id.

## Checklist

| Area | Finding | Status |
|---|---|---|
| Session authorization | per-shift tokens; rider vs contact enforced per route; cross-shift token use → 404 (tested) | OK |
| Role separation | contacts cannot check in/end/revoke; riders cannot subscribe or acknowledge; supervisors see no tokens, contact names or raw motion (tested) | OK |
| Token expiry | 16 h access; 410 after; TTL deletion later | OK |
| Revocable links | `POST /revoke` invalidates the contact hash immediately and revokes their subscriptions (tested) | OK |
| Token logging | structured logger drops any field matching `token|secret|authorization|endpoint|auth|p256dh|email|key`; shift ids truncated to 6 chars (tested) | OK |
| Sensitive URLs | tokens only in `#fragment`; alert notification URLs contain only `sid`, never a token; the click is mapped to a stored link on the device (tested) | OK |
| Local persistence | rider token and outbox in localStorage: anyone with the unlocked phone can see them. Accepted: the same is true of any logged-in app; "Forget this shift" and End clear it | accepted, documented |
| Watch links | contact links opened from alerts kept for 24 h in localStorage | accepted, documented |
| Supervisor token | sessionStorage only | OK |
| Service-worker cache | public shell + `config.js` only; API, POST, other origins and unknown paths never cached (tested) | OK |
| Data minimisation | see PRIVACY.md | OK |
| Notification consent | explicit consent flag + version stored; email via SNS double opt-in; max 3 subscriptions per contact | OK |
| Sensor consent | sensor starts only on a button press; motion upload needs a separate opt-in at the start | OK |
| Input validation | body ≤ 2 KB (frames 16 KB); labels ≤ 24 chars; keys `[A-Za-z0-9_-]{8,64}`; enums for zone/clothing/activity/channel/feel; numeric bounds | OK |
| Resource limits | ≤ 400 events per shift; ≤ 15 frames per batch, ≥ 4 s apart; ≤ 50 team members listed; ≤ 3 alert subscriptions per contact | OK |
| Heartbeat writes | every heartbeat was a DynamoDB write, with no spacing | **fixed**: an unchanged heartbeat within 15 s is acknowledged but not stored; a changed sensor/visibility state is always stored (`platform.test.mjs`) |
| Web Push endpoint (SSRF) | any `https:` URL was accepted, so the Lambda could be made to POST to an arbitrary host | **fixed**: IP literals, ports, credentials, single-label and private-looking names rejected; on AWS only the browser push services (FCM, Mozilla, Apple, WNS) are allowed (`platform.test.mjs`) |
| Abuse prevention | API Gateway throttle 10 req/s, burst 20 (stage-wide, not per client). No per-IP limit and no CAPTCHA on `POST /sessions` or `/teams`: one client can use the whole budget or create many shifts. Each costs a few DynamoDB writes and expires. AWS WAF **cannot attach to an HTTP API**; a per-IP rate rule needs CloudFront (with WAF) in front of the API, or a REST API | **open** (documented) |
| CORS | `AllowOrigins: [AllowedOrigin]` parameter (the app's origin); local server uses `*` and binds 127.0.0.1 by default | OK |
| Local dev outbox | `/api/dev/outbox` (rider labels and session ids from the local sink) was readable by any device on the LAN when run with `HOST=0.0.0.0` | **fixed**: loopback callers only (`platform.test.mjs`) |
| IAM scope | API function and worker: only `GetItem/PutItem/UpdateItem/DeleteItem/Query/ConditionCheckItem` on the one table (no Scan, no Batch\*, replacing `DynamoDBCrudPolicy`; a test derives the list from `ddb-store.mjs`), `scheduler:CreateSchedule/DeleteSchedule` on the Kanpan group, `iam:PassRole` for the scheduler role only, `sns:Subscribe/Unsubscribe/Publish/GetSubscriptionAttributes` on the one topic (worker: no Subscribe), optional `bedrock:InvokeModel` on one model ARN. Scheduler role: `lambda:InvokeFunction` on the worker only (tested from the template) | OK |
| Secrets | `VapidPrivateKey` is a `NoEcho` parameter but ends up as a plain Lambda environment variable, visible to anyone with `lambda:GetFunctionConfiguration` | **open**: move to SSM Parameter Store (SecureString) or Secrets Manager before production |
| Notification integrity | pending email never counted; confirmation and filter policy checked with `GetSubscriptionAttributes` before counting and before each send; one contact cannot remove another's alerts (404); secondary checked for existence and revocation; accepted ≠ shown ≠ acknowledged in every screen and event; retry exhaustion logged and alarmed (`NotificationProblemsAlarm`); notification failures never delete events (all tested) | OK |
| Shared SNS topic | email uses one topic with a per-subscription filter policy `{sid, role}`. AWS states filter-policy changes can take **up to 15 minutes** to propagate, so a newly confirmed address could briefly receive another shift's email. Kanpan checks the stored policy before counting an address, but cannot observe propagation | **open**: email is off by default (`EnableEmailNotifications=false`); a per-shift topic or an email API with per-message recipients is the fix |
| Notification outbox | state change and notification work in one transaction; recovery via sweeper with lease, retry count and give-up event (tested with injected failures at every write) | OK |
| DynamoDB retention | TTL on every shift item; team summaries per team setting; team record 1 year | OK |
| Transactions | check-in = conditional transaction (receipt-if-absent + deadline bump); overdue = conditional on `deadlineVer`/`overdueVer`; ack and alert attempts are put-if-absent | OK (tested incl. 40 random interleavings) |
| Duplicate suppression | idempotency key per check-in; one overdue per version; one alert per target per step; one ack per version | OK |
| Scheduler configuration | one-time `at()` schedules, `ActionAfterCompletion: DELETE`, retry 10 attempts / 1 h, SQS DLQ with alarm; worker named statically so the role can reference it without a cycle (tested) | OK |
| Early or stale jobs | early fire → waits ≤ 8 s or re-arms under a new name; old version → no-op | OK (tested) |
| Notification dedup | attempt record per (version, step, target) put-if-absent; Web Push `topic` replaces an unseen older alert | OK |
| Storage failures (browser) | quota, disabled, private mode, corruption → the UI says "not saved" instead of "saved" (tested) | OK |
| Time zones | server stores UTC ms; the rider's IANA zone (validated) only for phrasing; ISO weeks for analytics | OK |
| Clock manipulation | deadlines use the server clock only; a phone `tappedAt` more than 2 min in the future, or before the shift, is discarded and flagged | OK (tested) |
| Network interruption | outbox with idempotent retries, capped exponential backoff (2, 4, 8, 15, 30 s) plus an immediate retry when the browser reports it is back online, adoption across tabs (tested + browser run) | OK |
| Concurrency limit (10) | no reserved concurrency; API ≈ 50–150 ms per request, worker ≈ 100–300 ms; 10 concurrent executions ≈ 30–100 requests/s, far above the 10 req/s throttle. Sweep and weather run once a minute or less | OK (estimate, not measured on AWS) |
| Dependencies | runtime: AWS SDK v3 clients only (provided by Lambda, pinned in package.json); Web Push uses `node:crypto` | OK |
| Content injection | every string from the server, a file or the user is escaped (`esc`) or set with `textContent`; only numbers and fixed strings are interpolated raw into `innerHTML` (all 28 uses reviewed) | OK (reviewed) |
| Bedrock output | optional rephrasing must keep every number and required phrase and avoid banned words, else the deterministic text is used (tested with mocked responses) | OK |

## Reliability properties (tested locally)

* A persisted check-in is never reported as "received" unless the server answered. "Saved on this phone" appears only if storage succeeded.
* A failed schedule creates a durable `monitoring_degraded` event and a sweep item. The sweeper (every minute) records overdue with `source = sweeper` even if no page is opened.
* Read-repair records `source = read` and is never presented as Scheduler evidence.
* A late receipt and the worker can arrive in either order; the outcome is one overdue event and one receipt.
* After a crash between "alert attempt recorded" and "provider called", the retry sees the attempt in `sending` and finishes it once.

## Not reviewed

Penetration testing, a dependency audit beyond the lockfile, the hosting layer (Amplify/CloudFront headers, CSP), and anything on a deployed stack.

**Recommended before any public deployment:**
* CSP and security headers at the host (exact values in DEPLOY.md step 4);
* VAPID private key read at runtime from SSM Parameter Store (SecureString) or Secrets Manager. CloudFormation dynamic `ssm-secure` references are not supported for Lambda environment variables, so this is a code change, not a template change;
* CloudFront + WAF rate rule in front of the API (WAF does not attach to HTTP APIs);
* `AllowedOrigin` set to the real app origin (the default `*` is safe from credential theft because no cookies are used, but it lets any site call the API);
* point-in-time recovery on the table;
* a CloudWatch alarm on API 5xx (throttle, DLQ, error and notification-problem alarms exist).
