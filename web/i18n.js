// Interface strings for the rider's live screens in English and Hindi.
// Elements carry data-i18n="key"; apply(root, lang) swaps their text.
// Status sentences come from live-model.js and lib/assessment.js, which
// produce both languages themselves.
(function () {
  'use strict';
  const S = {
    parked: ['Only check in while parked.', 'सिर्फ़ रुककर चेक-इन करें।'],
    feelQ: ['How cold do you feel? (optional, sent with your check-in)', 'कितनी ठंड लग रही है? (वैकल्पिक, चेक-इन के साथ जाएगा)'],
    feelOk: ['OK', 'ठीक-ठाक'],
    feelCold: ['Cold', 'ठंड'],
    feelVeryCold: ['Very cold', 'बहुत ठंड'],
    dimsH: ['What Kanpan knows right now', 'Kanpan को अभी क्या पता है'],
    envH: ['Cold on this shift', 'इस शिफ्ट में ठंड'],
    contactsH: ['Your contacts and alerts', 'आपके संपर्क और सूचनाएँ'],
    recentH: ['Recent on this shift', 'इस शिफ्ट में हाल में'],
    clockDue: ['Next check-in due in', 'अगला चेक-इन इतने समय में'],
    clockOverdue: ['Check-in overdue by', 'चेक-इन इतनी देर से बाकी'],
    clockEnded: ['Shift ended', 'शिफ्ट समाप्त'],
    clockAt: ['due at', 'समय'],
    lastL: ['Last confirmed receipt', 'आख़िरी पुष्ट चेक-इन'],
    elapsedL: ['On shift for', 'शिफ्ट में समय'],
    phoneL: ['This phone', 'यह फ़ोन'],
    sensorH: ['Phone motion (experimental)', 'फ़ोन की गति (प्रायोगिक)'],
    sensorNote: ['Optional. Uses this phone’s motion sensor only while this page is open and the screen is on. It can only suggest a check-in; it never sends one.', 'वैकल्पिक। यह पेज खुला और स्क्रीन चालू रहने तक ही फ़ोन का गति सेंसर इस्तेमाल होता है। यह सिर्फ़ चेक-इन का सुझाव दे सकता है, खुद कभी नहीं भेजता।'],
    sensorStart: ['Start motion sensing', 'गति सेंसर चालू करें'],
    sensorStop: ['Stop motion sensing', 'गति सेंसर बंद करें'],
    pocketOpen: ['Pocket Guard', 'पॉकेट गार्ड'],
    wayH: ['Warm places near your zone', 'आपके क्षेत्र के पास गर्म जगहें'],
    gconfirmH: ['Send a check-in?', 'चेक-इन भेजें?'],
    gconfirmYes: ['Yes, send check-in', 'हाँ, चेक-इन भेजें'],
    gconfirmNo: ['No, cancel', 'नहीं, रद्द करें'],
    holdExit: ['Hold to exit', 'बाहर निकलने के लिए दबाकर रखें'],
    dim_environment: ['Weather', 'मौसम'],
    dim_motion: ['Motion', 'गति'],
    dim_delivery: ['Your last tap', 'आपका आख़िरी टैप'],
    dim_deadline: ['Deadline', 'समय-सीमा'],
    dim_escalation: ['Contacts', 'संपर्क'],
    delivery_none: ['Nothing waiting to send.', 'भेजने के लिए कुछ बाकी नहीं।'],
    delivery_saved_locally: ['Saved on this phone, not yet received.', 'इस फ़ोन में सहेजा है, अभी मिला नहीं।'],
    delivery_memory_only: ['Only in this open page, not saved on the phone.', 'सिर्फ़ इस खुले पेज में, फ़ोन में सहेजा नहीं।'],
    delivery_sending: ['Sending…', 'भेजा जा रहा है…'],
    delivery_unconfirmed: ['Sent, but no reply. It may not have arrived.', 'भेजा, पर जवाब नहीं आया। शायद न पहुँचा हो।'],
    delivery_received: ['Received by Kanpan’s server.', 'Kanpan के सर्वर को मिल गया।'],
    delivery_rejected: ['Not accepted by Kanpan.', 'Kanpan ने स्वीकार नहीं किया।']
  };
  function t(key, lang = 'en') { const v = S[key]; return v ? v[lang === 'hi' ? 1 : 0] : key; }
  function apply(root, lang = 'en') {
    if (!root) return;
    root.querySelectorAll('[data-i18n]').forEach(el => {
      const v = S[el.dataset.i18n];
      if (!v) return;
      if (el.children.length === 0 || el.dataset.i18nForce) el.textContent = v[lang === 'hi' ? 1 : 0];
    });
    root.setAttribute('lang', lang === 'hi' ? 'hi' : 'en');
  }
  window.kanpanI18n = { t, apply, STRINGS: S };
})();
