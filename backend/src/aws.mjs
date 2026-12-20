// AWS wiring. The SDK is imported lazily so tests never load it.
// Lambda entry points:
//   api      API Gateway HTTP API (payload v2)
//   deadline the worker: one-time timers (deadline, escalation, heartbeat)
//            and the recurring sweeper. The name is kept for compatibility.

import { createService } from './core.mjs';
import { createDdbStore } from './ddb-store.mjs';
import { handleHttp, jsonLogger } from './http.mjs';
import { createPlatform } from './platform.mjs';
import { createWebPushChannel, PUSH_SERVICE_HOSTS } from './webpush.mjs';
import { createBedrockRephraser } from './advisory.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Weather = require('./shared/weather.cjs');

// SNS email channel. One topic; each subscription carries a filter policy
// {sid, role}, so a publish reaches only that shift's confirmed contacts.
// SNS sends its own confirmation email; nothing is delivered until the
// recipient confirms. Email bodies never contain access tokens.
//
// Known limit (why email is off by default): AWS documents that filter
// policy additions and changes can take up to 15 minutes to propagate. On a
// shared topic Kanpan cannot prove that a newly confirmed subscription never
// receives another shift's message in that window. See docs/SECURITY.md.
export function createSnsEmailChannel({ client, commands, topicArn }) {
  if (!topicArn) return null;
  const { SubscribeCommand, PublishCommand, UnsubscribeCommand, GetSubscriptionAttributesCommand } = commands;
  const sameList = (v, x) => Array.isArray(v) && v.length === 1 && v[0] === x;
  return {
    name: 'email',
    // Reconciles one subscription with SNS: 'pending' until the recipient
    // confirms, 'confirmed' only if the filter policy is exactly this shift
    // and role, 'misconfigured' otherwise, 'gone' if SNS no longer has it
    // (e.g. the recipient used the unsubscribe link).
    async status(ref, { sid, role } = {}) {
      if (!ref || !/^arn:aws/.test(ref) || !GetSubscriptionAttributesCommand) return 'pending';
      let a;
      try { a = ((await client.send(new GetSubscriptionAttributesCommand({ SubscriptionArn: ref }))) || {}).Attributes || {}; }
      catch (err) { if (err && /NotFound/.test(String(err.name))) return 'gone'; throw err; }
      if (a.PendingConfirmation === 'true') return 'pending';
      let fp = null;
      try { fp = JSON.parse(a.FilterPolicy || 'null'); } catch { fp = null; }
      const scopeOk = !a.FilterPolicyScope || a.FilterPolicyScope === 'MessageAttributes';
      if (!fp || !scopeOk || Object.keys(fp).length !== 2 || !sameList(fp.sid, sid) || !sameList(fp.role, role)) return 'misconfigured';
      return 'confirmed';
    },
    async subscribe({ sid, role, email }) {
      const r = await client.send(new SubscribeCommand({
        TopicArn: topicArn, Protocol: 'email', Endpoint: email, ReturnSubscriptionArn: true,
        Attributes: { FilterPolicy: JSON.stringify({ sid: [sid], role: [role] }), FilterPolicyScope: 'MessageAttributes' }
      }));
      return { ref: r.SubscriptionArn };
    },
    async send({ sid, role }, message) {
      try {
        const r = await client.send(new PublishCommand({
          TopicArn: topicArn, Subject: String(message.title).slice(0, 99), Message: message.body + '\n\n— Kanpan. You receive this because you agreed to be a contact for this shift. Reply STOP is not supported; use the unsubscribe link below.',
          MessageAttributes: { sid: { DataType: 'String', StringValue: sid }, role: { DataType: 'String', StringValue: role } }
        }));
        return { status: 'accepted', providerId: r.MessageId };
      } catch (err) {
        const transient = /Throttl|InternalError|ServiceUnavailable|Timeout/i.test(String(err && err.name));
        throw Object.assign(new Error('sns publish failed'), { transient, code: String(err && err.name || 'error') });
      }
    },
    async unsubscribe(ref) {
      if (!ref || !/^arn:aws/.test(ref)) return;
      await client.send(new UnsubscribeCommand({ SubscriptionArn: ref }));
    }
  };
}

// EventBridge Scheduler one-time schedules: at(yyyy-mm-ddThh:mm:ss) in UTC.
// The worker is asked to run one second after the deadline, because a
// check-in exactly at the deadline is on time.
export function atExpression(ms) {
  const d = new Date(Math.ceil(ms / 1000) * 1000 + 1000);
  return 'at(' + d.toISOString().slice(0, 19) + ')';
}
const KIND_TAG = { deadline: '', escalate: 'e', heartbeat: 'h' };
// Names are unique per (kind, session, version) and at most 64 characters.
export const scheduleName = (sessionId, ver, kind = 'deadline', suffix = '') => `kp-${sessionId}-${KIND_TAG[kind] ?? kind[0]}${ver}${suffix ? '-' + String(suffix).replace(/[^0-9a-zA-Z]/g, '').slice(0, 12) : ''}`;

// Every variable a function needs to create schedules. Missing values are a
// deployment error: fail loudly at cold start rather than at 05:12.
export const SCHEDULER_ENV = ['TABLE_NAME', 'SCHEDULE_GROUP', 'WORKER_FUNCTION_ARN', 'SCHEDULER_ROLE_ARN'];
export function configFromEnv(env) {
  const missing = SCHEDULER_ENV.filter(k => !env[k] && !(k === 'WORKER_FUNCTION_ARN' && env.DEADLINE_FUNCTION_ARN));
  if (missing.length) {
    const err = new Error('Missing environment: ' + missing.join(', '));
    err.name = 'ConfigError';
    throw err;
  }
  return {
    table: env.TABLE_NAME,
    group: env.SCHEDULE_GROUP,
    targetArn: env.WORKER_FUNCTION_ARN || env.DEADLINE_FUNCTION_ARN,
    roleArn: env.SCHEDULER_ROLE_ARN,
    dlqArn: env.SCHEDULE_DLQ_ARN || null,
    notifyTopicArn: env.NOTIFY_TOPIC_ARN || null,
    vapid: env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || 'mailto:operator@example.invalid' } : null,
    weatherProvider: ['none', 'fixture', 'open-meteo'].includes(env.WEATHER_PROVIDER) ? env.WEATHER_PROVIDER : 'none',
    bedrockModelId: env.BEDROCK_MODEL_ID || '',
    // Production only sends Web Push to the known browser push services.
    escalation: { pushHosts: PUSH_SERVICE_HOSTS },
    allowedOrigin: env.ALLOWED_ORIGIN || '*',
    appOrigin: env.APP_ORIGIN || ''
  };
}

export function createAwsScheduler({ client, commands, group, targetArn, roleArn, dlqArn }) {
  const { CreateScheduleCommand, DeleteScheduleCommand } = commands;
  return {
    async schedule({ kind = 'deadline', sessionId, ver, at, suffix }) {
      try {
        await createOne({ kind, sessionId, ver, at, suffix });
      } catch (err) {
        // Same name already exists: an identical timer was armed by a
        // duplicate invocation. Names encode (kind, session, version), so
        // the existing schedule is the one we want.
        if (err && err.name === 'ConflictException') return { existing: true };
        throw err;
      }
      return { existing: false };
    },
    async cancel({ kind = 'deadline', sessionId, ver }) {
      try {
        await client.send(new DeleteScheduleCommand({ Name: scheduleName(sessionId, ver, kind), GroupName: group }));
      } catch (err) {
        if (!err || err.name !== 'ResourceNotFoundException') throw err;
      }
    }
  };
  async function createOne({ kind, sessionId, ver, at, suffix }) {
      await client.send(new CreateScheduleCommand({
        Name: scheduleName(sessionId, ver, kind, suffix),
        GroupName: group,
        ScheduleExpression: atExpression(at),
        ScheduleExpressionTimezone: 'UTC',
        FlexibleTimeWindow: { Mode: 'OFF' },
        ActionAfterCompletion: 'DELETE',
        Target: {
          Arn: targetArn,
          RoleArn: roleArn,
          Input: JSON.stringify(kind === 'deadline' ? { sessionId, ver } : { kind, sessionId, ver }),
          RetryPolicy: { MaximumRetryAttempts: 10, MaximumEventAgeInSeconds: 3600 },
          ...(dlqArn ? { DeadLetterConfig: { Arn: dlqArn } } : {})
        }
      }));
  }
}

let cached;
async function service() {
  if (cached) return cached;
  const log = jsonLogger({ fn: process.env.AWS_LAMBDA_FUNCTION_NAME });
  let cfg;
  try { cfg = configFromEnv(process.env); }
  catch (err) { log('error', 'config_missing', { detail: err.message }); throw err; }
  const [{ DynamoDBClient }, lib, sch] = await Promise.all([
    import('@aws-sdk/client-dynamodb'),
    import('@aws-sdk/lib-dynamodb'),
    import('@aws-sdk/client-scheduler')
  ]);
  const doc = lib.DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const store = createDdbStore({ client: doc, table: cfg.table, commands: lib });
  const scheduler = createAwsScheduler({ client: new sch.SchedulerClient({}), commands: sch, ...cfg });
  const channels = {};
  if (cfg.vapid) channels.webpush = createWebPushChannel(cfg.vapid);
  if (cfg.notifyTopicArn) {
    const sns = await import('@aws-sdk/client-sns');
    channels.email = createSnsEmailChannel({ client: new sns.SNSClient({}), commands: sns, topicArn: cfg.notifyTopicArn });
  }
  let rephrase = null;
  if (cfg.bedrockModelId) {
    const br = await import('@aws-sdk/client-bedrock-runtime');
    rephrase = createBedrockRephraser({ client: new br.BedrockRuntimeClient({}), ConverseCommand: br.ConverseCommand, modelId: cfg.bedrockModelId });
  }
  // none: no weather at all (the routes say "not configured"); fixture: a
  // fixed demonstration reading, labelled kind "fixture" everywhere it shows;
  // open-meteo: the live provider (check its terms first; see DEPLOY.md).
  const weatherProvider = cfg.weatherProvider === 'none' ? null : cfg.weatherProvider === 'open-meteo' ? Weather.openMeteoProvider({}) : Weather.fixtureProvider();
  const platform = await createPlatform({ store, scheduler, log, cfg, mode: 'aws', channels, weatherProvider, rephrase });
  cached = { svc: platform.service, platform, log };
  return cached;
}

export async function api(event) {
  const { platform, log } = await service();
  return handleHttp(event, platform, log);
}

export async function deadline(event) {
  const { svc, log } = await service();
  const input = event || {};
  const result = await svc.timerFired(input);
  const label = typeof result === 'string' ? result : 'swept';
  // Embedded metric format: CloudWatch turns this line into a metric for free.
  // Written to stdout directly: console.log in the Node.js runtime prefixes
  // each line (time, request id, level), and an EMF event must be pure JSON.
  process.stdout.write(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'Kanpan', Dimensions: [['Kind', 'Result']], Metrics: [{ Name: 'TimerFired', Unit: 'Count' }] }] },
    Kind: input.kind || 'deadline', Result: label, TimerFired: 1
  }) + '\n');
  log('info', input.kind === 'sweep' ? 'sweep_fired' : 'deadline_fired', { sid: input.sessionId, kind: input.kind || 'deadline', result: label });
  return { result };
}
