# Privacy

Kanpan is designed to know as little as it can and still notice a missed check-in. This page lists what is actually stored, where, and for how long, based on the code at the time of writing.

## Never collected

* Phone numbers, real names (the rider types any label up to 24 characters), accounts or passwords.
* GPS or continuous location. The rider picks a weather zone; waypoints are matched by zone.
* Raw accelerometer data on the server. Only summary feature frames, and only if the rider ticks "Share motion summaries".
* Audio, video, photos, contacts, or speech recognition.
* Third-party analytics, advertising or tracking scripts. The page loads no external code. Weather is fetched by the server, not the browser.

## Stored on the server (DynamoDB on AWS, memory in the local server)

| Data | Why | Kept |
|---|---|---|
| Shift: rider label, contact labels, interval, deadlines, chosen zone, clothing, clo, activity, language, time zone | to run the shift and phrase messages | access ends after 16 h; the record is marked for deletion a day later (TTL), and DynamoDB removes it, usually within a few days |
| Token **hashes** (SHA-256), never the tokens | authorization | same |
| Timeline events: start, check-ins (server time, the rider's optional "how do you feel"), overdue, alerts, acknowledgements, heartbeats missing/resumed, motion pattern seen | the history both sides see | same |
| Alert subscriptions: Web Push endpoint and keys, or an email address | to send alerts the contact asked for | endpoint, keys and email **removed** when the shift ends or the contact unsubscribes; the record goes with the shift |
| Latest heartbeat (page open, sensor running, screen visible, Wake Lock, battery) | to report "no signal from the rider's page" | same |
| Latest motion summary (only with consent) | the experimental motion dimension | same |
| Team membership (only if the rider entered a team code **and** ticked consent) | supervisor view | until the shift expires |
| Team shift summaries: counts, durations, zone, clothing, feelings, a per-team pseudonym of the label | weekly analytics | the team's retention setting, 1–90 days (default 30) |
| Team record: name, hashes of the supervisor token and join code, retention setting | to let the supervisor sign in | 1 year after creation (TTL) |
| Weather per zone | shared by everyone in the zone | overwritten every refresh |

**Email via SNS.** For email alerts, AWS SNS holds the address as a topic subscription until the shift ends. Kanpan then unsubscribes it. SNS sends its own confirmation email first; nothing is sent unless the contact confirms.

**Logs.** CloudWatch log lines carry route, status, timings, outcomes and the first 6 characters of the shift id. Fields whose names look like tokens, keys, endpoints, emails or authorization are dropped before logging (`backend/src/http.mjs`). Retention: 7 days by default (`LogRetentionDays`, 1–30).

**Analytics** are aggregates. A cell (week × zone × clothing) with fewer than 3 distinct riders is hidden in the supervisor view and the CSV. The pseudonym is a hash of team and label. It counts riders and is not anonymous: anyone who knows the label can recompute it, and the supervisor already sees labels of riders who chose to share.

## Stored in the browser

| Key | What | Where |
|---|---|---|
| `kanpan.live.v1` | the rider's shift, tokens, unsent check-ins (the outbox) | localStorage on the rider's phone; cleared when the rider ends or forgets the shift |
| `kanpan.watch.links` | contact links opened from alerts, so a notification click can find the right page | localStorage on the contact's device; entries pruned after 24 h |
| `kanpan.supervisor.v1` | team id and supervisor token | sessionStorage (gone when the tab closes) |
| `kanpan.recordings.v1` | labelled traces made in the evidence lab, after a consent tick | localStorage until deleted or exported; never uploaded |
| `kanpan.prefs.v1` | text size, contrast, motion, read-aloud | localStorage |

Tokens travel in the URL **fragment** (`#…`), which browsers do not send to servers or in `Referer` headers. The service worker caches only the public application files and `config.js`. It never caches API responses, so tokens and timelines never enter the Cache Storage.

## Consent points

* Motion sensor: only after the rider presses "Start phone sensor" (and iOS asks).
* Motion summaries to the server: a separate checkbox at the start, off by default.
* Team sharing: team code **plus** a checkbox.
* Alerts: the contact ticks consent, chooses a channel and, for email, confirms with SNS. They can unsubscribe at any time; the rider can revoke a link at any time.
* Read-aloud: off by default; uses the device's speech synthesis.
* Evidence lab recordings: a consent checkbox and a pseudonym.

## Not surveillance

The supervisor sees only riders who joined *and* agreed, only status-level information, and only while the shift is active (plus aggregates). There is no location, no raw motion, no ranking of individuals, and no per-rider productivity metric. The product is meant to help someone be noticed, not to measure them.

## Limits of these statements

They describe the code and template in this repository. They have not been audited, and no deployed system exists yet. A deployment must re-check them, including CloudWatch retention, SNS data handling, and the host's access logs, for example Amplify.
