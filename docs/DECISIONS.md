# Decisions

Short records: the decision, why, and what would change it.

**D-01 · Keep the static, zero-dependency frontend.** The site works from `file://`, from any static host and as a PWA, with no build step. A framework would add a toolchain without solving any problem we have. *Revisit if* the UI grows past what plain modules keep readable.

**D-02 · Write shared logic once.** Evidence rules, weather maths, the exposure model, the assessment state machine, advisory templates and waypoints live in `web/lib/` and are copied byte-for-byte into `backend/src/shared/` (`scripts/sync-shared.mjs`). The server can then re-check what a phone reports with the same rules. A test fails on drift.

**D-03 · One EventBridge Scheduler timer per deadline, plus a 1-minute sweeper.** Deadlines must fire with no device involved. A one-time `at()` schedule per deadline version is exact and costs nothing at rest. The sweeper covers the case where creating a timer failed (recorded as `monitoring_degraded`). The early-fire path re-arms under a new name (`-r<clock>`) because the running schedule still holds its name.

**D-04 · No Step Functions.** The escalation is "wait 3 min, check for an acknowledgement, maybe alert the second contact, retry with backoff up to 4 rounds". That is the same timer primitive again (`escalate` timers) with state in DynamoDB. A state machine per overdue would add a service, an IAM surface and per-transition cost without new guarantees. *Revisit if* escalation grows branches (phone calls, human dispatch).

**D-05 · No reserved Lambda concurrency.** The account limit is 10; reserving capacity for one function takes it from the other. Load is tiny (see COST.md). Throttling is handled by API Gateway limits and Scheduler retries.

**D-06 · Knock detector v2 and fresh splits.** v1 missed weak knocks (`eMin` 6) and fired on slow handling (4 Hz high-pass). v2 uses a separate 10 Hz knock-energy filter, `eMin` 2.5 and touch suppression. It was tuned on `dev-v1`, `old-test` and `dev-wide`. The old held-out split had been inspected, so it was re-labelled as development data, and a fresh `heldout-v2` split (seeds 70001+) was run once after freezing. All results are SYNTHETIC.

**D-07 · No Web Worker for DSP.** Analysis takes about 0.8 ms per 4 s window in Node and up to about 4 ms in headless Chromium, once every 2 s. That is under 0.2 % of the main thread. A worker would add messaging and lifecycle complexity for no measurable gain. *Revisit if* phone measurements show long tasks over 50 ms.

**D-08 · Bands end at 22 Hz.** A 50 Hz grid has a 25 Hz Nyquist limit, and the anti-alias filter is flat only to about 21 Hz. So "total power up to 30 Hz" in the original specification is impossible; total and vehicle bands use 0.5–22 Hz and 15–22 Hz. At lower grids (40/25/20 Hz) the vehicle band is reported as unobservable (`null`), not zero.

**D-09 · The exposure model is experimental.** ISO 11079:2007 is not openly available. We implemented the IREQ/DLE structure from ISO/TR 11079:1993 with coefficients as published in the Holmér program and ported in the R `comf` package (`calcIREQ`). This was an independent implementation, not copied code. It is checked by heat-balance residuals and monotonicity, not against the official reference program. It is labelled experimental everywhere and never presented as a safe time.

**D-10 · No speech recognition.** Spoken acknowledgement would need the Web Speech recognition API. In Chrome it streams audio to a cloud service; Safari support varies; noisy streets make it unreliable. A false "yes" would be worse than none. Instead: read-aloud prompts (speech *synthesis*, opt-in) plus a full-screen confirmation button.

**D-11 · Bedrock is optional; no agent framework.** Deterministic templates cover every message in English and Hindi. Bedrock may only rephrase a template. The result is checked for the same facts (numbers and times), the same names, length limits and forbidden claims; otherwise the template is used. No tool use or autonomy is needed, so Strands Agents would add nothing. Off by default (`BedrockModelId` empty).

**D-12 · Outbox in verified localStorage, not IndexedDB.** There is at most one pending check-in per shift. Synchronous verified writes (write, read back, compare) let the UI say honestly whether it is saved. IndexedDB's asynchronous transactions would complicate that guarantee for no capacity benefit.

**D-13 · Web Push on `node:crypto`.** RFC 8291 (aes128gcm) and RFC 8292 (VAPID, ES256) take ~150 lines and avoid a dependency. Verified byte-for-byte against the RFC 8291 Appendix A vector.

**D-14 · Email through one SNS topic with filter policies.** Each subscription filters on `{sid, role}` message attributes, so one topic serves every shift. SNS's own confirmation email is the consent step. No tokens or links with tokens are ever put in emails.

**D-15 · Weather: fixture by default, Open-Meteo opt-in.** Local runs never touch the network unless asked (`KANPAN_WEATHER=open-meteo`). The fixture is labelled "demonstration fixture (not a measurement)" in every response and on screen. Open-Meteo's free API is for non-commercial use, which needs attention before any commercial deployment.

**D-16 · Waypoints from the DUSIB occupancy report only.** It is the only public, dated list found. It has no coordinates or hours, so Kanpan shows none and computes no distances. Zone hints are Kanpan's inference from locality names.

**D-17 · Contact access via a token in the URL fragment.** The fragment is never sent to servers or in `Referer`. The token is sent as a bearer header and stored server-side only as a hash. The rider can revoke each link.

**D-18 · `config.js` is network-first with an offline fallback in the service worker.** It holds only the public API address and public VAPID key. Without a cached copy, an offline restart could not find the server to send the saved check-in (found by the browser offline test). API responses are never cached.

**D-19 · Hosting.** The frontend is static. The deployment guide uses Amplify Hosting (manual, outside the SAM stack) or any HTTPS static host. The backend template does not create hosting, so the API can be deployed and tested independently.

**D-20 · Break mode not built.** A "break" that pauses deadlines would let a missed check-in go unnoticed, which is exactly what Kanpan exists to prevent. The safe alternative is to choose a longer interval at the start or end the shift. *Revisit with* an explicit, time-limited break that the contact sees.

**D-21 · Transactional outbox in the existing table, not DynamoDB Streams or SQS.** Notification work is written in the same `TransactWriteItems` as the state change that needs it, as a `SWEEP` item with a 30 s lease. The existing one-minute sweeper retries it. Streams or SQS would add a second Lambda trigger and more concurrency on an account limited to 10, and they would still need idempotent consumers. *Cost:* up to about a minute's delay when the inline attempt fails. *Revisit with* higher volume, where a stream consumer would remove the polling.

**D-22 · Reconcile, don't replay.** `onNotify` derives what should be true from the authoritative state (META versions, ledger events, ESC, attempts) every time it runs, instead of acting on the event that triggered it. Retries, duplicate Scheduler deliveries, restarts and concurrent workers therefore converge on one outcome.

**D-23 · A warning that was accepted cannot be recalled; a follow-up is sent instead.** If a check-in lands after a provider accepted the warning, every alerted role gets exactly one follow-up. If it lands before the provider call, the alert is recorded `not_sent` and nobody is messaged. Whether the follow-up arrives before or after the warning is outside Kanpan's control and is documented.

**D-24 · A switched-off contact link answers exactly like a wrong one (404).** A rider may need to cut someone off without that being announced. The contact page lists every possible cause (mistyped, switched off, deleted) rather than guessing one.

**D-25 · Weather source is an explicit deployment parameter.** `WeatherProvider` is `none`, `fixture` (default, always labelled “demonstration weather, not a measurement”) or `open-meteo` (live; non-commercial terms). An unknown value means `none`. Live weather is never hard-coded, and nothing is ever guessed when a provider fails.

**D-26 · An uncalibrated motion detector abstains, and walking must be periodic.** Without a noise floor the `above_floor` criterion can never pass, so a “no pattern” would be a finding the detector could not have contradicted: the tracker reports `INSUFFICIENT` (`not_calibrated`) instead. Walking now also needs a sharp cadence line (Q ≥ 2). That threshold was chosen on simulator development seeds 1–30, not on the evaluation self-test seeds (900–911). Aperiodic low-frequency motion is labelled handling, and handling uses the stricter tremor thresholds. Real gait has not been measured.

**D-27 · Service-worker cache version = fingerprint of the shell.** `scripts/sw-version.mjs` hashes every cached shell file into `VERSION`; a test fails if it is stale, so no shell change can ship under an old cache name. Users still choose when to switch (no forced `skipWaiting`).
