# Acceptance gate

The final acceptance gate from the brief, with the evidence for each item. Run on 20 Dec 2026 on the development laptop. LOCAL evidence unless stated.

| # | Condition | Result | Evidence |
|---|---|---|---|
| 1 | Every requirement has a recorded status | **Pass** | [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) traceability (R1.1–R21) |
| 2 | Existing functionality still works | **Pass** (locally) | 59 baseline tests pass; original demo (`#/rider`, `#/contact`), lab and live check-ins run in the browser sweep |
| 3 | Automated tests pass | **Pass**: 189 / 189 (157 before the refinement pass) | `node --test --test-timeout=60000` |
| 4 | New functionality has regression coverage | **Pass** | 130 new tests in 12 new test files (59 baseline + 98 + 32 in the refinement pass = 189); see VALIDATION.md table |
| 5 | SAM validation passes | **Pass** | `sam validate --region ap-south-1 --lint` → valid (credentials disabled) |
| 6 | SAM build passes | **Pass** | `sam build` → Build Succeeded; artifact contains `src/shared/*.cjs` |
| 7 | Local backend runs | **Pass** | `node backend/local/server.mjs`; `scripts/smoke.sh` → PASS |
| 8 | Local frontend runs | **Pass** | served by the local server; headless Chromium at 8 widths × 5 surfaces, no console errors |
| 9 | Two-client check-in workflow | **Pass** | browser run: rider + contact contexts, check-in received, contact sees it ([browser-checks](results/browser-checks.txt)) |
| 10 | Offline recovery demonstrated | **Pass** (browser, simulated offline) | offline tap → reload offline → second tab → online: exactly 1 receipt. **Real network on a phone: pending** |
| 11 | Notification simulation works locally | **Pass** | local sink: subscribe, overdue alert, follow-up ([local-demo](results/local-demo.txt)); no real notification sent |
| 12 | Independent local deadline execution | **Pass** | `scripts/demo-local.mjs`: `overdue_recorded source=scheduler` with no client requests during the outage. **AWS Scheduler: pending deployment** |
| 13 | No duplicate receipts or escalation events | **Pass** | demo: two sends of one key → 1 receipt; tests: races, 40 random interleavings, alert dedup, crash recovery |
| 14 | Experimental motion results labelled | **Pass** | "experimental" tags on rider, contact, supervisor and lab; synthetic sources tagged SYNTHETIC; tests check wording |
| 15 | Missing sensor data stays unknown | **Pass** | `sensor.test.js`, `evidence.test.js` (sensor stop → UNAVAILABLE), `assessment.test.js` (missing never MONITORING), lab shows "Monitoring unavailable … nothing is substituted" |
| 16 | No fabricated scientific claims | **Pass** (review) | SIGNAL.md, RESEARCH.md and ENVIRONMENT_MODEL.md state what is unvalidated; all numbers are labelled SYNTHETIC or LOCAL; the original "45 vs 18" line is marked illustrative |
| 17 | No credentials or secrets in changes | **Pass** | scan of the diff and new files for AWS keys, private keys and tokens: none; `~/.aws` never read; SAM run with credentials disabled |
| 18 | UI reviewed at desktop and mobile sizes | **Pass** (headless) | screenshots inspected at 390 and 1440 px; sweep at 320–1920 px. Two issues found and fixed in the final review: an empty-looking collapsed card, and a stale alert count on the contact view. **Real phones and screen readers: pending** |
| 19 | Documentation matches the implementation | **Pass** (review) | docs were checked against the code while writing. Corrections made: interval limit, key length, log retention, PITR, backoff, push-endpoint rules, Hindi coverage, privacy copy |
| 20 | Nothing deployed | **Pass** | no `sam deploy`/`sync`, no CloudFormation, Amplify or SNS calls; no AWS credentials used |

## Not part of the gate, still required

See [VALIDATION.md](VALIDATION.md) "Still required": real phones, AWS deployment evidence, people under the experiment protocol.
