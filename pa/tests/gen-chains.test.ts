// gen-chains unit + subprocess tests (SPEC 2026-10-29 WP3).
// The generator is zero-dep ESM (pa/scripts/free-stack/gen-chains.mjs); these
// tests drive the exported pure function with fixture stores AND the real CLI
// entry as a subprocess against a temp PA_HOME (the lane's actual consumption
// path). No real CLI spawns. Node >= 22.12 loads ESM via require(esm), so the
// CJS-compiled test reaches the .mjs exports through createRequire.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

// dist/tests -> pa/scripts (tests run against dist; __dirname is dist/tests).
const GENERATOR = join(__dirname, '..', '..', 'scripts', 'free-stack', 'gen-chains.mjs');
const CHAINS_SH = join(__dirname, '..', '..', 'scripts', 'free-stack', 'chains.sh');
// require(esm): loads the zero-dep ESM generator from the CJS-compiled test.
const genMod = createRequire(__filename)(GENERATOR) as {
  generateChains: (args: Record<string, unknown>) => {
    verifiers: string;
    builders: string;
    header: string;
    manualOnly: string;
  };
  parseManualOnly: (source: string) => string;
  loadSeedModels: () => Record<string, unknown> | null;
  roleFloorEligible: (strengths: Record<string, number> | undefined, role: string) => boolean;
  measuredFor: (
    measured: Record<string, unknown> | null | undefined,
    cli: string,
    id: string,
  ) => { n: number; successRate: number } | null;
  MEASURED_MIN_N: number;
  MEASURED_DEMOTE_OK: number;
  MEASURED_PROMOTE_OK: number;
  ROLE_CLIS: string[];
};

const TOKENS_RE = /^[A-Za-z0-9._/:-]+$/;

function catFixture(workers: Record<string, unknown>) {
  return { version: 1, generatedAt: '2026-10-29T00:00:00Z', workers, deprecated: {} };
}

const SEED = {
  'opencode/opencode/m0-free': { ranking: { source: 'fixture', position: 1 } },
  'opencode/opencode/m1-free': { ranking: { source: 'fixture', position: 2 } },
  'kilo/kilo/k1-free': { ranking: { source: 'fixture', position: 3 } },
};

const CATALOG = catFixture({
  opencode: { live: ['opencode/extra-free', 'opencode/m1-free', 'opencode/m0-free'], source: 'fixture', probed: true },
  kilo: { live: ['kilo/k1-free', 'kilo/kilo-extra:free'], source: 'fixture', probed: true },
  kgzclaude: { live: ['glm-5.3-flash'], source: 'fixture', probed: true },
  kgqclaude: { live: ['qwen3.8-27b'], source: 'fixture', probed: true },
});

function writeHome(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'gen-chains-test-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(home, name), content);
  }
  return home;
}

function runSubprocess(home: string): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [GENERATOR], {
      env: { ...process.env, PA_HOME: home },
      encoding: 'utf8',
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; status?: number };
    return { stdout: e.stdout ?? '', status: e.status ?? 1 };
  }
}

describe('gen-chains', () => {
  it('ranks per seed ranking, unranked tail in catalog order, kg tokens last', () => {
    const out = genMod.generateChains({ catalog: CATALOG, prefs: {}, capabilities: null, seed: SEED });
    const expected =
      'opencode:opencode/m0-free opencode:opencode/m1-free kilo:kilo/k1-free ' +
      'opencode:opencode/extra-free kilo:kilo/kilo-extra:free ' +
      'kgzclaude:glm-5.3-flash kgqclaude:qwen3.8-27b';
    assert.equal(out.verifiers, `VERIFIERS="${expected}"`);
    assert.equal(out.builders, `BUILDERS="${expected}"`);
  });

  // Operator directive 2026-11-25 ("...support hand-run model picks that stay
  // out of automatic selection, and treat zclaude that way" — supersedes the
  // same-day earlier "zclaude first" directive): zclaude is MANUAL-ONLY.
  // It never appears in either derived chain
  // (kgzclaude stays — token equality, not substring), and the generator emits
  // the MANUAL_ONLY set it parses from chains.sh so the floor stays the ONE
  // source; the lane filters the set out of automatic chains and lets a brief
  // `Runner:` line / LANE_PICK pick from it.
  it('zclaude is absent from BOTH chains (kgzclaude stays) and MANUAL_ONLY is emitted from chains.sh', () => {
    const out = genMod.generateChains({
      catalog: CATALOG,
      prefs: {},
      capabilities: null,
      seed: SEED,
      manualOnly: 'zclaude:glm-5.3-flash',
    });
    for (const line of [out.verifiers, out.builders]) {
      const tokens = line.split('"')[1].split(' ');
      assert.ok(!tokens.includes('zclaude:glm-5.3-flash'), `manual-only token absent: ${line}`);
      assert.ok(!tokens.some((t) => t === 'zclaude' || t.startsWith('zclaude:')), `no zclaude token at all: ${line}`);
      assert.ok(tokens.includes('kgzclaude:glm-5.3-flash'), `kgzclaude stays: ${line}`);
    }
    assert.equal(out.manualOnly, 'zclaude:glm-5.3-flash', 'the passed-through manual-only set is emitted verbatim');
    // parseManualOnly: the line, verbatim, from the floor's own text
    assert.equal(genMod.parseManualOnly('MANUAL_ONLY="zclaude:glm-5.3-flash"\n'), 'zclaude:glm-5.3-flash');
    assert.equal(genMod.parseManualOnly('VERIFIERS="a"\nBUILDERS="b"\n'), '', 'no line -> empty set (fail-open)');
    assert.equal(genMod.parseManualOnly('# MANUAL_ONLY="kept-out"\nMANUAL_ONLY="a:b c"\n'), 'a:b c');
    // a hostile MANUAL_ONLY value refuses the whole run (the output is bash-eval'd)
    assert.throws(() =>
      genMod.generateChains({ catalog: CATALOG, prefs: {}, capabilities: null, seed: SEED, manualOnly: 'a:$(evil)' }),
    );
    // independent of the measured reordering (that pass rebuilds the token list)
    const moved = genMod.generateChains({
      catalog: CATALOG,
      prefs: {},
      capabilities: null,
      seed: SEED,
      manualOnly: 'zclaude:glm-5.3-flash',
      measured: { 'opencode|opencode/extra-free': { n: 50, successRate: 0.2 } },
    });
    assert.equal(moved.manualOnly, 'zclaude:glm-5.3-flash', 'manual-only set survives measured reordering');
    assert.ok(
      !moved.verifiers.split('"')[1].split(' ').some((t) => t === 'zclaude' || t.startsWith('zclaude:')),
      'chains stay free of the manual-only token after reordering',
    );
    // subprocess: the real CLI entry parses the REAL chains.sh and emits the same set
    const home = writeHome({ 'model-catalog.json': JSON.stringify(CATALOG) });
    try {
      const r = runSubprocess(home);
      assert.equal(r.status, 0);
      const mline = r.stdout.split('\n').find((l) => l.startsWith('MANUAL_ONLY='));
      assert.ok(mline, 'subprocess stdout must carry a MANUAL_ONLY line');
      assert.equal(
        mline,
        `MANUAL_ONLY="${genMod.parseManualOnly(readFileSync(CHAINS_SH, 'utf8'))}"`,
        'generator emits the SAME set chains.sh defines (ONE source)',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('drops a prefs-disabled model token and every token of a whole disabled CLI', () => {
    const prefs = { cli: { kilo: false }, model: { 'opencode/opencode/m0-free': false } };
    const out = genMod.generateChains({ catalog: CATALOG, prefs, capabilities: null, seed: SEED });
    const body = out.verifiers.slice('VERIFIERS="'.length, -1);
    assert.ok(!body.includes('opencode:opencode/m0-free '), 'disabled model token must be absent');
    assert.ok(!body.includes('kilo:'), 'whole-CLI disable must remove all kilo tokens');
    assert.ok(body.includes('opencode:opencode/m1-free'), 'enabled ranked model survives');
  });

  it('pool scope (decision B, 2026-10-29): a paid live id NEVER enters the chain', () => {
    const mixed = catFixture({
      opencode: {
        live: [
          'opencode/deepseek-v4.1-flash-free',
          'google-vertex/claude-fable-5-1@default', // paid + charset-hostile
          'kilo/xiaomi/mimo-v2.6-pro', // paid, no free suffix
        ],
        source: 'fixture',
        probed: true,
      },
    });
    const out = genMod.generateChains({ catalog: mixed, prefs: {}, capabilities: null, seed: null });
    const body = out.verifiers.slice('VERIFIERS="'.length, -1);
    assert.equal(body, 'opencode:opencode/deepseek-v4.1-flash-free');
  });

  it('the /free arm covers kilo pooled-discover listings (kilo-auto/free)', () => {
    const out = genMod.generateChains({
      catalog: catFixture({ kilo: { live: ['kilo/kilo-auto/free', 'kilo/openrouter/free'], source: 'fixture', probed: true } }),
      prefs: {},
      capabilities: null,
      seed: null,
    });
    assert.equal(
      out.verifiers,
      'VERIFIERS="kilo:kilo/kilo-auto/free kilo:kilo/openrouter/free"',
    );
  });

  it('a ranked id absent from catalog live never appears (retired ids are inert)', () => {
    const seedWithRetired = {
      ...SEED,
      'opencode/opencode/space-bunny-free': { ranking: { source: 'fixture', position: 0 } },
    };
    const out = genMod.generateChains({
      catalog: CATALOG,
      prefs: {},
      capabilities: null,
      seed: seedWithRetired,
    });
    assert.ok(!out.verifiers.includes('space-bunny'));
  });

  it('a corrupt catalog file refuses the run: non-zero exit, EMPTY stdout (subprocess)', () => {
    const home = writeHome({ 'model-catalog.json': '{ this is not json' });
    try {
      const r = runSubprocess(home);
      assert.notEqual(r.status, 0, 'corrupt catalog must exit non-zero');
      assert.equal(r.stdout, '', 'refusal must print nothing (the lane falls back)');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('missing catalog file refuses the run: non-zero exit, EMPTY stdout (subprocess)', () => {
    const home = mkdtempSync(join(tmpdir(), 'gen-chains-test-'));
    try {
      const r = runSubprocess(home);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('charset guard: a catalog id containing $( refuses the whole run', () => {
    const evil = catFixture({
      kilo: { live: ['kilo/x$(evil)'], source: 'fixture', probed: true },
    });
    assert.throws(() => genMod.generateChains({ catalog: evil, prefs: {}, capabilities: null, seed: null }));
    // and through the real CLI path: non-zero exit, no stdout.
    const home = writeHome({ 'model-catalog.json': JSON.stringify(evil) });
    try {
      const r = runSubprocess(home);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('subprocess stdout parses with bash eval semantics (real CLI entry over a temp PA_HOME)', () => {
    const home = writeHome({ 'model-catalog.json': JSON.stringify(CATALOG) });
    try {
      const r = runSubprocess(home);
      assert.equal(r.status, 0);
      // Role-floor exclusion comments (RC4) are inert under bash eval; strip
      // them so the assignment-shape assertions below stay exact.
      const lines = r.stdout.split('\n').filter((l) => l.length > 0 && !l.startsWith('#'));
      assert.deepEqual(
        lines.map((l) => l.slice(0, l.indexOf('='))),
        ['VERIFIERS', 'BUILDERS', 'MANUAL_ONLY'],
        'exactly three single-line assignments (chains + manual-only set)',
      );
      for (const line of lines) {
        assert.match(line, /^(VERIFIERS|BUILDERS|MANUAL_ONLY)="[A-Za-z0-9._/: -]*"/, 'eval-safe byte shape');
      }
      // Real bash: eval the output, read the variable back, compare byte-for-byte.
      const verifiersLine = lines[0];
      const inner = verifiersLine.slice('VERIFIERS="'.length, -1);
      assert.ok(TOKENS_RE.test(inner.replace(/ /g, '')), 'tokens are charset-guarded');
      const back = execFileSync('bash', ['-c', 'eval "$1"; printf "%s" "$VERIFIERS"', 'gen-chains-eval', verifiersLine], {
        encoding: 'utf8',
      });
      assert.equal(back, inner);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the shipped seed ranking is reachable from the generator (day-one ranked head)', () => {
    const seed = genMod.loadSeedModels();
    assert.ok(seed, 'missing dist seed would degrade day-one order to catalog order');
    assert.ok(
      seed['opencode/opencode/deepseek-v4.1-flash-free'] &&
        (seed['opencode/opencode/deepseek-v4.1-flash-free'] as { ranking?: { position: number } }).ranking?.position === 1,
      'the 2026-10-29 head position 1 must be present in the compiled seed',
    );
  });

  it('ROLE_CLIS is the free-stack CLI set, kg last', () => {
    assert.deepEqual(genMod.ROLE_CLIS, ['opencode', 'kilo', 'kgzclaude', 'kgqclaude']);
  });
});

// Role capability floor (RC4, operator decision 2026-11-11): a model whose
// SHIPPED profile scores below the floor for the role is excluded from that
// role's chain; absent/empty strengths = unscored = never excluded.
describe('gen-chains role capability floor (RC4)', () => {
  it('T1: a builder scored low on coding (dots-3-like card) is below the floor', () => {
    assert.equal(genMod.roleFloorEligible({ coding: 0.1, writing: 0.6 }, 'builder'), false);
  });

  it('T2: a nemotron-ultra-like card (coding 0.7, agentic 0.8, tool_use 0.7) clears the floor', () => {
    assert.equal(genMod.roleFloorEligible({ coding: 0.7, agentic: 0.8, tool_use: 0.7 }, 'builder'), true);
  });

  it('T3: unscored is never excluded (undefined and empty strengths are eligible)', () => {
    assert.equal(genMod.roleFloorEligible(undefined, 'builder'), true);
    assert.equal(genMod.roleFloorEligible({}, 'builder'), true);
  });

  it('T4: the verifier role uses the same fit arithmetic over present values', () => {
    assert.equal(genMod.roleFloorEligible({ tool_use: 0.1 }, 'verifier'), false);
    assert.equal(genMod.roleFloorEligible({ agentic: 0.8, tool_use: 0.7 }, 'verifier'), true);
  });

  it('T5: generateChains drops the scored-low candidate, keeps the unscored one, and names the exclusion in the header comment', () => {
    const floorSeed = {
      'kilo/kilo/bad-free': {
        ranking: { source: 'fixture', position: 1 },
        strengths: { coding: 0.1, writing: 0.6 },
      },
      'kilo/kilo/unscored-free': { ranking: { source: 'fixture', position: 2 }, strengths: {} },
    };
    const floorCat = catFixture({
      kilo: { live: ['kilo/bad-free', 'kilo/unscored-free'], source: 'fixture', probed: true },
    });
    const out = genMod.generateChains({ catalog: floorCat, prefs: {}, capabilities: null, seed: floorSeed });
    const body = out.builders.slice('BUILDERS="'.length, -1);
    assert.ok(!body.includes('kilo:kilo/bad-free'), 'scored-low builder candidate must be excluded');
    assert.ok(body.includes('kilo:kilo/unscored-free'), 'unscored (strengths: {}) candidate passes through');
    assert.ok(out.header.includes('kilo:kilo/bad-free'), 'header comment must name the excluded id');
    assert.ok(out.header.includes('0.10'), 'header comment must state the excluded fit');
  });
});

// Measured-performance reordering (lane-learning wave, 2026-11-13): the chain
// consumes the profile store's measured layer (~/.pa/model-profiles.json,
// .measured.byWorkerModel, keys `${cli}|${id}` — successRate is a 0..1 FRACTION).
// Demote proven-bad to the non-kg tail, promote proven-good UNRANKED tokens to
// just after the ranked block, ranked never moves UP, kg stays last, and any
// absent/malformed measured data fails open to today's derivation.
type MeasuredCell = { n: number; successRate: number };
type MeasuredMap = Record<string, MeasuredCell>;

const BASE_OUT = genMod.generateChains({ catalog: CATALOG, prefs: {}, capabilities: null, seed: SEED });
const BASE_EXPECTED =
  'opencode:opencode/m0-free opencode:opencode/m1-free kilo:kilo/k1-free ' +
  'opencode:opencode/extra-free kilo:kilo/kilo-extra:free ' +
  'kgzclaude:glm-5.3-flash kgqclaude:qwen3.8-27b';

function withMeasured(measured: MeasuredMap | null) {
  return genMod.generateChains({ catalog: CATALOG, prefs: {}, capabilities: null, seed: SEED, measured });
}

describe('gen-chains measured layer (lane-learning wave, 2026-11-13)', () => {
  it('pins the demote/promote thresholds', () => {
    assert.equal(genMod.MEASURED_MIN_N, 15);
    assert.equal(genMod.MEASURED_DEMOTE_OK, 0.4);
    assert.equal(genMod.MEASURED_PROMOTE_OK, 0.9);
  });

  it('measuredFor returns the cell only for finite n and successRate', () => {
    assert.deepEqual(genMod.measuredFor({ 'opencode|opencode/extra-free': { n: 50, successRate: 0.2 } }, 'opencode', 'opencode/extra-free'), { n: 50, successRate: 0.2 });
    assert.equal(genMod.measuredFor({ 'opencode|opencode/extra-free': { n: 50, successRate: 'abc' } }, 'opencode', 'opencode/extra-free'), null);
    assert.equal(genMod.measuredFor({ 'opencode|opencode/extra-free': { n: null, successRate: 0.95 } }, 'opencode', 'opencode/extra-free'), null);
    assert.equal(genMod.measuredFor({ 'opencode|opencode/extra-free': { n: 50, successRate: NaN } }, 'opencode', 'opencode/extra-free'), null);
    assert.equal(genMod.measuredFor({}, 'opencode', 'opencode/extra-free'), null);
    assert.equal(genMod.measuredFor(null, 'opencode', 'opencode/extra-free'), null);
    assert.equal(genMod.measuredFor(undefined, 'opencode', 'opencode/extra-free'), null);
  });

  it('no measured param (and explicit null) is byte-identical to the pre-change output', () => {
    const noArg = genMod.generateChains({ catalog: CATALOG, prefs: {}, capabilities: null, seed: SEED });
    for (const out of [noArg, withMeasured(null)]) {
      assert.equal(out.verifiers, BASE_OUT.verifiers);
      assert.equal(out.builders, BASE_OUT.builders);
      assert.equal(out.header, BASE_OUT.header);
    }
    assert.equal(BASE_OUT.verifiers, `VERIFIERS="${BASE_EXPECTED}"`);
  });

  it('demote: n>=15 with successRate 0.2 moves the token to the non-kg tail and names the move in the header', () => {
    const out = withMeasured({ 'opencode|opencode/extra-free': { n: 50, successRate: 0.2 } });
    const expected =
      'opencode:opencode/m0-free opencode:opencode/m1-free kilo:kilo/k1-free ' +
      'kilo:kilo/kilo-extra:free opencode:opencode/extra-free ' +
      'kgzclaude:glm-5.3-flash kgqclaude:qwen3.8-27b';
    assert.equal(out.verifiers, `VERIFIERS="${expected}"`);
    assert.equal(out.builders, `BUILDERS="${expected}"`);
    assert.ok(
      out.header.includes('# measured demoted opencode:opencode/extra-free ok=0.20 n=50'),
      `header must name the demotion, got: ${out.header}`,
    );
  });

  it('promote: unranked n>=15 with successRate 0.95 jumps ahead of the remaining unranked block', () => {
    const out = withMeasured({ 'kilo|kilo/kilo-extra:free': { n: 50, successRate: 0.95 } });
    const expected =
      'opencode:opencode/m0-free opencode:opencode/m1-free kilo:kilo/k1-free ' +
      'kilo:kilo/kilo-extra:free opencode:opencode/extra-free ' +
      'kgzclaude:glm-5.3-flash kgqclaude:qwen3.8-27b';
    assert.equal(out.verifiers, `VERIFIERS="${expected}"`);
    assert.ok(
      out.header.includes('# measured promoted kilo:kilo/kilo-extra:free ok=0.95 n=50'),
      `header must name the promotion, got: ${out.header}`,
    );
    assert.ok(!out.header.includes('demoted'), 'a promotion must never emit a demoted line');
  });

  it('below min samples (n=5): no move and no header line, even at both threshold extremes', () => {
    const out = withMeasured({
      'opencode|opencode/extra-free': { n: 5, successRate: 0.05 },
      'kilo|kilo/kilo-extra:free': { n: 5, successRate: 0.99 },
    });
    assert.equal(out.verifiers, BASE_OUT.verifiers);
    assert.equal(out.header, '');
  });

  it('ranked token with bad stats still demotes; ranked token with great stats stays put', () => {
    const out = withMeasured({
      'opencode|opencode/m0-free': { n: 50, successRate: 0.2 }, // ranked pos 1, measured bad
      'kilo|kilo/k1-free': { n: 50, successRate: 0.98 }, // ranked pos 3, measured great
    });
    const expected =
      'opencode:opencode/m1-free kilo:kilo/k1-free opencode:opencode/extra-free ' +
      'kilo:kilo/kilo-extra:free opencode:opencode/m0-free ' +
      'kgzclaude:glm-5.3-flash kgqclaude:qwen3.8-27b';
    assert.equal(out.verifiers, `VERIFIERS="${expected}"`);
    assert.ok(out.header.includes('# measured demoted opencode:opencode/m0-free ok=0.20 n=50'));
    assert.ok(!out.header.includes('promoted'), 'a ranked token never moves up: no promoted line');
  });

  it('kg tokens stay last regardless of measured values (bad or great)', () => {
    const out = withMeasured({
      'kgzclaude|glm-5.3-flash': { n: 100, successRate: 0.05 },
      'kgqclaude|qwen3.8-27b': { n: 100, successRate: 0.99 },
    });
    assert.equal(out.verifiers, BASE_OUT.verifiers);
    assert.equal(out.header, '');
  });

  it('malformed measured values (successRate "abc", n null) are treated as no data', () => {
    const out = withMeasured({
      'opencode|opencode/extra-free': { n: 50, successRate: 'abc' as unknown as number },
      'kilo|kilo/kilo-extra:free': { n: null as unknown as number, successRate: 0.95 },
    });
    assert.equal(out.verifiers, BASE_OUT.verifiers);
    assert.equal(out.header, '');
  });

  it('subprocess fail-open: a corrupt model-profiles.json exits 0 with output identical to no profile file', () => {
    const corrupt = writeHome({
      'model-catalog.json': JSON.stringify(CATALOG),
      'model-profiles.json': '{ not json',
    });
    const absent = writeHome({ 'model-catalog.json': JSON.stringify(CATALOG) });
    try {
      const rc = runSubprocess(corrupt);
      assert.equal(rc.status, 0, 'corrupt profile store must fail open, never refuse');
      assert.ok(rc.stdout.includes('VERIFIERS="'), 'corrupt store still derives the chain');
      const ra = runSubprocess(absent);
      assert.equal(ra.status, 0);
      assert.equal(rc.stdout, ra.stdout, 'absent and corrupt stores must be byte-identical');
      assert.ok(!rc.stdout.includes('measured demoted'), 'fail-open emits no measured lines');
    } finally {
      rmSync(corrupt, { recursive: true, force: true });
      rmSync(absent, { recursive: true, force: true });
    }
  });

  it('subprocess real entry: a valid profile store demotes through main() and emits the header line', () => {
    const store = {
      version: 1,
      measured: { byWorkerModel: { 'opencode|opencode/extra-free': { n: 50, successRate: 0.2 } } },
    };
    const home = writeHome({
      'model-catalog.json': JSON.stringify(CATALOG),
      'model-profiles.json': JSON.stringify(store),
    });
    try {
      const r = runSubprocess(home);
      assert.equal(r.status, 0);
      assert.ok(
        r.stdout.includes('# measured demoted opencode:opencode/extra-free ok=0.20 n=50'),
        `subprocess stdout must carry the demotion header, got: ${r.stdout}`,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
