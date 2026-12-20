// Combined assessment: dimensions stay separate; missing data is never "fine".
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../web/lib/assessment.js');

const now = 1_000_000_000_000;
const server = (o = {}) => ({ deadline: now + 5 * 60000, fetchedAt: now, ...o });
const envOk = (fraction = 0.2) => ({ status: 'current', progress: { fraction } });

test('with no inputs at all, everything is UNKNOWN/UNAVAILABLE, never MONITORING', () => {
  const a = A.assess({}, now);
  assert.equal(a.headline, 'UNKNOWN');
  assert.equal(a.dimensions.environment.state, 'UNKNOWN');
  assert.equal(a.dimensions.motion.state, 'UNAVAILABLE');
  assert.equal(a.dimensions.deadline.state, 'UNKNOWN');
  assert.equal(a.heartbeat.state, 'none');
});

test('normal monitoring, reminders and due-soon each have their own reason', () => {
  assert.equal(A.assess({ env: envOk(), server: server(), motion: { state: 'NO_PATTERN' } }, now).headline, 'MONITORING');
  const r = A.assess({ env: envOk(0.65), server: server() }, now);
  assert.equal(r.headline, 'ENVIRONMENTAL_REMINDER');
  assert.equal(r.dimensions.environment.reason, 'model_exposure_65pct');
  assert.equal(r.dimensions.environment.experimental, true);
  assert.equal(A.assess({ env: envOk(), server: server({ deadline: now + 30000 }) }, now).headline, 'CHECK_IN_REQUIRED');
  const m = A.assess({ env: envOk(), server: server(), motion: { state: 'POSSIBLE_TREMOR', evidence: { candidateSeconds: 22, validSeconds: 30 } } }, now);
  assert.equal(m.headline, 'POSSIBLE_TREMOR');
  assert.match(m.dimensions.motion.text, /experimental/);
});

test('overdue outranks motion and environment; escalation outranks overdue; a later receipt resolves', () => {
  const od = A.assess({ env: envOk(0.9), motion: { state: 'POSSIBLE_TREMOR' }, server: server({ deadline: now - 1, overdueAt: now - 1 }) }, now);
  assert.equal(od.headline, 'ESCALATION_PENDING', 'overdue with no notification attempt yet');
  assert.equal(od.dimensions.deadline.state, 'OVERDUE');
  assert.equal(od.dimensions.environment.state, 'ENVIRONMENTAL_REMINDER', 'still reported separately');
  const esc = A.assess({ server: server({ overdueAt: now - 1, deadline: now - 1 }), notifications: { attempts: [{ status: 'accepted' }] } }, now);
  assert.equal(esc.headline, 'ESCALATED');
  const failed = A.assess({ server: server({ overdueAt: now - 1, deadline: now - 1 }), notifications: { attempts: [{ status: 'failed' }] } }, now);
  assert.equal(failed.dimensions.escalation.reason, 'all_attempts_failed');
  assert.equal(failed.dimensions.escalation.state, 'ESCALATION_PENDING', 'a failed send is not "alerted"');
  const res = A.assess({ server: server(), notifications: { attempts: [{ status: 'accepted' }], resolvedAt: now } }, now);
  assert.equal(res.dimensions.escalation.state, 'RESOLVED');
});

test('missing heartbeat is reported as missing data without a cause; stale server view is flagged', () => {
  const a = A.assess({ server: server({ fetchedAt: now - 5 * 60000 }), heartbeat: { lastAt: now - 5 * 60000 } }, now);
  assert.equal(a.heartbeat.state, 'missing');
  assert.match(a.heartbeat.note, /does not know why/);
  assert.equal(a.dimensions.deadline.stale, true);
});

test('stale weather is STALE, not MONITORING; Hindi text is available for every state', () => {
  assert.equal(A.assess({ env: { status: 'stale', ageMin: 200 }, server: server() }, now).dimensions.environment.state, 'STALE');
  for (const dim of Object.keys(A.TEXT)) for (const st of Object.keys(A.TEXT[dim])) assert.ok(A.TEXT[dim][st].hi && A.TEXT[dim][st].en, `${dim}.${st}`);
  assert.match(A.assess({ lang: 'hi' }, now).dimensions.deadline.text, /Kanpan/);
});

test('deterministic replay records each transition once with timestamps and reasons', () => {
  const frames = [
    { at: now, inputs: { env: envOk(0.2), server: server(), motion: { state: 'NO_PATTERN' } } },
    { at: now + 60000, inputs: { env: envOk(0.61), server: server(), motion: { state: 'NO_PATTERN' } } },
    { at: now + 61000, inputs: { env: envOk(0.62), server: server(), motion: { state: 'NO_PATTERN' } } },
    { at: now + 6 * 60000, inputs: { env: envOk(0.7), server: server({ overdueAt: now + 5 * 60000 }), motion: { state: 'NO_PATTERN' } } }
  ];
  const h1 = A.replay(frames), h2 = A.replay(frames);
  assert.deepEqual(h1, h2);
  const env = h1.filter(x => x.dimension === 'environment');
  assert.equal(env.length, 1);
  assert.equal(env[0].to, 'ENVIRONMENTAL_REMINDER');
  assert.ok(h1.some(x => x.dimension === 'deadline' && x.to === 'OVERDUE' && x.at === now + 6 * 60000));
});

test('overdue with no alert subscription says nobody is notified, never "being alerted"', () => {
  const A = require('../web/lib/assessment.js');
  const now = 1_000_000;
  const a = A.assess({ server: { deadline: now - 60000, fetchedAt: now }, notifications: { subscribed: 0, attempts: [] } }, now);
  assert.equal(a.dimensions.escalation.state, 'NO_CHANNEL');
  assert.match(a.dimensions.escalation.text, /nobody is notified/);
  const b = A.assess({ server: { deadline: now - 60000, fetchedAt: now }, notifications: { subscribed: 1, attempts: [] } }, now);
  assert.equal(b.dimensions.escalation.state, 'ESCALATION_PENDING');
});
