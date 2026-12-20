# Development tools

OpenAI ChatGPT and Codex assisted with scoping, implementation, documentation and synthetic tests of the initial motion lab.

Anthropic Claude (Claude Code) assisted with the frontend redesign: design review, the check-in demo model and its tests, the public site, rider and contact screens, the lab UI, and documentation. During that work it used:

* **Node.js test runner** (`node --test`) for all tests.
* **Playwright with a locally cached Chromium build**, driven by a throwaway script outside the repo, for screenshots at 360, 390, 768 and 1440 px, including flows, 200% text and the `file://` workflow. No Playwright dependency was added to the project.
* **Python `http.server`** to serve `web/` on localhost during checks.
* **Google Sheets connector** to read the footer reference sheet ("16 footers worth scrolling for"). It was used for ideas only; no images or text were copied.
* **Web page fetching** to read public pages: Apple's Check In support article, "Circles, Sines and Signals", and the GSAP, Lenis, Vanta and React Bits READMEs (for licences and dependencies). None of those libraries are used.

The demo runs locally without any AI service. Synthetic signals are labelled. All illustration is original SVG. Disclose any additional tools used in the submission writeup.

## Revision 2 (18 Dec 2026)

Anthropic Claude (claude.ai, Claude Opus) assisted with an independent review and with implementation on the `feat/aws-live-and-glove-mode` branch. That work covered the AWS backend (`backend/`), live mode (`web/live-model.js`, `web/live-ui.js`), the knock detector and simulator (`web/knock.js`, `web/knock-sim.js`), the design pass, tests and documentation. During that work it used:

* **Node.js test runner** for all tests.
* **AWS SAM CLI** (`sam build`) and **cfn-lint** to build and lint the template locally. Nothing was deployed.
* **Playwright with headless Chrome** (scripts outside the app) for screenshots at 360, 390, 768 and 1440 px, and for the two-browser end-to-end run (`tools/e2e_live.py`).
* **Web search and page fetching** to read the hackathon pages, previous winners' write-ups (Suraksha, VayuSaathi, WristHeat), AWS pricing pages, IMD cold-wave criteria, MDN/W3C device-motion docs and shivering-measurement literature. These were used for facts and citations. No text or images were copied.

No AI service ran in the product at that revision.

## Revision 3 (20 Dec 2026): complete platform

Anthropic Claude Code (Claude Opus) implemented the `feat/kanpan-complete-platform` working tree from a written brief:
* reliability fixes;
* sensor engine, DSP and experimental motion evidence;
* weather and the experimental exposure model;
* state machine;
* notifications and escalation;
* teams and analytics;
* advisory;
* warm places;
* PWA;
* validation tools;
* the security review;
* the tests and documents in `docs/`.

During that work it used:

* **Node.js test runner** (`node --test`) for all 157 tests.
* **AWS SAM CLI** for `sam validate --lint` and `sam build`, run with AWS credentials disabled (`AWS_SHARED_CREDENTIALS_FILE=/dev/null`). Nothing was deployed; no AWS API was called.
* **playwright-core with a locally cached Chromium for Testing build**, installed in a temporary directory outside the repository and driven by throwaway scripts. Used for the viewport sweep (320–1920 px), the rider–contact run, the offline-recovery run and screenshots. No browser dependency was added to the project.
* **Web search, a research-paper search index (Firecrawl) and page fetching.** Used to read:
  * the Environment and Climate Change Canada wind-chill page;
  * Open-Meteo's API documentation and terms;
  * the DUSIB shelter occupancy report;
  * abstracts on tremor and shivering.

  Sources are listed in `docs/RESEARCH.md`. No text or images were copied.
* **Node's `crypto` module** for Web Push (RFC 8291/8292), checked against the RFC test vector. No push library was added.

**AI in the product.** An optional Amazon Bedrock adapter can rephrase fixed, deterministic advisory messages. It is **off by default** (`BedrockModelId` empty). The adapter checks every output, and any failure or unchecked output falls back to the deterministic text. During development it was tested only with mocked model responses; no model endpoint was called. AI never decides anything in Kanpan (`docs/DECISIONS.md` D-11).
