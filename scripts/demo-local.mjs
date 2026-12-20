// LOCAL demonstration of the central scenario, in real time (~75 s), against
// the real local HTTP server and its real timers. Nothing leaves this machine:
// alerts go to the local sink. This is LOCAL evidence only; it says nothing
// about AWS (see docs/AWS_EVIDENCE.md).
//
//   node scripts/demo-local.mjs            # prints a transcript
//   node scripts/demo-local.mjs --save     # also writes docs/results/local-demo.txt
//
// During the "outage" neither client makes any request, so the overdue event
// can only come from the server's own timer (source=scheduler), never from a
// page read (source=read).
import { startLocal } from '../backend/local/server.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = [];
const say = s => { const line = `[${new Date().toISOString().slice(11, 19)}Z] ${s}`; out.push(line); console.log(line); };
const logs = [];
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const text = String(chunk);
  for (const l of text.split('\n')) if (l.startsWith('{')) { try { logs.push(JSON.parse(l)); } catch { /* not json */ } }
  return text.startsWith('{') ? true : origWrite(chunk, ...rest);
};

const { server, port, platform } = await startLocal({ port: 0, quiet: false });
const base = `http://127.0.0.1:${port}/api`;
const call = async (method, path, token, body) => {
  const r = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const fail = m => { say('FAIL: ' + m); process.exitCode = 1; };

say('LOCAL DEMO · real HTTP, real timers, in-memory store, local alert sink (nothing is sent)');
// 1. Rider starts a shift (1-minute check-ins so the demo is short).
const s = await call('POST', '/sessions', null, { riderLabel: 'Arjun', contactLabel: 'Meera', contact2Label: 'Ravi', intervalMin: 1, zone: 'dl-old', clothing: 'regular', activity: 'riding', lang: 'en' });
const { sessionId: sid, riderToken: R, contactToken: C, contact2Token: C2 } = s.data;
say(`1. Shift started. Deadline ${new Date(s.data.deadline).toISOString().slice(11, 19)}Z, timer scheduled=${s.data.scheduled}`);
// 2. Environment for the rider's zone (fixture, labelled).
const w = await call('GET', '/weather?zone=dl-old', R);
say(`2. Weather: ${w.data.reading.temperatureC} °C, wind chill ${w.data.windChillC.toFixed(1)} °C, source "${w.data.reading.source}"`);
// 3. Contacts opt in to alerts (consent) on their own devices.
const sub1 = await call('POST', `/sessions/${sid}/notifications/subscribe`, C, { channel: 'local', consent: true });
const sub2 = await call('POST', `/sessions/${sid}/notifications/subscribe`, C2, { channel: 'local', consent: true });
say(`3. Meera alerts: ${sub1.status}, Ravi alerts: ${sub2.status} (local sink)`);
// 4–7. The rider taps while offline: the check-in waits in the phone's outbox. Both tabs close.
const key = 'k' + Date.now().toString(36).padEnd(20, 'x');
const tappedAt = Date.now();
say('4–7. Rider taps Check in with no signal: the check-in waits on the phone. Both apps are closed; no requests are made.');
const waitMs = s.data.deadline - Date.now() + 4000;
await new Promise(r => setTimeout(r, waitMs));
// 8. The server's own timer must have recorded the missed deadline.
const rec = logs.filter(l => l.msg === 'overdue_recorded' && l.sid === sid.slice(0, 6)) // logs keep only 6 characters of the id;
if (rec.length === 1 && rec[0].source === 'scheduler') say(`8. Log: msg=overdue_recorded source=scheduler lagMs=${rec[0].lagMs}`);
else fail(`expected one overdue_recorded from the scheduler, got ${JSON.stringify(rec)}`);
// 9. The contact alert was handed to the (local) provider.
const mine = () => platform.sink.outbox.filter(m => m.message && m.message.sid === sid && !/test/i.test(m.message.step || ''));
const sent = mine();
say(`9. Local sink received ${sent.length} alert(s): ${sent.map(m => `${m.to.role}/${m.message.step}: “${m.message.title}”`).join(' | ')}`);
if (!sent.some(m => m.to.role === 'contact' && m.message.step === 'primary')) fail('no primary alert in the sink');
// 10–11. The rider reconnects: the outbox retries the SAME key twice (lost reply).
const a = await call('POST', `/sessions/${sid}/checkins`, R, { key, tappedAt });
const b = await call('POST', `/sessions/${sid}/checkins`, R, { key, tappedAt });
say(`10–11. Reconnected. Two sends of one key → receipts received at ${a.data.receipt.receivedAt} and ${b.data.receipt.receivedAt}, late=${a.data.receipt.late}, second status=${b.data.status}`);
if (a.data.receipt.receivedAt !== b.data.receipt.receivedAt || b.data.status !== 'duplicate') fail('duplicate receipt');
// 12. The earlier overdue event stays next to the late receipt.
const tl = await call('GET', `/sessions/${sid}`, C);
const types = tl.data.events.map(e => e.type + (e.source ? `(${e.source})` : '') + (e.outcome ? `[${e.outcome}]` : ''));
say('12. Contact timeline: ' + types.join(' → '));
const overdue = tl.data.events.filter(e => e.type === 'overdue');
const received = tl.data.events.filter(e => e.type === 'received');
if (overdue.length !== 1 || overdue[0].source !== 'scheduler') fail('overdue event missing, duplicated or not from the scheduler');
if (received.length !== 1 || !received[0].late) fail('expected exactly one late receipt');
if (!(tl.data.notifications.latest && tl.data.notifications.latest.resolvedAt)) fail('alert not marked resolved by the late receipt');
say(`Escalation: resolvedAt set=${!!tl.data.notifications.latest.resolvedAt}; sink now holds ${mine().length} message(s) for this shift (incl. the "check-in arrived" follow-up).`);
await call('POST', `/sessions/${sid}/end`, R);
server.close();
say(process.exitCode ? 'RESULT: FAILED' : 'RESULT: all 12 steps behaved as specified (LOCAL evidence only; not AWS).');
process.stdout.write = origWrite;
if (process.argv.includes('--save')) {
  writeFileSync(fileURLToPath(new URL('../docs/results/local-demo.txt', import.meta.url)), ['# Kanpan local demo transcript (LOCAL evidence: in-memory store, Node timers, local alert sink)', `# Generated ${new Date().toISOString()} by node scripts/demo-local.mjs --save`, ...out, ''].join('\n'));
  console.log('saved docs/results/local-demo.txt');
}
process.exit(process.exitCode || 0);
