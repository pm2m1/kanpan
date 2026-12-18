# Signal processing in Kanpan

What the motion sensor does in Kanpan, what it does not do, and the evidence.
Everything here is reproducible with `node --test` and `node tools/knock-eval.mjs`.

## 1. Decision: no shivering detection

The original idea was to infer shivering or cold strain from phone motion. We dropped it, for four reasons:

1. **Coupling.** Studies that measure shivering mechanically (mechanomyography) tape a tri-axial accelerometer to the skin over a muscle, for example pectoralis major, during controlled cold-water immersion (Eur J Appl Physiol 2020, doi:10.1007/s00421-019-04288-2). A phone in a jacket pocket, a hand or a handlebar mount is not coupled to a muscle. What it mostly measures is the hand, the walk or the engine.
2. **Overlap.** Accelerometer spectra of shivering put power in the same few hertz as other involuntary oscillations. One study of the human ankle found shivering, clonus and physiological oscillations all peaking near 5–7 Hz. A patent's example spectrum of a shivering subject shows a peak near 6.75 Hz. Walking harmonics, hand tremor (8–12 Hz) and a single-cylinder idle (about 10–17 Hz) overlap the same band.
3. **Ground truth.** Validating a shivering detector needs induced cold exposure with physiological reference measures. This project rules that out, rightly.
4. **Harm.** A false "not shivering" is false reassurance. A false "shivering" is a needless alarm.

So Kanpan never claims to detect cold, shivering, hypothermia or safety. **The motion lab keeps the original spectral analysis as an explanation, not as a product feature.**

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

1. **One-pole high-pass, 4 Hz, per axis**: `α = RC/(RC+Δt)`, `h[n] = α(h[n−1] + x[n] − x[n−1])`. This removes gravity, tilt and walking's fundamental.
2. **Energy** `e = hx² + hy² + hz²`. A fixed rotation R preserves the Euclidean norm, so `e` is orientation invariant. Taking `|a|` *before* filtering is a nonlinear rectifier: `|sin ωt|` has its fundamental at 2ω. That is the lab's 3 Hz → 6 Hz demonstration. A square-law detector *after* a linear filter is the standard energy detector and has no such artifact.
3. **Noise floor**: median of `e` over the last 1.5 s. A knock is 2–3 samples out of ~90, so the median ignores it.
4. **Adaptive threshold** `T = max(6, 30 × floor)`. This is a constant-false-alarm-rate (CFAR) style rule: the threshold rides on the background instead of being one fixed number. 30× is about 15 dB.
5. **Knock** = a rising crossing of T, then a 110 ms refractory period. A crossing that stays above T for more than 90 ms is not an impulse, so it spoils the group.
6. **Pattern** = exactly three knocks, 120–700 ms apart, with ≥500 ms of quiet before and ≥800 ms after.
7. **Abstention.** It refuses to listen (status `too-much-motion`) when the floor exceeds 0.8 (m/s²)², or the median 1–4 Hz power exceeds 0.6 (m/s²)². That band is a difference of two second-order low-passes and catches walking and swaying. It also requires the floor to stay ≤0.1 (m/s²)² across the whole triple. It reports `sensor-unreliable` when the stream is slower than 30 Hz or has gaps >120 ms.
8. **Product guard.** A pattern produces a local preview only. The rider must explicitly press **Check in** to send.

Every threshold was set from measured distributions on the *dev* scenes only. For example, the 1–4 Hz gate: held still, p99 = 0.42; walking, median = 1.13; gate = 0.6.

### Evaluation (synthetic, seeded, `node tools/knock-eval.mjs`)

The scenes come from a physical model, not recordings (`web/knock-sim.js`). Motion is evaluated at 1 kHz, passed through a 40 Hz sensor low-pass, and read at ~60 Hz with ±2.5 ms jitter. Gravity is included and slowly tilts. The *test* rows use different seeds and wider parameter ranges than the *dev* rows used for tuning, so they are held out.

| Set | Scene | Clips | Minutes | Detected | False check-ins | Per hour | Not listening |
|---|---|---|---|---|---|---|---|
| dev | three knocks | 100 | 10 | 82/100 | 0 | 0 | 0.8% |
| test | three knocks | 200 | 20 | **127/200** | 0 | 0 | 2% |
| test | two knocks | 40 | 4 | – | 0 | 0 | 4.2% |
| test | four knocks | 40 | 4 | – | 4 | – | 4.2% |
| test | three slow knocks | 40 | 5.3 | – | 0 | 0 | 4.4% |
| test | 20 Hz sensor stream | 40 | 5.3 | – | 0 | 0 | 87.4% |
| test | held still | 40 | 40 | – | 0 | 0 | 5% |
| test | tapping the screen | 40 | 40 | – | 2 | **3** | 5.1% |
| test | picking up / putting down | 40 | 40 | – | 2 | **3** | 15.9% |
| test | walking | 40 | 40 | – | 0 | 0 | 85.6% |
| test | engine idling | 40 | 40 | – | 0 | 0 | 40.5% |
| test | riding (handlebar) | 40 | 40 | – | 0 | 0 | 70.4% |
| dev | picking up / putting down | 30 | 30 | – | 6 | **12** | 7.5% |

Held-out detection by the weakest knock in the triple (peak m/s² before the sensor filter):

| Weakest knock | Detected |
|---|---|
| 4.5–6 | 16/107 (15%) |
| 6–8 | 64/101 (63%) |
| 8–12 | 93/114 (82%) |
| 12–22 | 76/78 (97%) |

**Reading this honestly**

* Firm knocks work in simulation. Light knocks mostly don't. The rider sees and feels each heard knock (●●○ plus a short vibration), so a miss is visible and can be repeated.
* Lowering the energy floor from 6 to 4 raised held-out detection from 64% to 78% but roughly quadrupled false check-ins. We kept 6, because a false check-in tells a contact "fine" when nobody meant it.
* Four knocks sometimes become a check-in when one knock is missed. That is acceptable: the rider wanted to check in.
* Handling the phone produces 3–12 false patterns per hour of continuous handling. That is why automatic sending is disabled.
* **None of this is measured on a real phone yet.** The model's knock amplitudes (4.5–22 m/s²) and the vibration spectra are engineering guesses.

## 3. The spectral lab (`web/motion.js`), audited

* 4 s window, linear interpolation onto a 50 Hz grid. For a 60 Hz input, linear interpolation is a sinc² low-pass: −0.07 dB at 3 Hz, −0.5 dB at 8 Hz, −1.2 dB at 12 Hz, −3.3 dB at 20 Hz. It does not remove aliases that are already in the 60 Hz stream.
* A direct DFT at 0.25 Hz spacing. That equals the native resolution 1/T, so the display does not over-resolve. A Hann window gives a main lobe of ±0.5 Hz (±2 bins), first sidelobe about −31 dB, and up to 1.42 dB scalloping for off-bin tones. A 3 Hz tone falls exactly on a bin.
* Per-axis mean removal, then summed per-axis power: invariant to a fixed rotation (tested with an 8 Hz tone rotated into x and y).
* Magnitude doubling. With gravity removed, `|a|` of a single-axis sine has no power at f and its fundamental at 2f. With gravity included, `|g + a| ≈ |g| + a·ĝ` for small `a`. That keeps the component *along* gravity linear, and mostly discards the perpendicular ones. Either way, magnitude is the wrong input for spectral analysis.
* The share of power in the 4–12 Hz band is shown as a description, never as a physiological marker.

## 4. Validation plan with real phones (no cold exposure, no induced shivering)

All tests run indoors, at a comfortable temperature, with nobody riding.

1. **Sensor census.** Record 10 s at rest on each phone: Android Chrome, Samsung Internet, iOS Safari, a ₹8–12k Android. Log the actual rate, jitter (p50/p95 Δt), `interval`, and whether `acceleration` is null.
2. **Knock force sweep.** Bare hand, wool glove, thick riding glove; knuckle on the back; phone in hand, on a table, on a mount. 30 triples each. Report detection by condition.
3. **Mechanical controls.** A phone on a vibrating surface: a washing-machine spin, or a speaker playing 10–50 Hz sine sweeps. A drop of a soft object from fixed heights onto the table next to the phone, as a repeatable impulse.
4. **Held-out interference.** Recorded *before* tuning and never used for it: walking indoors, stairs, sitting in a parked (engine-off) vehicle, typing, pocket in/out. Report false check-ins per hour and abstention percentage.
5. **Replace synthetic parameters.** Fit knock amplitude and duration from step 2. Re-run `tools/knock-eval.mjs` with the fitted ranges. Freeze thresholds before running step 4.
6. **Acceptance for a pilot.** ≥90% detection for firm gloved knocks, and ≤1 false check-in per 10 hours of normal handling. Otherwise glove mode stays labelled "experimental".
