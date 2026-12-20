# Cost and capacity estimate

**This is an estimate, not a bill.** Nothing has been deployed, so no figure here is measured.
* Prices are approximate public on-demand list prices as known at the time of writing, mostly us-east-1. They were **not re-verified for ap-south-1 on 20 Dec 2026**. Use the AWS Pricing Calculator before relying on them.
* Request counts come from the code: the polling intervals in `web/live-ui.js` and `web/shift-ui.js`.
* Durations (≈ 100 ms per API call, ≈ 200 ms per worker call at 256 MB) are assumptions.

## What one 8-hour shift generates (30-minute check-in interval)

| Source | Rate (from code) | Per shift |
|---|---|---|
| Rider page timeline refresh | every 20 s while open | 1,440 |
| Contact page refresh | every 10 s while open | 2,880 |
| Heartbeat | every 60 s while the rider page is open | 480 |
| Motion feature batches (only with consent) | every 10 s (≈ 5 frames per batch) | 2,880 |
| Check-ins | 1 per interval | 16 |
| Weather + exposure | at most every 5 min | 192 |
| Worker invocations (Scheduler) | heartbeat check every 4 min; deadline only if missed | ≈ 122 |

**Frames: one per second vs. batching.** The DSP makes one feature frame per 2 s window (50 % overlap of 4 s). Uploading each frame alone would be 14,400 requests per shift. Batching every 10 s gives 2,880 requests. The server keeps only the latest summary (one overwritten item) and an event when a pattern episode starts, so DynamoDB storage does not grow with frames. Raw samples are never uploaded. Battery: one small HTTPS request per 10 s while the screen is on. The bigger costs are the screen (Wake Lock) and the sensor itself. **Not measured on a phone.**

## Monthly estimate: 100 riders × 22 shifts = 2,200 shifts

| Scenario | Requests/shift | API GW | Lambda | DynamoDB | Logs | **Total/month** |
|---|---|---|---|---|---|---|
| Worst case: both pages open all shift, motion shared | 7,891 | $17.4 | $11.0 | $13.5 | $3.5 | **≈ $46** |
| Both pages open, no motion sharing | 5,011 | $11.0 | $7.1 | $4.8 | $2.3 | **≈ $25** |
| Typical: rider page open, contact looks 10 % of the time | 2,419 | $5.3 | $3.6 | $2.7 | $1.1 | **≈ $13** |

Assumed prices: HTTP API $1.00 per million requests. Lambda $0.20 per million requests plus $0.0000166667 per GB-s (the x86 price; the functions run on arm64, about 20 % cheaper per GB-s, so this is conservative). DynamoDB on-demand $0.625 per million write units and $0.125 per million read units; a timeline read is assumed to cost 3 read units. CloudWatch Logs $0.50 per GB ingested, at 400 B per line.

**Fixed or near-zero:**
* EventBridge Scheduler: ≈ 270k invocations per month, inside the 14 million free tier.
* Sweeper: one invocation a minute, ≈ $0.07 per month. Each sweep is one `Query` on the small `SWEEP` partition.
* Notification outbox: one extra item written and deleted per missed deadline, late check-in or end (a few write units each). Negligible next to polling.
* SQS DLQ, alarms: a few dollars at most. Three CloudWatch alarms cost about $0.10 each per month.
* DynamoDB storage: shifts expire, so well under 1 GB.
* SNS email: $2 per 100,000 emails after the free tier; alerts are rare.
* Web Push: free, sent by the Lambda.
* Weather polling: off by default. When on, about 7 zones × 96 polls a day, plus Lambda time. Open-Meteo's free tier is **non-commercial only**.
* Bedrock: off by default. If enabled, one short call per advisory request; price per model.
* Amplify Hosting: build minutes plus GB served for a ~1 MB static site; small.
* Free tiers (Lambda 1M requests and 400k GB-s; DynamoDB 25 GB) would absorb most of the "typical" case in an account still in its free period.

## Capacity with 10 concurrent Lambda executions

* **Lambda concurrency is not the binding limit.** In the worst case, 100 simultaneous shifts make about 27 requests/s. At about 0.1 s each, that is about 3 concurrent executions.
* **The API throttle is binding.** The stage throttle is 10 requests/s (burst 20). That supports about 36 worst-case shifts at once, or about 120 "typical" shifts.
  * Beyond that, requests get HTTP 429. The rider's outbox retries check-ins, so they are delayed, not lost. Contact refreshes are simply delayed.
* To scale, raise the throttle (e.g. 40 req/s ≈ 4 concurrent executions) and slow contact polling when a contact has Web Push enabled. Both are configuration changes, measured after deployment.
* **Escalation spikes.** Each overdue alert is a single invocation that sends ≤ 3 subscriptions per contact, so 10 concurrent executions are ample.

## Cost controls already in the design

* No provisioned capacity, NAT gateways or always-on compute.
* One-time schedules delete themselves after they run.
* Logs are kept for 7 days by default.
* Throttling at the API.
* TTL on every shift item.
* Motion uploads are opt-in and batched.
