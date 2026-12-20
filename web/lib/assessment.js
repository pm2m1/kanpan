// Combined assessment: five separate dimensions, never one risk score.
//
//   environment  UNKNOWN | STALE | MONITORING | ENVIRONMENTAL_REMINDER
//   motion       UNAVAILABLE | INSUFFICIENT | NO_PATTERN | POSSIBLE_TREMOR
//   delivery     none | saved_locally | memory_only | sending | unconfirmed | received | rejected
//   deadline     UNKNOWN | CHECK_IN_REQUIRED | DUE_SOON | OVERDUE | ENDED
//   escalation   NONE | ESCALATION_PENDING | ESCALATED | ACKNOWLEDGED | RESOLVED
//
// Each dimension has its own reason code and plain-language explanation.
// The display headline is chosen by a fixed priority list, and the other
// dimensions are always shown beside it. Missing data maps to UNKNOWN /
// UNAVAILABLE / STALE, never to a reassuring state.
//
// Thresholds (THRESHOLDS below) come from the original plan. Only the
// communication ones (deadlines, acknowledgement window, heartbeat gap) are
// product rules the rider and contact agree to; the environmental 60 % and
// the motion rules are experimental.
(function () {
  'use strict';

  const THRESHOLDS = Object.freeze({
    envReminderFraction: 0.6,  // experimental: of the model's duration-limited exposure
    dueSoonMs: 60 * 1000,
    ackWindowMs: 3 * 60 * 1000,      // agreed: contact acknowledgement window before secondary contact
    heartbeatGapMs: 4 * 60 * 1000,   // agreed: missing-heartbeat period
    motionDeEscalateS: 60            // experimental, implemented in evidence.js
  });

  const TEXT = {
    environment: {
      UNKNOWN: { en: 'No weather for your zone yet.', hi: 'आपके क्षेत्र का मौसम अभी उपलब्ध नहीं है।' },
      STALE: { en: 'Weather is out of date. Treat the estimate with caution.', hi: 'मौसम की जानकारी पुरानी है। अनुमान पर सावधानी से भरोसा करें।' },
      MONITORING: { en: 'Weather estimate is current.', hi: 'मौसम का अनुमान ताज़ा है।' },
      ENVIRONMENTAL_REMINDER: { en: 'You have been out in the cold for a long time for these conditions and this clothing. Consider warming up.', hi: 'इन हालात और इन कपड़ों में आप काफ़ी देर से ठंड में हैं। थोड़ा गर्म होने पर विचार करें।' }
    },
    // Why the environment is UNKNOWN. Each case reads differently, because
    // each needs a different response (choose a zone, wait, reconnect...).
    environmentWhy: {
      no_zone: { en: 'No weather zone chosen, so Kanpan shows no weather. It never uses your location.', hi: 'कोई मौसम क्षेत्र नहीं चुना, इसलिए मौसम नहीं दिखेगा। Kanpan आपकी लोकेशन कभी इस्तेमाल नहीं करता।' },
      loading: { en: 'Getting the weather for your zone…', hi: 'आपके क्षेत्र का मौसम लाया जा रहा है…' },
      offline: { en: 'No signal, so no weather right now.', hi: 'सिग्नल नहीं है, इसलिए अभी मौसम नहीं।' },
      not_configured: { en: 'This Kanpan service has no weather source set up.', hi: 'इस Kanpan सेवा में मौसम का कोई स्रोत नहीं है।' },
      provider_unavailable: { en: 'The weather service did not answer. Kanpan does not guess the weather.', hi: 'मौसम सेवा ने जवाब नहीं दिया। Kanpan मौसम का अनुमान नहीं लगाता।' },
      error: { en: 'Kanpan could not get the weather. It will try again.', hi: 'Kanpan मौसम नहीं ला सका। फिर से कोशिश करेगा।' }
    },
    motion: {
      UNAVAILABLE: { en: 'Motion sensing is not running.', hi: 'गति सेंसर नहीं चल रहा है।' },
      INSUFFICIENT: { en: 'Not enough motion data to say anything.', hi: 'कुछ कहने के लिए पर्याप्त गति डेटा नहीं है।' },
      NO_PATTERN: { en: 'No persistent motion pattern found.', hi: 'कोई लगातार गति पैटर्न नहीं मिला।' },
      POSSIBLE_TREMOR: { en: 'A persistent repetitive motion pattern was seen (experimental). If you feel cold, take a break and check in.', hi: 'लगातार दोहराने वाली गति दिखी (प्रायोगिक)। अगर ठंड लग रही है तो रुकें और चेक-इन करें।' }
    },
    deadline: {
      UNKNOWN: { en: 'Kanpan has not confirmed your deadline yet.', hi: 'Kanpan ने अभी आपकी समय-सीमा की पुष्टि नहीं की है।' },
      CHECK_IN_REQUIRED: { en: 'Check in before your deadline.', hi: 'समय-सीमा से पहले चेक-इन करें।' },
      DUE_SOON: { en: 'Your check-in is due in under a minute.', hi: 'आपका चेक-इन एक मिनट से कम में होना है।' },
      OVERDUE: { en: 'Your deadline passed without a check-in reaching Kanpan.', hi: 'आपकी समय-सीमा बीत गई और Kanpan तक कोई चेक-इन नहीं पहुँचा।' },
      ENDED: { en: 'Shift ended.', hi: 'शिफ्ट समाप्त।' }
    },
    escalation: {
      NONE: { en: 'No alert about the current deadline.', hi: 'मौजूदा समय-सीमा के बारे में कोई सूचना नहीं भेजी गई।' },
      NO_CHANNEL: { en: 'No contact has switched on alerts, so nobody is notified. They see the missed check-in only if they open their link.', hi: 'किसी संपर्क ने सूचनाएँ चालू नहीं की हैं, इसलिए किसी को सूचना नहीं जाएगी। वे अपना लिंक खोलने पर ही छूटा चेक-इन देखेंगे।' },
      ESCALATION_PENDING: { en: 'Your contact is being alerted.', hi: 'आपके संपर्क को सूचना भेजी जा रही है।' },
      ESCALATED: { en: 'Your contact has been sent an alert.', hi: 'आपके संपर्क को सूचना भेजी गई है।' },
      ACKNOWLEDGED: { en: 'Your contact has seen the alert.', hi: 'आपके संपर्क ने सूचना देख ली है।' },
      RESOLVED: { en: 'A later check-in arrived after the alert.', hi: 'सूचना के बाद एक चेक-इन पहुँचा।' }
    }
  };

  // Display priority: the first matching state becomes the headline.
  const PRIORITY = [
    ['deadline', 'ENDED', 'ENDED'],
    ['escalation', 'ESCALATED', 'ESCALATED'],
    ['escalation', 'ESCALATION_PENDING', 'ESCALATION_PENDING'],
    ['deadline', 'OVERDUE', 'OVERDUE'],
    ['deadline', 'DUE_SOON', 'CHECK_IN_REQUIRED'],
    ['motion', 'POSSIBLE_TREMOR', 'POSSIBLE_TREMOR'],
    ['environment', 'ENVIRONMENTAL_REMINDER', 'ENVIRONMENTAL_REMINDER'],
    ['deadline', 'UNKNOWN', 'UNKNOWN'],
    ['deadline', 'CHECK_IN_REQUIRED', 'MONITORING']
  ];

  // inputs: {
  //   env: environment.estimate(...) result or null,
  //   motion: evidence tracker output or null,
  //   delivery: live-model deliveryState string,
  //   server: { deadline, endedAt, overdueAt, lastReceivedAt, fetchedAt } or null,
  //   notifications: { attempts: [{at, status}], acknowledgedAt, resolvedAt, subscribed } or null
  //                  (subscribed: number of active alert subscriptions, if known),
  //   heartbeat: { lastAt } or null
  // }
  function assess(inputs, now) {
    const lang = inputs.lang === 'hi' ? 'hi' : 'en';
    const dims = {};
    const say = (dim, state, reason, extra = {}) => { dims[dim] = { state, reason, text: TEXT[dim] && TEXT[dim][state] ? TEXT[dim][state][lang] : '', ...extra }; };

    // Environment
    const env = inputs.env;
    if (!env || env.status === 'unavailable') {
      const why = inputs.envReason || (env && env.reason) || 'no_weather';
      say('environment', 'UNKNOWN', why);
      if (TEXT.environmentWhy[why]) dims.environment.text = TEXT.environmentWhy[why][lang];
    }
    else if (env.status === 'stale') say('environment', 'STALE', 'weather_age_' + Math.round(env.ageMin || 0) + 'min');
    else {
      const f = env.progress && env.progress.fraction;
      if (f != null && f >= THRESHOLDS.envReminderFraction) say('environment', 'ENVIRONMENTAL_REMINDER', `model_exposure_${Math.round(f * 100)}pct`, { experimental: true, fraction: f });
      else say('environment', 'MONITORING', f == null ? (env.progress && env.progress.reason) || 'no_model_limit' : `model_exposure_${Math.round(f * 100)}pct`, { experimental: true, fraction: f });
      // Demonstration weather is never presented as a measurement.
      if (env.demo && dims.environment.state === 'MONITORING') dims.environment.text = lang === 'hi' ? 'प्रदर्शन वाला मौसम (माप नहीं)।' : 'Demonstration weather, not a measurement.';
    }

    // Motion (missing tracker = unavailable)
    const m = inputs.motion;
    say('motion', m && m.state ? m.state : 'UNAVAILABLE', m && m.state ? (m.reason === 'not_calibrated' ? 'not_calibrated' : m.evidence ? `candidate_${m.evidence.candidateSeconds}s_valid_${m.evidence.validSeconds}s` : 'tracker') : 'no_sensor', { experimental: true });
    if (m && m.reason === 'not_calibrated') dims.motion.text = lang === 'hi' ? 'गति सेंसर अभी कैलिब्रेट नहीं हुआ, इसलिए यह कुछ नहीं कह सकता। फ़ोन को कुछ सेकंड स्थिर रखें।' : 'Motion sensing is not calibrated yet, so it cannot say anything. It needs a few seconds with the phone still.';

    // Delivery
    dims.delivery = { state: inputs.delivery || 'none', reason: inputs.delivery || 'none' };

    // Deadline
    const s = inputs.server;
    if (!s || !Number.isFinite(s.deadline)) say('deadline', 'UNKNOWN', 'no_server_contact');
    else if (s.endedAt) say('deadline', 'ENDED', 'shift_ended');
    else if (now >= s.deadline || s.overdueAt) say('deadline', 'OVERDUE', s.overdueAt ? 'server_recorded_overdue' : 'deadline_passed_locally', { since: s.overdueAt || s.deadline });
    else if (s.deadline - now <= THRESHOLDS.dueSoonMs) say('deadline', 'DUE_SOON', 'under_60s', { dueAt: s.deadline });
    else say('deadline', 'CHECK_IN_REQUIRED', 'deadline_open', { dueAt: s.deadline });
    if (s && Number.isFinite(s.fetchedAt) && now - s.fetchedAt > 2 * 60000 && dims.deadline.state !== 'ENDED') dims.deadline.stale = true;

    // Escalation
    const n = inputs.notifications;
    const overdueNow = dims.deadline.state === 'OVERDUE';
    if (overdueNow && n && n.subscribed === 0 && (!n.attempts || !n.attempts.length)) say('escalation', 'NO_CHANNEL', 'no_alert_subscription');
    else if (!n || !n.attempts || !n.attempts.length) say('escalation', dims.deadline.state === 'OVERDUE' ? 'ESCALATION_PENDING' : 'NONE', dims.deadline.state === 'OVERDUE' ? 'overdue_no_attempt_yet' : 'no_attempts');
    else if (n.resolvedAt) say('escalation', 'RESOLVED', 'late_receipt_after_alert');
    else if (n.acknowledgedAt) say('escalation', 'ACKNOWLEDGED', 'contact_acknowledged');
    else if (n.attempts.some(a => a.status === 'accepted' || a.status === 'sent' || a.status === 'delivered')) say('escalation', 'ESCALATED', 'provider_accepted');
    else say('escalation', 'ESCALATION_PENDING', n.attempts.every(a => a.status === 'failed') ? 'all_attempts_failed' : 'attempt_in_progress');

    // Heartbeat: missing data is reported, never interpreted.
    const hb = inputs.heartbeat;
    const heartbeat = !hb || !Number.isFinite(hb.lastAt) ? { state: 'none', reason: 'no_heartbeat' }
      : now - hb.lastAt > THRESHOLDS.heartbeatGapMs ? { state: 'missing', reason: `no_heartbeat_for_${Math.round((now - hb.lastAt) / 60000)}min`, note: 'Missing data. Kanpan does not know why.' }
        : { state: 'fresh', reason: 'recent' };

    let headline = 'UNKNOWN';
    for (const [dim, state, label] of PRIORITY) if (dims[dim].state === state) { headline = label; break; }
    return { headline, dimensions: dims, heartbeat, at: now, lang };
  }

  // Records transitions of every dimension with timestamps and reasons, so a
  // shift can be replayed deterministically from its inputs.
  function createAssessor({ lang = 'en' } = {}) {
    let last = null;
    const history = [];
    function step(inputs, now) {
      const a = assess({ ...inputs, lang }, now);
      if (last) {
        for (const dim of Object.keys(a.dimensions)) {
          const prev = last.dimensions[dim].state, cur = a.dimensions[dim].state;
          if (prev !== cur) history.push({ at: now, dimension: dim, from: prev, to: cur, reason: a.dimensions[dim].reason });
        }
        if (last.headline !== a.headline) history.push({ at: now, dimension: 'headline', from: last.headline, to: a.headline, reason: 'priority' });
        if (last.heartbeat.state !== a.heartbeat.state) history.push({ at: now, dimension: 'heartbeat', from: last.heartbeat.state, to: a.heartbeat.state, reason: a.heartbeat.reason });
      } else history.push({ at: now, dimension: 'headline', from: null, to: a.headline, reason: 'start' });
      last = a;
      return a;
    }
    return { step, history: () => history.slice(), get current() { return last; } };
  }

  function replay(frames, opts) {
    const as = createAssessor(opts);
    for (const f of frames) as.step(f.inputs, f.at);
    return as.history();
  }

  const api = { THRESHOLDS, TEXT, PRIORITY, assess, createAssessor, replay };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanAssessment = api;
})();
