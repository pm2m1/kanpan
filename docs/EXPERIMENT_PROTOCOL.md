# Experiment protocol (draft, not yet run)

**No experiment described here has been performed.** All results are pending. This protocol must be reviewed by an appropriate ethics committee or institutional review process before any participant is recruited.

## Principles

* **No cold exposure is induced.** Nobody is asked to get cold, stay out longer, or shiver. All recordings are indoors at a comfortable temperature, except the optional pilot, which observes normal work only.
* **Nobody rides while recording**, and nobody handles the phone while driving. Vehicle conditions use a parked vehicle, or a passenger seat in ordinary traffic where safe and legal.
* Participants can stop at any time and have their recordings deleted.
* Pseudonyms only (P01, P02, …). No names, faces, locations or phone numbers in any file.
* Recordings stay on the device until the participant exports them. Exported datasets are stored on an encrypted drive and deleted after analysis or 12 months, whichever is sooner.

## Tools

* **Recorder:** Evidence lab → "Record a labelled trace" (`#/lab`). It has a consent checkbox, a pseudonym, a condition label, a duration (5–120 s) and notes. It records timestamped x/y/z with sampling statistics, interruptions and coarse device metadata (platform, mobile, screen size, language). The trace schema is `kanpan.trace.v1`.
* **Export:** JSON dataset with a manifest (`kanpan.dataset.v1`: participants, conditions, per-recording rate/P95/gaps) or CSV of one trace.
* **Replay:** Evidence lab → "Replay a trace" runs the full pipeline on a recording, labelled RECORDED.
* **Evaluation:** `node tools/evidence-eval.mjs dataset.json --heldout=P04` gives per participant and overall: window-class confusion by condition, POSSIBLE_TREMOR episodes and false detections per hour, abstention (rejected/unknown windows, time insufficient/unavailable), latency to first decision, and knock patterns per knock recording. `tools/knock-eval.mjs` covers the synthetic knock model.

## Conditions

| Code | Procedure | Duration |
|---|---|---|
| `stationary_phone` | phone flat on a table, nobody touching | 60 s × 2 |
| `stationary_person` | seated, phone in hand, resting | 60 s × 2 |
| `walking` | normal indoor walking, phone in hand, then in a jacket pocket | 60 s each |
| `stairs` | one flight up and down at normal pace | 60 s |
| `handling` | pick up, look, put down, repeatedly | 60 s |
| `screen_interaction` | typing and scrolling | 60 s |
| `pocket` | phone in a jacket pocket, seated then standing | 60 s |
| `parked_vehicle_engine_on` | phone on a handlebar mount or seat of a parked two-wheeler or car with the engine idling; participant not riding | 60 s |
| `vehicle_passenger` | passenger seat in ordinary traffic, phone in hand, only where safe | 120 s |
| `knocks_2`, `knocks_3`, `knocks_4` | that many knuckle knocks on the back of the phone, ≈ 0.3 s apart, 10 repetitions with pauses | 60–120 s |
| `knocks_light`, `knocks_firm` | three knocks at a light / firm force, 10 repetitions | 60–120 s |
| `knocks_gloved` | three firm knocks wearing the participant's own winter gloves | 60–120 s |
| sampling rates | the same `stationary_phone` and `knocks_3` on each browser available on the phone | 60 s |
| `connectivity_interruption` | start a live shift on the local server, switch on airplane mode, tap Check in, wait, restore signal | 3 min |

## Phases

1. **Three initial participants** (development). All conditions on their own phones. Used to fit simulator parameters and, if needed, adjust thresholds. Every change is recorded with a reason.
2. **One completely held-out participant.** Recorded only after thresholds are frozen and committed (record the commit hash). Evaluated once with `--heldout=P04`. Never used for tuning.
3. **Six-device compatibility test.** At least two iPhones (different iOS versions), two mid-range Android phones (₹8–15k), one Samsung Internet browser and one older Android. Record rate, P95 interval, gaps, permission flow, Wake Lock, PWA install, Web Push.
4. **Five worker–contact pairs** (consented adults who already work outdoors). Normal shifts with Kanpan alongside their usual practice for a few days. The local test server is acceptable; AWS is used only after the AWS evidence plan passes. Measure: check-in response times, missed deadlines, alert acceptance and acknowledgement times, connectivity gaps, and the participants' own words about usefulness.
5. **Two-week voluntary pilot** (only after 1–4 and an ethics review). Observe; do not change work practice. Exposure estimates stay informational. Participants report discomfort only if they choose to.

## Metrics and acceptance (for keeping a feature, not for safety claims)

* Knocks: ≥ 90 % of firm gloved triples detected; ≤ 1 false confirmation prompt per 10 h of normal handling.
* Motion evidence: false POSSIBLE_TREMOR ≤ 1 per 10 h across all non-tremor conditions, or the feature stays hidden. No physiological claim at any result.
* Offline: 100 % of offline taps arrive exactly once after reconnection while Kanpan is open.
* Alerts (AWS phase): every missed deadline leads to a recorded alert attempt within 2 minutes.

## Physiological recordings

Out of scope for this project as designed. Any study that tries to relate phone motion to shivering would need a qualified investigator, ethics approval, a physiological reference (EMG or similar), controlled and safe conditions, and stop criteria. None of that is available, so Kanpan will not claim it.
