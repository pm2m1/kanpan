# Known limitations

Grouped by what it would take to remove them.

## Platform limits (cannot be fixed in a web app)

* **No background sensing.** Motion sensors, timers and the outbox stop when the page is hidden, the screen locks or the browser is closed. Kanpan says so and shows "Monitoring stopped". The server-side deadline does not depend on the page; everything else does.
* **Wake Lock** keeps the screen on only while Kanpan is visible, and drains the battery.
* **Volume buttons** are not delivered to web pages on mobile Chrome or Safari, as far as we could establish. Volume-button acknowledgement is not built. Not tested on devices.
* **Web Push on iPhone** works only for a web app added to the Home Screen (iOS/iPadOS 16.4+). In-browser Safari tabs cannot receive it.
* **Background Sync** exists only in Chromium browsers. Elsewhere, queued check-ins are sent the next time Kanpan is open.
* **No delivery receipts.** Web Push and email report only "accepted by the provider". Kanpan never claims an alert was seen, except when the contact opens it or presses "I've seen this".
* **No SMS or phone calls** (cost, and verified-number requirements). Contacts must use Web Push, email, or keep the page open.

## Evidence gaps (need people, phones or AWS)

* **Nothing is deployed.** No AWS behaviour has been observed. See [AWS_EVIDENCE.md](AWS_EVIDENCE.md).
* **No real phone has been measured.** Sampling rates, jitter, knock detection and Pocket Guard are tested in simulation and headless Chromium only.
* **Motion "possible repetitive tremor" is unvalidated.** Thresholds come from hypotheses and a simulator. It is not a shivering detector and is never used for safety decisions.
  * **Handling vs walking.** The synthetic evaluation found 80 of 84 handling windows labelled walking. The cause was the classifier: its handling rule needed high RMS *and* high entropy, which synthetic handling never had together. Its walking rule had no periodicity test. Walking now also needs a sharp cadence line (Q ≥ 2, chosen on development seeds only). On the untouched evaluation seeds, 70 of 84 handling windows are now handling and 11 are still labelled walking. Walking stays 84/84. Real gait may be less regular than the simulator.
  * **Still windows.** About 40 % of synthetic still windows are *unknown*: the simulator's slow 0.2 Hz tilt survives the linear detrend and lifts RMS above the 0.04 m/s² stillness threshold. This is an abstention, not a false finding, and was left unchanged.
  * **Calibration.** Without a few still windows to learn the noise floor, the detector abstains (`not_calibrated`) for the whole session. Recordings that never hold still therefore spend most of their time abstaining (synthetic self-test: 79 %).
* **Glove knocks:** 75 % of held-out synthetic triples detected (light knocks 33 %). False confirmation prompts are possible with screen taps (simulated). Real gloves, phones and pockets are untested.
* **Environmental estimate (IREQ/DLE)** is an independent implementation of the published heat-balance model. It has not been checked against official reference outputs and has not been validated for riders. Clothing and metabolic presets are assumptions. Zone weather is not street weather.
* **Screen readers** (VoiceOver, TalkBack) and keyboard-only use of every screen have not been tested end to end. Firefox and WebKit have not been tested.
* **No user research.** The usefulness claims for riders, families and supervisors are hypotheses.

## Product decisions (deliberately not built)

* **Break mode** (pausing deadlines): not built. A pause that someone forgets to end silently disables the safety net. The rider ends the shift and starts a new one instead (DECISIONS D-20).
* **Speech recognition** for "I'm OK": not built, because Chrome's recognition sends audio to a server and accidental phrases must not send a check-in. Read-aloud is offered instead (D-10).
* **Automatic check-ins** from motion or knocks: never.
* **Location permission:** zones only. No GPS, no "nearest shelter" by position.
* **Supervisor live spectrogram:** not built. It would expose raw-ish motion to an employer; supervisors see status-level facts only.
* **Strands Agents:** not used. There is no multi-step task for an agent. Bedrock rephrasing is optional and checked (D-11).
* **Step Functions:** not used. One-time Scheduler timers plus conditional writes cover the workflow (D-04).

## Engineering limits

* **Weather:** Open-Meteo's free API is for non-commercial use. A commercial deployment needs its paid plan or another provider. With `WeatherProvider=open-meteo` and polling off, the API fetches on demand with a 15-minute cache.
* **Warm places:** 20 DUSIB night shelters from one public list (verified 20 Dec 2026). No coordinates or opening hours are published, so the app offers a map *search*, not directions. The list goes stale after 45 days.
* **Capacity:** the API throttle (10 req/s) limits simultaneous shifts to about 36 in the worst case (COST.md). Polling, not Lambda concurrency, is the main load.
* **VAPID private key** sits in a Lambda environment variable. Move it to SSM or Secrets Manager before production (a code change: Lambda environment variables cannot use `ssm-secure` references).
* **Notification delivery is not guaranteed.** Kanpan guarantees an attempt, or a recorded reason for none, for every recorded overdue. A provider's "accepted" does not mean the alert was shown or read. A warning accepted just before a check-in cannot be recalled; the follow-up may arrive first. Outbox recovery depends on the one-minute sweeper, so a failed inline attempt can be delayed by about 30–90 s.
* **Email alerts on a shared SNS topic:** filter policies can take up to 15 minutes to propagate, so isolation between shifts cannot be guaranteed in that window. Email is off by default.
* **Alarms** notify nobody unless `OperatorAlarmTopicArn` is set.
* **Weather:** `WeatherProvider` defaults to the labelled demonstration fixture. Live weather needs `open-meteo` (non-commercial terms) or another provider.
* **Abuse:** no per-IP limit or CAPTCHA on creating shifts or teams. AWS WAF cannot attach to an HTTP API, so a per-IP rule needs CloudFront in front.
* **The local server** keeps data in memory. Restarting it loses all shifts (by design for development).
* **The `file://` demo** works for the simulated story and the lab. Live shifts, the service worker and sensors need `http://localhost` or HTTPS.
* **Hindi:** the rider's live screen (status, check-in, environment, sensor, Pocket Guard, glove confirmation), spoken reminders and advisories are in Hindi when chosen. The contact view, its event descriptions, the supervisor view, the lab and the landing page are English only. Alerts to contacts use the contact's chosen language for the server message. No native speaker has reviewed the translations.
