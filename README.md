# Kanpan · कंपन

A Winter Hacks 2026 experiment for outdoor workers on cold shifts. Can we tell when a motion reading is unreliable before asking a stationary rider to check in?

## Run the motion lab

Open **web/index.html** directly in a browser. The synthetic examples work offline with no installation or account. On macOS, from the repository root run:

```sh
open web/index.html
```

1. Select **3 Hz** to see the original frequency.
2. Select **3 Hz · magnitude**. Rectifying this single-axis signal creates a 6 Hz peak inside the shaded band.
3. Select **8 Hz** to see a known signal inside the band.

For a real recording, use a compatible phone browser on a trusted HTTPS origin, allow motion access and keep the page visible. The page uses the browser's gravity-excluded acceleration, keeps the four-second sample in memory and sends nothing to a server. No phone compatibility has been established yet.

## Test

Run `node --test` in the repository root with Node.js 20 or later. No external packages are required.

## Measurement and limits

The lab linearly interpolates onto a 50 Hz grid, removes each axis mean, applies a Hann window and calculates a direct Fourier transform at 0.25 Hz intervals. It sums the three power spectra. The highlighted percentage is the 4–12 Hz share of displayed power from 0.5 through 20 Hz. The rate and gap checks are exploratory. This display does not correct aliasing, sensor placement changes or vehicle vibration.

**The demo cannot detect cold strain or determine safety.** Motion has many possible causes. Test indoors at a comfortable temperature, while stationary. Never induce shivering, test while driving or use this for emergency decisions.

## Next experiment

Compare a simple threshold with interference rejection on held-out mechanical controls and labelled synthetic mixtures. Record false triggers and abstentions. Keep physiological claims separate from these tests.

The proposed AWS workflow will track a voluntary check-in deadline independently of phone connectivity. A missed acknowledgement would report only that a check-in was missed. This repository does not yet deploy AWS resources or send alerts.
