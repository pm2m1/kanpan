# Deploying Kanpan to AWS

The steps below create a small serverless stack in **your** account. Nothing in this repository deploys by itself. You need an AWS account, credentials configured locally, and about 15 minutes.

**Cost guard first.** At hackathon scale this costs well under US$1/month (see the cost table at the end). Still, create a budget alert before deploying (step 0).

## What gets created

| Resource | Why | Notes |
|---|---|---|
| API Gateway HTTP API | 5 routes, CORS, throttling (10 rps, burst 20) | `$default` stage |
| 2 Lambda functions (Node.js 22, arm64, 256 MB) | `ApiFunction` (HTTP), `DeadlineFunction` (Scheduler target) | No reserved concurrency: new accounts often have a limit of 10 |
| DynamoDB table (on-demand, TTL `ttl`, SSE) | Sessions, idempotency keys, timeline events | Items expire ~1 day after the 16 h shift ends |
| EventBridge Scheduler group `<stack>-deadlines` | One one-time schedule per deadline, auto-deleted after it fires | Deleting the stack deletes the group and its schedules |
| IAM role for Scheduler | May invoke only `DeadlineFunction` | `aws:SourceAccount` condition |
| 2 CloudWatch log groups (7-day retention) + 1 alarm | Logs, deadline-worker error alarm | No tokens are ever logged |

## 0. Tools and a budget (Mac)

```sh
brew install awscli aws-sam-cli node
aws --version && sam --version && node --version     # node 20+
# sign in however your account is set up, e.g.:
aws configure sso        # or: aws configure  (never paste keys into chat or commit them)
aws sts get-caller-identity
```

Create a US$5 monthly budget with an email alert: **AWS console → Billing → Budgets → Create budget → Use a template → Monthly cost budget**.

## 1. Test locally first

```sh
git checkout -b feat/aws-live-and-glove-mode   # if you haven't already
node --test                                     # all tests, no packages needed
node backend/local/server.mjs                   # http://localhost:8787
# in a second terminal:
scripts/smoke.sh http://localhost:8787/api
```

Open `http://localhost:8787/#/live`, start a shift with **2 min**, and open the contact link in a private window. To use your phone on the same Wi-Fi, start the server with `HOST=0.0.0.0 node backend/local/server.mjs` and open `http://<mac-ip>:8787/#/live`. Glove mode needs HTTPS on a phone, so test it after step 4.

## 2. Deploy the backend

```sh
cd backend
sam build
sam deploy --guided
#   Stack Name: kanpan
#   AWS Region: ap-south-1        (Mumbai; closest to Indian users. ap-southeast-2 also works)
#   Parameter AllowedOrigin: *     (tighten in step 5)
#   Parameter LogRetentionDays: 7
#   Confirm changes before deploy: y
#   Allow SAM CLI IAM role creation: y
#   Save arguments to samconfig.toml: y
cd ..
API=$(aws cloudformation describe-stacks --stack-name kanpan --region ap-south-1 \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
echo "$API"
scripts/smoke.sh "$API"          # expect: PASS
```

## 3. Point the frontend at it

```sh
printf "window.KANPAN_CONFIG = { api: '%s', backend: 'aws' };\n" "$API" > web/config.js
```

Commit this file only if you're happy for the API address to be public. It's an unauthenticated endpoint by design: every session needs its own random token, and requests are throttled.

## 4. Host the site over HTTPS (Amplify Hosting, manual deploy)

Phone motion sensors and clipboard access need HTTPS.

```sh
(cd web && zip -qr ../kanpan-web.zip .)
APP_ID=$(aws amplify create-app --name kanpan --region ap-south-1 --query app.appId --output text)
aws amplify create-branch --app-id "$APP_ID" --branch-name main --region ap-south-1 >/dev/null
read JOB URL < <(aws amplify create-deployment --app-id "$APP_ID" --branch-name main --region ap-south-1 \
  --query '[jobId,zipUploadUrl]' --output text)
curl -sS -T kanpan-web.zip "$URL"
aws amplify start-deployment --app-id "$APP_ID" --branch-name main --job-id "$JOB" --region ap-south-1 >/dev/null
echo "https://main.$APP_ID.amplifyapp.com"
```

Alternatively, in the console go to **Amplify → Create new app → Deploy without Git** and drop in `kanpan-web.zip`.

## 5. Tighten CORS to your site

```sh
cd backend
sam deploy --parameter-overrides AllowedOrigin=https://main.$APP_ID.amplifyapp.com LogRetentionDays=7
cd ..
```

## 6. Record the demo

* Phone: `https://main.$APP_ID.amplifyapp.com/#/live`, start a shift with **2 min**, then **Share…** the link.
* Laptop: open the link.
* Phone: **Check in**, then turn on airplane mode, tap **Check in** again, and close the browser.
* Wait for the deadline. The laptop shows **Check-in overdue**, recorded by Kanpan's server.
* Phone: turn airplane mode off and reopen the page. One **late check-in** arrives, next to the overdue event.
* Show the proof on AWS: **CloudWatch → Log groups → /kanpan/kanpan/deadline** has a line `"msg":"overdue_recorded","source":"scheduler"`. **DynamoDB → Explore items** shows the `E#…#2O#v…` event. **EventBridge → Schedules → kanpan-deadlines** shows the next pending deadline.

## Observability

CloudWatch Logs Insights, log group `/kanpan/kanpan/api`:

```
fields @timestamp, msg, route, status, ms
| filter level = "error" or status >= 500
| sort @timestamp desc
```

On the deadline group, `filter msg = "overdue_recorded" | stats count() by source` shows how many overdue events came from the scheduler and how many from read-repair. The embedded metric `Kanpan/DeadlineFired` (dimension `Result`) counts recorded, stale, already and ended results.

## Cleanup (removes everything; nothing is kept)

```sh
sam delete --stack-name kanpan --region ap-south-1            # table, functions, API, schedules, roles, logs
aws amplify delete-app --app-id "$APP_ID" --region ap-south-1
aws s3 ls | grep aws-sam-cli-managed-default && echo "SAM's artifact bucket remains; empty and delete it in S3 if you want"
```

## Rollback

* Code: `git checkout main` (this work lives on `feat/aws-live-and-glove-mode`, so nothing on `main` changes until you merge).
* Stack: redeploy a previous commit with `sam build && sam deploy`, or `sam delete` as above.
* Frontend: set `api: ''` in `web/config.js`. The demo and the lab keep working without any backend.

## Cost estimate

These are official on-demand list prices. Regional prices differ slightly; check your region's pricing pages before relying on any figure. The free tiers noted are the always-free or 12-month offers that AWS publishes. Your account may be on the newer credit-based free plan instead.

Assumptions. Hackathon month: 50 shifts of 8 h with 20 check-ins each, and each page (rider and contact) open for 1 h per shift. The contact page polls every 10 s and the rider page every 20 s: about 28k requests. At scale: 1,000 riders on daily 8 h shifts, both pages open all shift: about 130M requests per month. Each poll costs one strongly consistent GetItem plus one Query (≈2 RRU). Each check-in is one 4-item transaction (≈8 WRU).

| Component | Price used | Hackathon month | 1,000 riders, daily |
|---|---|---|---|
| HTTP API | $1.00 / M requests | ~28k → $0.03 | ~130M → ~$130 |
| Lambda | $0.20 / M requests + ~$0.0000133 / GB-s (arm64), ~50 ms at 0.25 GB | ~$0 (free tier) | ~$26 requests + ~$22 duration |
| DynamoDB on-demand | $0.625 / M WRU, $0.125 / M RRU | ~56k RRU + ~8k WRU → ~$0.01 | ~260M RRU + ~4M WRU → ~$35 |
| EventBridge Scheduler | 14M invocations / month free, then $1 / M | ~1k → $0 | ~0.5M → $0 |
| CloudWatch Logs | ~$0.5–0.7 / GB ingested | < 10 MB → ~$0.01 | ~26 GB → ~$16 |
| Amplify Hosting | ~$0.15 / GB served | < 1 GB → ~$0.15 | depends on traffic |
| **Total** | | **≈ $0.20** (likely $0 inside the free tier) | **≈ $230 / month** |

The scale column shows that **polling dominates cost**: about 360 requests per hour per open contact page. The next step before any real pilot is to cut that traffic: a 30 s poll while the status is OK, ETags, or a WebSocket or Web Push channel. Everything else is cents.
