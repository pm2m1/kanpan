# Demonstration script (3 minutes, works muted)

Every beat has on-screen text, so the video makes sense without sound. There are two versions:

* **A. AWS demonstration.** Only after deployment and the evidence in [AWS_EVIDENCE.md](AWS_EVIDENCE.md). This is the one that proves the claim.
* **B. Local demonstration.** Runs today. Every frame carries the caption **"Local simulation: laptop server, not AWS"**. It must never be cut into version A.

The line "The standard says you have 45 minutes. His body said 18." from the original concept is **illustrative**, not a measurement. Use it only as a clearly fictional framing, or not at all. The script below does not use it.

## One-sentence pitch

> When a rider out in the winter cold stops checking in, Kanpan's server notices on its own timer and tells the person they chose, even if the rider's phone has no signal and every app is closed.

## Script

| Time | Screen | On-screen text (captions) | Notes |
|---|---|---|---|
| 0:00–0:08 | Home hero illustration (night → dawn, tea stall, rider) | "5:40 a.m., Delhi, 6 °C. Arjun is delivering. Meera is at home." | slow pan; no claims |
| 0:08–0:18 | Hero headline "Cold morning. Did your check-in arrive?" and its lede | "He taps Check in. If a check-in doesn't arrive in time, Meera is told." | the five-second explanation |
| 0:18–0:40 | Phone: start a shift: zone **Central Delhi**, clothing **Regular winter**, interval **2 min**, contact "Meera" | "No phone number. No GPS. A name and a weather zone." | show the privacy box for one second |
| 0:40–0:55 | Phone: environment card | "Air 6 °C · wind chill shown separately · estimate is experimental, not a safe time" | in version B the card says "Demonstration weather" and the caption must say so |
| 0:55–1:05 | Phone: Start phone sensor → rate, jitter, quality; Pocket Guard | "Real sensor, measured live: 60 samples/s. Motion only prompts a check-in; it never sends one." | real phone only; skip in a desktop-only recording |
| 1:05–1:20 | Laptop: open Meera's link, tick consent, "Alerts on this device" | "Meera chooses to get alerts. She can switch them off." | |
| 1:20–1:35 | Phone: airplane mode → **Check in** → "Saved on this phone · Not received yet" | "No signal. Kanpan does not pretend it was sent." | |
| 1:35–1:45 | Close both browser tabs (show the empty tab bars) | "Both apps closed. Nothing is open." | note the clock |
| 1:45–2:05 | **A:** CloudWatch Logs line `overdue_recorded … "source":"scheduler"`; Meera's phone shows the alert. **B:** the local server log line plus the local alert sink, captioned "Local timer, not AWS" | **A:** "The deadline passed. AWS's own timer recorded it, with no page open." | A is the core claim and needs a real capture |
| 2:05–2:20 | Phone: airplane mode off, reopen → one **late** check-in, the overdue still above it | "Exactly one late check-in arrives. The missed deadline stays on record." | |
| 2:20–2:30 | Laptop: "I've seen this" | "Meera acknowledges. That records that she saw it, not that Arjun is fine." | |
| 2:30–2:50 | Evidence lab: 3 Hz vs 6 Hz frequency-doubling demo, then the synthetic 7 Hz scene with "Possible repetitive tremor (experimental)" | "Engineering inside: three-axis spectra, quality gates, abstention. Experimental, not a diagnosis." | synthetic tag visible |
| 2:50–3:00 | Architecture diagram + "Limits" section | "Serverless on AWS: Scheduler · Lambda · DynamoDB · SNS / Web Push. Open source." | end card with the repo link |

## Presentation mode (no backend)

`#/rider` runs a fully simulated two-person story with a demo clock, marked **"Demo · fictional people · nothing sent"** on every screen. Use it when there is no network. Say that it is a simulation.

## Rehearsal checklist

* Interval set to 2 minutes; a stopwatch visible for the wait.
* Meera's alerts: Web Push on Android, or iOS from the Home Screen app, or email confirmed in advance.
* CloudWatch Logs Insights query ready (DEPLOY.md, Observability).
* Do not use read-repair as evidence: keep both tabs closed until the log line appears.
