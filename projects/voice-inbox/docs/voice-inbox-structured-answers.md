# Structured Answers — voice-inbox

This document describes the structured answer types, their renderers, and the injection guidance for workers.

## Answer types

### Comparison (`type: "comparison"`)
Side-by-side cards for comparing options. Rendered by `renderComparison`.

### Form-set (`type: "form-set"`)
Interactive multi-step forms inside the answer card. Rendered by `renderFormSet`.

### Listing (`type: "listing"`)
Compact directory rows (providers, branches, candidates). Rendered by `renderListing`.

### Guide (`type: "guide"`)
Numbered, checkable step list with progress bar. Rendered by `renderGuide`.

### Summary (`type: "summary"`)
Titled section cards with bullet points or attribute lists. Rendered by `renderSummary`.

### Inline attachment images (`type: "markdown" with :::img marker`)
Product photos attached to a task render inline in the answer text using the `:::img <attachment name>` marker. The marker parses to an `attach-image` block in `answer-shapes.js` and is rendered by `renderAttachImageBlock` in `app.js`.

**Markdown syntax**: `:::img <attachment-name>` on its own line at column 0.
- The attachment name must match a file attached to the same task.
- Only image extensions (png, jpg, jpeg, webp, gif, bmp, svg) render as images.
- Non-image extensions fall back to "Photo unavailable: <name>".
- Tap/click on the inline image opens the full-screen image overlay (same as attachment chips).
- The attachment is fetched via authenticated blob: URL (Authorization Bearer header), so it works within the CSP (`img-src 'self' blob:`).

**Example**:
```
Here is the result:

:::img result-wakefit.jpg

The photo above shows the mattress.
```

### Raw-html frame lane (`type: "markdown"` with a :::raw-html fence)

A `:::raw-html` block renders in a sandboxed iframe (`allow-scripts`, never `allow-same-origin`). One builder — `rawHtmlFrameDocument` in `public/answer-shapes.js` — produces the route payload for the `GET /frames/raw` encode; `rawHtmlFrameSrcdoc` produces the over-budget fallback document (mechanics: FEATURE-NOTES.md § Raw-html answer lane).

Since the 2026-11-27 exit guard (U-EXFIL ⚑U-DEC-1), every frame document carries this head order: charset meta, `x-dns-prefetch-control: off`, the frame CSP meta, a WebRTC guard script (the FIRST script — it runs before any model HTML), then the base style. On the frame's own realm the guard freezes every WebRTC constructor non-writable and non-configurable. Construction throws, delete returns false, redefine attempts throw — the demonstrated in-frame payload channel is closed.

The route payload carries no guard script. The server injects the guard head into the served document after ticket verification (`injectFrameGuard` in `frame-route.ts`, fed from `public/frame-guard.js`). The srcdoc fallback embeds the same guard inline; both copies stay byte-equal under a twin pin.

The guard and the builder together keep all prefetch-family `<link>` beacons out: `stripFrameLinks` removes those tags from the model html before the body concat. On the frame's own realm the guard holds the same rule at every write path, so no insertion order can complete a beaconing pair. Gated paths: the `rel`/`href`/`as` IDL setters, `setAttribute`/`setAttributeNS`/`toggleAttribute`, the link's `relList` token methods, `setNamedItem`/`setAttributeNode`/`Attr.value`, and the string sanitizers (prefetch-rel link tags drop whole). A gated `rel` write lands in a `data-vi-*` twin; stylesheet and icon links survive, and link-free html is byte-identical.

Raw-html cards carry no nested browsing contexts (2026-11-27 round-2 ruling). The builder strips every `iframe`, `frame`, `frameset`, `object`, `embed`, `portal` and `fencedframe` element from the model html before embedding (`stripNestedFrames` — start tag through matching end tag, any case, any attribute quoting, self-closing or not; honest html passes byte-identical). The reason is measured: a card-embedded child iframe gets a fresh opaque origin no frame-level script can reach, so a payload constructing WebRTC inside it stays live.

The guard is the runtime twin: `createElement`/`createElementNS` throw for those tag names, and the string-taking insertion APIs (`innerHTML`/`outerHTML` setters, `insertAdjacentHTML`, `Range.createContextualFragment`, `DOMParser.parseFromString` for html types) have the same elements stripped from their string. Insertion methods deep-scrub fragments such as template-content clones, and a `MutationObserver` sweep removes any nested-frame element that still materializes. Every guard patch is non-configurable and non-writable.

Navigation attempts are neutered the same way (2026-11-27 round-3 ruling). Measured first: an in-frame anchor click or `<meta http-equiv=refresh>` fires a real DNS resolution for the attacker-chosen host before any policy refuses the navigation. The builder drops every refresh meta and moves `href`/`ping` (on `a`/`area`), `action` (on `form`) and `formaction` (on `button`/`input`) into inert `data-vi-*` attributes, so the value survives as data but no live navigation attribute remains.

The guard prevents capture-phase `click`/`auxclick`/`submit` defaults, and makes `click()` and `submit()`/`requestSubmit()` frozen no-ops. It routes the `href`/`ping`/`action`/`formAction` setters and `setAttribute` into the same twins, and applies the same rewrite inside the string sanitizers and the `MutationObserver` sweep. A hash-only `href` stays a live fragment link on the parser paths, so in-page anchors in honest cards still jump. `location.href`/`assign()`/`replace()` cannot be patched and stay a measured residual: they resolve the target host and navigate the frame.

A meta can never become a refresh on the guarded realm: `httpEquiv`/`content` IDL writes and the matching `http-equiv`/`content` attribute paths (including attribute-node and detached-`Attr` staging) gate into the inert `data-vi-*` twins. The `MutationObserver` attribute filter covers `http-equiv` and `content` as the second layer.

Since the 2026-11-27 round-7 ruling, raw-html cards have no incremental write surface: `document.write`, `document.writeln` and `document.open` throw a fixed inert error, pinned on every prototype level that defines them and on the document instance. The pins are frozen like every other guard patch, hold identically through `call`/`apply`/`bind`, and reach every nested same-origin realm the kit covers. The reason is measured: a prefetch link split across two `write` calls carries no complete tag in any single sanitized argument — the parser completes it across the write boundary while the `MutationObserver` loses the resolver race. The capability is therefore removed, not sanitized; honest cards do not use the write surface (verified across the honest fixtures and the ~8 KB live-route card).

Every scan of card html — the builder strips and the guard's string sanitizers — reads tags with a quote-aware scanner shared byte-exactly by both files (the vi-scan twin pin fails if the copies drift). The scanner implements the tokenizer's tag states: a `>` inside a quoted or unquoted attribute value never ends a tag, and attribute values are entity-decoded before the rel and refresh token tests. A `<link href="//h/a>b" rel=preconnect>` — and every quoted, mixed-case, entity-encoded or newline-split variant — is dropped whole on both the card-source path and the runtime-insertion path. Everything outside a matched tag passes byte-identical, and the earlier regex sanitizers remain as a fail-closed belt behind the scanner.

The guard costs the route budget nothing: the model html rides the encoded payload alone, so the live-route boundary is ~8600 chars of model html (BASE's budget, plus the `x-dns-prefetch-control` meta the pre-guard build lacked). Larger cards take the srcdoc fallback, which embeds the same guard inline and renders structure only under the shell policy. Honest cards — layout, styles, scripts that do not use WebRTC, prefetch hints, nested frames or live navigation attributes — render as before, and the frame CSP is unchanged.

## Injection guidance for workers

When writing `result_summary` or `result_structured`, workers should:

1. Use rich markdown: `###` headings, `**bold**`, `-` or `1)` lists, pipe tables with `|---|` separator rows, code fences, `[text](url)` or bare https:// links.
2. For inline images: attach the image file to the task, then reference it with `:::img <filename>` on its own line.
3. Provide a standalone `result_short` (1-2 plain sentences, product terms, uncapped) via `task_complete.py --short`.
4. For structured answers, use one of the declared types above. Unknown types fall back to a readable list.
5. Actions: `call` (tel:), `link` (https:// only), `task` (sends its `prompt` as the NEXT TURN of this same conversation — it runs with this conversation's history, in this conversation's topic, so write the prompt as one complete work order), `save` (local bookmark), `share` (OS share sheet).
6. A form-set's Submit (`create-task` and `update-conversation` alike) sends the answers as the NEXT TURN of this same conversation, under the same rule.