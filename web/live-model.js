// Live mode model: the rider's offline outbox and both live views.
// Pure functions, no DOM, no network. Times are epoch ms.
//   clientNow  this device's clock (only used for "how long ago" on this device)
//   server*    times issued by Kanpan's server (the only clock that decides)
// The rider keeps at most one check-in waiting. Its key is fixed at the tap,
// so every retry is the same check-in to the server.
(function () {
  'use strict';
  const VERSION = 1;
  const BACKOFF_S = [2, 4, 8, 15, 30];
  const STALE_MS = 45000;

  function hhmm(ms, timeZone) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
  }
  // A clock-style span: 0:42, 12:05, 1:04:09. Never negative, never "now".
  function duration(ms) {
    const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    const pad2 = n => String(n).padStart(2, '0');
    return h ? `${h}:${pad2(m)}:${pad2(sec)}` : `${m}:${pad2(sec)}`;
  }
  // The same span in words, for sentences: "4 min", "1 h 05 min", "40 s".
  function spanWords(ms) {
    const t = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (t < 60) return `${t} s`;
    const m = Math.floor(t / 60);
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
  }
  function hhmmss(ms, timeZone) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone });
  }
  const minutes = ms => Math.round(ms / 60000);
  const after = ms => (ms < 60000 ? 'less than a minute' : `${minutes(ms)} min`);

  function newKey(randomValues) {
    const bytes = new Uint8Array(12);
    randomValues(bytes);
    return 'c' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }

  function createLive(start, clientNow, api) {
    return {
      v: VERSION,
      api,
      session: {
        id: start.sessionId, riderToken: start.riderToken, contactToken: start.contactToken,
        riderLabel: start.riderLabel, contactLabel: start.contactLabel,
        intervalMin: start.intervalMin, expiresAt: start.expiresAt, startedAt: start.serverNow,
        ...(start.contact2Token ? { contact2Token: start.contact2Token, contact2Label: start.contact2Label } : {})
      },
      profile: start.profile || null,
      pending: null,
      scheduled: start.scheduled ?? null,
      lastAck: null,
      server: { deadline: start.deadline, state: 'ok', endedAt: null, lastReceivedAt: null, fetchedAt: clientNow },
      offsetMs: start.serverNow - clientNow,
      shared: false
    };
  }

  const serverNow = (s, clientNow) => clientNow + (s.offsetMs || 0);
  const isWaiting = p => !!p && (p.state === 'queued' || p.state === 'sending' || p.state === 'unconfirmed');

  // A tap while one check-in is still waiting does nothing (same object back).
  function tapLive(s, clientNow, key) {
    if (!s || s.server.endedAt) return s;
    if (isWaiting(s.pending)) return s;
    return { ...s, pending: { key, tappedAt: clientNow, state: 'queued', attempts: 0, nextTryAt: 0, error: null } };
  }

  function beginSend(s, clientNow) {
    const p = s && s.pending;
    if (!p || !(p.state === 'queued' || p.state === 'unconfirmed') || clientNow < p.nextTryAt) return s;
    return { ...s, pending: { ...p, state: 'sending', attempts: p.attempts + 1 } };
  }

  function ackLive(s, res, clientNow) {
    if (!s || !res || !res.receipt) return s;
    const p = s.pending;
    const pending = p && p.key === res.receipt.key ? null : p;
    return {
      ...s,
      pending,
      lastAck: res.receipt,
      // A duplicate reply (lost-reply retry) reports the current tracking
      // state; an older server that omits it must not reset what we knew.
      scheduled: typeof res.scheduled === 'boolean' ? res.scheduled : s.scheduled,
      offsetMs: Number.isFinite(res.serverNow) ? res.serverNow - clientNow : s.offsetMs,
      server: { ...s.server, deadline: res.deadline, state: 'ok', lastReceivedAt: res.receipt.receivedAt, fetchedAt: clientNow }
    };
  }

  // kind: 'offline' (never left this phone), 'network' (may or may not have
  // arrived), 'rejected' (server said no; retrying will not help).
  function failLive(s, key, kind, clientNow, message) {
    const p = s && s.pending;
    if (!p || p.key !== key) return s;
    if (kind === 'offline') return { ...s, pending: { ...p, state: 'queued', attempts: Math.max(0, p.attempts - (p.state === 'sending' ? 1 : 0)), nextTryAt: 0 } };
    if (kind === 'rejected') return { ...s, pending: { ...p, state: 'rejected', error: message || 'Kanpan refused this check-in.' } };
    const wait = BACKOFF_S[Math.min(p.attempts, BACKOFF_S.length) - 1] || BACKOFF_S[0];
    return { ...s, pending: { ...p, state: 'unconfirmed', nextTryAt: clientNow + wait * 1000 } };
  }

  // Retry now, keeping the key. Used by the "Try again" button.
  const retryNow = s => (s && s.pending && s.pending.state === 'unconfirmed' ? { ...s, pending: { ...s.pending, nextTryAt: 0 } } : s);
  const dismissRejected = s => (s && s.pending && s.pending.state === 'rejected' ? { ...s, pending: null } : s);

  // A timeline request can start before a check-in lands and answer after it.
  // Never let that older answer move the deadline back; only "ended" sticks.
  function applyTimeline(s, tl, clientNow) {
    if (!s || !tl || !tl.session) return s;
    const ackAt = s.lastAck ? s.lastAck.receivedAt : -Infinity;
    const older = (tl.session.lastReceivedAt ?? -Infinity) < ackAt;
    const endedAt = tl.session.endedAt || s.server.endedAt || null;
    if (older) return { ...s, server: { ...s.server, endedAt, state: endedAt ? 'ended' : s.server.state } };
    const monitoring = tl.monitoring && tl.monitoring.deadline;
    return {
      ...s,
      scheduled: monitoring === 'scheduled' ? true : monitoring === 'degraded' ? false : s.scheduled,
      offsetMs: tl.serverNow - clientNow,
      server: { deadline: tl.session.deadline, state: tl.state, endedAt, lastReceivedAt: tl.session.lastReceivedAt, fetchedAt: clientNow, expired: false }
    };
  }

  // The server answered 410: access to this shift has expired. Anything still
  // waiting can never be received; say so instead of retrying forever.
  function expireLive(s) {
    if (!s) return s;
    const pending = s.pending && isWaiting(s.pending) ? { ...s.pending, state: 'rejected', error: 'This shift has expired, so Kanpan can no longer accept check-ins for it.' } : s.pending;
    return { ...s, pending, server: { ...s.server, expired: true } };
  }

  // One vocabulary for where a check-in is. These are never merged:
  //   none           nothing waiting
  //   saved_locally  on this phone (storage verified), not yet sent
  //   memory_only    only in this open page: storage failed
  //   sending        a request is in flight
  //   unconfirmed    sent, but no reply: may or may not have arrived
  //   received       Kanpan's server has it (we hold its receipt)
  //   rejected       Kanpan refused it; retrying will not help
  function deliveryState(s, { durable = true } = {}) {
    const p = s && s.pending;
    if (!p) return s && s.lastAck ? 'received' : 'none';
    if (p.state === 'rejected') return 'rejected';
    if (p.state === 'sending') return 'sending';
    if (p.state === 'unconfirmed') return 'unconfirmed';
    return durable ? 'saved_locally' : 'memory_only';
  }

  // Reload during a send: we never assume it arrived.
  function resumeLive(s) {
    if (!s || !s.pending || s.pending.state !== 'sending') return s;
    return { ...s, pending: { ...s.pending, state: 'unconfirmed', nextTryAt: 0 } };
  }

  function serialize(s) { return s ? JSON.stringify(s) : null; }
  function parse(raw) {
    let s;
    try { s = JSON.parse(raw); } catch { return null; }
    if (!s || s.v !== VERSION || !s.session || typeof s.session.id !== 'string' || typeof s.session.riderToken !== 'string' || !s.server) return null;
    return resumeLive(s);
  }

  function riderLiveView(s, clientNow, { online = true, tz, durable = true, storageMessage = '', lang = 'en' } = {}) {
    if (!s) return { kind: 'none' };
    const T = (en, hi) => (lang === 'hi' ? hi : en);
    const p = s.pending;
    const now = serverNow(s, clientNow);
    const due = s.server.deadline;
    const contact = s.session.contactLabel;
    const delivery = deliveryState(s, { durable });
    const base = { now, nextDue: due, lastConfirmed: s.lastAck ? s.lastAck.receivedAt : null, contact, online, delivery, durable, lang };
    const keep = durable ? '' : ' ' + T(`${storageMessage || 'This check-in is only in this open page.'} Keep this page open until it’s received.`, 'यह चेक-इन सिर्फ़ इस खुले पेज में है, फ़ोन में सहेजा नहीं गया। मिलने तक पेज खुला रखें।');
    const tapped = p ? hhmm(p.tappedAt + (s.offsetMs || 0), tz) : '';
    const CHECK = T('Check in', 'चेक-इन करें');
    if (s.server.expired && !s.server.endedAt) return { ...base, kind: 'ended', headline: T('Shift expired', 'शिफ्ट की अवधि समाप्त'), detail: T('Access to this shift has ended, so Kanpan can no longer receive check-ins for it. Start a new shift.', 'इस शिफ्ट की पहुँच समाप्त हो गई है, Kanpan अब इसके चेक-इन नहीं ले सकता। नई शिफ्ट शुरू करें।'), button: T('Shift expired', 'अवधि समाप्त'), busy: true };
    if (s.server.endedAt) return { ...base, kind: 'ended', headline: T('Shift ended', 'शिफ्ट समाप्त'), detail: T(`Ended at ${hhmm(s.server.endedAt, tz)}. ${contact} can see that.`, `${hhmm(s.server.endedAt, tz)} पर समाप्त। ${contact} यह देख सकते हैं।`), button: T('Shift ended', 'शिफ्ट समाप्त'), busy: true };
    if (p && p.state === 'rejected') return { ...base, kind: 'failed', headline: T('Not accepted', 'स्वीकार नहीं हुआ'), detail: T(`${p.error} Your ${tapped} tap was not recorded.`, `${p.error} आपका ${tapped} वाला टैप दर्ज नहीं हुआ।`), button: T('OK', 'ठीक'), busy: false };
    if (p && (p.state === 'sending' || (p.state === 'queued' && online))) {
      return { ...base, kind: 'sending', headline: T('Sending…', 'भेजा जा रहा है…'), detail: T(`Not received yet. Your ${tapped} check-in is on its way.`, `अभी मिला नहीं। आपका ${tapped} वाला चेक-इन भेजा जा रहा है।`) + keep, button: T('Sending…', 'भेजा जा रहा है…'), busy: true };
    }
    if (p && p.state === 'queued') {
      if (!durable) return { ...base, kind: 'offline', headline: T('Not received, not saved', 'न मिला, न सहेजा गया'), detail: T(`No signal, and your ${tapped} check-in is not saved on this phone.`, `सिग्नल नहीं है, और आपका ${tapped} वाला चेक-इन इस फ़ोन में सहेजा नहीं गया।`) + keep, button: T('Waiting for signal', 'सिग्नल का इंतज़ार'), busy: true };
      return { ...base, kind: 'offline', headline: T('Not received yet', 'अभी नहीं मिला'), detail: T(`No signal. Your ${tapped} check-in is saved on this phone and sends when you’re back online with Kanpan open. Check for a receipt.`, `सिग्नल नहीं है। आपका ${tapped} वाला चेक-इन इस फ़ोन में सहेजा है और सिग्नल लौटने पर Kanpan खुला हो तो भेजा जाएगा। रसीद देख लें।`), button: T('Waiting for signal', 'सिग्नल का इंतज़ार'), busy: true };
    }
    if (p && p.state === 'unconfirmed') {
      const secs = Math.max(0, Math.ceil((p.nextTryAt - clientNow) / 1000));
      return { ...base, kind: 'failed', headline: T('Not confirmed', 'पुष्टि नहीं हुई'), detail: T(`No reply from Kanpan, so your ${tapped} check-in may not have arrived. ${secs ? `Trying again in ${secs} s.` : 'Trying again.'} It won’t be counted twice.`, `Kanpan से जवाब नहीं आया, इसलिए हो सकता है आपका ${tapped} वाला चेक-इन न पहुँचा हो। ${secs ? `${secs} सेकंड में फिर कोशिश।` : 'फिर कोशिश हो रही है।'} यह दो बार नहीं गिना जाएगा।`) + keep, button: T('Try again now', 'अभी फिर कोशिश करें'), busy: false };
    }
    if (now > due) {
      const recorded = s.server.state === 'overdue' ? T(' Kanpan recorded the missed deadline.', ' Kanpan ने छूटी समय-सीमा दर्ज कर ली है।') : '';
      return { ...base, kind: 'due', headline: T('Check-in due', 'चेक-इन का समय'), detail: T(`It was due at ${hhmm(due, tz)}.`, `यह ${hhmm(due, tz)} तक होना था।`) + recorded + T(' Check in when you’re parked.', ' रुककर चेक-इन करें।'), button: CHECK, busy: false };
    }
    if (!s.lastAck) {
      return { ...base, kind: 'received', headline: T(`Shift started ${hhmm(s.session.startedAt, tz)}`, `शिफ्ट ${hhmm(s.session.startedAt, tz)} पर शुरू`), detail: T(`${contact} can see your check-ins. First one due ${hhmm(due, tz)}.`, `${contact} आपके चेक-इन देख सकते हैं। पहला ${hhmm(due, tz)} तक।`), button: CHECK, busy: false };
    }
    const late = s.lastAck.late ? T(', late', ', देर से') : '';
    return { ...base, kind: 'received', headline: T(`Received ${hhmm(s.lastAck.receivedAt, tz)}${late}`, `${hhmm(s.lastAck.receivedAt, tz)} पर मिला${late}`), detail: T(`${contact} can see it. Next check-in due ${hhmm(due, tz)}.`, `${contact} इसे देख सकते हैं। अगला चेक-इन ${hhmm(due, tz)} तक।`), button: CHECK, busy: false };
  }

  const STEP = { primary: 'missed check-in alert', secondary: 'not acknowledged, so escalated', resolution: 'follow-up', test: 'test alert' };
  // Why Kanpan did not send something, in plain words. Never a reason for
  // the rider's silence: only facts about links, subscriptions and timing.
  const NOT_SENT = {
    rider_checked_in_late: r => `${r}’s late check-in arrived before anyone was alerted.`,
    checked_in_before_alert_was_sent: r => `${r}’s check-in arrived before the alert went out, so it was not sent.`,
    rider_checked_in: r => `${r}’s check-in arrived first, so this alert was not sent.`,
    shift_ended: () => 'The shift had ended, so this alert was not sent.',
    shift_ended_before_alert_was_sent: () => 'The shift ended before the alert went out, so it was not sent.',
    acknowledged: () => 'The first contact had already acknowledged, so the second contact was not alerted.',
    link_revoked: r => `${r} had switched off that contact’s link.`,
    subscription_removed: () => 'That alert subscription had been switched off.',
    no_second_contact: () => 'This shift has no second contact.',
    second_contact_link_revoked: r => `${r} switched off the second contact’s link.`,
    no_active_subscription: () => 'They no longer have working alerts, so the follow-up was not sent.'
  };
  const NO_SUB = {
    contact_has_not_enabled_alerts: () => 'The first contact has not switched on alerts, so nobody was notified.',
    contact_email_not_confirmed: () => 'The first contact’s email address is not confirmed yet, so nothing can be emailed.',
    contact_link_revoked: r => `${r} switched off the first contact’s link.`,
    second_contact_has_not_enabled_alerts: () => 'The second contact has not switched on alerts.',
    second_contact_email_not_confirmed: () => 'The second contact’s email address is not confirmed yet, so nothing can be emailed.'
  };
  const WHO = { contact: 'first contact', contact2: 'second contact' };
  function describeLiveEvent(e, tl, tz) {
    const r = tl.session.riderLabel;
    const src = e.source === 'scheduler' ? ' Recorded by Kanpan’s independent timer.' : e.source === 'sweeper' ? ' Recorded by Kanpan’s backup check (its timer could not be set).' : e.source === 'read' ? ' Recorded when this page was opened (Kanpan’s timer had not run yet).' : e.source === 'checkin' ? ' Recorded when the late check-in arrived.' : e.source === 'end' ? ' Recorded when the shift ended.' : '';
    if (e.type === 'notification') {
      const to = WHO[e.role] || 'contact';
      if (e.outcome === 'accepted') return { title: `Alert handed to ${e.channel === 'email' ? 'the email service' : e.channel === 'local' ? 'the local test sink' : 'the push service'}`, detail: `For the ${to} (${STEP[e.step] || e.step}). Accepted for delivery; Kanpan cannot see whether it was seen.` };
      if (e.outcome === 'no_subscription') {
        const why = NO_SUB[e.detail] ? NO_SUB[e.detail](r) : `The ${to} has no working alerts, so nobody was notified.`;
        return { title: `No alert sent to the ${to}`, detail: why + ' Opening a Kanpan link shows the missed check-in.' };
      }
      if (e.outcome === 'not_sent') return { title: e.step === 'resolution' ? 'Follow-up not sent' : `Alert not sent${e.step === 'secondary' ? ' to the second contact' : ''}`, detail: NOT_SENT[e.detail] ? NOT_SENT[e.detail](r) : 'Kanpan decided not to send it.' };
      if (e.outcome === 'gone') return { title: 'Alert subscription no longer works', detail: `The ${to}’s device or address no longer accepts alerts. Switch alerts on again.` };
      if (e.outcome === 'exhausted') return { title: 'Alerts kept failing', detail: 'Kanpan retried four times over about seven minutes and the notification service still refused. Nobody may have been notified by Kanpan.' };
      if (e.outcome === 'gave_up') return { title: 'Alert work failed', detail: 'Kanpan could not finish its alert work for an hour and stopped retrying. Nobody may have been notified by Kanpan.' };
      if (e.detail === 'will_retry') return { title: 'Alert not accepted yet', detail: `The notification service for the ${to} did not accept the alert. Kanpan will try again.` };
      return { title: 'Alert failed', detail: `Kanpan could not hand the alert for the ${to} to the notification service${e.detail ? ` (${e.detail.replace(/_/g, ' ')})` : ''}.` };
    }
    if (e.type === 'contact_ack') return { title: 'Alert acknowledged', detail: `The ${WHO[e.role] || 'contact'} pressed “I’ve seen this”.` };
    if (e.type === 'notification_viewed') return { title: 'Alert opened', detail: `The ${WHO[e.role] || 'contact'} opened Kanpan from the alert.` };
    if (e.type === 'notification_subscribed') return { title: 'Alerts switched on', detail: `By the ${WHO[e.role] || 'contact'}${e.outcome === 'pending_confirmation' ? ' — waiting for them to confirm the email' : ''}.` };
    if (e.type === 'notification_subscription') return { title: e.outcome === 'confirmed' ? 'Email alerts confirmed' : 'Alert subscription stopped working', detail: e.outcome === 'confirmed' ? `The ${WHO[e.role] || 'contact'} confirmed their email address with the email service.` : `The email service no longer has the ${WHO[e.role] || 'contact'}’s address on file. Switch alerts on again.` };
    if (e.type === 'notification_unsubscribed') return { title: 'Alerts switched off', detail: `For the ${WHO[e.role] || 'contact'}.` };
    if (e.type === 'monitoring_degraded') return { title: 'Timer not set', detail: 'Kanpan could not set its timer for this deadline. A backup check runs every minute, so a missed deadline may be recorded up to a minute or two late.' };
    if (e.type === 'monitoring_restored') return { title: 'Backup check ran', detail: e.outcome === 'rescheduled' ? 'The timer was set on a retry.' : 'Kanpan’s backup check handled this deadline.' };
    if (e.type === 'heartbeat_missing') return { title: 'Phone stopped reporting', detail: `${r}’s Kanpan page stopped sending “still open” signals at ${hhmm(e.lastAt, tz)}. Phones do this when the screen locks or the signal drops. This is missing data, not a check-in or a reason.` };
    if (e.type === 'heartbeat_resumed') return { title: 'Phone reporting again', detail: `${r}’s Kanpan page is open again. This is not a check-in.` };
    if (e.type === 'motion_pattern') return { title: 'Experimental motion pattern', detail: `${r}’s phone saw a steady repeating movement. Experimental; it can come from many things and says nothing about how ${r} is.` };
    if (e.type === 'link_revoked') return { title: 'A link was switched off', detail: `${r} switched off the ${WHO[e.role] || 'contact'}’s link.` };
    if (e.type === 'started') return { title: 'Shift started', detail: `Check-ins every ${tl.session.intervalMin} min. First due ${hhmm(e.dueAt, tz)}.` };
    if (e.type === 'overdue') return { title: 'Check-in overdue', detail: `Nothing from ${r} reached Kanpan by ${hhmm(e.dueAt, tz)}.${src}` };
    if (e.type === 'ended') return { title: 'Shift ended', detail: `${r} ended the shift.` };
    const phone = e.tappedAt != null ? ` The phone reported the tap at ${hhmm(e.tappedAt, tz)}.` : e.phoneClock === 'ahead' || e.phoneClock === 'behind' ? ' The phone’s clock looked wrong, so its tap time is not shown.' : '';
    const feel = e.feel === 'cold' ? ' Said they feel cold.' : e.feel === 'very_cold' ? ' Said they feel very cold.' : '';
    if (e.type !== 'received') return { title: 'Shift update', detail: '' };
    if (e.late) return { title: 'Late check-in received', detail: `Reached Kanpan ${after(e.at - e.dueAt)} after the ${hhmm(e.dueAt, tz)} deadline.${phone}${feel}` };
    return { title: 'Check-in received', detail: (phone.trim() || 'On time.') + feel };
  }

  function contactLiveView(tl, { fetchedAt, clientNow, error, offsetMs = 0, tz } = {}) {
    if (!tl) {
      return { kind: 'unknown', headline: 'Can’t reach Kanpan', detail: error || 'Loading…', events: [], stale: true, freshness: error ? 'This device can’t reach Kanpan right now.' : 'Loading…' };
    }
    const r = tl.session.riderLabel;
    const now = clientNow + offsetMs;
    const ageMs = clientNow - fetchedAt;
    const stale = !!error || ageMs > STALE_MS;
    const freshness = stale
      ? `Last updated ${hhmmss(fetchedAt + offsetMs, tz)}. This device can’t reach Kanpan right now, so newer check-ins may not show.`
      : `Updated ${hhmmss(fetchedAt + offsetMs, tz)} from Kanpan.`;
    const events = tl.events.map(e => ({ ...e, time: hhmm(e.at, tz), ...describeLiveEvent(e, tl, tz) }));
    const lastReceived = [...tl.events].reverse().find(e => e.type === 'received');
    const base = { deadline: tl.session.deadline, latest: lastReceived ? lastReceived.at : null, rider: r, events, stale, freshness, now };
    if (tl.session.endedAt) return { ...base, kind: 'ended', headline: `Shift ended ${hhmm(tl.session.endedAt, tz)}`, detail: `${r} ended the shift. This link stops working later today.` };
    if (now > tl.session.deadline) {
      const since = lastReceived ? `since ${hhmm(lastReceived.at, tz)}` : 'since the shift started';
      return { ...base, kind: 'overdue', overdueMs: now - tl.session.deadline, headline: 'Check-in overdue', detail: `No update received ${since}. It was due at ${hhmm(tl.session.deadline, tz)}.` };
    }
    if (lastReceived && lastReceived.late) {
      return { ...base, kind: 'late', headline: `Checked in ${hhmm(lastReceived.at, tz)}`, detail: `Arrived ${after(lastReceived.at - lastReceived.dueAt)} after the ${hhmm(lastReceived.dueAt, tz)} deadline. Next due ${hhmm(tl.session.deadline, tz)}. The missed deadline stays in the history.` };
    }
    if (!lastReceived) return { ...base, kind: 'ok', headline: 'Shift started', detail: `First check-in due ${hhmm(tl.session.deadline, tz)}.` };
    return { ...base, kind: 'ok', headline: `Checked in ${hhmm(lastReceived.at, tz)}`, detail: `Next check-in due ${hhmm(tl.session.deadline, tz)}.` };
  }

  // The share link carries the contact token in the URL fragment, which
  // browsers never send to a server.
  function contactLink(origin, s, which = 'contact') {
    const token = which === 'contact2' ? s.session.contact2Token : s.session.contactToken;
    return token ? `${origin}#/watch/${s.session.id}.${token}` : null;
  }
  function parseWatch(hash) {
    const m = /^#\/watch\/([A-Za-z0-9_-]{16,32})\.([A-Za-z0-9_-]{16,128})$/.exec(hash || '');
    return m ? { id: m[1], token: m[2] } : null;
  }

  const api = { VERSION, BACKOFF_S, STALE_MS, hhmm, hhmmss, duration, spanWords, newKey, createLive, tapLive, beginSend, ackLive, failLive, retryNow, dismissRejected, applyTimeline, expireLive, deliveryState, resumeLive, serialize, parse, riderLiveView, contactLiveView, contactLink, parseWatch, serverNow, isWaiting };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanLive = api;
})();
