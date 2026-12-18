# Kanpan · कंपन

A Winter Hacks 2026 prototype for people working outdoors on cold mornings in India. It has two parts:

* **Check-in demo.** A rider confirms a planned check-in and sees whether it was actually *received*. Their trusted contact sees what reached Kanpan, what is overdue, and what is simply unknown. **Demo only: no messages are sent, and the people are fictional.**
* **Motion lab.** A signal-processing demonstration of why motion alone can mislead: the same 3 Hz input reads as 6 Hz if you analyse its magnitude.

The original research question still stands: can we tell when a motion reading is unreliable? The lab is kept independent of check-in state. Nothing in the check-in flow uses motion.

## Run it

No install, no account, no network. Either open the file directly:

```sh
open web/index.html          # macOS; or double-click web/index.html
```

or serve the folder (needed only for phone motion recording, which requires HTTPS or localhost):

```sh
python3 -m http.server 8000 --directory web
# then visit http://localhost:8000/
```

Routes are hash-based, so back, refresh and deep links work from `file://` and any static host:

| Route | Screen |
|---|---|
| `#/` | Public site |
| `#/rider` | Rider app (one hand, thumb-reach button) |
| `#/contact` | Trusted-contact view of the same session |
| `#/lab` | Motion lab |

## One-minute demo (works with sound off)

1. Open `web/index.html`. Drag **Demo time** on "A tap is not a receipt" to see both sides of one morning.
2. Press **Try a check-in**, then **Start demo shift**. The demo clock reads 05:10; next check-in due 05:20.
3. Open **Demo controls** and turn **Phone signal** off.
4. Press **Check in**. The top of the screen says **Not received yet**. Extra taps don't create duplicates.
5. Press **+15 min**. The clock passes the 05:20 deadline.
6. Switch to **Contact**: **Check-in overdue**, with the phone's signal shown as *Unknown*.
7. Turn **Phone signal** on. After a moment the contact sees **Late check-in received**, and the overdue event stays in the history.
8. Go to **Motion lab**: the same 3 Hz input shows a 3.00 Hz peak with per-axis power and 6.00 Hz with vector magnitude, both computed live.

Other states to try: **Lose next reply** (the server gets it, the phone doesn't hear back: *Not confirmed*, then **Try again** without duplicating), refresh mid-send (*Not confirmed*, never assumed received), **Reset demo** and **End demo**.

The demo stores only fictional fixtures in `localStorage` (`kanpan.demo.v1`). Open rider and contact in two tabs and they stay in sync.

## Motion lab

1. **3 Hz**: the original frequency.
2. **3 Hz · magnitude**: analysing the vector magnitude of this single-axis signal creates a 6 Hz peak inside the shaded band.
3. **8 Hz**: a known signal inside the band.
4. **Record 4 seconds**: on a compatible phone over HTTPS, after an explicit tap and permission prompt. Uses gravity-excluded acceleration, keeps samples in memory only and discards them after analysis. Unsupported, insecure, denied, interrupted, slow and unusable readings each show their own message. No phone compatibility has been established yet.

The lab linearly interpolates onto a 50 Hz grid, removes each axis mean, applies a Hann window and calculates a direct Fourier transform at 0.25 Hz intervals. It sums the three power spectra. The highlighted percentage is the 4–12 Hz share of displayed power from 0.5 through 20 Hz. This is a single-window spectrum, not a spectrogram. The rate and gap checks are exploratory. This display does not correct aliasing, sensor placement changes or vehicle vibration.

**The demo cannot detect cold strain or determine safety.** Motion has many possible causes. Test indoors at a comfortable temperature, while stationary. Never induce shivering, test while driving or use this for emergency decisions.

## Test

```sh
node --test
```

Node.js 20 or later; no packages. 17 tests: the 5 original motion tests plus 12 for the check-in model (`tests/checkin.test.js`). The check-in tests cover the adapter-only receipts, offline pending, rapid repeated taps, lost replies with idempotent retry, late receipts that keep the overdue event, reset without cross-session leakage, reload during a send, persisted fields, and the contact view never exposing phone-only state.

## Files

```
web/index.html        all screens, hash-routed; shared SVG artwork (original)
web/styles/*.css      tokens, base, site, app (rider/contact), lab
web/motion.js         analysis (unchanged)
web/checkin.js        pure check-in model: device side + server side
web/demo-store.js     local demo adapter: persistence, simulated latency, tab sync
web/checkin-ui.js     rider and contact screens
web/site.js           landing interactions (receipt line, 3 Hz preview)
web/lab.js            motion lab UI and recording lifecycle
web/chart.js          SVG spectrum and trace charts
web/app.js            router
docs/DESIGN.md        design decisions, research, library evaluation
docs/aws-adapter.md   proposed (not deployed) AWS deadline service
```

## Next steps

* Build the off-phone deadline service. `docs/aws-adapter.md` sketches API Gateway, Lambda, DynamoDB and Step Functions. **Nothing is deployed and no alerts are sent today.**
* Test with riders: glove taps on real phones, outdoor glare, low-end Android browsers.
* Motion research: compare a simple threshold with interference rejection on held-out mechanical controls and labelled synthetic mixtures. Record false triggers and abstentions. Keep physiological claims separate.
