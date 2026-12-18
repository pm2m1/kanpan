// AWS wiring. The SDK is imported lazily so tests never load it.
// Lambda entry points: lambda.api (HTTP API) and lambda.deadline (Scheduler).

import { createService } from './core.mjs';
import { createDdbStore } from './ddb-store.mjs';
import { handleHttp, jsonLogger } from './http.mjs';

// EventBridge Scheduler one-time schedules: at(yyyy-mm-ddThh:mm:ss) in UTC.
// The deadline worker is asked to run one second after the deadline, because
// a check-in exactly at the deadline is on time.
export function atExpression(ms) {
  const d = new Date(Math.ceil(ms / 1000) * 1000 + 1000);
  return 'at(' + d.toISOString().slice(0, 19) + ')';
}
export const scheduleName = (sessionId, ver) => `kp-${sessionId}-${ver}`;

export function createAwsScheduler({ client, commands, group, targetArn, roleArn }) {
  const { CreateScheduleCommand, DeleteScheduleCommand } = commands;
  return {
    async schedule({ sessionId, ver, at }) {
      await client.send(new CreateScheduleCommand({
        Name: scheduleName(sessionId, ver),
        GroupName: group,
        ScheduleExpression: atExpression(at),
        ScheduleExpressionTimezone: 'UTC',
        FlexibleTimeWindow: { Mode: 'OFF' },
        ActionAfterCompletion: 'DELETE',
        Target: {
          Arn: targetArn,
          RoleArn: roleArn,
          Input: JSON.stringify({ sessionId, ver }),
          RetryPolicy: { MaximumRetryAttempts: 10, MaximumEventAgeInSeconds: 3600 }
        }
      }));
    },
    async cancel({ sessionId, ver }) {
      try {
        await client.send(new DeleteScheduleCommand({ Name: scheduleName(sessionId, ver), GroupName: group }));
      } catch (err) {
        if (!err || err.name !== 'ResourceNotFoundException') throw err;
      }
    }
  };
}

let cached;
async function service() {
  if (cached) return cached;
  const [{ DynamoDBClient }, lib, sch] = await Promise.all([
    import('@aws-sdk/client-dynamodb'),
    import('@aws-sdk/lib-dynamodb'),
    import('@aws-sdk/client-scheduler')
  ]);
  const log = jsonLogger({ fn: process.env.AWS_LAMBDA_FUNCTION_NAME });
  const doc = lib.DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const store = createDdbStore({ client: doc, table: process.env.TABLE_NAME, commands: lib });
  const scheduler = createAwsScheduler({
    client: new sch.SchedulerClient({}),
    commands: sch,
    group: process.env.SCHEDULE_GROUP,
    targetArn: process.env.DEADLINE_FUNCTION_ARN,
    roleArn: process.env.SCHEDULER_ROLE_ARN
  });
  cached = { svc: createService({ store, scheduler, log }), log };
  return cached;
}

export async function api(event) {
  const { svc, log } = await service();
  return handleHttp(event, svc, log);
}

export async function deadline(event) {
  const { svc, log } = await service();
  const result = await svc.deadlineFired(event || {});
  // Embedded metric format: CloudWatch turns this line into a metric for free.
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'Kanpan', Dimensions: [['Result']], Metrics: [{ Name: 'DeadlineFired', Unit: 'Count' }] }] },
    Result: result, DeadlineFired: 1
  }));
  log('info', 'deadline_fired', { sid: event && event.sessionId, result });
  return { result };
}
