/**
 * Answer-provenance tests (WS3, 2026-09-18; router-metadata wave, 2026-09-20):
 * the PWA's quiet provenance chip + the default-visible routing line on
 * answered cards — answerProvenanceRow and answerRoutingLine sliced from
 * public/app.js and run against a stubbed DOM (the structured-answer.test.ts
 * idiom: execute the REAL function source, never a hand copy).
 *
 * Pins the operator-locked behaviour:
 *   - all three worker fields NULL (pre-v15 / unstamped rows) → no chip at
 *     all, so legacy rows render byte-identically;
 *   - decision 33 (2026-09-20): the collapsed chip label is the plain
 *     `How this was answered` — never the raw model/CLI name; the technical
 *     layer (model / effort / worker / the v16 router_* routing rows) lives
 *     ONLY in the expanded details; a continued-here or NULL placement adds
 *     no routing UI anywhere;
 *   - the ONE default-visible exception: a placement CHANGE (diverted /
 *     new-conversation / split) renders one plain `answer-routing` sentence,
 *     linked to the origin conversation when the target is a ledger id.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in public/app.js`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  children: FakeEl[];
  attrsMap: Map<string, string>;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  handlers: Record<string, ((e?: unknown) => void)[]>;
  addEventListener: (k: string, fn: (e?: unknown) => void) => void;
}

function makeH() {
  const el = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag,
      attrs: attrs ?? {},
      children: children.flat(Infinity) as FakeEl[],
      attrsMap: new Map(),
      handlers: {},
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as (e?: unknown) => void);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    return node;
  };
  return el;
}

/** Renders both sliced functions: h + a strokeIcon stub + a navigate stub
 *  that records every conversation-open call. */
function provenanceApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const routingSlice = sliceFn(src, 'answerRoutingLine');
  const provSlice = sliceFn(src, 'answerProvenanceRow');
  // Extract workerModelShown without the constants that follow it
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);
  // Extract from the constants through splitModelEffort
  const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
  const splitSlice = src.slice(splitStart, splitEnd);
  const plainWorkerSlice = sliceFn(src, 'plainWorkerLabel');
  const modelDisplaySlice = sliceFn(src, 'modelDisplay');
  const prettifySlice = sliceFn(src, 'prettifyModelName');
  assert.ok(routingSlice.includes('function answerRoutingLine('), 'slice missing answerRoutingLine');
  assert.ok(provSlice.includes('function answerProvenanceRow('), 'slice missing answerProvenanceRow');
  const factory = new Function(
    'h', 'strokeIcon', 'navigate',
    `${plainWorkerSlice}\n${workerModelSlice}\n${splitSlice}\n${modelDisplaySlice}\n${prettifySlice}\n${routingSlice}\n${provSlice}\n; return { answerProvenanceRow, answerRoutingLine };`
  );
  // strokeIcon stands in for the real glyph builder — the chip is the unit
  // under test, not the icon's path data.
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  const navCalls: [string, string][] = [];
  const navigate = (view: string, id: string) => { navCalls.push([view, id]); };
  const api = factory(makeH(), strokeIconStub, navigate) as {
    answerProvenanceRow: (t: unknown) => FakeEl | null;
    answerRoutingLine: (t: unknown) => FakeEl | null;
  };
  return { ...api, navCalls };
}

function chipOf(row: FakeEl): FakeEl {
  return row.children[0] as FakeEl;
}
function detailsOf(row: FakeEl): FakeEl {
  return row.children[1] as FakeEl;
}
function rowText(node: FakeEl): string {
  let out = '';
  const walk = (n: FakeEl) => {
    for (const c of n.children) {
      if (c && (c as FakeEl).tag !== undefined && Array.isArray((c as FakeEl).children)) walk(c as FakeEl);
      else out += String(c);
    }
  };
  walk(node);
  return out;
}

/** Text that is VISIBLE while the disclosure is collapsed: the whole row
 *  MINUS the hidden details subtree (the details node sits in the DOM but
 *  `hidden`). The decision-33 negative gates run against this. */
function collapsedText(row: FakeEl): string {
  return rowText({ ...row, children: [chipOf(row)] } as FakeEl);
}

/** Serializable projection for the explicit deepEqual legacy-layout pin:
 *  tag + non-function attrs + children (function-valued attrs are wiring,
 *  asserted separately via `handlers`, not layout). */
function project(node: unknown): unknown {
  const n = node as FakeEl;
  if (!n || typeof n !== 'object' || n.tag === undefined || !Array.isArray(n.children)) return n;
  const attrs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(n.attrs)) {
    if (typeof v !== 'function') attrs[k] = v;
  }
  return { tag: n.tag, attrs, children: n.children.map(project) };
}

/** The projection of one details paragraph (label + strong value). */
function detailP(label: string, value: string): unknown {
  return {
    tag: 'p', attrs: {},
    children: [
      { tag: 'span', attrs: { class: 'ap-label' }, children: [label + ': '] },
      { tag: 'strong', attrs: {}, children: [value] },
    ],
  };
}

describe('answerProvenanceRow (WS3)', () => {
  const api = provenanceApi();

  it('returns null when every worker provenance field is NULL (fail-open)', () => {
    assert.equal(api.answerProvenanceRow({ worker_cli: null, worker_model: null, worker_effort: null }), null);
    assert.equal(api.answerProvenanceRow({}), null);
  });

  it('renders chip + disclosure with values, labelled in plain language', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-123', worker_model: 'claude-opus-5', worker_cli: 'claude',
      worker_effort: 'high', source: 'voice',
    }) as FakeEl;
    assert.ok(row, 'row rendered');
    assert.equal(row.tag, 'div');
    assert.equal(String(row.attrs.class), 'answer-provenance');
    const chip = chipOf(row);
    assert.equal(chip.tag, 'button');
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.ok(String(chip.getAttribute('aria-controls')).length > 0);
    assert.ok(String(chip.attrs['aria-controls']).length > 0);
    assert.ok(String(chip.attrs.class).includes('answer-provenance-chip'));
    // Decision 33: the collapsed label is the plain inspect phrase — never
    // the model or CLI name.
    assert.ok(rowText(chip).includes('How this was answered'), `collapsed label must be the plain phrase — got: ${rowText(chip)}`);
    const details = detailsOf(row);
    assert.ok(details.attrsMap.has('hidden'), 'details start collapsed (hidden attribute present)');
    assert.equal(details.attrs.id, String(chip.attrs['aria-controls']));
    const text = rowText(details);
    for (const label of ['Helper:', 'Model:', 'Effort:', 'How it was asked:', 'Reference:']) {
      assert.ok(text.includes(label), `details missing "${label}" — got: ${text}`);
    }
    assert.ok(text.includes('Opus 5') && text.includes('high') && text.includes('spoken') && text.includes('tk-123'));
  });

  it('omits the how-asked line when source is null; the collapsed label never names the CLI', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-456', worker_model: null, worker_cli: 'zclaude', worker_effort: null, source: null,
    }) as FakeEl;
    assert.ok(row, 'row rendered (fail-open gate is model OR cli present)');
    const text = rowText(detailsOf(row));
    assert.ok(!text.includes('How it was asked'), 'source line must be omitted when source is null');
    assert.ok(!text.includes('Effort:'), 'NULL effort must be omitted');
    assert.ok(text.includes('Z-Claude') && text.includes('tk-456'));
    assert.ok(!text.includes('Ran on'), 'the raw cli row is gone — the Helper row names it plainly');
    const chip = chipOf(row);
    // Decision 33: the CLI name is technical noise — it lives in the expanded
    // details only, never as the collapsed chip label.
    assert.ok(!rowText(chip).includes('zclaude'), 'collapsed label must NOT be the CLI name');
    assert.ok(rowText(chip).includes('How this was answered'));
  });

  it('tap toggles the disclosure; Escape collapses it', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-789', worker_model: 'claude-opus-5', worker_cli: null, worker_effort: 'low', source: 'text',
    }) as FakeEl;
    const chip = chipOf(row);
    const details = detailsOf(row);
    const toggle = chip.handlers.click?.[0];
    assert.ok(typeof toggle === 'function', 'chip wired a click handler');
    toggle!();
    assert.equal(chip.getAttribute('aria-expanded'), 'true');
    assert.equal((details as unknown as { hidden: boolean }).hidden, false);
    toggle!();
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.equal((details as unknown as { hidden: boolean }).hidden, true);
    toggle!();
    const escape = chip.handlers.keydown?.[0];
    assert.ok(typeof escape === 'function', 'chip wired an Escape handler');
    escape!({ key: 'Escape' });
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.equal((details as unknown as { hidden: boolean }).hidden, true);
  });
});

describe('skill deliverable provenance (v17, WP-A3)', () => {
  const api = provenanceApi();

  it('a skill row with no worker fields still gets a chip naming the delivering skill', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-50', worker_model: null, worker_cli: null, worker_effort: null,
      source: 'skill', skill: 'daily-mail-brief',
    }) as FakeEl;
    assert.ok(row, 'skill rows carry honest provenance even with worker_* all NULL');
    const text = rowText(detailsOf(row));
    assert.ok(text.includes('Delivered by:'), '"Delivered by" row rendered');
    assert.ok(text.includes('daily-mail-brief'), 'the skill name is rendered');
    assert.ok(!text.includes('How it was asked'), 'a skill deliverable was never asked by voice or text');
  });

  it('a skill row with NULL skill falls back to "the unnamed skill"', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-51', worker_model: null, worker_cli: null, worker_effort: null,
      source: 'skill', skill: null,
    }) as FakeEl;
    assert.ok(row, 'chip renders for a skill row with no skill name');
    assert.ok(rowText(detailsOf(row)).includes('the unnamed skill'));
  });

  it('a text row with all worker fields NULL stays chip-free (fail-open unchanged)', () => {
    assert.equal(api.answerProvenanceRow({
      worker_model: null, worker_cli: null, worker_effort: null, source: 'text',
    }), null);
  });
});

describe('routing rows (v16 router_*, expanded view only — decision 33)', () => {
  const api = provenanceApi();

  it('the collapsed label is exactly "How this was answered" (the superseded WS3 pin)', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-1', worker_model: 'claude-opus-5', worker_cli: 'claude', worker_effort: 'high',
    }) as FakeEl;
    // The strokeIcon stub stringifies as "[object Object]" in rowText — strip
    // it; what must remain is EXACTLY the plain phrase, nothing else.
    const chipText = rowText(chipOf(row)).replace(/\[object Object\]/g, '').trim();
    assert.equal(chipText, 'How this was answered');
  });

  it('Chosen by renders only for a set router_decision, with its pinned plain value', () => {
    // S16 decision words (SPEC §2) and their S18 chip phrases. 'ladder' is
    // read-only legacy — kept rendering so a pre-phase-A row still reads.
    for (const [decision, phrase] of [
      ['router', 'automatic routing'],
      ['ladder', 'standard selection'],
      ['command', 'your instruction'],
      ['floor', 'standard selection'],
      ['rule', 'a fixed rule'],
      ['rung2', 'backup routing'],
      ['origin', 'the conversation it belongs to'],
    ] as const) {
      const row = api.answerProvenanceRow({
        task_id: 'tk-2', worker_model: 'm', worker_cli: 'c', router_decision: decision,
      }) as FakeEl;
      const text = rowText(detailsOf(row));
      assert.ok(text.includes('Chosen by:'), `decision ${decision} → "Chosen by" row`);
      assert.ok(text.includes(phrase), `decision ${decision} → "${phrase}"`);
    }
    const none = api.answerProvenanceRow({
      task_id: 'tk-3', worker_model: 'm', worker_cli: 'c', router_decision: null,
    }) as FakeEl;
    assert.ok(!rowText(detailsOf(none)).includes('Chosen by'), 'NULL decision → no Chosen-by row');
  });

  it('Placement renders only for a known router_decline, in plain language, expanded view only', () => {
    // Router-decline logging (2026-10-16): the four causes and their pinned
    // plain phrases. Own-key lookup in the renderer — a foreign word renders
    // nothing rather than its own source text.
    for (const [cause, phrase] of [
      ['timeout', 'the router was too slow to answer'],
      ['schema-reject', 'the router gave an answer it could not use'],
      ['below-confidence', 'not enough certainty where it belongs'],
      ['unavailable', 'the router was unavailable'],
    ] as const) {
      const row = api.answerProvenanceRow({
        task_id: 'tk-d1', worker_model: 'm', worker_cli: 'c', router_decline: cause,
      }) as FakeEl;
      const text = rowText(detailsOf(row));
      assert.ok(text.includes('Placement:'), `decline ${cause} → "Placement" row`);
      assert.ok(text.includes(phrase), `decline ${cause} → "${phrase}"`);
      // Expanded view only: the collapsed chip carries no decline text.
      assert.ok(!collapsedText(row).includes(phrase), `decline ${cause} stays off the collapsed chip`);
    }
    const none = api.answerProvenanceRow({
      task_id: 'tk-d2', worker_model: 'm', worker_cli: 'c', router_decline: null,
    }) as FakeEl;
    assert.ok(!rowText(detailsOf(none)).includes('Placement'), 'NULL decline → no Placement row');
    const foreign = api.answerProvenanceRow({
      task_id: 'tk-d3', worker_model: 'm', worker_cli: 'c', router_decline: 'toString',
    }) as FakeEl;
    assert.ok(!rowText(detailsOf(foreign)).includes('Placement'), 'a foreign word renders no row');
  });

  it('steer renders Correction / Timing per value; the router-decided steer adds NO Decided-by row', () => {
    const steer = api.answerProvenanceRow({
      task_id: 'tk-4', worker_model: 'm', worker_cli: 'c',
      router_steer: 'steer', router_steer_by: 'router',
    }) as FakeEl;
    const steerText = rowText(detailsOf(steer));
    assert.ok(steerText.includes('Correction:') && steerText.includes('sent to the task already running'));
    assert.ok(!steerText.includes('Decided by'), 'steer_by=router adds no Decided-by row (Chosen by already names it)');

    const wait = api.answerProvenanceRow({
      task_id: 'tk-5', worker_model: 'm', worker_cli: 'c',
      router_steer: 'wait', router_steer_by: 'router',
    }) as FakeEl;
    const waitText = rowText(detailsOf(wait));
    assert.ok(waitText.includes('Timing:') && waitText.includes('waited for the running task to finish'));
    assert.ok(!waitText.includes('Correction'), 'wait does not render the Correction row');

    const none = api.answerProvenanceRow({
      task_id: 'tk-6', worker_model: 'm', worker_cli: 'c', router_steer: null,
    }) as FakeEl;
    const noneText = rowText(detailsOf(none));
    assert.ok(!noneText.includes('Correction') && !noneText.includes('Timing'), 'NULL steer → neither row');
  });

  it('Decided by renders "you did" ONLY for the operator case, only alongside a steer', () => {
    const operator = api.answerProvenanceRow({
      task_id: 'tk-7', worker_model: 'm', worker_cli: 'c',
      router_steer: 'steer', router_steer_by: 'operator',
    }) as FakeEl;
    const text = rowText(detailsOf(operator));
    assert.ok(text.includes('Decided by:') && text.includes('you did'), 'operator steer → "Decided by: you did"');

    // Renders only alongside router_steer (stamped together or not at all).
    const orphan = api.answerProvenanceRow({
      task_id: 'tk-8', worker_model: 'm', worker_cli: 'c',
      router_steer: null, router_steer_by: 'operator',
    }) as FakeEl;
    assert.ok(!rowText(detailsOf(orphan)).includes('Decided by'), 'steer_by without steer renders no row');
  });

  it('Effort note renders per router_effort_proj; applied adds none', () => {
    const nearest = api.answerProvenanceRow({
      task_id: 'tk-9', worker_model: 'm', worker_cli: 'c', router_effort_proj: 'nearest',
    }) as FakeEl;
    const nearestText = rowText(detailsOf(nearest));
    assert.ok(nearestText.includes('Effort note:') && nearestText.includes('adjusted to the closest setting'));

    const recat = api.answerProvenanceRow({
      task_id: 'tk-10', worker_model: 'm', worker_cli: 'c', router_effort_proj: 'recategorize',
    }) as FakeEl;
    const recatText = rowText(detailsOf(recat));
    assert.ok(recatText.includes('Effort note:') && recatText.includes('this assistant has no effort control'));

    const applied = api.answerProvenanceRow({
      task_id: 'tk-11', worker_model: 'm', worker_cli: 'c', router_effort_proj: 'applied',
    }) as FakeEl;
    assert.ok(!rowText(detailsOf(applied)).includes('Effort note'), 'applied → no Effort-note row');
  });

  it('Attempts renders only at >= 1 failover, pluralized', () => {
    const one = api.answerProvenanceRow({
      task_id: 'tk-12', worker_model: 'm', worker_cli: 'c', router_failovers: 1,
    }) as FakeEl;
    const oneText = rowText(detailsOf(one));
    assert.ok(oneText.includes('Attempts:') && oneText.includes('tried 1 other assistant first'));

    const two = api.answerProvenanceRow({
      task_id: 'tk-13', worker_model: 'm', worker_cli: 'c', router_failovers: 2,
    }) as FakeEl;
    const twoText = rowText(detailsOf(two));
    assert.ok(twoText.includes('Attempts:') && twoText.includes('tried 2 other assistants first'));

    for (const failovers of [0, null]) {
      const none = api.answerProvenanceRow({
        task_id: 'tk-14', worker_model: 'm', worker_cli: 'c', router_failovers: failovers,
      }) as FakeEl;
      assert.ok(!rowText(detailsOf(none)).includes('Attempts'), `failovers=${failovers} → no Attempts row`);
    }
  });

  it('continued-here adds no row anywhere', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-15', worker_model: 'm', worker_cli: 'c', router_placement: 'continued-here',
    }) as FakeEl;
    const text = rowText(detailsOf(row));
    assert.ok(!text.includes('continued'), 'continued-here never appears in any row');
    assert.ok(!text.includes('placement'), 'no placement row exists');
  });
});

describe('collapsed-state negative gate (decision 33)', () => {
  const api = provenanceApi();

  it('default view: continued-here or NULL placement shows NO routing text and NO model/effort/worker text', () => {
    for (const placement of ['continued-here', null]) {
      const row = api.answerProvenanceRow({
        task_id: 'tk-20', worker_model: 'claude-opus-5', worker_cli: 'claude', worker_effort: 'high',
        router_placement: placement,
      }) as FakeEl;
      const visible = collapsedText(row);
      assert.ok(visible.includes('How this was answered'), 'the plain affordance is present');
      for (const banned of ['claude-opus-5', 'claude', 'high', 'Chosen by', 'Correction', 'Timing', 'Decided by', 'Effort note', 'Attempts', 'automatic routing', 'standard selection', 'your instruction']) {
        assert.ok(!visible.includes(banned), `placement=${placement}: "${banned}" must not be visible collapsed — got: ${visible}`);
      }
      const details = detailsOf(row);
      assert.ok(details.attrsMap.has('hidden'), 'details node exists and starts hidden');
      assert.equal(chipOf(row).getAttribute('aria-expanded'), 'false');
    }
  });

  it('with EVERY routing field set, nothing technical is visible while aria-expanded=false', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-21', worker_model: 'claude-opus-5', worker_cli: 'zclaude', worker_effort: 'xhigh',
      source: 'voice', router_decision: 'router', router_placement: 'diverted',
      router_target: 'vi-0123456789ab', router_steer: 'wait', router_steer_by: 'router',
      router_effort_proj: 'nearest', router_failovers: 2,
    }) as FakeEl;
    const chip = chipOf(row);
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    const details = detailsOf(row);
    assert.ok(details.attrsMap.has('hidden'), 'the technical layer exists only in the hidden details node');
    const visible = collapsedText(row);
    for (const banned of ['Chosen by', 'Correction', 'Timing', 'Decided by', 'Effort note', 'Attempts',
      'automatic routing', 'standard selection', 'your instruction',
      'sent to the task already running', 'waited for the running task to finish', 'you did',
      'adjusted to the closest setting', 'tried 2 other assistants first',
      'claude-opus-5', 'zclaude', 'xhigh', 'spoken']) {
      assert.ok(!visible.includes(banned), `"${banned}" must not be visible collapsed — got: ${visible}`);
    }
    // And the expanded layer DOES carry it all.
    const expanded = rowText(details);
    for (const present of ['Chosen by', 'automatic routing', 'Timing', 'waited for the running task to finish',
      'Decided by' /* absent: router-steer */, 'Effort note', 'Attempts', 'tried 2 other assistants first']) {
      if (present === 'Decided by') {
        assert.ok(!expanded.includes(present), 'router-decided turn adds no Decided-by row');
      } else {
        assert.ok(expanded.includes(present), `expanded details carry "${present}"`);
      }
    }
  });
});

describe('answerRoutingLine (the default-visible placement change)', () => {
  const api = provenanceApi();

  it('returns null for continued-here and NULL placement (default view stays routing-free)', () => {
    assert.equal(api.answerRoutingLine({ router_placement: 'continued-here' }), null);
    assert.equal(api.answerRoutingLine({ router_placement: null }), null);
    assert.equal(api.answerRoutingLine({}), null);
  });

  it('diverted + vi-id target: plain sentence with "another conversation" as a real link', () => {
    const line = api.answerRoutingLine({
      router_placement: 'diverted', router_target: 'vi-0123456789ab',
    }) as FakeEl;
    assert.ok(line, 'line rendered');
    assert.equal(line.tag, 'p');
    assert.equal(String(line.attrs.class), 'answer-routing');
    const link = line.children.find((c) => (c as FakeEl).tag === 'a') as FakeEl | undefined;
    assert.ok(link, 'the origin conversation is a real <a>');
    assert.equal(rowText(line), 'Moved here from another conversation');
    // The link opens the ORIGIN conversation through the app's own navigation.
    const click = link.handlers.click?.[0];
    assert.ok(typeof click === 'function', 'link wired a click handler');
    click!({ preventDefault() {} });
    assert.deepStrictEqual(api.navCalls, [['conversation', 'vi-0123456789ab']]);
  });

  it('diverted with a non-vi or NULL target: same plain text, no link (honest fail-open)', () => {
    for (const target of ['telegram-topic-999', 'not-an-id', null]) {
      const line = api.answerRoutingLine({
        router_placement: 'diverted', router_target: target,
      }) as FakeEl;
      assert.ok(line, 'line rendered');
      assert.equal(rowText(line), 'Moved here from another conversation');
      assert.ok(!line.children.some((c) => (c as FakeEl).tag === 'a'), 'no link without a ledger target');
      assert.ok(!rowText(line).includes('vi-'), 'the raw id is never rendered');
    }
  });

  it('new-conversation and split render their pinned plain sentences, no link, no count', () => {
    const fresh = api.answerRoutingLine({ router_placement: 'new-conversation' }) as FakeEl;
    assert.equal(rowText(fresh), 'This work started a new conversation');
    assert.ok(!fresh.children.some((c) => (c as FakeEl).tag === 'a'));

    const split = api.answerRoutingLine({ router_placement: 'split' }) as FakeEl;
    assert.equal(rowText(split), 'Split across conversations');
    assert.ok(!split.children.some((c) => (c as FakeEl).tag === 'a'));
    assert.ok(!rowText(split).match(/\d/), 'no count is rendered (not recorded)');
  });

  it('no default-visible string carries routing vocabulary', () => {
    const lines = [
      api.answerRoutingLine({ router_placement: 'diverted', router_target: 'vi-0123456789ab' }),
      api.answerRoutingLine({ router_placement: 'diverted', router_target: null }),
      api.answerRoutingLine({ router_placement: 'new-conversation' }),
      api.answerRoutingLine({ router_placement: 'split' }),
    ];
    const row = api.answerProvenanceRow({
      task_id: 'tk-30', worker_model: 'm', worker_cli: 'c', router_decision: 'router',
      router_placement: 'diverted', router_steer: 'steer', router_steer_by: 'operator',
      router_effort_proj: 'recategorize', router_failovers: 3,
    }) as FakeEl;
    const collapsed = collapsedText(row);
    for (const node of [...lines, { children: [collapsed] } as unknown as FakeEl]) {
      const text = rowText(node as FakeEl);
      assert.ok(!/router|placement|steer|worker/i.test(text), `routing vocabulary leaked: "${text}"`);
    }
  });
});

describe('legacy layout (all router_* NULL)', () => {
  const api = provenanceApi();

  it('renders no routing nodes and keeps the v15 layout byte-identical (explicit deepEqual)', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-99', worker_model: 'claude-opus-5', worker_cli: 'claude',
      worker_effort: 'high', source: 'voice',
      router_decision: null, router_placement: null, router_target: null,
      router_steer: null, router_steer_by: null, router_effort_proj: null, router_failovers: null,
    }) as FakeEl;
    assert.ok(row, 'the chip still renders');
    const detailsId = 'answer-provenance-tk-99';
    assert.deepStrictEqual(project(row), {
      tag: 'div',
      attrs: { class: 'answer-provenance' },
      children: [
        {
          tag: 'button',
          attrs: {
            class: 'answer-provenance-chip', type: 'button',
            'aria-expanded': 'false', 'aria-controls': detailsId,
          },
          children: [
            { tag: 'svg', icon: true }, // the strokeIcon stub
            'How this was answered',
          ],
        },
        {
          tag: 'div',
          attrs: { class: 'answer-provenance-details', id: detailsId, hidden: true },
          children: [
            detailP('Helper', 'Claude'),
            detailP('Model', 'Opus 5'),
            detailP('Effort', 'high'),
            detailP('How it was asked', 'spoken'),
            detailP('Reference', 'tk-99'),
          ],
        },
      ],
    });
  });

  it('exposes both exports on the test api', () => {
    assert.equal(typeof api.answerProvenanceRow, 'function');
    assert.equal(typeof api.answerRoutingLine, 'function');
  });
});

// ---------------------------------------------------------------------------
// WP-T4 (2026-09-22 provenance-telemetry wave): batched agent provenance —
// workProvenanceText (the bare per-task combo line at the top of the EXPANDED
// work-log), conversationProvenanceGroups (unique (cli,model,effort) combos,
// first-appearance order, unrecorded last), and conversationProvenanceBlock
// (the 'Who worked on this' chip inside .summary). Same honesty rule as the
// answer chip: a conversation where nothing was recorded renders NO chip, so
// legacy rows stay byte-identical.
// ---------------------------------------------------------------------------

/** Real-source API for the three WP-T4 functions. `conversationProvenanceGroups`
 *  calls the app.js `isTerminal`, which reads the file-scope `TERMINAL_STATES`
 *  const — extracted by regex (never a hand copy) and prepended to the factory
 *  body so the slice runs against the REAL constant. */
function batchedProvenanceApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const statesDecl = /^const TERMINAL_STATES = \[[^\]]*\];$/m.exec(src)?.[0];
  assert.ok(statesDecl, 'TERMINAL_STATES declaration not found in public/app.js');
  // Extract workerModelShown without the constants that follow it
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);
  // Extract from the constants through splitModelEffort
  const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
  const splitSlice = src.slice(splitStart, splitEnd);
  const slices = [
    sliceFn(src, 'isTerminal'),
    sliceFn(src, 'plainWorkerLabel'),
    workerModelSlice,
    splitSlice,
    sliceFn(src, 'modelDisplay'),
    sliceFn(src, 'prettifyModelName'),
    sliceFn(src, 'workProvenanceText'),
    sliceFn(src, 'conversationProvenanceGroups'),
    sliceFn(src, 'conversationProvenanceBlock'),
    sliceFn(src, 'workEventPayload'),
    sliceFn(src, 'workEventWorker'),
    sliceFn(src, 'workEventSwitch'),
    sliceFn(src, 'workEventSubWorker'),
    sliceFn(src, 'taskWorkerHops'),
  ];
  const factory = new Function(
    'h', 'strokeIcon',
    `${statesDecl}\n${slices.join('\n')}\n; return { workProvenanceText, conversationProvenanceGroups, conversationProvenanceBlock };`
  );
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  return factory(makeH(), strokeIconStub) as {
    workProvenanceText: (t: unknown) => string | null;
    conversationProvenanceGroups: (tasks: unknown) => { desc: string; count: number; working: boolean }[];
    conversationProvenanceBlock: (conv: unknown) => FakeEl | null;
  };
}

describe('workProvenanceText (WP-T4 per-task combo line)', () => {
  const api = batchedProvenanceApi();

  it('renders compact format without Helper:/Model:/Effort: labels (2026-11-09)', () => {
    assert.equal(
      api.workProvenanceText({ worker_cli: 'agy', worker_model: 'm', worker_effort: 'high' }),
      'Antigravity · M · high effort');
    assert.equal(
      api.workProvenanceText({ worker_cli: 'devin', worker_model: 'swe-2-high', worker_effort: 'high' }),
      'Devin · SWE-2 · high effort');
  });

  it('cli-only, model-only and no-effort combos; a duplicate <cli>/ prefix is stripped', () => {
    assert.equal(api.workProvenanceText({ worker_cli: 'zclaude' }), 'Z-Claude');
    assert.equal(api.workProvenanceText({ worker_model: 'glm-5.3' }), 'Assistant · GLM 5.3');
    assert.equal(api.workProvenanceText({ worker_cli: 'agy', worker_model: 'm' }), 'Antigravity · M');
    assert.equal(api.workProvenanceText({ worker_cli: 'agy', worker_effort: 'low' }), 'Antigravity · low effort');
    assert.equal(
      api.workProvenanceText({ worker_cli: 'kilo', worker_model: 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free' }),
      'Kilo · NVIDIA · Nemotron 3 Ultra 550B');
  });

  it('a skill row with no worker fields renders "the <skill> skill"', () => {
    assert.equal(
      api.workProvenanceText({ source: 'skill', skill: 'daily-mail-brief' }),
      'the daily-mail-brief skill');
  });

  it('returns null when nothing was recorded (legacy rows prepend nothing)', () => {
    assert.equal(api.workProvenanceText({}), null);
    assert.equal(api.workProvenanceText({ worker_cli: '  ', worker_model: null, worker_effort: null }), null);
    assert.equal(api.workProvenanceText({ source: 'skill', skill: null }), null);
    assert.equal(api.workProvenanceText(null), null);
  });
});

describe('conversationProvenanceGroups (WP-T4 batching)', () => {
  const api = batchedProvenanceApi();

  it('groups in first-appearance order with the unrecorded bucket last', () => {
    const groups = api.conversationProvenanceGroups([
      { worker_cli: 'agy', worker_model: 'm1', state: 'done' },
      { worker_cli: 'claude', worker_model: 'm2', state: 'done' },
      { worker_cli: 'agy', worker_model: 'm1', state: 'running' },
      { state: 'done' }, // unrecorded
      { worker_cli: 'agy', worker_model: 'm1', worker_effort: 'high', state: 'done' },
    ]);
    assert.deepEqual(
      groups.map((g) => [g.desc, g.count, g.working]),
      [
        ['Antigravity · M1', 2, true],
        ['Claude · M2', 1, false],
        ['Antigravity · M1 · high effort', 1, false],
        ['unrecorded', 1, false],
      ]);
  });

  it('drops the unrecorded bucket entirely when no real group exists', () => {
    const groups = api.conversationProvenanceGroups([
      { state: 'done' },
      { worker_cli: null, worker_model: null, worker_effort: null, source: 'text', state: 'done' },
    ]);
    assert.deepEqual(groups, []);
  });

  it('skill tasks group by skill name; worker and skill groups keep order', () => {
    const groups = api.conversationProvenanceGroups([
      { source: 'skill', skill: 'daily-mail-brief', state: 'done' },
      { worker_cli: 'agy', state: 'running' },
      { source: 'skill', skill: 'daily-mail-brief', state: 'done' },
    ]);
    assert.deepEqual(
      groups.map((g) => [g.desc, g.count, g.working]),
      [
        ['the daily-mail-brief skill', 2, false],
        ['Antigravity', 1, true],
      ]);
  });
});

describe('conversationProvenanceBlock (WP-T4 summary chip)', () => {
  const api = batchedProvenanceApi();

  it('returns null when every task is unrecorded (legacy byte-identical render)', () => {
    assert.equal(api.conversationProvenanceBlock({
      conversation_id: 'c1',
      tasks: [{ state: 'done' }, { state: 'running' }],
    }), null);
    assert.equal(api.conversationProvenanceBlock({ conversation_id: 'c2', tasks: [] }), null);
    assert.equal(api.conversationProvenanceBlock({}), null);
    assert.equal(api.conversationProvenanceBlock(null), null);
  });

  it('renders one details line per group with counts and (working now)', () => {
    const block = api.conversationProvenanceBlock({
      conversation_id: 'c9',
      tasks: [
        { worker_cli: 'agy', state: 'done' },
        { worker_cli: 'agy', state: 'running' },
        { source: 'skill', skill: 'daily-mail-brief', state: 'done' },
      ],
    }) as FakeEl;
    assert.ok(block, 'block rendered');
    assert.equal(block.tag, 'div');
    assert.equal(String(block.attrs.class), 'answer-provenance conv-provenance');
    assert.equal(block.attrs.id, 'conv-provenance-c9');
    const chip = block.children[0] as FakeEl;
    const details = block.children[1] as FakeEl;
    assert.ok(details.attrsMap.has('hidden'), 'details start collapsed');
    assert.equal(details.attrs.id, String(chip.attrs['aria-controls']));
    const text = rowText(details);
    assert.ok(text.includes('Antigravity — 2 messages (working now)'), `agy line — got: ${text}`);
    assert.ok(text.includes('the daily-mail-brief skill — 1 message'), `skill line — got: ${text}`);
    assert.ok(!text.includes('unrecorded'), 'no unrecorded bucket in this conversation');
  });

  it('appends the unrecorded bucket last when real groups also exist', () => {
    const block = api.conversationProvenanceBlock({
      conversation_id: 'c10',
      tasks: [
        { worker_cli: 'agy', state: 'done' },
        { state: 'done' },
      ],
    }) as FakeEl;
    const text = rowText(block.children[1] as FakeEl);
    assert.ok(text.indexOf('Antigravity — 1 message') < text.indexOf('unrecorded — 1 message'),
      `unrecorded must render last — got: ${text}`);
  });

  it('the collapsed chip is exactly the plain label — no technical names (decision 33 parity)', () => {
    const block = api.conversationProvenanceBlock({
      conversation_id: 'c11',
      tasks: [{ worker_cli: 'claude', worker_model: 'claude-opus-5', worker_effort: 'high', state: 'done' }],
    }) as FakeEl;
    const chip = block.children[0] as FakeEl;
    const chipText = rowText(chip).replace(/\[object Object\]/g, '').trim();
    assert.equal(chipText, 'Who worked on this');
    for (const banned of ['claude', 'claude-opus-5', 'high']) {
      assert.ok(!rowText(chip).includes(banned), `"${banned}" must not appear on the collapsed chip`);
    }
  });
});

// ---------------------------------------------------------------------------
// Failover worker attribution (WP-5, 2026-10-30; operator Q2 / D11): a CLOSED
// hop that did work also worked on this message, so conversationProvenanceGroups
// credits it; a hop that died at spawn (only `started` + the switch) does not.
// Failed hops never mark a group "working now"; a free stack sub-worker line
// (D13) never opens or credits a hop. GROUPS_GOLDEN was captured from HEAD
// through this same slice harness before the edit (scratch/wp5-harness.mjs);
// Q2a is recorded red-on-HEAD.
// ---------------------------------------------------------------------------

/** GROUPS_GOLDEN: conversationProvenanceGroups([legacyTask, legacyTask2]) on
 *  HEAD app.js, via this file's slice harness. */
const GROUPS_GOLDEN = [
  { desc: 'Z-Claude · GLM X · medium effort', count: 1, working: false },
  { desc: 'Antigravity · Gemini X · high effort', count: 1, working: false },
];

function q2Progress(ts: string, payload: Record<string, unknown>): Record<string, unknown> {
  return { event_id: 0, kind: 'task.progress', ts, payload };
}

function q2LegacyTask(taskId: string, cli: string, model: string, effort: string): Record<string, unknown> {
  return {
    task_id: taskId,
    state: 'done',
    created_at: '2026-10-30T08:00:00.000Z',
    updated_at: '2026-10-30T08:05:00.000Z',
    worker_cli: cli,
    worker_model: model,
    worker_effort: effort,
    events: [
      { event_id: 1, kind: 'task.received', ts: '2026-10-30T08:00:10.000Z', payload: { source: 'text' } },
      { event_id: 2, kind: 'task.routed', ts: '2026-10-30T08:00:20.000Z', payload: { routed_to: '0_lane1', reason: 'placed' } },
      q2Progress('2026-10-30T08:00:30.000Z', { step: 'started' }),
      q2Progress('2026-10-30T08:01:00.000Z', { step: 'Reading: the inbox rules' }),
    ],
  };
}

/** The incident shape: a closed agy hop (started + a Reading step + the
 *  switch) and a zclaude hop that finished the work. */
function q2IncidentTask(withReading: boolean): Record<string, unknown> {
  const events: Record<string, unknown>[] = [
    q2Progress('2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-x', effort: 'high' } }),
  ];
  if (withReading) {
    events.push(q2Progress('2026-10-30T10:00:40.000Z', { step: 'Reading: the alerts', worker: { cli: 'agy', model: 'gemini-x', effort: 'high' } }));
  }
  events.push(
    q2Progress('2026-10-30T10:02:00.000Z', {
      step: 'agy stopped before finishing, continuing on zclaude',
      worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-x', from_effort: 'high' },
      worker: { cli: 'zclaude', effort: 'medium' },
    }),
    q2Progress('2026-10-30T10:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
    q2Progress('2026-10-30T10:03:00.000Z', { step: 'Verifying: reading the alerts', worker: { cli: 'zclaude', effort: 'medium' } })
  );
  return {
    task_id: 'vi-q2ho0000001',
    state: 'done',
    created_at: '2026-10-30T10:00:00.000Z',
    updated_at: '2026-10-30T10:06:00.000Z',
    worker_cli: 'zclaude',
    worker_model: 'glm-5.3-flash[1m]',
    worker_effort: 'medium',
    events,
  };
}

describe('conversationProvenanceGroups closed hops (WP-5 Q2, 2026-10-30)', () => {
  const api = batchedProvenanceApi();

  it('Q2a: a closed agy hop that did work joins the groups, never "working now" (red on HEAD)', () => {
    const groups = api.conversationProvenanceGroups([q2IncidentTask(true)]);
    const agy = groups.find((g) => g.desc === 'Antigravity · Gemini X · high effort');
    assert.ok(agy, `no agy group in ${JSON.stringify(groups.map((g) => g.desc))}`);
    assert.equal(agy.count, 1, 'the closed hop contributes exactly one message');
    assert.equal(agy.working, false, 'a closed hop never marks the group working');
    const row = groups.find((g) => g.desc === 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort');
    assert.ok(row, 'the row combination still contributes');
    assert.equal(row.count, 1, 'the serving hop is counted once via the row');
  });

  it('Q2b: a hop that died at spawn (only started + the switch) is not credited', () => {
    const groups = api.conversationProvenanceGroups([q2IncidentTask(false)]);
    assert.deepEqual(
      groups.map((g) => g.desc),
      ['Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      `no agy group: ${JSON.stringify(groups.map((g) => g.desc))}`
    );
  });

  it('Q2c: legacy tasks render exactly the HEAD groups (GROUPS_GOLDEN)', () => {
    const groups = api.conversationProvenanceGroups([
      q2LegacyTask('vi-q2leg000001', 'zclaude', 'glm-x', 'medium'),
      q2LegacyTask('vi-q2leg000002', 'agy', 'gemini-x', 'high'),
    ]);
    assert.deepEqual(groups, GROUPS_GOLDEN);
  });

  it('Q2d: a closed hop whose combination equals the row is counted once', () => {
    const task: Record<string, unknown> = {
      task_id: 'vi-q2dup000001',
      state: 'running',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: 'glm-5.3-flash[1m]',
      worker_effort: 'medium',
      events: [
        q2Progress('2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' } }),
        q2Progress('2026-10-30T10:00:40.000Z', { step: 'Reading: the alerts', worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' } }),
        q2Progress('2026-10-30T10:02:00.000Z', {
          step: 'agy stopped before finishing, continuing on zclaude',
          worker_switch: { from: 'zclaude', to: 'agy', failover: false, from_model: 'glm-5.3-flash[1m]', from_effort: 'medium' },
          worker: { cli: 'agy', model: 'm1', effort: 'high' },
        }),
        q2Progress('2026-10-30T10:02:10.000Z', { step: 'started', worker: { cli: 'agy', model: 'm1', effort: 'high' } }),
        q2Progress('2026-10-30T10:03:00.000Z', {
          step: 'Continuing on zclaude instead of agy',
          worker_switch: { from: 'agy', to: 'zclaude', from_model: 'm1', from_effort: 'high' },
          worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' },
        }),
        q2Progress('2026-10-30T10:04:00.000Z', { step: 'started', worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' } }),
      ],
    };
    const groups = api.conversationProvenanceGroups([task]);
    assert.deepEqual(groups, [
      { desc: 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort', count: 1, working: true },
    ], `the zclaude hop must not double-count beside the row: ${JSON.stringify(groups)}`);
  });

  it('Q2e: sub_worker lines never credit a hop (D13, Q9 default)', () => {
    const task = q2IncidentTask(false);
    const events = task.events as Record<string, unknown>[];
    events.splice(1, 0,
      q2Progress('2026-10-30T10:00:35.000Z', { step: 'Reading the logs', sub_worker: { run: 'r1', cli: 'kilo', model: 'kilo/m1:free' } }),
      q2Progress('2026-10-30T10:00:45.000Z', { step: 'Checking the fix', sub_worker: { run: 'r1', cli: 'kilo', model: 'kilo/m1:free' } })
    );
    const groups = api.conversationProvenanceGroups([task]);
    assert.deepEqual(
      groups.map((g) => g.desc),
      ['Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      `no agy group and no kilo group: ${JSON.stringify(groups.map((g) => g.desc))}`
    );
  });
});

// ---------------------------------------------------------------------------
// Explicit hop headings (2026-11-09, operator directive): helper, model and
// effort live in the HEADINGS — the task's first hop included
// ("Devin · swe-2 · high effort"), later hops with identity read
// just the compact identity, and a free stack run reads "Background build"
// heading + identity lines without "Background build · " prefix. A hop or run with
// no recorded identity keeps the plain fallback. Executed against the REAL
// slices (the file's standing idiom).
// ---------------------------------------------------------------------------

function hopHeadingApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const factory = new Function(
    'h',
    `${sliceFn(src, 'plainWorkerLabel')}\n${sliceFn(src, 'workerModelShown')}\n`
      + `${sliceFn(src, 'splitModelEffort')}\n${sliceFn(src, 'modelDisplay')}\n${sliceFn(src, 'prettifyModelName')}\n${sliceFn(src, 'workProvenanceText')}\n`
      + `${sliceFn(src, 'workHopHeading')}\n${sliceFn(src, 'workSubHeading')}\n${sliceFn(src, 'workSubIdentity')}\n`
      + `; return { workProvenanceText, workHopHeading, workSubHeading, workSubIdentity };`
  );
  return factory(makeH()) as {
    workProvenanceText: (task: unknown) => string | null;
    workHopHeading: (hop: unknown) => FakeEl | null;
    workSubHeading: (sub: unknown) => FakeEl;
    workSubIdentity: (sub: unknown) => FakeEl | null;
  };
}

describe('workHopHeading / workSubHeading (explicit identity headings)', () => {
  const api = hopHeadingApi();

  it('the first hop names its helper, model and effort in compact format', () => {
    const first = api.workHopHeading({ w: { cli: 'devin' }, model: 'swe-2-high', effort: '' }) as FakeEl;
    assert.ok(first, 'a first hop with a recorded identity renders a heading');
    assert.equal(rowText(first), 'Devin · SWE-2 · high effort');
    // A first hop with nothing recorded still renders no heading (dropped).
    assert.equal(api.workHopHeading({ w: { cli: '' }, model: '', effort: '', prevCli: undefined }), null);
  });

  it('a subsequent hop with identity reads just the compact identity (no "Took over — " prefix)', () => {
    const hop = { w: { cli: 'zclaude' }, model: 'glm-5.3-flash[1m]', effort: 'medium', prevCli: 'agy' };
    const node = api.workHopHeading(hop) as FakeEl;
    assert.ok(node, 'a later hop still renders a heading');
    const text = rowText(node);
    assert.equal(text, 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort');
    assert.equal(text, api.workProvenanceText({
      worker_cli: 'zclaude', worker_model: 'glm-5.3-flash[1m]', worker_effort: 'medium',
    }));
  });

  it('a hop with no recorded identity keeps the plain fallback', () => {
    // Nothing recorded at all: the neutral word stands (2026-11-28 — the
    // parenthetical names the unknown helper "Assistant", never "A helper"
    // and never a raw token).
    const bare = api.workHopHeading({ w: { cli: '' }, model: '', effort: '', prevCli: 'claude' }) as FakeEl;
    assert.ok(bare, 'a later hop always renders a heading');
    assert.equal(rowText(bare), 'Another helper took over (Assistant)');
    // No raw cli token ever leaks into a heading, whatever is recorded.
    for (const text of [
      rowText(api.workHopHeading({ w: { cli: 'kilo' }, model: 'nvidia/nemotron-3-ultra-550b-a55b:free', prevCli: 'codex' }) as FakeEl),
      rowText(api.workHopHeading({ w: { cli: 'opencode' }, model: 'mimo-v2.6-flash-free', prevCli: 'gclaude' }) as FakeEl),
    ]) {
      for (const banned of ['zclaude', 'kgzclaude', 'gclaude', 'dclaude', 'kilo', 'opencode', 'codex']) {
        assert.ok(!text.includes(banned), `heading leaked a raw cli token "${banned}": ${text}`);
      }
      assert.ok(!text.includes('kilo/'), `heading leaked the duplicate cli/ model prefix: ${text}`);
    }
  });

  it('a free stack subheading has Background build heading then identity line', () => {
    // workSubHeading returns ONLY the heading at parent level (class work-build-heading)
    const heading = api.workSubHeading({ run: 'r1', cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' });
    assert.ok(heading, 'heading rendered');
    assert.equal(rowText(heading), 'Background build');
    assert.ok(String(heading.attrs.class).includes('work-build-heading'), 'heading has work-build-heading class');
    assert.ok(!String(heading.attrs.class).includes('work-sub'), 'heading does not have work-sub class');
    
    // workSubIdentity returns the identity line wrapped in .work-sub
    const identity = api.workSubIdentity({ run: 'r1', cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' });
    assert.ok(identity, 'identity line rendered');
    assert.equal(String(identity.attrs.class), 'work-sub', 'identity wrapped in work-sub');
    const identityLine = identity.children[0] as FakeEl;
    assert.equal(rowText(identityLine), 'OpenCode · Xiaomi · MiMo V2.6 Flash');
    
    // A run with no recorded cli returns null (no identity line)
    assert.equal(api.workSubIdentity({ run: 'r1' }), null);
    assert.equal(api.workSubIdentity({ run: 'r1', cli: '' }), null);
  });
});

// ---------------------------------------------------------------------------
// workHopLines order test (WP-6, 2026-11-09): validates the exact sequence
// of hop headings and free-stack subheadings/identity lines.
// ---------------------------------------------------------------------------

describe('workHopLines order (WP-6)', () => {
  function hopLinesApi() {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const factory = new Function(
      'h',
      `${sliceFn(src, 'plainWorkerLabel')}\n${sliceFn(src, 'workerModelShown')}\n`
        + `${sliceFn(src, 'splitModelEffort')}\n${sliceFn(src, 'modelDisplay')}\n${sliceFn(src, 'prettifyModelName')}\n${sliceFn(src, 'workProvenanceText')}\n`
        + `${sliceFn(src, 'workHopHeading')}\n${sliceFn(src, 'workSubHeading')}\n${sliceFn(src, 'workSubIdentity')}\n`
        + `${sliceFn(src, 'workEventPayload')}\n${sliceFn(src, 'workEventSubWorker')}\n${sliceFn(src, 'workHopLines')}\n`
        + `; return { workHopLines };`
    );
    return factory(makeH()) as {
      workHopLines: (task: unknown, hops: unknown[], renderLine: (ev: unknown, idx: number) => FakeEl) => FakeEl[];
    };
  }

  it('orders hops and free-stack runs per the spec', () => {
    const api = hopLinesApi();
    const task = {
      task_id: 'tk-hop',
      state: 'running',
      events: [
        // Run A: free stack line with NO cli (just a progress line)
        { kind: 'task.progress', payload: { step: 'Background build started', sub_worker: { run: 'r1' } } },
        // Run A: free stack line WITH cli (opencode)
        { kind: 'task.progress', payload: { step: 'Building module', sub_worker: { run: 'r1', cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' } } },
        // Run A: same run, same cli/model - should NOT add another heading
        { kind: 'task.progress', payload: { step: 'Compiling', sub_worker: { run: 'r1', cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' } } },
        // Run A: different cli (kilo) - adds new identity line
        { kind: 'task.progress', payload: { step: 'Testing', sub_worker: { run: 'r1', cli: 'kilo', model: 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free' } } },
        // Run B: new run with opencode again
        { kind: 'task.progress', payload: { step: 'Another build', sub_worker: { run: 'r2', cli: 'opencode', model: 'opencode/mimo-v2.6-flash-free' } } },
      ],
    };
    // renderLine just wraps the step text in a .work-line
    const renderLine = (ev: unknown, _idx: number) => {
      const e = ev as { payload?: { step?: string } };
      return makeH()('div', { class: 'work-line' }, e.payload?.step ?? '');
    };
    const lines = api.workHopLines(task, [], renderLine);
    // Extract text from each line (headings have work-build-heading class,
    // identity lines are wrapped in .work-sub with a .work-sub-identity child)
    const texts = lines.map((line) => {
      const cls = String(line.attrs.class || '');
      // Check if it's a heading (work-build-heading)
      if (cls.includes('work-build-heading')) {
        return 'HEADING: Background build';
      }
      // Check if it's an identity line (wrapped in .work-sub with .work-sub-identity child)
      if (cls.includes('work-sub')) {
        const child = line.children[0] as FakeEl;
        const childCls = String(child?.attrs?.class || '');
        if (childCls.includes('work-sub-identity')) {
          return `IDENTITY: ${rowText(child)}`;
        }
      }
      return `LINE: ${rowText(line)}`;
    });
    // Expected order per WP-6:
    // 1. heading (run A starts)
    // 2. sub-line (run A no cli)
    // 3. identity (opencode)
    // 4. sub-line (same run same cli)
    // 5. sub-line (same run same cli)
    // 6. identity (kilo - new cli)
    // 7. sub-line (same run kilo)
    // 8. heading (run B starts)
    // 9. identity (opencode - new run)
    // 10. sub-line (run B)
    assert.deepEqual(texts, [
      'HEADING: Background build',
      'LINE: Background build started',
      'IDENTITY: OpenCode · Xiaomi · MiMo V2.6 Flash',
      'LINE: Building module',
      'LINE: Compiling',
      'IDENTITY: Kilo · NVIDIA · Nemotron 3 Ultra 550B',
      'LINE: Testing',
      'HEADING: Background build',
      'IDENTITY: OpenCode · Xiaomi · MiMo V2.6 Flash',
      'LINE: Another build',
    ]);
    // Exactly two Background build headings
    const headings = texts.filter((t) => t === 'HEADING: Background build');
    assert.equal(headings.length, 2, 'exactly two Background build headings');
    // No text contains "Background build · " prefix
    for (const t of texts) {
      assert.ok(!t.includes('Background build · '), `no "Background build · " prefix in: ${t}`);
    }
  });
});
