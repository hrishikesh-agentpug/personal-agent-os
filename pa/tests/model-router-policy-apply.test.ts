// WP-RP12 — splice editor, apply, undo and the policy store
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.2 PT2–PT6 + LK1, §2.4,
// §2.7, §4.15).
//
// Three modules under test, all new: `policy/yaml-splice.ts` (the byte-level
// splice editor), `policy/apply.ts` (`applyPolicyDelta` / `undoApply`) and
// `policy/store.ts` (PT3 state, LK1, PT5 records, the two id minters).
//
// FIXTURE HAZARDS copied from the LIVE config.yaml (read-only, 2026-10-04):
// `zai_workers: [wa]        # trailing comment` on a flow sequence with an
// ALIGNED inline comment; a comment block inside `model_router`; block
// sequences of mappings with aligned per-row comments; a comment block inside a
// `workers` seq item; generic worker names (wa/wb/wc/wd) and model ids
// (ma/mb). No live state is ever written — every apply/undo/store test runs in a
// temp PA_HOME against a temp config through `configPathFn`.
//
// FIXTURE TIMES are literals (§1): every seam time is NOW, never Date.now().
// AP1–AP14 are the spec's table verbatim, in order.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfigText, parseConfigTextCapturingWarnings } from '../src/config.js';
import { targetsHash, type DeltaOp } from '../src/lib/model-router/policy/artifact.js';
import { spliceConfigText, SpliceError } from '../src/lib/model-router/policy/yaml-splice.js';
import { applyPolicyDelta, undoApply } from '../src/lib/model-router/policy/apply.js';
import {
  policyDir,
  readPolicyState,
  mutatePolicyState,
  newApplyId,
  newViolationId,
  readApplyRecord,
  type PolicyState,
} from '../src/lib/model-router/policy/store.js';
import { createTempPaHome, cleanup } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z');
const POLICY_HASH = 'a'.repeat(64);

/** The fixture. Workers carry the required fields `parseConfigText` demands. */
const FIXTURE = `# fixture config for WP-RP12 — synthetic names only
workers:
  - name: wa
    command: wa
    args: ['-p']
    check: wa --version
    rate_limit_patterns: []
    # Reordered 4->1->4 on 2026-08-05 (operator directive): wa before wb.
    priority: 1
    state_dir: ~/.claude/projects
    state_pattern: "*.jsonl"
  - name: wb
    command: wb
    args: ['-p']
    check: wb --version
    rate_limit_patterns: []
    priority: 2
    state_dir: ~/.claude/projects
    state_pattern: "*.jsonl"
model_router:
  zai_workers: [wa]        # z.ai-billed -> LAST rank inside cost_tier.peak_window_utc
  # Policy table — config ORDER IS THE RANK (cheapest first); a row serves only
  # needs at/below its max_tier AND max_score, harder needs fall through to
  # later rows.
  table:
    - worker: wa               # quick asks -> cheapest/fastest
      model: ma
      max_tier: quick_lookup
      max_score: 2
    - worker: wb               # standard general turns
      model: mb
      max_tier: standard
      max_score: 4
  # effort_projection omitted: the shipped default already carries the maps.
  context_max_chars: 2000
`;

const TWO_ROWS: DeltaOp = {
  op: 'set',
  path: 'model_router.zai_workers',
  value: ['wa', 'wb'],
};

/** Indices of lines that differ between two texts (the AP1/AP3 witness). */
function changedLines(before: string, after: string): number[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const out: number[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) out.push(i);
  }
  return out;
}

function parseOut(text: string) {
  return parseConfigText(text, '<fixture>');
}

function hashOf(text: string): string {
  return targetsHash(parseOut(text));
}

describe('WP-RP12 apply: splice editor, apply, undo, policy store', () => {
  let home = '';
  let configFile = '';

  beforeEach(async () => {
    home = await createTempPaHome();
    configFile = join(home, 'config.yaml');
  });

  afterEach(async () => {
    await cleanup(home);
  });

  const write = (text: string) => writeFileSync(configFile, text, 'utf8');
  const read = () => readFileSync(configFile, 'utf8');
  const deps = () => ({ configPathFn: () => configFile, nowFn: () => NOW });

  // --- AP1 ---------------------------------------------------------------
  it('AP1: a flow-sequence value is the only thing that changes; its trailing comment survives', () => {
    const out = spliceConfigText(FIXTURE, [TWO_ROWS]);
    assert.deepEqual(changedLines(FIXTURE, out.text), [
      FIXTURE.split('\n').findIndex((l) => l.includes('zai_workers:')),
    ]);
    assert.match(out.text, /zai_workers: \[wa, wb\] {8}# z\.ai-billed -> LAST rank inside cost_tier\.peak_window_utc/);
    assert.deepEqual(parseOut(out.text).model_router?.zai_workers, ['wa', 'wb']);
    // Non-vacuity: the same splice with a DIFFERENT value must move a different byte.
    const other = spliceConfigText(FIXTURE, [{ op: 'set', path: 'model_router.zai_workers', value: ['wb'] }]);
    assert.deepEqual(changedLines(FIXTURE, other.text), changedLines(FIXTURE, out.text));
    assert.notEqual(other.text, out.text);
  });

  // --- AP2 ---------------------------------------------------------------
  it('AP2: a block sequence of mappings is replaced whole; comments above and below survive', () => {
    const rows = [
      { worker: 'wa', model: 'ma', max_tier: 'quick_lookup', max_score: 3 },
      { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 5 },
      { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
    ];
    const out = spliceConfigText(FIXTURE, [{ op: 'set', path: 'model_router.table', value: rows }]);
    assert.match(out.text, /# Policy table — config ORDER IS THE RANK/);
    assert.match(out.text, /# effort_projection omitted/);
    assert.equal(out.text.includes('# quick asks -> cheapest/fastest'), false);
    assert.deepEqual(parseOut(out.text).model_router?.table, rows);
    // The written range IS the table block, and nothing else was touched.
    assert.equal(out.ranges.length, 1);
    const written = out.text.slice(out.ranges[0][0], out.ranges[0][1]);
    assert.match(written, /^- worker: wa\n {6}model: ma\n {6}max_tier: quick_lookup\n {6}max_score: 3\n/);
    assert.match(written, /max_score: 5\n$/);
    assert.equal(written.includes('#'), false);
  });

  // --- AP3 ---------------------------------------------------------------
  it('AP3: a missing intermediate mapping is inserted as a nested block at the parent child indent', () => {
    const value = { default: 0.1, wb: 0.2 };
    const out = spliceConfigText(FIXTURE, [
      { op: 'set', path: 'model_router.scoring.min_headroom', value },
    ]);
    const inserted = [
      '  scoring:',
      '    min_headroom:',
      '      default: 0.1',
      '      wb: 0.2',
    ];
    for (const line of inserted) assert.ok(out.text.includes(`${line}\n`), `missing ${line}`);
    // No other line changes: the fixture's lines all survive in order.
    const before = FIXTURE.split('\n');
    const after = out.text.split('\n');
    let cursor = 0;
    for (const line of before) {
      if (line === '') continue;
      const at = after.indexOf(line, cursor);
      assert.ok(at >= 0, `line moved or lost: ${line}`);
      cursor = at + 1;
    }
    assert.deepEqual(parseOut(out.text).model_router?.scoring?.min_headroom, value);
  });

  // --- AP4 ---------------------------------------------------------------
  it('AP4: a missing top-level key is appended at EOF as a block', () => {
    const rules = [{ action: 'demote', workers: ['wa'], window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } }];
    const out = spliceConfigText(FIXTURE, [{ op: 'set', path: 'cost_tier.rules', value: rules }]);
    assert.match(out.text, /\ncost_tier:\n {2}rules:\n {4}- action: demote\n/);
    assert.ok(out.text.endsWith('end_hour: 10\n'));
    assert.ok(FIXTURE.endsWith('\n'));
    assert.deepEqual(parseOut(out.text).cost_tier?.rules, rules);
  });

  // --- AP5 ---------------------------------------------------------------
  it('AP5: removing the only child of a block removes the whole block', () => {
    const withCostTier = `${FIXTURE}cost_tier:\n  rules:\n    - action: demote\n      workers: [wa]\n      window: always\n`;
    const out = spliceConfigText(withCostTier, [{ op: 'remove', path: 'cost_tier.rules' }]);
    assert.equal(out.text.includes('cost_tier:'), false);
    assert.equal(out.text.includes('- action: demote'), false);
    assert.equal(out.text, FIXTURE);
    assert.equal(parseOut(out.text).cost_tier, undefined);
  });

  // --- AP6 ---------------------------------------------------------------
  it('AP6: a key absent from a workers item mapping is inserted inside that item only', () => {
    const out = spliceConfigText(FIXTURE, [{ op: 'set', path: 'workers.wb.manual_only', value: true }]);
    // Byte-exact: the insertion goes after wb's LAST pair and changes nothing else.
    const anchor = '    state_pattern: "*.jsonl"\n';
    const at = FIXTURE.lastIndexOf(anchor);
    assert.ok(at > 0, 'fixture lost the workers state_pattern anchor');
    assert.equal(
      out.text,
      FIXTURE.slice(0, at + anchor.length) + '    manual_only: true\n' + FIXTURE.slice(at + anchor.length),
    );
    assert.equal(out.ranges.length, 1);
    // The written span is the new line plus the break that ended the pair above it.
    assert.equal(out.text.slice(out.ranges[0][0], out.ranges[0][1]), '\n    manual_only: true');
    const cfg = parseOut(out.text);
    assert.equal(cfg.workers.find((w) => w.name === 'wb')?.manual_only, true);
    assert.equal(cfg.workers.find((w) => w.name === 'wa')?.manual_only, undefined);
  });

  // --- AP7 ---------------------------------------------------------------
  it('AP7: a CRLF config keeps CRLF on every line, including inserted ones', () => {
    const crlf = FIXTURE.split('\n').join('\r\n');
    const out = spliceConfigText(crlf, [
      TWO_ROWS,
      { op: 'set', path: 'model_router.scoring.min_headroom', value: { default: 0.1 } },
    ]);
    const bare = out.text.replace(/\r\n/g, '').includes('\n');
    assert.equal(bare, false, 'a bare LF survived the splice');
    assert.equal(out.text.split('\r\n').length, out.text.split('\n').length);
    assert.deepEqual(parseOut(out.text).model_router?.zai_workers, ['wa', 'wb']);
  });

  // --- AP8 ---------------------------------------------------------------
  it('AP8: the happy path snapshots PT6, writes PT5, updates expectedTargetsHash and verifies on re-read', async () => {
    write(FIXTURE);
    const res = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: hashOf(FIXTURE), policyHash: POLICY_HASH },
      deps(),
    );
    assert.equal(res.status, 'applied');
    assert.equal(res.record?.status, 'applied');
    assert.equal(res.record?.cardKind, 'applied');
    assert.notEqual(read(), FIXTURE);
    // Snapshot PT6 holds the PRE-EDIT bytes, byte for byte.
    assert.equal(readFileSync(join(policyDir(), 'snapshots', `${res.record!.id}.yaml`), 'utf8'), FIXTURE);
    assert.equal(res.record!.snapshot, `snapshots/${res.record!.id}.yaml`);
    // PT5 round-trips through the store.
    const stored = await readApplyRecord(res.record!.id);
    assert.deepEqual(stored, res.record);
    // The op is recorded with its before/after values.
    assert.deepEqual(res.record!.ops, [
      {
        path: 'model_router.zai_workers',
        tap: false,
        applied: true,
        before: { present: true, value: ['wa'] },
        after: { present: true, value: ['wa', 'wb'] },
      },
    ]);
    // Re-read verification: the file parses and state carries the new hash.
    const state = await readPolicyState();
    assert.equal(state.expectedTargetsHash, hashOf(read()));
    assert.deepEqual(parseOut(read()).model_router?.zai_workers, ['wa', 'wb']);
  });

  // --- AP9 ---------------------------------------------------------------
  it('AP9: a config whose targets moved after the compile is refused as drifted, file untouched', async () => {
    const compiled = hashOf(FIXTURE);
    const moved = FIXTURE.replace('zai_workers: [wa] ', 'zai_workers: [wc] ');
    write(moved);
    const res = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: compiled, policyHash: POLICY_HASH },
      deps(),
    );
    assert.equal(res.status, 'refused');
    assert.equal(res.reason, 'drifted');
    assert.equal(read(), moved, 'the file was written on a drift refusal');
    assert.equal(existsSync(join(policyDir(), 'snapshots')), false);
  });

  // --- AP10 --------------------------------------------------------------
  it('AP10: an op whose value the parser drops is refused as parse, file untouched, no snapshot', async () => {
    write(FIXTURE);
    const res = await applyPolicyDelta(
      {
        ops: [
          {
            op: 'set',
            path: 'model_router.table',
            value: [{ worker: 'wa', model: 'ma', max_tier: 'quick_lookup', max_score: 9 }],
          },
        ],
        compiledTargetsHash: hashOf(FIXTURE),
        policyHash: POLICY_HASH,
      },
      deps(),
    );
    assert.equal(res.status, 'refused');
    assert.equal(res.reason, 'parse');
    assert.equal(read(), FIXTURE);
    assert.equal(existsSync(join(policyDir(), 'snapshots')), false);
  });

  // --- AP11 --------------------------------------------------------------
  it('AP11: undo restores the pre-apply values and keeps an unrelated later comment edit', async () => {
    write(FIXTURE);
    const applied = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: hashOf(FIXTURE), policyHash: POLICY_HASH },
      deps(),
    );
    assert.equal(applied.status, 'applied');
    // A hand edit made AFTER the apply, outside every targeted key.
    const handEdited = read().replace(
      'context_max_chars: 2000',
      '# operator hand edit after the apply — must survive the undo\n  context_max_chars: 1500',
    );
    write(handEdited);
    const undone = await undoApply(applied.record!.id, {}, deps());
    assert.equal(undone.status, 'applied');
    assert.equal(undone.record?.status, 'undone');
    const after = read();
    assert.deepEqual(parseOut(after).model_router?.zai_workers, ['wa']);
    assert.ok(after.includes('# operator hand edit after the apply — must survive the undo'));
    assert.equal(parseOut(after).model_router?.context_max_chars, 1500);
    // Undo leaves the drift trigger satisfied: nothing re-applies.
    assert.equal((await readPolicyState()).expectedTargetsHash, hashOf(after));
  });

  // --- AP12 --------------------------------------------------------------
  it('AP12: undo after a hand edit to an applied path refuses as drifted with that path; force applies', async () => {
    write(FIXTURE);
    const applied = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: hashOf(FIXTURE), policyHash: POLICY_HASH },
      deps(),
    );
    assert.equal(applied.status, 'applied');
    write(read().replace('zai_workers: [wa, wb]', 'zai_workers: [wa, wc]'));
    const refused = await undoApply(applied.record!.id, {}, deps());
    assert.equal(refused.status, 'refused');
    assert.equal(refused.reason, 'drifted');
    assert.deepEqual(refused.paths, ['model_router.zai_workers']);
    assert.match(read(), /zai_workers: \[wa, wc\]/);
    const forced = await undoApply(applied.record!.id, { force: true }, deps());
    assert.equal(forced.status, 'applied');
    assert.deepEqual(parseOut(read()).model_router?.zai_workers, ['wa']);
  });

  // --- AP13 --------------------------------------------------------------
  it('AP13: forceSnapshot restores the whole file to the snapshot bytes', async () => {
    write(FIXTURE);
    const applied = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: hashOf(FIXTURE), policyHash: POLICY_HASH },
      deps(),
    );
    assert.equal(applied.status, 'applied');
    write(`${read()}\nbot:\n  main_lane: spawn   # an unrelated later edit\n`);
    const forced = await undoApply(applied.record!.id, { forceSnapshot: true }, deps());
    assert.equal(forced.status, 'applied');
    assert.equal(read(), FIXTURE, 'forceSnapshot must restore the snapshot bytes exactly');
  });

  // --- AP13b (verifier-added) ---------------------------------------------
  // The INVERSE of an op whose value was ABSENT before the apply is a `remove`,
  // not a `set` — the branch `cost_tier.rules` (AP4) exercises on the way in and
  // RP14's CY3 undoes on the way out. §2.7: "each applied op's `before`: present
  // → `set` to `before.value`; absent → `remove`".
  const HAND_FROM = 'context_max_chars: 2000';
  const HAND_TO = '# operator hand edit after the apply\n  context_max_chars: 1500';
  it('AP13b: undo REMOVES a key the apply created, not just re-sets one it changed', async () => {
    write(FIXTURE);
    const created = await applyPolicyDelta(
      {
        ops: [
          {
            op: 'set',
            path: 'cost_tier.rules',
            value: [{ action: 'demote', workers: ['wa'], window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } }],
          },
        ],
        compiledTargetsHash: hashOf(FIXTURE),
        policyHash: POLICY_HASH,
      },
      deps(),
    );
    assert.equal(created.status, 'applied');
    assert.deepEqual(created.record!.ops[0].before, { present: false });
    assert.notEqual(read(), FIXTURE);
    assert.ok(read().includes('cost_tier:'));
    // A hand edit made AFTER the apply, outside the targeted key.
    const handEdited = read().replace(HAND_FROM, HAND_TO);
    write(handEdited);

    const undone = await undoApply(created.record!.id, {}, deps());
    assert.equal(undone.status, 'applied');
    assert.equal(undone.record?.status, 'undone');
    const after = read();
    assert.equal(after.includes('cost_tier:'), false, 'the created key survived the undo');
    assert.equal(after.includes('- action: demote'), false);
    assert.equal(parseOut(after).cost_tier, undefined);
    // Byte-exact: the file is the PRE-APPLY fixture plus the hand edit, nothing else.
    assert.equal(after, FIXTURE.replace(HAND_FROM, HAND_TO));
  });

  // --- AP13c (verifier-added) ---------------------------------------------
  // §2.7 step 6: the write is re-read from disk and the step-4 checks re-run
  // against the RE-READ text (probe the artifact, not the block). On any failure
  // the snapshot comes back byte-for-byte and the record is marked `restored`.
  // Driven through the one injectable seam (`deps.parse`) by making the re-read
  // probe see a config whose target path never took the new value — what a
  // concurrent hand edit between the write and the re-read looks like.
  it('AP13c: a re-read that does not match the spliced text restores PT6 and marks the record restored', async () => {
    write(FIXTURE);
    const realParse = parseConfigTextCapturingWarnings;
    const preConfig = realParse(FIXTURE, '<fixture>').config;
    let calls = 0;
    const countingParse: typeof parseConfigTextCapturingWarnings = (raw, sourcePath) => {
      calls += 1;
      // 1 = step 1 (pre-read), 2 = step 4 (spliced text), 3 = step 6 (RE-READ),
      // 4 = step 7. Only the artifact probe is made to disagree.
      if (calls === 3) return { config: preConfig, warnings: [] };
      return realParse(raw, sourcePath);
    };
    const res = await applyPolicyDelta(
      { ops: [TWO_ROWS], compiledTargetsHash: hashOf(FIXTURE), policyHash: POLICY_HASH },
      { ...deps(), parse: countingParse },
    );
    assert.equal(res.status, 'refused');
    assert.equal(res.reason, 'restored');
    assert.equal(res.record?.status, 'restored');
    assert.equal(res.record?.postTargetsHash, null);
    assert.equal(res.record?.snapshot, `snapshots/${res.record!.id}.yaml`);
    // The file came back byte-for-byte, and the snapshot PT5 points at is intact.
    assert.equal(read(), FIXTURE, 'the pre-edit bytes did not come back');
    assert.equal(readFileSync(join(policyDir(), 'snapshots', `${res.record!.id}.yaml`), 'utf8'), FIXTURE);
    // Step 7 never ran: the expected hash was not advanced onto a rolled-back file.
    assert.equal((await readPolicyState()).expectedTargetsHash, null);
  });

  // --- AP14 --------------------------------------------------------------
  it('AP14: two concurrent mutatePolicyState calls both land (LK1 serializes)', async () => {
    await Promise.all([
      mutatePolicyState((s) => { s.forceCompile = true; }),
      mutatePolicyState((s) => { s.lastAuditAt = NOW.toISOString(); }),
    ]);
    const state = await readPolicyState();
    assert.equal(state.forceCompile, true);
    assert.equal(state.lastAuditAt, NOW.toISOString());
  });

  // --- store contract (PT3 defaults, id prefixes, caps) ------------------
  it('store: a missing state file reads as defaults and the id minters own both prefixes', async () => {
    const state = await readPolicyState();
    assert.deepEqual(state, {
      schemaVersion: 1,
      lastCompiledPolicyHash: null,
      expectedTargetsHash: null,
      compile: null,
      forceCompile: false,
      cards: [],
      mutes: {},
      planAskShownFor: [],
      lastDriftCardForTargetsHash: null,
      backlogFiledFor: [],
      lastAuditAt: null,
      appends: [],
    } satisfies PolicyState);
    assert.match(newApplyId(), /^ra-[0-9a-f]{12}$/);
    assert.match(newViolationId(), /^rv-[0-9a-f]{12}$/);
    assert.equal(newApplyId() === newApplyId(), false);
  });

  it('store: a corrupt state file is quarantined and the next read is defaults', async () => {
    mkdirSync(policyDir(), { recursive: true });
    writeFileSync(join(policyDir(), 'state.json'), '{ not json', 'utf8');
    const state = await readPolicyState();
    assert.equal(state.forceCompile, false);
    const quarantined = readdirSync(policyDir()).filter((f) => /^state\.json\.corrupt-\d+$/.test(f));
    assert.deepEqual(quarantined.length, 1);
  });

  it('store: cards cap at 100 newest and appends at 50 newest', async () => {
    await mutatePolicyState((s) => {
      s.cards = Array.from({ length: 130 }, (_, i) => ({
        kind: 'notice' as const,
        key: `k${i}`,
        requestId: null,
        taskId: null,
        tenantId: null,
        conversationId: null,
        openedAt: NOW.toISOString(),
        status: 'closed' as const,
      }));
      s.appends = Array.from({ length: 60 }, (_, i) => ({
        at: NOW.toISOString(),
        via: 'task' as const,
        ref: `vi-${i}`,
        chars: i,
      }));
    });
    const state = await readPolicyState();
    assert.equal(state.cards.length, 100);
    assert.equal(state.cards[0].key, 'k30');
    assert.equal(state.appends.length, 50);
    assert.equal(state.appends[0].ref, 'vi-10');
  });

  // --- splice error contract --------------------------------------------
  it('splice: unparseable YAML throws SpliceError("parse") and an absent worker throws SpliceError("unknown-worker")', () => {
    assert.throws(() => spliceConfigText('model_router:\n  table: [\n', []), (err: unknown) => {
      assert.ok(err instanceof SpliceError);
      assert.equal((err as SpliceError).code, 'parse');
      return true;
    });
    assert.throws(
      () => spliceConfigText(FIXTURE, [{ op: 'set', path: 'workers.wz.manual_only', value: true }]),
      (err: unknown) => {
        assert.ok(err instanceof SpliceError);
        assert.equal((err as SpliceError).code, 'unknown-worker');
        return true;
      },
    );
  });
});