// Cheap-push lane hardening (2026-11-01 gateperf wave, verifier findings F2-F6).
// gate-push.mjs is a plain script whose classifier / plan builder / radius
// helpers are exported (CLI main is import-guarded) and driven here. CLI-level
// behavior of the same findings (real git ranges, journal reuse) is pinned in
// pa/scripts/tests/test_gate_push_journal.py. Invariant under test: every
// uncertainty fails toward the FULL gate -- a wrong classification that skips
// a needed test is the defect.
//
// 2026-11-23 push-gate repair: realigned to the post-telegram-bot-excision
// (WP-12) contract — the gate has no bot phase and no bot radius arm, and
// bot-era source paths are ordinary non-radius code (classify 'full'). The
// bot fixtures and bot-phase assertions below were stale expectations from
// before the excision, not live contracts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// dist/tests -> repo root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const GATE = join(REPO, 'pa', 'scripts', 'gate-push.mjs');
const gate = createRequire(__filename)(GATE);
// The interpreter of the py-test phase is the gate's own rule (build spec 2.8, gate-push.mjs):
// PA_PYTHON when it is set and not blank, else a bare `python`; quoted when the path holds a space.
const PY_BIN = (process.env.PA_PYTHON ?? '').trim() || 'python';
const PY = /\s/.test(PY_BIN) && !/^".*"$/.test(PY_BIN) ? `"${PY_BIN}"` : PY_BIN;

type Radius = { pa: string[]; vi?: string[]; py: string[] };
type Plan = {
  lane: string;
  commands?: Record<string, { cwd: string; command: string }>;
  skip?: Record<string, string>;
  fallback?: string;
};
const classify = gate.classifyChangedFiles as (files: string[]) => string;
const plan = gate.buildLanePlan as (cls: string, files: string[], radius?: Radius) => Plan;
const radiusOf = gate.blastRadiusTestFiles as (changed: string[], sources: Map<string, string>) => string[];
const laneRadius = gate.computeLaneRadius as (
  changed: string[], tests: Map<string, string>, src: Map<string, string>
) => Radius & { overflow?: boolean; expanded?: string[] };
const docReaders = gate.docReaderRadius as (tests: Map<string, string>) => Radius;
const honored = gate.journalEntryHonored as (
  entry: Record<string, unknown>, phase: { name: string; command: string }, effective: string
) => boolean;

describe('F2 docs lane only skips docs no test reads', () => {
  it('plans/, backlog/, root README/LICENSE, scratch md are the never-read docs -> docs', () => {
    assert.equal(classify(['plans/2026-11-01-x.md']), 'docs');
    assert.equal(classify(['backlog/open-x.md', 'README.md', 'LICENSE']), 'docs');
    assert.equal(classify(['scratch/notes/a.md']), 'docs');
  });

  it('CAN-FAIL: markdown a test reads is docs-read, never docs', () => {
    for (const p of ['docs/foo.md', 'pa/CLAUDE.md', 'CLAUDE.md', 'projects/x/README.md',
      '.claude/skills/test-audit/SKILL.md', 'inventory/pa-lib.md', 'examples/skills/a/SKILL.md', 'a/b.markdown']) {
      assert.equal(classify([p]), 'docs-read', p);
    }
    // one readable doc poisons an otherwise never-read set
    assert.equal(classify(['plans/x.md', 'docs/y.md']), 'docs-read');
  });

  it('CAN-FAIL: a non-markdown file under docs/ is code, not a doc', () => {
    assert.notEqual(classify(['docs/gen.py']), 'docs');
    assert.notEqual(classify(['docs/gen.py']), 'docs-read');
    assert.equal(classify(['docs/gen.py']), 'full');
  });

  it('a readable doc mixed with small code goes FULL (no radius covers doc readers)', () => {
    assert.equal(classify(['docs/x.md', 'pa/src/lib/auth.ts']), 'full');
    // ...but a never-read doc rides along with the code lane
    assert.equal(classify(['plans/x.md', 'pa/src/lib/auth.ts']), 'code-small');
  });

  it('docs-read plan runs exactly the tests that read docs, skips empty phases', () => {
    const p = plan('docs-read', ['docs/foo.md'], { pa: ['docs-lint.test.ts', 'docs-crossref.test.ts'], py: ['test_docs.py'] });
    assert.equal(p.lane, 'docs-read');
    assert.equal(p.commands!['pa-test'].command, 'npm test -- docs-crossref.test.ts docs-lint.test.ts');
    assert.equal(p.commands!['pa-test'].cwd, 'pa');
    assert.equal(p.commands!['py-test'].command, `${PY} -m unittest discover -s pa/scripts/tests -p "test_docs.py"`);
    // 2026-11-26 gate-radius re-anchor: the docs lane now also skips vi-test
    // (the gate gained the phase).
    assert.equal(p.skip!['vi-test'], 'docs-read lane (no voice-inbox test files to run)');
    // post-excisions (telegram-bot WP-12): the bot phase no longer exists — a
    // plan never carries a bot-test command NOR a bot-test skip.
    assert.equal(p.commands!['bot-test'], undefined);
    assert.equal(p.skip!['bot-test'], undefined);
  });

  it('CAN-FAIL: docs-read with EVERY reader set empty falls back to full', () => {
    const p = plan('docs-read', ['docs/foo.md'], { pa: [], py: [] });
    assert.equal(p.lane, 'full');
    assert.ok(p.fallback);
  });

  it('docs-read also runs touched test files (mixed docs + tests)', () => {
    assert.equal(classify(['docs/foo.md', 'pa/tests/auth.test.ts']), 'docs-read');
    const p = plan('docs-read', ['docs/foo.md', 'pa/tests/auth.test.ts'], { pa: ['docs-lint.test.ts'], py: [] });
    assert.equal(p.commands!['pa-test'].command, 'npm test -- auth.test.ts docs-lint.test.ts');
  });

  it('docReaderRadius picks sources that read markdown/docs/CLAUDE/inventory/SKILL/README/.claude', () => {
    const sources = new Map<string, string>([
      ['pa/tests/docs-lint.test.ts', "readFileSync(join(REPO, 'docs', 'x.md'))"],
      ['pa/tests/claude.test.ts', "read('pa/CLAUDE.md')"],
      ['pa/tests/inv.test.ts', "join(root, 'inventory')"],
      ['pa/tests/skill.test.ts', "glob('**/SKILL.md')"],
      ['pa/tests/dotclaude.test.ts', "join(root, '.claude/skills')"],
      ['pa/tests/pure.test.ts', "assert.equal(1 + 1, 2)"],
      ['pa/scripts/tests/test_docs.py', "Path('docs/x.md').read_text()"],
      ['pa/scripts/tests/test_pure.py', "assert 1"],
    ]);
    const r = docReaders(sources);
    assert.deepEqual(r.pa, ['claude.test.ts', 'docs-lint.test.ts', 'dotclaude.test.ts', 'inv.test.ts', 'skill.test.ts']);
    assert.deepEqual(r.py, ['test_docs.py']);
    assert.deepEqual(r.vi, []);
  });
});

describe('F5 code-small is radius-owned, one hop, all roots', () => {
  it('CAN-FAIL: code outside pa/src and voice-inbox src never classifies code-small (bot src included post-excision)', () => {
    for (const p of ['pa/scripts/foo.mjs', 'examples/skills/a/skill.yaml',
      'projects/reading-list-manager/main.py', 'package.json.bak', 'setup.ps1', 'pa/bin/pa.ts',
      'projects/telegram-bot/src/b.ts']) {
      assert.equal(classify([p]), 'full', p);
      assert.equal(classify(['pa/src/lib/a.ts', p]), 'full', p);
    }
  });

  it('voice-inbox src is radius code now; public/scripts and vi tests are not (2026-11-26 re-anchor)', () => {
    // 2026-11-26 gate-radius: 'projects/voice-inbox/src/server.ts' was in the
    // full-classification list above when only pa/src was radius code.
    assert.equal(classify(['projects/voice-inbox/src/server.ts']), 'code-small');
    assert.equal(classify(['pa/src/lib/a.ts', 'projects/voice-inbox/src/server.ts']), 'code-small');
    assert.equal(classify(['projects/voice-inbox/public/app.js']), 'full');
    assert.equal(classify(['projects/voice-inbox/scripts/run-tests.mjs']), 'full');
    assert.equal(classify(['projects/voice-inbox/src/tests/x.test.ts']), 'tests');
  });

  it('stems from changed code match tests in ALL roots; results route to their own phase', () => {
    const tests = new Map<string, string>([
      ['pa/tests/a.test.ts', 'mentions widget'],
      ['pa/scripts/tests/test_c.py', "run('widget')"],
      ['projects/voice-inbox/src/tests/w.test.ts', 'mentions widget too'],
      ['pa/tests/other.test.ts', 'nothing here'],
    ]);
    const r = laneRadius(['pa/src/lib/widget.ts'], tests, new Map());
    assert.deepEqual(r.pa, ['a.test.ts']);
    assert.deepEqual(r.vi, ['w.test.ts']);
    assert.deepEqual(r.py, ['test_c.py']);
    // stem mechanics are package-blind: a changed vi module matches reader
    // tests wherever they live — and since 2026-11-26 vi src IS radius code,
    // such a diff lanes instead of falling to full (classification above).
    const r2 = laneRadius(['projects/voice-inbox/src/widget.ts'], tests, new Map());
    assert.deepEqual(r2.pa, ['a.test.ts']);
    assert.deepEqual(r2.vi, ['w.test.ts']);
  });

  it('CAN-FAIL: one-hop -- a test that only mentions an importer of the changed module is in the radius', () => {
    const tests = new Map<string, string>([['pa/tests/wrapper.test.ts', "import './wrapper'"]]);
    const src = new Map<string, string>([
      ['pa/src/lib/wrapper.ts', "import { core } from './core';"],
      ['pa/src/lib/unrelated.ts', 'export const u = 1;'],
    ]);
    const r = laneRadius(['pa/src/lib/core.ts'], tests, src);
    assert.deepEqual(r.pa, ['wrapper.test.ts']);
    assert.deepEqual(r.expanded, ['pa/src/lib/wrapper.ts']);
    // zero-hop radius would have been empty (full) -- prove the hop is what changed it
    assert.deepEqual(radiusOf(['pa/src/lib/core.ts'], tests), []);
  });

  it('CAN-FAIL: one-hop expansion adding more than 25 modules overflows (-> full)', () => {
    const src = new Map<string, string>();
    for (let i = 0; i < 26; i++) src.set(`pa/src/lib/m${i}.ts`, "import './core';");
    const over = laneRadius(['pa/src/lib/core.ts'], new Map([['pa/tests/t.test.ts', 'core']]), src);
    assert.equal(over.overflow, true);
    const src25 = new Map([...src].slice(0, 25));
    const ok = laneRadius(['pa/src/lib/core.ts'], new Map([['pa/tests/t.test.ts', 'core']]), src25);
    assert.notEqual(ok.overflow, true);
  });

  it('a changed module is not counted as its own importer', () => {
    const src = new Map<string, string>([['pa/src/lib/core.ts', "// core"]]);
    const r = laneRadius(['pa/src/lib/core.ts'], new Map(), src);
    assert.deepEqual(r.expanded, []);
  });

  it('a deleted module still contributes its stem (diff lists it)', () => {
    const tests = new Map<string, string>([['pa/tests/old.test.ts', 'uses oldmod']]);
    assert.deepEqual(laneRadius(['pa/src/lib/oldmod.ts'], tests, new Map()).pa, ['old.test.ts']);
  });

  it('code-small plan: py-test runs the python radius, skips when it is empty', () => {
    const withPy = plan('code-small', ['pa/src/lib/a.ts'], { pa: ['a.test.ts'], py: ['test_c.py'] });
    assert.equal(withPy.commands!['py-test'].command, `${PY} -m unittest discover -s pa/scripts/tests -p "test_c.py"`);
    const noPy = plan('code-small', ['pa/src/lib/a.ts'], { pa: ['a.test.ts'], py: [] });
    assert.equal(noPy.commands!['py-test'], undefined);
    assert.ok(noPy.skip!['py-test']);
    // 2026-11-26 gate-radius: an empty vi radius is a scoped skip, not an escape.
    assert.equal(noPy.skip!['vi-test'], 'code lane (no voice-inbox test mentions a changed module)');
  });

  it('post-excision: no plan carries a bot phase; bot-era paths classify full', () => {
    const p = plan('code-small', ['pa/src/lib/a.ts'], { pa: ['a.test.ts'], py: [] });
    assert.equal(p.commands!['bot-test'], undefined);
    assert.equal(p.skip!['bot-test'], undefined);
    // the old 'bot src change with empty bot radius -> full' special case died
    // with the bot: classification now sends ANY non-pa/src code to full
    assert.equal(classify(['projects/telegram-bot/src/x.ts']), 'full');
  });
});

describe('F6 tests-only lane cannot skip everything', () => {
  it('CAN-FAIL: a test outside the gate test roots classifies full', () => {
    assert.equal(classify(['projects/reading-list-manager/tests/foo.test.ts']), 'full');
    assert.equal(classify(['projects/reading-list-manager/test_x.py']), 'full');
    assert.equal(classify(['pa/tests/auth.test.ts', 'projects/reading-list-manager/tests/foo.test.ts']), 'full');
    assert.equal(classify(['pa/scripts/test_stray.py']), 'full');
  });

  it('a voice-inbox src test is a gate root now (2026-11-26 re-anchor; pinned full when no vi-test phase ran it)', () => {
    assert.equal(classify(['projects/voice-inbox/src/tests/foo.test.ts']), 'tests');
    assert.equal(classify(['pa/tests/auth.test.ts', 'projects/voice-inbox/src/tests/foo.test.ts']), 'tests');
  });

  it('empty diff classifies full', () => {
    assert.equal(classify([]), 'full');
  });

  it('CAN-FAIL: a tests plan that ends with zero commands falls back to full', () => {
    const p = plan('tests', ['projects/reading-list-manager/tests/foo.test.ts']);
    assert.equal(p.lane, 'full');
    assert.ok(p.fallback);
  });
});

describe('F3 journal reuse is bound to the command that ran', () => {
  const phase = { name: 'pa-test', command: 'npm test' };
  it('CAN-FAIL: a scoped-green entry does not satisfy the full command', () => {
    const scoped = { name: 'pa-test', status: 'green', command: 'npm test -- a.test.ts' };
    assert.equal(honored(scoped, phase, 'npm test'), false);
    assert.equal(honored(scoped, phase, 'npm test -- a.test.ts'), true);
  });
  it('legacy entries without a command are honored only for the default command', () => {
    const legacy = { name: 'pa-test', status: 'green' };
    assert.equal(honored(legacy, phase, 'npm test'), true);
    assert.equal(honored(legacy, phase, 'npm test -- a.test.ts'), false);
    assert.equal(honored(legacy, phase, 'python -c "pass"'), false);
  });
  it('non-green entries are never honored', () => {
    assert.equal(honored({ name: 'pa-test', status: 'failed', command: 'npm test' }, phase, 'npm test'), false);
    assert.equal(honored({ name: 'pa-test', status: 'skipped', command: 'skipped:x' }, phase, 'npm test'), false);
  });
});
