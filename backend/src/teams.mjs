// Supervisor teams and privacy-conscious analytics.
//
// Access model:
//   * A supervisor creates a team and receives a supervisor token (bearer)
//     and a join code. Tokens are stored only as SHA-256 hashes. The team id
//     alone grants nothing: every read needs the supervisor token.
//   * A rider joins by entering the join code when starting a shift AND
//     ticking "share this shift with my team". Without both, the shift is
//     invisible to the supervisor.
//   * Supervisors see operational state (deadline, receipts, monitoring,
//     escalation), never contact names, tokens or raw sensor data; motion
//     summaries only if the rider also chose to share motion.
//   * Shift summaries are kept for the team's retention period (default 30
//     days, max 90) via DynamoDB TTL, then deleted automatically.
//
// Analytics answer the procurement question ("do riders in light clothing
// report feeling cold more often at these temperatures?") from riders' own
// reports, aggregated, with small cells suppressed. They never infer
// injury or inadequate clothing from a single shift or a motion signal.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './core-errors.mjs';
import { pad, cleanLabel, monitoringOf } from './core.mjs';

const ID_RE = /^[A-Za-z0-9_-]{12,32}$/;
const hash = t => createHash('sha256').update(String(t)).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const MIN_CELL = 3; // suppress aggregates built from fewer distinct riders

export function summarizeShift(meta, events) {
  const rec = events.filter(e => e.type === 'received');
  const late = rec.filter(e => e.late);
  const margins = rec.filter(e => !e.late && Number.isFinite(e.dueAt)).map(e => (e.dueAt - e.at) / 60000).sort((a, b) => a - b);
  const lateness = late.filter(e => Number.isFinite(e.dueAt)).map(e => (e.at - e.dueAt) / 60000).sort((a, b) => a - b);
  const med = a => (a.length ? a[Math.floor(a.length / 2)] : null);
  const feel = { ok: 0, cold: 0, very_cold: 0 };
  for (const e of rec) if (e.feel && feel[e.feel] != null) feel[e.feel]++;
  const end = meta.endedAt || Date.now();
  return {
    startedAt: meta.createdAt, endedAt: meta.endedAt, durationMin: Math.round((end - meta.createdAt) / 60000), intervalMin: Math.round(meta.intervalMs / 60000),
    checkins: rec.length, late: late.length, overdue: events.filter(e => e.type === 'overdue').length,
    overdueBySource: events.filter(e => e.type === 'overdue').reduce((m, e) => ({ ...m, [e.source || 'unknown']: (m[e.source || 'unknown'] || 0) + 1 }), {}),
    medianMarginMin: med(margins), medianLatenessMin: med(lateness),
    monitoringDegraded: events.filter(e => e.type === 'monitoring_degraded').length,
    heartbeatGaps: events.filter(e => e.type === 'heartbeat_missing').length,
    notificationsAccepted: events.filter(e => e.type === 'notification' && e.outcome === 'accepted').length,
    notificationsFailed: events.filter(e => e.type === 'notification' && (e.outcome === 'failed' || e.outcome === 'gone')).length,
    contactAcks: events.filter(e => e.type === 'contact_ack').length,
    motionPatterns: events.filter(e => e.type === 'motion_pattern').length,
    feel, zone: meta.zone || null, clothing: meta.clothing || null, clo: meta.clo ?? null, startTempC: meta.startTempC ?? null
  };
}

const CSV_COLS = ['week', 'zone', 'clothing', 'shifts', 'riders', 'hours', 'checkins', 'late', 'overdue', 'overdue_per_10h', 'degraded', 'heartbeat_gaps', 'notifications_accepted', 'notifications_failed', 'contact_acks', 'motion_patterns', 'feel_ok', 'feel_cold', 'feel_very_cold', 'median_start_temp_c'];

export function isoWeek(ms, tzOffsetMin = 330) {
  const d = new Date(ms + tzOffsetMin * 60000);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((d - firstThu) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

export function aggregate(summaries, { minCell = MIN_CELL } = {}) {
  const groups = new Map();
  for (const s of summaries) {
    const k = [isoWeek(s.endedAt || s.startedAt), s.zone || 'unknown', s.clothing || 'unknown'].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const rows = [];
  for (const [k, list] of groups) {
    const [week, zone, clothing] = k.split('|');
    const riders = new Set(list.map(s => s.riderKey)).size;
    const sum = f => list.reduce((a, s) => a + (f(s) || 0), 0);
    const hours = sum(s => s.durationMin) / 60;
    const temps = list.map(s => s.startTempC).filter(Number.isFinite).sort((a, b) => a - b);
    const row = {
      week, zone, clothing, shifts: list.length, riders, hours: Math.round(hours * 10) / 10,
      checkins: sum(s => s.checkins), late: sum(s => s.late), overdue: sum(s => s.overdue),
      overdue_per_10h: hours > 0 ? Math.round(sum(s => s.overdue) / hours * 100) / 10 : null,
      degraded: sum(s => s.monitoringDegraded), heartbeat_gaps: sum(s => s.heartbeatGaps),
      notifications_accepted: sum(s => s.notificationsAccepted), notifications_failed: sum(s => s.notificationsFailed), contact_acks: sum(s => s.contactAcks),
      motion_patterns: sum(s => s.motionPatterns),
      feel_ok: sum(s => s.feel.ok), feel_cold: sum(s => s.feel.cold), feel_very_cold: sum(s => s.feel.very_cold),
      median_start_temp_c: temps.length ? temps[Math.floor(temps.length / 2)] : null
    };
    if (riders < minCell) { for (const c of CSV_COLS.slice(3)) row[c] = null; row.suppressed = true; }
    rows.push(row);
  }
  rows.sort((a, b) => (a.week + a.zone + a.clothing).localeCompare(b.week + b.zone + b.clothing));
  return rows;
}

export function toCsv(rows) {
  const esc = v => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [CSV_COLS.join(','), ...rows.map(r => CSV_COLS.map(c => esc(r[c])).join(','))].join('\n') + '\n';
}

export function createTeams({ store, service, telemetry, log = () => {}, clock = () => Date.now(), random = n => randomBytes(n) }) {
  const b64 = n => random(n).toString('base64url');

  async function create(body = {}) {
    const name = cleanLabel(body.name, 'Team');
    const retentionDays = body.retentionDays == null ? 30 : Number(body.retentionDays);
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) throw new HttpError(400, 'bad_retention', 'Retention must be 1 to 90 days.');
    const teamId = b64(12), supervisorToken = b64(24), joinCode = b64(9);
    const now = clock();
    await store.put('T#' + teamId, 'META', { teamId, name, supHash: hash(supervisorToken), joinHash: hash(joinCode), retentionDays, createdAt: now, ttl: Math.ceil(now / 1000) + 365 * 86400 });
    log('info', 'team_created', { retentionDays });
    return { teamId, name, supervisorToken, joinCode, retentionDays };
  }

  async function teamMeta(teamId) {
    if (typeof teamId !== 'string' || !ID_RE.test(teamId)) return null;
    return store.get('T#' + teamId, 'META');
  }
  async function authorize(teamId, token) {
    const t = await teamMeta(teamId);
    if (!t || typeof token !== 'string' || !same(hash(token), t.supHash)) throw new HttpError(404, 'not_found', 'No such team.');
    return t;
  }

  // Called from the start-session validation hook.
  async function verifyJoin(team) {
    if (!team || typeof team !== 'object') throw new HttpError(400, 'bad_team', 'team must be {id, code}.');
    const t = await teamMeta(team.id);
    if (!t || typeof team.code !== 'string' || !same(hash(team.code), t.joinHash)) throw new HttpError(400, 'bad_join_code', 'That team join code is not valid.');
    return t;
  }

  async function onStart(meta) {
    if (!meta.teamId) return;
    await store.put('T#' + meta.teamId, `M#${meta.sid}`, { sid: meta.sid, riderLabel: meta.riderLabel, zone: meta.zone || null, createdAt: meta.createdAt, expiresAt: meta.expiresAt, ttl: meta.ttl });
  }

  async function onEnd(meta) {
    const events = await store.listEvents(meta.sid);
    const s = summarizeShift(meta, events);
    if (!meta.teamId) return;
    const t = await teamMeta(meta.teamId);
    if (!t) return;
    // riderKey: per-team pseudonym so "distinct riders" can be counted
    // without storing who they are.
    const riderKey = hash(meta.teamId + ':' + meta.riderLabel).slice(0, 12);
    await store.put('T#' + meta.teamId, `SUM#${pad(meta.endedAt)}#${meta.sid}`, { ...s, riderKey, ttl: Math.ceil(clock() / 1000) + t.retentionDays * 86400 });
  }

  async function supervisor(teamId, token) {
    const t = await authorize(teamId, token);
    const now = clock();
    const members = (await store.query('T#' + teamId, { prefix: 'M#' })).filter(m => m.expiresAt > now - 3600000).slice(-50);
    const workers = [];
    for (const m of members) {
      const meta = await store.getMeta(m.sid);
      if (!meta) continue;
      const snap = telemetry ? await telemetry.snapshot(meta) : {};
      const esc = (await store.query('N#' + m.sid, { prefix: 'ESC#' })).pop() || null;
      const events = await store.listEvents(m.sid);
      workers.push({
        ref: m.sid.slice(0, 6), riderLabel: meta.riderLabel, zone: meta.zone || null, clothing: meta.clothing || null,
        state: meta.endedAt ? 'ended' : now > meta.deadline ? 'overdue' : 'ok', deadline: meta.deadline, lastReceivedAt: meta.lastReceivedAt,
        intervalMin: Math.round(meta.intervalMs / 60000), startedAt: meta.createdAt, endedAt: meta.endedAt,
        monitoring: monitoringOf(meta, events),
        heartbeat: snap.heartbeat || null, motion: meta.shareMotion ? snap.motion || null : null,
        escalation: esc ? { dueAt: esc.dueAt, overdueAt: esc.overdueAt, ackAt: esc.ackAt, resolvedAt: esc.resolvedAt, secondaryAt: esc.secondaryAt } : null,
        timeline: events.slice(-12).map(e => ({ type: e.type, at: e.at, source: e.source || null, outcome: e.outcome || null }))
      });
    }
    return {
      team: { id: teamId, name: t.name, retentionDays: t.retentionDays }, serverNow: now,
      counts: { active: workers.filter(w => w.state !== 'ended').length, overdue: workers.filter(w => w.state === 'overdue').length, outstandingAlerts: workers.filter(w => w.escalation && !w.escalation.ackAt && !w.escalation.resolvedAt && w.state !== 'ended').length },
      workers
    };
  }

  async function analytics(teamId, token, q = {}) {
    const t = await authorize(teamId, token);
    const sums = await store.query('T#' + teamId, { prefix: 'SUM#' });
    const rows = aggregate(sums);
    const out = { team: { id: teamId, name: t.name, retentionDays: t.retentionDays }, minCell: MIN_CELL, shifts: sums.length, rows, notes: ['Cells with fewer than ' + MIN_CELL + ' distinct riders are suppressed.', 'Feelings are what riders reported when checking in, not measurements.', 'Motion patterns are experimental and are not evidence of cold or illness.'] };
    if (q.format === 'csv') return { ...out, csv: toCsv(rows) };
    return out;
  }

  return { create, verifyJoin, supervisor, analytics, hooks: { onStart, onEnd } };
}
