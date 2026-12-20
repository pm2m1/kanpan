# AWS evidence

**Status: none collected. Kanpan has not been deployed.** Everything below is a plan. When evidence exists, it goes in the table at the end, with dates. Never paste tokens, account ids or email addresses into it.

What exists today is **local** evidence only: the same handler code runs on Node timers instead of EventBridge Scheduler and an in-memory store instead of DynamoDB ([results/local-demo.txt](results/local-demo.txt)). It is not evidence that AWS works.

## What has to be shown, and how

| # | Claim | Evidence to capture | Where |
|---|---|---|---|
| A1 | The stack deploys from the template | `sam deploy` output ending in "Successfully created/updated stack" | terminal |
| A2 | The independent timer fires with no page open | log line `"msg":"overdue_recorded"` with `"source":"scheduler"` and a `lagMs` of a few seconds. Both browser tabs must be closed beforehand (note the time) | CloudWatch Logs `/kanpan/kanpan/deadline` |
| A3 | It was the schedule, not a page | `stats count() by source` over the demo window shows `scheduler`. A `read` entry would mean a page read did it (read-repair), which **does not count** | Logs Insights |
| A4 | The timer exists before it fires | the pending `kp-<sid>-<ver>` schedule in the `kanpan-deadlines` group, and its absence afterwards (`ActionAfterCompletion: DELETE`) | EventBridge → Schedules |
| A5 | Exactly one late receipt | the timeline: one `received` event with `late: true`, the `overdue` event still present before it | app + DynamoDB Explore items |
| A6 | Alert accepted by the provider | event `notification` with outcome `accepted` and channel `webpush` or `email`. "Accepted" means the push service or SNS took it, not that a person saw it | app timeline; log line `"msg":"notification"` with `outcome` |
| A7 | Alert received on a device (if configured) | a phone or email screenshot with time visible, taken by the contact, crop out addresses | contact's device |
| A8 | Degraded path | temporarily remove `scheduler:CreateSchedule` in a **test** stack, start a shift, and see `monitoring_degraded` plus an overdue with `source = sweeper`; restore the permission | logs + timeline |
| A9 | Alarms are wired | the alarm list with state OK / INSUFFICIENT_DATA | CloudWatch → Alarms |
| A10 | Cost | Cost Explorer for the test days | Billing |
| A11 | The sweeper's key condition is accepted by DynamoDB | no `ValidationException` from the sweep function over a day; a `SWEEP` item processed (`sweep` log line with `found > 0` after the degraded test in A8) | CloudWatch Logs |
| A12 | Outbox recovery on the real service | in a **test** stack, set the worker's Web Push endpoint to fail (e.g. a contact subscribes, then revokes push permission in the browser), let an overdue happen, and see `recorded_notify_deferred` or a `notification` event with outcome `failed`/`gone` followed by a recorded retry or `gave_up`. No entry may stay in `SWEEP` past its retries | logs + DynamoDB `SWEEP` items |
| A13 | Late check-in after an accepted alert | one `notification` step `resolution` per alerted role after the late `received` event | app timeline |
| A14 | Email confirmation and isolation (only if email is enabled) | a subscription stays `pending` until confirmed; after confirming, `GetSubscriptionAttributes` shows the filter policy `{sid, role}`. Wait 15 minutes before testing a second shift on the same topic | app + SNS console |

None of A1–A14 has been done. Local tests and the browser runs (VALIDATION.md) are LOCAL evidence only.

## Rules

* Do not edit, fabricate or "recreate" log lines or screenshots. If a step failed, record that it failed.
* A local transcript, a simulation or the presentation mode must never be shown as AWS evidence.
* Read-repair (`source = read`) is correct behaviour, but it is not proof that EventBridge ran.
* If the timer was late (large `lagMs`), report the number.

## Evidence log

| Date | Item | Result | Link / file |
|---|---|---|---|
| — | — | not yet deployed | — |
