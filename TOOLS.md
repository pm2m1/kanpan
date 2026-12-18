# Development tools

OpenAI ChatGPT and Codex assisted with scoping, implementation, documentation and synthetic tests of the initial motion lab.

Anthropic Claude (Claude Code) assisted with the frontend redesign: design review, the check-in demo model and its tests, the public site, rider and contact screens, the lab UI, and documentation. During that work it used:

* **Node.js test runner** (`node --test`) for all tests.
* **Playwright with a locally cached Chromium build**, driven by a throwaway script outside the repo, for screenshots at 360, 390, 768 and 1440 px, including flows, 200% text and the `file://` workflow. No Playwright dependency was added to the project.
* **Python `http.server`** to serve `web/` on localhost during checks.
* **Google Sheets connector** to read the footer reference sheet ("16 footers worth scrolling for"). It was used for ideas only; no images or text were copied.
* **Web page fetching** to read public pages: Apple's Check In support article, "Circles, Sines and Signals", and the GSAP, Lenis, Vanta and React Bits READMEs (for licences and dependencies). None of those libraries are used.

The demo runs locally without any AI service. Synthetic signals are labelled. All illustration is original SVG. Disclose any additional tools used in the submission writeup.
