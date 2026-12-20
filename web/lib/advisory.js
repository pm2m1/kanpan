// Deterministic advisory text in English and Hindi. This is the source of
// truth for every message Kanpan sends or shows. An optional language model
// (backend/src/advisory.mjs) may only *rephrase* these within strict checks;
// if it fails or says anything not allowed, this text is used unchanged.
//
// Rules for every template:
//   * state what Kanpan observed, with times; never why it happened
//   * never say someone is safe, fine, unwell or in danger
//   * never give a time that is "safe" to keep working
//   * name the limits (e.g. "a notification may not be seen")
(function () {
  'use strict';

  const hhmm = (ms, tz = 'Asia/Kolkata') => {
    try { return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }).format(new Date(ms)); }
    catch (e) { const d = new Date(ms); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' UTC'; }
  };
  const fmt1 = v => (Number.isFinite(v) ? (Math.round(v * 10) / 10).toString() : '—');

  const T = {
    overdue: {
      title: { en: d => `${d.rider}: no check-in by ${hhmm(d.dueAt, d.tz)}`, hi: d => `${d.rider}: ${hhmm(d.dueAt, d.tz)} तक कोई चेक-इन नहीं` },
      body: {
        en: d => `Kanpan did not receive ${d.rider}'s check-in due at ${hhmm(d.dueAt, d.tz)}. This only means no check-in reached Kanpan; it does not say why. Try calling ${d.rider}. Open your Kanpan link for the timeline.`,
        hi: d => `Kanpan को ${d.rider} का ${hhmm(d.dueAt, d.tz)} वाला चेक-इन नहीं मिला। इसका मतलब सिर्फ़ इतना है कि चेक-इन Kanpan तक नहीं पहुँचा; कारण पता नहीं। ${d.rider} को फ़ोन करके देखें। पूरी जानकारी के लिए अपना Kanpan लिंक खोलें।`
      }
    },
    secondary: {
      title: { en: d => `${d.rider}: missed check-in not yet acknowledged`, hi: d => `${d.rider}: छूटे चेक-इन की अभी पुष्टि नहीं हुई` },
      body: {
        en: d => `${d.rider}'s check-in due at ${hhmm(d.dueAt, d.tz)} did not reach Kanpan, and ${d.contact} has not acknowledged the alert yet. You are ${d.rider}'s second contact. Try calling ${d.rider}.`,
        hi: d => `${d.rider} का ${hhmm(d.dueAt, d.tz)} वाला चेक-इन Kanpan तक नहीं पहुँचा, और ${d.contact} ने अभी सूचना की पुष्टि नहीं की है। आप ${d.rider} के दूसरे संपर्क हैं। ${d.rider} को फ़ोन करके देखें।`
      }
    },
    resolved: {
      title: { en: d => `${d.rider} checked in at ${hhmm(d.at, d.tz)}`, hi: d => `${d.rider} ने ${hhmm(d.at, d.tz)} पर चेक-इन किया` },
      body: {
        en: d => `A check-in from ${d.rider} reached Kanpan at ${hhmm(d.at, d.tz)}, after the missed deadline at ${hhmm(d.dueAt, d.tz)}. The earlier missed check-in stays on the timeline.`,
        hi: d => `${d.rider} का चेक-इन ${hhmm(d.at, d.tz)} पर Kanpan तक पहुँचा, ${hhmm(d.dueAt, d.tz)} की छूटी समय-सीमा के बाद। पहले वाला छूटा चेक-इन समयरेखा पर बना रहेगा।`
      }
    },
    ended: {
      title: { en: d => `${d.rider}'s shift was ended at ${hhmm(d.at, d.tz)}`, hi: d => `${d.rider} की शिफ्ट ${hhmm(d.at, d.tz)} पर समाप्त की गई` },
      body: {
        en: d => `The shift was ended from ${d.rider}'s Kanpan link at ${hhmm(d.at, d.tz)}, after the missed check-in due at ${hhmm(d.dueAt, d.tz)}. No check-in reached Kanpan in between. Kanpan cannot tell who used the link or why. The missed check-in stays on the timeline.`,
        hi: d => `${d.rider} के Kanpan लिंक से ${hhmm(d.at, d.tz)} पर शिफ्ट समाप्त की गई, ${hhmm(d.dueAt, d.tz)} वाले छूटे चेक-इन के बाद। बीच में कोई चेक-इन Kanpan तक नहीं पहुँचा। Kanpan यह नहीं बता सकता कि लिंक किसने या क्यों इस्तेमाल किया। छूटा चेक-इन समयरेखा पर बना रहेगा।`
      }
    },
    test: {
      title: { en: () => 'Kanpan test notification', hi: () => 'Kanpan परीक्षण सूचना' },
      body: { en: d => `Notifications from ${d.rider}'s shift will appear like this. This is only a test.`, hi: d => `${d.rider} की शिफ्ट की सूचनाएँ ऐसे दिखेंगी। यह सिर्फ़ एक परीक्षण है।` }
    },
    environment: {
      title: { en: () => 'Time to warm up?', hi: () => 'थोड़ा गर्म हो लें?' },
      body: {
        en: d => `It is ${fmt1(d.temperatureC)} °C${Number.isFinite(d.windChillC) ? ` (feels like ${fmt1(d.windChillC)} °C in the wind)` : ''} in ${d.zone}. With the clothing you chose, an experimental estimate suggests a break to warm up. You know how you feel better than any estimate.`,
        hi: d => `${d.zone} में ${fmt1(d.temperatureC)} °C है${Number.isFinite(d.windChillC) ? ` (हवा में ${fmt1(d.windChillC)} °C जैसा लगता है)` : ''}। आपके चुने कपड़ों के साथ, एक प्रायोगिक अनुमान गर्म होने के लिए विराम का सुझाव देता है। आप कैसा महसूस कर रहे हैं, यह आप किसी भी अनुमान से बेहतर जानते हैं।`
      }
    },
    motion: {
      title: { en: () => 'Check in?', hi: () => 'चेक-इन करें?' },
      body: {
        en: () => 'Your phone saw a steady repeating movement for a while. This is an experimental signal and can come from many things. If you feel cold, take a break and check in.',
        hi: () => 'आपके फ़ोन ने कुछ देर तक एक जैसी दोहराती हरकत देखी। यह एक प्रायोगिक संकेत है और कई कारणों से हो सकता है। अगर ठंड लग रही है तो विराम लें और चेक-इन करें।'
      }
    },
    checkinRequest: {
      title: { en: d => `Check in by ${hhmm(d.dueAt, d.tz)}`, hi: d => `${hhmm(d.dueAt, d.tz)} तक चेक-इन करें` },
      body: { en: () => 'Tap the big button when you can. If no check-in reaches Kanpan in time, your contact is told.', hi: () => 'जब हो सके, बड़ा बटन दबाएँ। अगर समय पर Kanpan तक चेक-इन नहीं पहुँचा, तो आपके संपर्क को बताया जाएगा।' }
    }
  };

  // Words a generated rephrasing must never contain (both languages).
  const FORBIDDEN = [/\bsafe(ly)?\b/i, /\bfine\b/i, /\bok(ay)?\b/i, /\bdiagnos/i, /\bhypotherm/i, /\bemergency\b/i, /\bshiver/i, /\bill(ness)?\b/i, /\bunwell\b/i, /\bdanger/i, /सुरक्षित/, /ठीक है/, /आपातकाल/, /बीमार/, /खतरे/];

  function message(kind, data = {}, lang = 'en') {
    const t = T[kind];
    if (!t) throw new Error('unknown advisory ' + kind);
    const l = lang === 'hi' ? 'hi' : 'en';
    return { kind, lang: l, title: t.title[l](data), body: t.body[l](data), source: 'deterministic' };
  }

  // Facts a rephrasing must preserve: the set of numbers and times (names
  // are checked separately by the caller).
  function factsOf(text) {
    return [...new Set(text.match(/\d{1,2}:\d{2}|-?\d+(?:\.\d+)?/g) || [])].sort();
  }

  const api = { message, KINDS: Object.keys(T), FORBIDDEN, factsOf, hhmm };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanAdvisory = api;
})();
