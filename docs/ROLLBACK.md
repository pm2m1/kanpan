# Rollback and cleanup

Nothing has been deployed. These steps apply after someone runs [DEPLOY.md](DEPLOY.md).

## Roll back code (no AWS involved)

All of this work sits uncommitted on `feat/kanpan-complete-platform`, and `main` is untouched. To compare or return:

```sh
git status
git diff --stat                     # what changed
git stash push -u -m kanpan-platform  # set aside everything (recover with: git stash pop)
```

Do not use `git reset --hard` or `git clean` unless you mean to lose the work.

## Roll back a deployed stack

* **Bad application code:** check out the previous commit and redeploy.
  ```sh
  git checkout <good-commit> -- backend
  cd backend && sam build && sam deploy
  ```
  DynamoDB data is kept. Items written by the newer version keep working: new fields are optional, and every read tolerates missing fields.
* **Bad parameter:** `sam deploy --parameter-overrides Name=value` with the old value.
* **Stack update failed:** CloudFormation rolls back automatically. If it is stuck in `UPDATE_ROLLBACK_FAILED`, use `aws cloudformation continue-update-rollback --stack-name kanpan` after fixing the cause.
* **Frontend only:** in Amplify, redeploy the previous zip. To run the site with no backend at all, set `window.KANPAN_CONFIG = { api: '' }` in `web/config.js`; the demo and the evidence lab keep working.
* **Turn features off without a code change:**
  * `EnableEmailNotifications=false` removes the SNS topic;
  * empty `Vapid*` disables Web Push;
  * empty `BedrockModelId` disables Bedrock;
  * `EnableWeatherPolling=false` stops polling.

## In-flight shifts during a rollback

Pending one-time schedules carry only `{kind, sessionId, ver}`. Every handler version since the first ignores stale or unknown jobs and records nothing. A rollback therefore cannot produce duplicate overdue events. At worst, a timer created by the newer version is ignored by the older one, and the sweeper records the overdue instead (`source = sweeper`).

## Delete everything

```sh
sam delete --stack-name kanpan --region ap-south-1
```

This deletes the table (all shifts), functions, API, schedule group and its schedules, the DLQ, the SNS topic and its subscriptions, roles, log groups and alarms. Then:

```sh
aws amplify list-apps --region ap-south-1          # find the app id
aws amplify delete-app --app-id <id> --region ap-south-1
aws s3 ls | grep aws-sam-cli-managed-default        # SAM's artifact bucket: empty and delete it if you no longer use SAM
```

Check **Billing → Bills** after a day for anything left running.
