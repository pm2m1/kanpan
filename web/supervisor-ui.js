// Supervisor view (#/supervisor). Needs a team id plus the supervisor token
// returned when the team was created; both stay in this tab's sessionStorage
// and are sent as a bearer token, never in the URL. Riders appear only if they
// entered the team's join code and agreed to share.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const L = window.kanpanLive;
  const KEY = 'kanpan.supervisor.v1';
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hhmm = ms => (Number.isFinite(ms) ? L.hhmm(ms) : '—');
  const call = (m, p, o) => window.kanpanLiveUI.call(m, p, o);
  let team = null, timer = null, last = null, csv = null;

  function load() { try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; } }
  function keep(t) { try { if (t) sessionStorage.setItem(KEY, JSON.stringify(t)); else sessionStorage.removeItem(KEY); } catch { /* tab memory only */ } }

  const STATE = { ok: 'On time', overdue: 'Overdue', ended: 'Ended' };
  const SRC = { scheduler: 'timer', sweeper: 'backup check', read: 'page read', checkin: 'late check-in', end: 'shift end' };

  function worker(w) {
    const hb = w.heartbeat;
    const mon = w.monitoring && w.monitoring.deadline === 'degraded' ? '<p class="warnline">Timer not set for this deadline; backup check active.</p>' : '';
    const esc1 = w.escalation ? (w.escalation.resolvedAt ? `Resolved by a late check-in at ${hhmm(w.escalation.resolvedAt)}` : w.escalation.ackAt ? `Contact acknowledged at ${hhmm(w.escalation.ackAt)}` : `Overdue since ${hhmm(w.escalation.dueAt)}${w.escalation.secondaryAt ? '; second contact alerted' : ''}`) : 'None';
    const tl = w.timeline.slice().reverse().map(e => `<li><time class="num">${hhmm(e.at)}</time> ${esc(e.type.replace(/_/g, ' '))}${e.source ? ` <span class="muted">(${esc(SRC[e.source] || e.source)})</span>` : ''}${e.outcome ? ` <span class="muted">${esc(e.outcome.replace(/_/g, ' '))}</span>` : ''}</li>`).join('');
    return `<article class="wcard" data-state="${esc(w.state)}">
      <header><h3>${esc(w.riderLabel)}</h3><span class="wcard__state">${esc(STATE[w.state] || w.state)}</span></header>
      <dl class="minis">
        <div><dt>Next due</dt><dd class="num">${w.state === 'ended' ? '—' : hhmm(w.deadline)}</dd></div>
        <div><dt>Last check-in</dt><dd class="num">${hhmm(w.lastReceivedAt)}</dd></div>
        <div><dt>Zone</dt><dd>${esc(w.zone || '—')}</dd></div>
        <div><dt>Clothing</dt><dd>${esc(w.clothing || '—')}</dd></div>
        <div><dt>Page open</dt><dd>${hb ? (hb.missing ? `no signal since ${hhmm(hb.lastAt)}` : `last ${hhmm(hb.lastAt)}`) : 'not reported'}</dd></div>
        <div><dt>Motion <small>(exp.)</small></dt><dd>${w.motion ? `${esc(w.motion.phoneReported || 'no pattern')} · ${w.motion.valid}/${w.motion.windows} usable` : 'not shared'}</dd></div>
        <div><dt>Alerts</dt><dd>${esc(esc1)}</dd></div>
      </dl>
      ${mon}
      <details><summary>Recent events</summary><ul class="wcard__tl">${tl || '<li>None</li>'}</ul></details>
    </article>`;
  }

  function render() {
    const body = $('[data-sup-body]');
    if (!last) { body.hidden = true; return; }
    body.hidden = false;
    const c = last.counts;
    $('[data-sup-counts]').innerHTML = `<div><dt>Active shifts</dt><dd class="num">${c.active}</dd></div><div><dt>Overdue now</dt><dd class="num">${c.overdue}</dd></div><div><dt>Alerts not yet acknowledged</dt><dd class="num">${c.outstandingAlerts}</dd></div>`;
    $('[data-sup-fresh]').textContent = `${last.team.name} · updated ${L.hhmmss(last.serverNow)} · summaries kept ${last.team.retentionDays} days`;
    const ws = last.workers.slice().sort((a, b) => (a.state === 'overdue' ? -1 : 0) - (b.state === 'overdue' ? -1 : 0));
    $('[data-sup-workers]').innerHTML = ws.length ? ws.map(worker).join('') : '<p class="muted">No riders have joined this team yet. Give riders the team id and join code; each rider chooses whether to share.</p>';
  }

  function renderAnalytics(a) {
    const t = $('[data-sup-table]');
    const cols = [['week', 'Week'], ['zone', 'Zone'], ['clothing', 'Clothing'], ['shifts', 'Shifts'], ['riders', 'Riders'], ['hours', 'Hours'], ['overdue', 'Missed'], ['overdue_per_10h', 'Missed / 10 h'], ['heartbeat_gaps', 'Page gaps'], ['notifications_accepted', 'Alerts sent'], ['contact_acks', 'Acks'], ['feel_cold', '“Cold”'], ['feel_very_cold', '“Very cold”'], ['median_start_temp_c', 'Median °C']];
    t.innerHTML = `<caption class="sr-only">Weekly aggregate by zone and clothing</caption><thead><tr>${cols.map(c => `<th scope="col">${c[1]}</th>`).join('')}</tr></thead><tbody>${a.rows.length ? a.rows.map(r => `<tr${r.suppressed ? ' class="suppressed"' : ''}>${cols.map(c => `<td>${r[c[0]] == null ? (r.suppressed && !['week', 'zone', 'clothing'].includes(c[0]) ? '<span class="muted">hidden</span>' : '—') : esc(r[c[0]])}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cols.length}">No completed shifts yet.</td></tr>`}</tbody>`;
    $('[data-sup-notes]').innerHTML = a.notes.map(n => `<li>${esc(n)}</li>`).join('');
  }

  async function refresh() {
    clearTimeout(timer);
    if (!team) return;
    const r = await call('GET', `/teams/${encodeURIComponent(team.id)}`, { token: team.token });
    if (r.ok) { last = r.data; render(); }
    else if (r.status === 404) { $('[data-sup-fresh]').textContent = 'Team id or supervisor token not recognised.'; last = null; render(); return; }
    else $('[data-sup-fresh]').textContent = 'Can’t reach Kanpan right now. Showing the last view.';
    const a = await call('GET', `/teams/${encodeURIComponent(team.id)}/analytics?format=csv`, { token: team.token });
    if (a.ok) { csv = a.data.csv; renderAnalytics(a.data); }
    if (document.body.dataset.route === 'supervisor') timer = setTimeout(refresh, 15000);
  }

  async function create() {
    const name = prompt('Team name (shown to you only):', 'Morning riders');
    if (name == null) return;
    const r = await call('POST', '/teams', { body: { name, retentionDays: 30 } });
    const box = $('[data-sup-created]');
    if (!r.ok) { box.hidden = false; box.textContent = (r.data && r.data.message) || 'Could not create a team.'; return; }
    box.hidden = false;
    box.innerHTML = `<p><strong>Team created.</strong> Copy these now; Kanpan stores only a hash of the token and code and cannot show them again.</p>
      <dl class="minis"><div><dt>Team id</dt><dd><code>${esc(r.data.teamId)}</code></dd></div><div><dt>Join code (give to riders)</dt><dd><code>${esc(r.data.joinCode)}</code></dd></div><div><dt>Supervisor token (keep private)</dt><dd><code>${esc(r.data.supervisorToken)}</code></dd></div></dl>`;
    const f = $('[data-sup-open]');
    f.team.value = r.data.teamId; f.token.value = r.data.supervisorToken;
  }

  function enter() {
    const noApi = !String((window.KANPAN_CONFIG || {}).api || '');
    $('[data-sup-noapi]').hidden = !noApi;
    team = load();
    if (team) refresh(); else { last = null; render(); }
  }
  function leave() { clearTimeout(timer); }

  function init() {
    const f = $('[data-sup-open]');
    if (!f) return;
    f.addEventListener('submit', e => { e.preventDefault(); team = { id: f.team.value.trim(), token: f.token.value.trim() }; keep(team); f.token.value = ''; refresh(); });
    $('[data-sup-create]').addEventListener('click', create);
    $('[data-sup-csv]').addEventListener('click', () => {
      if (!csv) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = `kanpan-team-weekly-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }
  window.kanpanSupervisorUI = { init, enter, leave };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
