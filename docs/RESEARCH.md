# Research notes and sources

What was read, what it supports, and what it does **not** support. "Read" means the page or text was retrieved during development; "identified" means only a title or abstract fragment was seen. Dates are when we checked.

## Cold exposure

| Topic | Source | Status | What Kanpan uses it for |
|---|---|---|---|
| Wind chill index (table values) | Environment and Climate Change Canada, *Wind chill index*, https://www.canada.ca/en/services/environment/weather/severeweather/wind-chill-index.html (page dated 2025-12-16) | Read 20 Dec 2026 | Eight reference vectors in `tests/environment.test.js`, e.g. (0 °C, 20 km/h) → −5; (−30 °C, 60 km/h) → −50 |
| Wind chill formula | Osczevski R., Bluestein M. (2005). *The new wind chill equivalent temperature chart.* Bull. Amer. Meteor. Soc. 86(10):1453–1458. Same formula used by ECCC and the US National Weather Service | Formula known; paper not re-read | `windChill()`: 13.12 + 0.6215T − 11.37V^0.16 + 0.3965TV^0.16 (T °C, V km/h at 10 m). Applied only for T ≤ 10 °C and V > 4.8 km/h; otherwise "not defined". ECCC's table only shows T ≤ 0 °C and V ≥ 5 km/h |
| Required clothing insulation (IREQ), duration-limited exposure (DLE) | ISO/TR 11079:1993 (structure); Holmér I. (1984) *Required clothing insulation (IREQ) as an analytical index of cold stress*, ASHRAE Trans. 90(1); R package `comf`, function `calcIREQ` (CRAN), as a published port of Holmér's program | Structure and coefficients from the published program/port; **ISO 11079:2007 itself not accessed** | Experimental `ireq()` in `web/lib/environment.js`. No compliance claim. See ENVIRONMENT_MODEL.md |
| Metabolic rate | ISO 8996 activity classes (resting ≈ 70, low ≈ 100, moderate ≈ 165 W/m²) as summarised in secondary sources | Standard not accessed | Presets: waiting 70, riding 95, walking with load 135, carrying/stairs 200 W/m². Editable via the API (`met`). Rider metabolic rate on a two-wheeler is **an assumption** |
| Clothing insulation | ISO 9920 ensemble values as summarised in secondary sources (≈1 clo business suit, ≈2–3 clo heavy winter ensembles) | Standard not accessed | Presets light 1.0, regular winter 1.8, heavy winter 2.6 clo; editable (0.3–4.5) |
| Weather data | Open-Meteo forecast API docs and terms, https://open-meteo.com/en/docs and https://open-meteo.com/en/terms | Read 20 Dec 2026 | `openMeteoProvider` with `timezone=GMT`, `wind_speed_unit=ms`; attribution "Weather data by Open-Meteo.com" (CC BY 4.0). Free API is for **non-commercial** use with daily call limits; a commercial deployment needs a paid plan or another provider |

## Shivering, tremor and phone accelerometers

The frequency bands in the brief (posture < 1 Hz, gait 1–3 Hz, candidate tremor 4–12 Hz, vehicle 15–25 Hz) are treated as **hypotheses**. A literature search (20 Dec 2026, Firecrawl research index) identified these items. Only abstract fragments were seen, so they are leads, not evidence:

* Schneider M.F., Brooke J.D. *Bimodal relationship of human tremor and shivering on introduction to cold exposure.* Accelerometry during cold exposure; the abstract reports that "tremor frequency significantly increases" with cold. Identified only.
* Pozos R.S., Israel D., McCutcheon R., Wittmers L.E. *Human studies concerning thermal-induced shivering, postoperative "shivering," and cold-induced vasodilation.* The abstract mentions "a frequency of 8 to 10 Hz associated with each low-frequency amplitude modulation". Identified only.
* Mullington C.J. et al. *A mechanistic study of the tremor associated with epidural anaesthesia…* The abstract states "a tremor is only shivering if it has the same frequency profile as cold stress-induced shivering". This is the core difficulty: a frequency line alone cannot say "shivering". Identified only.
* Smartphone tremor measurement and inertial-sensor tremor quantification papers (essential/pathological tremor), which show phones *can* measure tremor frequency in controlled postures. They say nothing about riders in traffic. Identified only.

**Conclusion for the product:** there is enough to justify *instrumentation* (measure band power around 4–12 Hz carefully, with quality gates). There is **not** enough to claim detection of shivering from a phone in a pocket or on a scooter. Kanpan therefore labels the state "Possible repetitive tremor (experimental)". It may only suggest a voluntary check-in. The validation protocol (EXPERIMENT_PROTOCOL.md) forbids inducing cold or shivering.

## Signal processing

Standard references for the methods used (Hann window, one-sided PSD normalisation and Parseval, windowed-sinc FIR, zero-phase filtering, parabolic peak interpolation). Implementations were checked numerically against first principles in `tests/dsp.test.js` (FFT vs direct DFT, Parseval within 1e-9, FIR passband/stopband, aliasing suppression). The frequency-doubling trap of the vector magnitude is demonstrated in the original lab and tested.

## Web platform capabilities

| Capability | Finding | Consequence |
|---|---|---|
| Motion sensors | `DeviceMotionEvent` needs a secure context; iOS 13+ needs `DeviceMotionEvent.requestPermission()` from a user gesture; events stop when the page is hidden or the screen locks | Explicit permission button; `suspended`/`stalled` states; no background sensing claims |
| Screen Wake Lock | Available in current Chrome and Safari (16.4+); released when the page is hidden | Pocket Guard shows whether the lock is held and warns about battery |
| Web Push | RFC 8030 (protocol), RFC 8291 (message encryption), RFC 8292 (VAPID). On iOS/iPadOS 16.4+ only for web apps added to the Home Screen | Implemented with VAPID; contact UI explains the Home Screen requirement |
| Background Sync | Chromium only | Progressive enhancement; the outbox otherwise sends when Kanpan is open |
| Volume buttons | Mobile Safari and Chrome for Android do not deliver hardware volume-key presses to web pages as keyboard events, as far as we could establish. **Not tested on devices** | Volume-button acknowledgement not built (KNOWN_LIMITATIONS) |
| Speech | Speech *synthesis* is on-device in most browsers; speech *recognition* in Chrome is server-based | Read-aloud only, opt-in (DECISIONS D-10) |

## Warm places

Delhi Urban Shelter Improvement Board, *Occupancy report*, https://www.delhishelterboard.in/occupancy-report/. Updated 20 Dec 2026; read the same day. It lists shelter codes, locations and clusters, with no coordinates and no opening hours. Twenty shelters were transcribed (`web/lib/waypoints.js`). Helpline 14461 as given by DUSIB. No other source was used; nothing was invented.

## Notifications on AWS

Amazon SNS email subscriptions require recipient confirmation; filter policies on message attributes route one topic to many recipients. EventBridge Scheduler one-time schedules (`at()`), `ActionAfterCompletion: DELETE`, retry policy and dead-letter queue are used as documented by AWS. Not exercised against AWS in this task.

## Comparable projects

A private review (not in this repository) compared Kanpan with earlier AWS hackathon projects using their public write-ups and README files. Public web searches on 20 Dec 2026 did not find further primary sources. No competitor capability is stated in public documentation.
