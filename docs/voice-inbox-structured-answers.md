# Voice inbox — structured answers + renderers

> Detail for `projects/voice-inbox/CLAUDE.md` § structured answers; relocated
> 2026-10-28 under the doc-budget doctrine. The brain file carries the pointer;
> this file carries the rules.

## `result_structured` data (schema v12, 2026-09-15)

A worker may pass `--structured <json>` alongside `--summary` — types `comparison|listing|guide|form-set|summary` (shape in `task_complete.py --help`). `form-set` carries `steps`; the others carry `items` ≤20 with `name` + optional `attributes`/`actions`. Cap: 64 KB; unknown fields allowed.

`task_complete.py` is the ONLY writer of `tasks.result_structured` — never `transitionTask`. The markdown summary stays the full answer; structured data is ADDITIONAL. The PWA parses it first (`safeParseStructured` → `answerRegionParts`). Renderer mechanics, incl. `comparison` item cards: `FEATURE-NOTES.md` § structured-renderers.

## Structured surface (P6, schema v13)

The task's `surface` is `phone` | `desktop`, read from the CREATING viewport at `<= 680px`; NULL on every pre-v13 row and any client that omits it. It picks the comparison container's STARTING layout class — never gating content. The 680px media query always wins the grid back on narrow screens. A NULL `surface` adds no class, so older answers render byte-identically to pre-P6. `POST /tasks` reads `surface` from both body shapes, 400s otherwise.

## Structured form-set renderer (P4)

A `form-set` renders an interactive one-step-per-screen flow. The back walk is DERIVED from answers each render, never stored. `locked` steps carry the worker's `answer`. A malformed `steps` payload falls through to the readable step list, never a blank card. Read `FEATURE-NOTES.md` § formset-renderer before touching it.

## Form-set drafts + submit

Drafts live per task at `vi.formset.<task_id>` (30-day sweep). File answers live in page memory only — a restored filename is dropped and re-asked. `submit` is `create-task` (default, `feedbackAbout`), `update-conversation` (`continuesTaskId`) or `save-only` (never with a file step).

## Remaining types + guide persistence (P5/P3)

`listing` renders compact rows, `guide` a numbered checklist, `summary` section cards. Item-level fields are shape-checked when present — permissive, unknown fields pass.

Guide marks persist at `vi.guide.done` via the P3 saved-item store. The worker's `done: true` seeds a task with no stored list. An emptied seeded list stays `[]` so an unchecked default never resurrects. Read `FEATURE-NOTES.md` § structured-renderers before touching these renderers.

## Structured actions (P3)

NULL/unparseable/empty render falls back to the markdown path; other types keep the P1 fallback. `call` → `tel:`; `link` → new tab. `task` → `createTask({feedbackAbout})` — its own conversation, NEVER `continues` (`route_task.py` briefs the new worker from the answer's conversation). `save` → `vi.saved` bookmark (200-task bound). `share` → `navigator.share` (control not rendered where absent).

## Injection guidance + control styling

The guidance names all five types and is the compact pointer (steer-limit budget); the sync-twin pair carries it byte-equal. Action controls (`.cmp-act`) get an accent border/text (2026-09-16) because they sit on `--raised` cards where `.act-quiet` is also `--raised`. Selectors use the compound `.act.cmp-act` form, not bare `.cmp-act` — the bare form loses the cascade to the later `.act`/`.act-quiet` rules.

## Raw-html lane (2026-09-14)

A `:::raw-html` … `:::` fenced block in `result_summary` renders in a sandboxed iframe: `allow-scripts`, NEVER `allow-same-origin`. It is served by `GET /frames/raw` (address `?d=<encoded document>&ft=<frame ticket>`: a two-minute ticket bound to that exact document, minted by `POST /api/v1/frames/tickets`; the route refuses any request naming `token` and sandboxes its own response) with an inline-only CSP so model styles/scripts RUN. Inert srcdoc is the fallback when the document is over budget or no ticket arrives (`RAW_ROUTE_MAX_ENCODED` twin + plain-language notice). One frame ≈12 estimated lines (two tier); IN SHORT strips fences whole. Mechanics: `FEATURE-NOTES.md` § Raw-html.
