# Deploying Kanpan to AWS

**Kanpan has not been deployed.** These steps are for the account owner to run when they decide to. Nothing in this repository deploys by itself. You need an AWS account, your own credentials, and about 20 minutes. Read [COST.md](COST.md) and [SECURITY.md](SECURITY.md) first, and [ROLLBACK.md](ROLLBACK.md) for undoing it.

## What gets created (`backend/template.yaml`)

| Resource | Why |
|---|---|
| API Gateway HTTP API | all routes, CORS for `AllowedOrigin`, throttle 10 req/s (burst 20) |
| `ApiFunction` (`<stack>-api`) and `DeadlineFunction` (`<stack>-worker`): Node.js 22, arm64, 256 MB, no reserved concurrency | HTTP handler; Scheduler target for deadlines, escalations, heartbeat checks, sweep and weather |
| DynamoDB table (on-demand, TTL attribute `ttl`, encrypted at rest; point-in-time recovery off to keep costs and retention minimal) | shifts, receipts, events, subscriptions, teams |
| Scheduler group `<stack>-deadlines`, one-time schedules (deleted after they run, 10 retries / 1 h, DLQ) | independent deadline timers |
| Schedules `<stack>-sweeper` (every `SweepRateMinutes`, default 1) and `<stack>-weather` (only if `EnableWeatherPolling=true`) | backup check for shifts whose timer could not be created; zone weather refresh |
| SQS `ScheduleDLQ` | schedules that could not invoke the worker |
| IAM `SchedulerRole` | may invoke only the worker function |
| SNS topic `ContactEmailTopic` (only if `EnableEmailNotifications=true`) | contact email alerts (double opt-in, filter policy per shift) |
| Log groups `/kanpan/<stack>/api` and `/kanpan/<stack>/deadline` (`LogRetentionDays`, default 7) | structured logs, no tokens |
| Alarms: worker errors, DLQ not empty, API throttling | operations |

Parameters:
* `AllowedOrigin`, `AppOrigin` — your site's origin, e.g. `https://main.<appid>.amplifyapp.com`.
* `LogRetentionDays`, `SweepRateMinutes`.
* `EnableWeatherPolling`, `WeatherRateMinutes`.
* `EnableEmailNotifications`.
* `VapidPublicKey`, `VapidPrivateKey`, `VapidSubject` — Web Push; leave empty to disable.
* `BedrockModelId` — empty disables Bedrock.

## 0. Tools, sign-in and a budget (Mac)

```sh
brew install awscli aws-sam-cli node
aws --version && sam --version && node --version   # node 22+
aws configure sso                                  # or your usual method; never commit keys
aws sts get-caller-identity
```

Create a monthly budget with an email alert first: **Billing → Budgets → Create budget → Monthly cost budget**.

## 1. Test everything locally

```sh
node --test --test-timeout=60000
node scripts/sw-version.mjs --check    # the offline shell's cache name matches its contents
node scripts/demo-local.mjs            # real-time local run of the whole scenario (about 2 min)
node backend/local/server.mjs          # http://localhost:8787
scripts/smoke.sh http://localhost:8787/api
```

## 2. Optional: Web Push keys

```sh
node -e "import('./backend/src/webpush.mjs').then(m => console.log(m.generateVapidKeys()))"
```

Keep the private key out of Git. The template passes it as a `NoEcho` parameter into a Lambda environment variable. Before production, move it to SSM Parameter Store or Secrets Manager (SECURITY.md).

## 3. Deploy the backend

```sh
cd backend
sam validate --lint && sam build
sam deploy --guided
#   Stack name: kanpan     Region: ap-south-1
#   AllowedOrigin / AppOrigin: '*' for now (tightened in step 5)
#   EnableEmailNotifications: false unless you will confirm SNS emails
#   WeatherProvider: fixture (labelled demonstration weather) | open-meteo (live; non-commercial terms) | none
#   EnableWeatherPolling: false (Open-Meteo's free API is for non-commercial use)
#   Vapid*: from step 2, or empty
#   BedrockModelId: empty (enable only after reading docs/DECISIONS.md D-11, and model access in the console)
cd ..
API=$(aws cloudformation describe-stacks --stack-name kanpan --region ap-south-1 \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
scripts/smoke.sh "$API"
```

## 4. Point the frontend at it and host it over HTTPS

```sh
printf "window.KANPAN_CONFIG = { api: '%s', backend: 'aws' };\n" "${API%/}/v1" > web/config.js
(cd web && zip -qr ../kanpan-web.zip .)
```

Amplify Hosting → **Create new app → Deploy without Git** → upload `kanpan-web.zip`. HTTPS is required for motion sensors, the service worker, Web Push and the clipboard.

Add these response headers for all paths (Amplify → Hosting → Custom headers). Replace the API origin with yours. These match the local server's headers. Only the backend calls the weather provider, so the page needs no third-party `connect-src`:

```yaml
customHeaders:
  - pattern: '**'
    headers:
      - key: Content-Security-Policy
        value: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://<api-id>.execute-api.ap-south-1.amazonaws.com; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
      - key: Referrer-Policy
        value: no-referrer
      - key: X-Content-Type-Options
        value: nosniff
      - key: Permissions-Policy
        value: "geolocation=(), microphone=(), camera=(), accelerometer=(self), gyroscope=(self)"
      - key: Strict-Transport-Security
        value: max-age=31536000
  - pattern: 'sw.js'
    headers:
      - key: Cache-Control
        value: no-cache
```

`sw.js` must not be cached by the CDN or browsers would keep an old service worker. Its `VERSION` is a fingerprint of the shell (`node scripts/sw-version.mjs`), so each change to the shell ships under a new cache name.

## 5. Tighten CORS

```sh
cd backend
sam deploy --parameter-overrides AllowedOrigin=https://main.<appid>.amplifyapp.com AppOrigin=https://main.<appid>.amplifyapp.com
cd ..
```

(`sam deploy` keeps the other saved parameters.)

## Pre-flight checklist (before the first `sam deploy`)

* Concurrency: the template sets no reserved concurrency (the account allows 10 in total). Check **Service Quotas → Lambda → Concurrent executions** in ap-south-1 before deploying.
* Region support: EventBridge Scheduler, HTTP APIs, DynamoDB TTL and SNS are available in ap-south-1. Amazon Bedrock model availability varies by region: keep `BedrockModelId` empty unless the model is listed there.
* `AllowedOrigin`: `*` only for the first deploy; set the real origin in step 5.
* `EnableEmailNotifications`: leave `false` unless you accept the shared-topic limit in SECURITY.md.
* `VapidPrivateKey`: a `NoEcho` parameter, but it ends up as a Lambda environment variable (SECURITY.md).
* Alarms (DLQ, worker errors, API throttles, notification problems) notify nobody unless you pass `OperatorAlarmTopicArn` (an SNS topic you already watch). Without it, check them in the CloudWatch console.

## 6. Collect the evidence

Follow [AWS_EVIDENCE.md](AWS_EVIDENCE.md). The key proof is a deadline log line with `"msg":"overdue_recorded"` and `"source":"scheduler"`, recorded while no page was open.

## Observability

Logs Insights on `/kanpan/kanpan/deadline`:

```
fields @timestamp, msg, source, lagMs
| filter msg = "overdue_recorded"
| stats count() by source
```

`source` tells you who recorded each overdue: `scheduler` (the independent timer), `sweeper` (the backup check), `read` (a page read, i.e. read-repair), `checkin` (a late check-in found it first) or `end`. Only `scheduler` proves that EventBridge Scheduler ran.

On `/kanpan/kanpan/api`: `filter level = "error" or status >= 500`.

## Cleanup

See [ROLLBACK.md](ROLLBACK.md).
