# Follow-ups v2 — screenshots

`v231-*.png` — the REAL app (shell v231) running on dummy data, shot in headless
Chromium (390×844 phone, 2×; `v231-14` is a 1280-wide desktop, `v231-13` dark).
`v231-00-contact-sheet.png` puts nine of them on one image.

Regenerate (build pa and voice-inbox first):

    PREVIEW_INFO=/tmp/preview.json node docs/mockup-preview/app-preview-server.mjs &
    node docs/mockup-preview/shoot-followups.mjs /tmp/preview.json [path-to-chromium]

`app-preview-server.mjs` serves `public/` and the real API over a seeded temp
ledger (every follow-up state; no CLI or model runs). `design-mockup-r5/` holds
the earlier design-review renders of `docs/followups-v2-mockup.html` (not the app).
