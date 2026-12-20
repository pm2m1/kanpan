# Signal processing in Kanpan

What the motion sensor does in Kanpan, what it does not do, and the evidence.
Everything here is reproducible with `node --test`, `node tools/knock-eval.mjs` and `node tools/evidence-eval.mjs --synthetic`.

**Evidence label for every number in this file: SYNTHETIC or LOCAL. No phone or person has been measured.**

## 1. Decision: no shivering detection

The original idea was to infer shivering or cold strain from phone motion. We dropped it, for four reasons:

1. **Coupling.** Studies that measure shivering mechanically (mechanomyography) tape a tri-axial accelerometer to the skin over a muscle, for example pectoralis major, during controlled cold-water immersion (Eur J Appl Physiol 2020, doi:10.1007/s00421-019-04288-2). A phone in a jacket pocket, a hand or a handlebar mount is not coupled to a muscle. What it mostly measures is the hand, the walk or the engine.
2. **Overlap.** Accelerometer spectra of shivering put power in the same few hertz as other involuntary oscillations. One study of the human ankle found shivering, clonus and physiological oscillations all peaking near 5–7 Hz. A patent's example spectrum of a shivering subject shows a peak near 6.75 Hz. Walking harmonics, hand tremor (8–12 Hz) and a single-cylinder idle (about 10–17 Hz) overlap the same band.
3. **Ground truth.** Validating a shivering detector needs induced cold exposure with physiological reference measures. This project rules that out, rightly.
4. **Harm.** A false "not shivering" is false reassurance. A false "shivering" is a needless alarm.

So Kanpan never claims to detect cold, shivering, hypothermia or safety.

**Update (complete-platform brief).** The brief asked for an experimental activity and tremor-evidence pipeline. We built it as *instrumentation*: §4 below. It does not reverse this decision. Its output is labelled "Possible repetitive tremor (experimental)", it abstains by default, and it can only show a suggestion to check in. It never sends, certifies or escalates anything. The four reasons above are why.

## 2. What the sensor is for: hearing a deliberate knock

Winter problem: cold, gloved hands miss touch targets, and ordinary gloves do not work on capacitive screens. We are testing whether the phone can distinguish intentional knocks through gloves from ordinary handling. A detected pattern alone cannot establish intent.

### Browser sensor facts that shape the design

| Fact | Consequence |
|---|---|
| `devicemotion` is usually delivered at ≤60 Hz (Chrome reports `interval` 16.6 ms; Firefox for Android has historically been slower or variable, see Mozilla bugs 1217942 and 1515780) | Nyquist ≈ 30 Hz. Engine vibration at 25–50 Hz **aliases** into the band. The detector treats sustained energy as "too much motion" instead of trying to filter it out. |
| Event timestamps jitter by a few ms | Every filter coefficient is recomputed from the real `Δt` of each sample, so the cutoff does not drift with jitter. |
| `acceleration` (gravity removed) is `null` on some devices | The detector uses `accelerationIncludingGravity` when available. Its own high-pass removes gravity. |
| Events stop when the page is hidden or the screen is off | Glove mode works only while Kanpan is open. The UI says so, and the button always works. |
| iOS needs `DeviceMotionEvent.requestPermission()` from a tap | Permission is requested only when the rider turns glove mode on. |

### Detector (`web/knock.js`)

Per sample, with input in m/s² and any phone orientation:

1. **One-pole high-passes per axis**: `α = RC/(RC+Δt)`, `h[n] = α(h[n−1] + x[n] − x[n−1])`. A 4 Hz high-pass feeds the noise floor and the stillness gates (removes gravity, tilt and walking's fundamental). **v2** adds a separate 10 Hz high-pass for the knock energy itself, so slow handling no longer looks like an impulse.
2. **Energy** `e = hx² + hy² + hz²` (from the 10 Hz branch in v2). A fixed rotation R preserves the Euclidean norm, so `e` is orientation invariant. Taking `|a|` *before* filtering is a nonlinear rectifier: `|sin ωt|` has its fundamental at 2ω. That is the lab's 3 Hz → 6 Hz demonstration. A square-law detector *after* a linear filter is the standard energy detector and has no such artifact.
3. **Noise floor**: median of `e` over the last 1.5 s. A knock is 2–3 samples out of ~90, so the median ignores it.
4. **Adaptive threshold** `T = max(eMin, 30 × floor)`, with `eMin` = 6 in v1 and **2.5 in v2**. This is a constant-false-alarm-rate (CFAR) style rule: the threshold rides on the background instead of being one fixed number. 30× is about 15 dB.
5. **Knock** = a rising crossing of T, then a 110 ms refractory period. A crossing that stays above T for more than 90 ms is not an impulse, so it spoils the group.
6. **Pattern** = exactly three knocks, 120–700 ms apart, with ≥500 ms of quiet before and ≥800 ms after.
7. **Abstention.** It refuses to listen (status `too-much-motion`) when the floor exceeds 0.8 (m/s²)², or the median 1–4 Hz power exceeds 0.6 (m/s²)². That band is a difference of two second-order low-passes and catches walking and swaying. It also requires the floor to stay ≤0.1 (m/s²)² across the whole triple. It reports `sensor-unreliable` when the stream is slower than 30 Hz or has gaps >120 ms.
8. **Touch suppression (v2).** `touch(t)` is called on every pointer or key press while glove mode is on. A screen tap spoils any group in progress and requires fresh quiet.
9. **Product guard.** A pattern sends nothing. It opens a full-screen confirmation ("Send a check-in?") with a screen-sized **Yes** button, a **No** button and a 15 s automatic cancel. Only **Yes** sends.

Every threshold was set from measured distributions on the *dev* scenes only. For example, the 1–4 Hz gate: held still, p99 = 0.42; walking, median = 1.13; gate = 0.6.

### Evaluation (synthetic, seeded, `node tools/knock-eval.mjs`)

The scenes come from a physical model, not recordings (`web/knock-sim.js`). Motion is evaluated at 1 kHz, passed through a 40 Hz sensor low-pass, and read at ~60 Hz with ±2.5 ms jitter. Gravity is included and slowly tilts.

**Why v1 found only 127 of 200.** On the old test split, most misses had two of three knocks detected: the weakest knock fell below `eMin` 6. False patterns while handling came from slow motion leaking through the 4 Hz energy filter.

**Splits.** v1 was tuned on `dev-v1` (seeds 1–100). The old "test" split (seeds 5001–5200) was inspected during the investigation, so it is now **development** data. v2 was tuned on `dev-v1`, `old-test` and a wider `dev-wide` split. Thresholds were then frozen and a **fresh `heldout-v2` split (seeds 70001–70400)** was run once. Full tables: [results/knock-eval-v2.txt](results/knock-eval-v2.txt), [results/knock-eval-v1.txt](results/knock-eval-v1.txt).

| Split | Positives: v1 | Positives: v2 | False patterns v1: handling (40 min) / screen taps (40 min) / four knocks (4 min) | False patterns v2 |
|---|---|---|---|---|
| dev-v1 | 82/100 | 91/100 | – | 0 / 2 (30 min) / 0 (3 min) |
| old-test (now dev) | 127/200 | 151/200 | 2 / 2 / 4 | 0 / 3 / 1 |
| **heldout-v2** | **254/400** | **300/400** | 6 / 2 / 7 | **0 / 3 / 1** |

"Four knocks" false patterns happen when one knock of four is missed, leaving a clean triple.

Held-out v2 detection by the weakest knock in the triple (peak m/s² before the sensor filter): 4.5–6 → 29/87 (33 %); 6–8 → 68/88 (77 %); 8–12 → 130/145 (90 %); 12–22 → 73/80 (91 %). Median latency from the third knock to the pattern ≈ 820 ms (the 800 ms quiet-after rule).

**Reading this honestly**

* Firm knocks work in simulation. Light knocks are still weak. The rider sees and feels each heard knock (●●○ plus a short vibration), so a miss is visible and can be repeated.
* The simulated screen-tap scenes do not call `touch()`. In the app, real taps also suppress patterns, so 4.5/h is a pessimistic simulated figure. It has not been measured.
* Because a pattern now only *asks* for confirmation, a false pattern costs one extra screen. It no longer risks a false check-in, so v2 could lower `eMin` safely.
* **None of this is measured on a real phone.** The model's knock amplitudes (4.5–22 m/s²) and vibration spectra are engineering guesses.

## 3. The spectral lab (`web/motion.js`), audited

* 4 s window, linear interpolation onto a 50 Hz grid. For a 60 Hz input, linear interpolation is a sinc² low-pass: −0.07 dB at 3 Hz, −0.5 dB at 8 Hz, −1.2 dB at 12 Hz, −3.3 dB at 20 Hz. It does not remove aliases that are already in the 60 Hz stream.
* A direct DFT at 0.25 Hz spacing. That equals the native resolution 1/T, so the display does not over-resolve. A Hann window gives a main lobe of ±0.5 Hz (±2 bins), first sidelobe about −31 dB, and up to 1.42 dB scalloping for off-bin tones. A 3 Hz tone falls exactly on a bin.
* Per-axis mean removal, then summed per-axis power: invariant to a fixed rotation (tested with an 8 Hz tone rotated into x and y).
* Magnitude doubling. With gravity removed, `|a|` of a single-axis sine has no power at f and its fundamental at 2f. With gravity included, `|g + a| ≈ |g| + a·ĝ` for small `a`. That keeps the component *along* gravity linear, and mostly discards the perpendicular ones. Either way, magnitude is the wrong input for spectral analysis.
* The share of power in the 4–12 Hz band is shown as a description, never as a physiological marker.

## 4. The full pipeline (`web/dsp.js`, `web/lib/evidence.js`)

The original `motion.js` (§3) is kept unchanged for the lab's 3 Hz/6 Hz demonstration and its regression tests. The live pipeline is separate:

1. **Validation.** Non-finite values and values above 196 m/s² (20 g) are rejected; non-monotonic timestamps are counted and dropped.
2. **Stream statistics.** Rate from the median interval, P95 interval, jitter (SD), gaps > 100 ms, coverage.
3. **Grid choice.** 50 Hz when the measured rate allows (≥ 0.94 × 50), else 40, 25 or 20 Hz. Bands that lie above the grid's Nyquist limit are reported as unobservable (`null`).
4. **Resampling with anti-aliasing.** Linear interpolation onto a 4× fine grid (200 Hz for 50 Hz), then a zero-phase Blackman-windowed sinc FIR (241 taps, cutoff 0.45·fs = 22.5 Hz), then decimation. Tested: passband within 0.2 dB up to 21 Hz, stopband below −40 dB, a 28 Hz tone in a 60 Hz stream suppressed by more than 20 dB.
5. **Per-axis linear detrend** (removes gravity and slow tilt), **periodic Hann window**, radix-2 FFT, one-sided PSD in (m/s²)²/Hz with window-power normalisation (Parseval checked to 1e-9).
6. **P_total(f) = P_x(f) + P_y(f) + P_z(f).** Never the magnitude of the vector (frequency doubling, §3).
7. **Features** per 4 s window, every 2 s (50 % overlap): RMS; band powers (posture 0.1–1, gait 1–3, candidate tremor 4–12, vehicle 15–22, total 0.5–22 Hz); `R_shiver = P_tremor/P_total`; `R_gait = P_tremor/P_gait` (∞ when gait power is zero, `null` when both are); peak frequency in 0.5–20 Hz with parabolic refinement; peak prominence (dB over the median spectrum); sharpness Q (peak/−3 dB width); normalised spectral entropy.
8. **Quality gates** (window rejected, reason given): rate too low, gap > 100 ms, P95 interval > 40 ms, coverage < 95 %, non-monotonic or invalid samples. **Artifact flags** from crest factor and kurtosis (`impulsive`, `large_impact`).
9. **Feature frame** `kanpan.frame.v2`: the features above plus quality and sampling statistics. No raw samples. Uploaded in batches of ≤ 15 every 10 s, and only with the rider's motion-sharing consent.
10. **Timing.** About 0.8 ms per window in Node on an Apple Silicon laptop and up to about 4 ms in headless Chromium, every 2 s. No Web Worker (DECISIONS D-07).

### Experimental evidence rules (`web/lib/evidence.js`)

Each window is classified **stationary / walking / vehicle / handling / candidate_tremor / unknown** by explicit rules, with the failed criteria as reasons (`not_share`, `not_prominent`, `no_calibrated_floor`, …). A candidate needs all of:

`R_shiver ≥ 0.5` (≥ 0.7 while the recent context is walking or vehicle) · `R_gait ≥ 3` · prominence ≥ 10 dB · Q ≥ 3 (≥ 5 in context) · entropy ≤ 0.6 · tremor-band power ≥ 10 dB above a **calibrated floor**. The floor is the median tremor-band power of recent stationary windows. Without a floor the detector abstains.

Walking also needs a sharp cadence line: the dominant peak's Q ≥ 2 (`walkMinQ`). Low-frequency motion with a broad peak is labelled **handling** (`aperiodic_low_frequency_motion`), and handling uses the stricter in-context candidate thresholds.

The tracker reports **UNAVAILABLE** (sensor not running: missing data stays missing), **INSUFFICIENT** (< 80 % of the last 30 s usable, **or no calibrated noise floor yet**: reason `not_calibrated`), **NO_PATTERN** (only once calibrated), or **POSSIBLE_TREMOR** (≥ 20 s of candidate windows in the last 30 s). It leaves POSSIBLE_TREMOR only after 60 s without a candidate (hysteresis). Its "evidence" is literally the count of candidate seconds. No probability is computed.

All thresholds come from the brief's hypotheses and the synthetic simulator. They are **not validated on people**.

### Synthetic evaluation of the evaluator (`node tools/evidence-eval.mjs --synthetic`)

[Output](results/evidence-eval-synthetic.txt). Three pseudo-participants × four conditions, SYNTHETIC. No false POSSIBLE_TREMOR episodes, and the first decision comes after about 26 s (the 30 s window must fill first).

**Handling vs walking: diagnosis.** The independent evaluation found 80 of 84 synthetic handling windows labelled walking. I checked each possible cause on simulator **development seeds 1–30** (870 windows per condition) and did not look at the evaluation seeds:
* *Feature extraction* behaves as specified. `dsp.test.js` covers the spectrum, band powers and quality gates, and the per-window features of the diagnostic run were consistent with the generated signals.
* *Generator:* handling bursts are 0.3–0.8 s single cycles, so their energy falls at 1.25–3.3 Hz, inside the gait band. This is plausible for slow handling, but it has no impacts.
* *Classifier* (the cause): handling needed RMS > 2.5 **and** entropy > 0.7. Synthetic handling met each condition in some windows, never both together, and walking had no periodicity test at all. Q separates the classes: walking p10 = 2.81, handling p90 = 1.75. Hence `walkMinQ = 2`.
* *Methodology:* synthetic data only, three pseudo-participants, one generator. A real-phone study must measure gait Q.

| Evaluation self-test (all participants) | before | after |
|---|---|---|
| handling → walking | 80 / 84 | 11 / 84 |
| handling → handling | 1 / 84 | 70 / 84 |
| walking → walking | 84 / 84 | 84 / 84 |
| vehicle → vehicle | 84 / 84 | 84 / 84 |
| false POSSIBLE_TREMOR episodes | 0 | 0 |
| time INSUFFICIENT/UNAVAILABLE | lower | 0.79 (uncalibrated recordings now abstain) |

**Still windows** stay about 40 % *unknown*: the simulator's slow 0.2 Hz tilt survives the linear detrend and lifts RMS above 0.04 m/s². This is an abstention, so it was not tuned.

**Abstention is not a finding.** The lab previously showed "No persistent pattern" next to "not calibrated". Without a floor the `above_floor` criterion can never pass, so that "no pattern" could not have come out differently. The tracker now abstains (`INSUFFICIENT`, `not_calibrated`), and the lab's first panel shows the source, quality, calibration and decision, with the reason, before any number.

## 5. Validation plan with real phones (no cold exposure, no induced shivering)

All tests run indoors, at a comfortable temperature, with nobody riding.

1. **Sensor census.** Record 10 s at rest on each phone: Android Chrome, Samsung Internet, iOS Safari, a ₹8–12k Android. Log the actual rate, jitter (p50/p95 Δt), `interval`, and whether `acceleration` is null.
2. **Knock force sweep.** Bare hand, wool glove, thick riding glove; knuckle on the back; phone in hand, on a table, on a mount. 30 triples each. Report detection by condition.
3. **Mechanical controls.** A phone on a vibrating surface: a washing-machine spin, or a speaker playing 10–50 Hz sine sweeps. A drop of a soft object from fixed heights onto the table next to the phone, as a repeatable impulse.
4. **Held-out interference.** Recorded *before* tuning and never used for it: walking indoors, stairs, sitting in a parked (engine-off) vehicle, typing, pocket in/out. Report false check-ins per hour and abstention percentage.
5. **Replace synthetic parameters.** Fit knock amplitude and duration from step 2. Re-run `tools/knock-eval.mjs` with the fitted ranges. Freeze thresholds before running step 4.
6. **Acceptance for a pilot.** ≥90% detection for firm gloved knocks, and ≤1 false confirmation prompt per 10 hours of normal handling. Otherwise glove mode stays labelled "experimental".
7. **Motion evidence.** Use the recorder (`#/lab`) and `tools/evidence-eval.mjs` under [EXPERIMENT_PROTOCOL.md](EXPERIMENT_PROTOCOL.md). Report false POSSIBLE_TREMOR episodes per hour, abstention and confusion by condition, with one participant held out.
