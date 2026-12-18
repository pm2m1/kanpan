# Kanpan frontend: design notes

These are working notes from the redesign started at commit `67ebde4`. Judgements are design hypotheses. No usability testing with riders or contacts has been done.

## Product framing and one adjustment

* **Rider:** at 05:10, parked at a tea stall between orders, gloves on, patchy signal. They need one answer: *did my check-in get through?*
* **Trusted contact:** needs *received*, *overdue* and *unknown* kept apart, with no guessing about why.
* **Technical visitor:** wants to see how a 3 Hz input becomes a misleading 6 Hz peak.

The original README framed motion analysis as a possible trigger for asking a stationary rider to check in. The redesign keeps that as a research question but keeps the lab **fully independent** of check-in state, per the brief. Nothing in the check-in flow reads motion.

The rider/contact scenario is a **demo** with fictional people (Arjun, Meera). It is labelled "Demo • no messages sent" on every operational screen.

## What each person knows when connectivity drops

| Moment | Rider's phone | Contact (server) |
|---|---|---|
| 05:12 tap, no signal | "Not received yet": tap saved on the phone | Last receipt 04:50, nothing new |
| 05:20 deadline passes | Still waiting for signal | "Check-in overdue". Phone signal: **Unknown** |
| 05:26 signal returns | Sending… then "Received 05:26" | Overdue event kept, plus "Late check-in received. The phone recorded the tap at 05:12" |

## Three directions considered

1. **Before sunrise.** An illustrated street with a road-marking divider and dawn at the footer. Strong atmosphere, but a slow read: in five seconds it says "nice place", not "did it arrive". It also has the highest illustration cost.
2. **One signal, two readings.** Lab-first. Precise, but it puts the rider second.
3. **The missing receipt** (chosen). Two lanes of the same twenty minutes, with the tap and the receipt joined by a line. When the signal holds, the line is vertical. When it drops, the line slants out to 05:26. It works muted, is cheap to build in SVG and HTML, and reads at thumbnail size.

Criteria: five-second comprehension with sound off, usefulness to a stationary worker, clarity of uncertainty, originality, responsiveness, craft, and feasibility on a modest phone. Direction 3 won on comprehension and uncertainty. Direction 1 survives only as the bookends: the same street at 05:10 (hero) and at dawn (footer). Direction 2 became the lab's side-by-side comparison.

**Memorable interaction:** the receipt line on the landing page. A range input scrubs demo time. A radio switches "Signal holds" and "Signal drops". The chart and both readouts come from `replay()` in `web/checkin.js`, the same model the app uses, so the illustration cannot disagree with the product. It never animates by itself, it's fully keyboard-operable, and a debounced live region announces the readouts.

## References studied

* **Footer sheet** ("16 footers worth scrolling for", tab Footers). Two ideas carried over: the sky *is* the page surface, so links sit on it (looks 1 and 3); and engraved parallel lines create atmosphere without gradients (looks 7 and 16). Kanpan uses horizontal hatching in both skies and a flat cobalt "wash" for the road at dawn. No palette, image or layout was copied.
* **Apple Check In** (support.apple.com, "Use Check In on iPhone"). It notifies a friend if you don't end Check In in time, and can share location, battery and signal. *Adapted:* the deadline-based notification. *Limitation for this rider:* it depends on the phone and shares far more data than a rider needs. Kanpan shares only receipt times.
* **Circles, Sines and Signals** (jackschaedler.github.io). Explains DSP with interactive figures and avoids "gratuitous" interactivity. *Adapted:* one control per figure, with the plot next to the explanation. *Limitation:* written for learners at a desk, not for a quick muted glance.
* WhatsApp's help page on message ticks and Google's Pixel Safety Check page could not be read (empty response and HTTP 404), so they are not cited.

**The simple alternative.** A phone alarm or a scheduled message is cheaper and often enough. An alarm only reminds the rider. A scheduled message goes out whether or not anything happened. The UI here demonstrates two things beyond that: (1) the difference between *tapped* and *received*, made visible to the rider; (2) a contact view that separates "overdue" from "unknown connectivity". Both only become real with an off-phone deadline service (see `aws-adapter.md`).

## Libraries evaluated (none adopted)

| Library | Possible use | Cost | Decision |
|---|---|---|---|
| GSAP + ScrollTrigger (free "standard no-charge" licence) | Scroll-scrubbed dawn for the street | Script weight and a scroll-coupled scene for an effect a range input already gives | Not used |
| Lenis (MIT, runs on native scroll) | Smoother desktop wheel scrolling | Adds a dependency to a short page and changes scroll feel; no comprehension gain | Not used |
| Vanta (MIT, three.js/p5) | Animated night sky | About 120 kB gzipped plus WebGL, continuous animation, battery cost | Not used: static SVG hatching is lighter |
| React Bits (MIT + Commons Clause, React) | Interaction ideas | Would require adding React | Inspiration only, no code |

Everything is native HTML, CSS, SVG and vanilla JS with local files. No CDN, no fonts downloaded, works offline and from `file://`.

## Design system (in `web/styles/tokens.css`)

* **Surfaces:** night `#121633` (05:10 sky), paper `#f7f0e4`, dawn `#fae6ce`.
* **Accent:** chai `#f2a93b` (the stall lamp); cobalt `#2b3a8f` for drafting lines.
* **Status:** received, pending, and overdue/failed, each in paper and night variants. Every status is paired with a **shape** (filled disc = received; dashed ring = not sent; ring + dot = sending; ring + ! = not confirmed; clock = due/overdue) and a **word**.
* **Type:** system UI sans for operation, a book serif for editorial headlines, monospace tabular numerals for every time and frequency. Devanagari uses system fonts (Kohinoor, Noto, Nirmala) through `lang="hi"`.
* **Motif:** one horizontal line: timeline, horizon and Hz axis.
* **Measured contrast:** every text/background pair is at least 5.37:1 (see the README test notes).

## Known risks

* **Strongest usability risk:** "Saved on this phone" being read as "sent". Mitigation: the word *received* appears only after the adapter confirms; pending states lead with "Not received yet" and a hollow dashed shape.
* Hindi UI strings are **not** provided. The toggle was left out rather than shipped with unreviewed translation. Only the wordmark and the stall sign use Devanagari.
* Not tested on a real phone, with gloves, in sunlight, or with screen readers beyond structural checks.
