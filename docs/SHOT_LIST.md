# Shot list

For [DEMO_SCRIPT.md](DEMO_SCRIPT.md). "Real" shots must be captured from the real thing at recording time. Nothing may be staged, mocked up or reconstructed afterwards.

| # | Shot | Device / tool | Kind | Status |
|---|---|---|---|---|
| 1 | Home hero illustration, slow pan | laptop, 1440 px, screen recording | product UI | ready |
| 2 | Home "how it works" strip | laptop | product UI | ready |
| 3 | Shift setup with zone, clothing, contact, 2 min | phone, portrait, screen recording | product UI | ready locally; real phone pending |
| 4 | Environment card (demo weather label visible in local version) | phone | product UI | ready locally |
| 5 | Phone sensor card: real rate/jitter | **real phone, HTTPS** | real device | pending (needs deployment or HTTPS tunnel) |
| 6 | Pocket Guard black screen, hold-to-exit | real phone | real device | pending |
| 7 | Contact opens link, ticks consent, enables alerts | laptop | product UI | ready locally (local sink); Web Push pending |
| 8 | Airplane mode → Check in → "Not received yet" | real phone, over-the-shoulder camera + screen recording | real device | pending |
| 9 | Both tabs closed, clock visible | phone + laptop | real | pending |
| 10 | CloudWatch log line `overdue_recorded … source scheduler` | AWS console | **AWS evidence** | pending deployment |
| 11 | EventBridge schedule list (pending, then gone) | AWS console | **AWS evidence** | pending deployment |
| 12 | Meera's phone receives the alert | second phone, camera | real device | pending |
| 13 | Reconnect → one late check-in, overdue above it | phone + laptop | product UI | ready locally |
| 14 | "I've seen this" | laptop | product UI | ready locally |
| 15 | Evidence lab: 3 Hz vs 6 Hz; synthetic 7 Hz scene | laptop, 1440 px | synthetic (labelled) | ready |
| 16 | Architecture section | laptop | product UI | ready |
| 17 | End card | editor | title | to make |

Local-version substitutes for 10–12: the local server's terminal log (`node scripts/demo-local.mjs`) and the local alert sink. Each must be captioned **"Local simulation: laptop server, not AWS"**.

Privacy in footage: use the fictional names Arjun and Meera, crop URL bars (they contain tokens in the fragment), and blur account ids, ARNs and email addresses.
