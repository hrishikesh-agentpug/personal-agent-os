// Profiles wave Phase 2, WP-04 — lib/shared-allowlist.ts (the ONE-WAY bridge,
// plan contract 7). All temp-home. Cases mirror the WP-04 brief: source
// strictness, sync round-trip, fromFile verbatim, self-sync refusal, the
// one-way wall probe, render attribution, fail-open, caps, and the
// standingRulesSectionFor composition.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore — red-first accommodation (WP-04 G1): the module does not exist
// until this WP implements it; TS2307 suppressed so the red run fails at
// runtime (MODULE_NOT_FOUND), not at compile time. Single-line import — the
// directive only covers the line right after it.
import { readSharedAllowlistSource, buildAllowlistSnapshot, readSyncedAllowlist, syncedAllowlistPath, syncSharedAllowlist, exportSharedAllowlist, renderSharedAllowlistSection } from '../src/lib/shared-allowlist.js';
// @ts-ignore — red-first accommodation: standingRulesSectionFor does not exist
// on feedback-rules until this WP adds it (TS2305 suppressed for the red run).
import { standingRulesSectionFor } from '../src/lib/feedback-rules.js';

let dir = '';
let src = '';
let dst = '';
const prevPaHome = process.env.PA_HOME;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pa-shared-allowlist-'));
  src = join(dir, 'src-home');
  dst = join(dir, 'dst-home');
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  process.env.PA_HOME = src;
});

afterEach(() => {
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  rmSync(dir, { recursive: true, force: true });
});

function writeSourceYaml(home: string, text: string): string {
  const p = join(home, 'shared-allowlist.yaml');
  writeFileSync(p, text, 'utf8');
  return p;
}

const VALID_YAML = `version: 1
identity:
  operator:
    - "prefers concise answers"
    - "reads on a phone"
rules:
  - "WhatsApp drafts are formatted for reading"
  - "never invent data"
`;

describe('readSharedAllowlistSource — strict-read, fail-loud', () => {
  it('valid yaml round-trips identity + rules', () => {
    const p = writeSourceYaml(src, VALID_YAML);
    const parsed = readSharedAllowlistSource(p);
    assert.deepStrictEqual(parsed.identity, { operator: ['prefers concise answers', 'reads on a phone'] });
    assert.deepStrictEqual(parsed.rules, ['WhatsApp drafts are formatted for reading', 'never invent data']);
  });

  it('absent file → throws "no shared-allowlist.yaml at <path>"', () => {
    const p = join(src, 'shared-allowlist.yaml');
    assert.throws(() => readSharedAllowlistSource(p), /no shared-allowlist\.yaml at /);
  });

  it('version !== 1 → throws (can-fail: version guard)', () => {
    const p = writeSourceYaml(src, 'version: 2\nrules:\n  - "x"\n');
    assert.throws(() => readSharedAllowlistSource(p), /version/);
  });

  it('malformed yaml → throws', () => {
    const p = writeSourceYaml(src, 'version: 1\nrules: [unclosed\n  - x\n');
    assert.throws(() => readSharedAllowlistSource(p));
  });

  it('rules with a non-string member → throws naming rules (can-fail)', () => {
    const p = writeSourceYaml(src, 'version: 1\nrules:\n  - 42\n');
    assert.throws(() => readSharedAllowlistSource(p), /rules/);
  });

  it('identity with a non-string[] member → throws naming identity', () => {
    const p = writeSourceYaml(src, 'version: 1\nidentity:\n  operator: "just a string"\n');
    assert.throws(() => readSharedAllowlistSource(p), /identity/);
  });

  it('identity as a non-map → throws naming identity', () => {
    const p = writeSourceYaml(src, 'version: 1\nidentity:\n  - "a list"\n');
    assert.throws(() => readSharedAllowlistSource(p), /identity/);
  });

  it('unknown top-level keys are ignored; absent identity/rules → empties', () => {
    const p = writeSourceYaml(src, 'version: 1\nextra: whatever\nother: 5\n');
    const parsed = readSharedAllowlistSource(p);
    assert.deepStrictEqual(parsed.identity, {});
    assert.deepStrictEqual(parsed.rules, []);
  });
});

describe('buildAllowlistSnapshot', () => {
  it('carries version/synced_at/source verbatim from opts', () => {
    const snap = buildAllowlistSnapshot(
      { identity: { a: ['x'] }, rules: ['r1'] },
      { sourceLabel: 'personal', now: () => 1700000000000 },
    );
    assert.equal(snap.version, 1);
    assert.equal(snap.source, 'personal');
    assert.equal(snap.synced_at, new Date(1700000000000).toISOString());
    assert.deepStrictEqual(snap.rules, ['r1']);
    assert.deepStrictEqual(snap.identity, { a: ['x'] });
  });
});

describe('syncSharedAllowlist', () => {
  it('round-trip: writes <to>/shared-allowlist.json with every rule/fact + provenance (can-fail: artifact absent pre-sync)', async () => {
    writeSourceYaml(src, VALID_YAML);
    writeFileSync(join(src, 'config.yaml'), 'profile:\n  name: "personal"\n', 'utf8');
    assert.equal(existsSync(syncedAllowlistPath(dst)), false, 'pre-sync artifact absent');
    const res = await syncSharedAllowlist({ toHome: dst, fromHome: src });
    assert.equal(res.written, syncedAllowlistPath(dst));
    assert.equal(res.rules, 2);
    const artifact = JSON.parse(readFileSync(res.written, 'utf8'));
    assert.equal(artifact.version, 1);
    assert.equal(artifact.source, 'personal', 'source = the profile: name from the source home config');
    assert.ok(typeof artifact.synced_at === 'string' && artifact.synced_at.includes('T'));
    assert.deepStrictEqual(artifact.rules, ['WhatsApp drafts are formatted for reading', 'never invent data']);
    assert.deepStrictEqual(artifact.identity, { operator: ['prefers concise answers', 'reads on a phone'] });
  });

  it('source label falls back to the home basename when no profile: block', async () => {
    writeSourceYaml(src, VALID_YAML);
    const res = await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const artifact = JSON.parse(readFileSync(res.written, 'utf8'));
    assert.equal(artifact.source, 'src-home');
  });

  it('export → fromFile sync copies the snapshot VERBATIM (provenance preserved)', async () => {
    writeSourceYaml(src, VALID_YAML);
    const outFile = join(dir, 'exported.json');
    await exportSharedAllowlist({ out: outFile, fromHome: src });
    const exportBytes = readFileSync(outFile, 'utf8');
    const res = await syncSharedAllowlist({ toHome: dst, fromFile: outFile });
    const syncedBytes = readFileSync(res.written, 'utf8');
    assert.equal(syncedBytes, exportBytes, 'fromFile arm must copy the snapshot byte-for-byte');
    const artifact = JSON.parse(syncedBytes);
    assert.equal(artifact.source, JSON.parse(exportBytes).source, 'original provenance kept');
  });

  it('fromFile arm syncs into toHome === paHome() — the M10 runbook shape (no home participates)', async () => {
    // Live-E2E defect: --to <work home> --from-file <snapshot> with PA_HOME =
    // the work home was refused by the yaml-arm containment check even though
    // fromFile makes fromHome irrelevant. src is PA_HOME (set in beforeEach).
    writeSourceYaml(src, VALID_YAML);
    writeFileSync(join(src, 'config.yaml'), 'profile:\n  name: "personal"\n', 'utf8');
    const outFile = join(dir, 'm10-export.json');
    await exportSharedAllowlist({ out: outFile, fromHome: src });
    const exportBytes = readFileSync(outFile, 'utf8');
    const res = await syncSharedAllowlist({ toHome: src, fromFile: outFile });
    assert.equal(res.written, syncedAllowlistPath(src));
    const syncedBytes = readFileSync(res.written, 'utf8');
    assert.equal(syncedBytes, exportBytes, 'fromFile arm must copy the snapshot byte-for-byte');
    const artifact = JSON.parse(syncedBytes);
    assert.equal(artifact.source, 'personal', 'original provenance kept');
    assert.ok(typeof artifact.synced_at === 'string' && artifact.synced_at.includes('T'));
  });

  it('fromFile arm ignores an irrelevant fromHome — toHome inside fromHome still syncs', async () => {
    // fromHome never participates on the fromFile arm, so containment must
    // not refuse. Explicit fromHome pin mirrors the defect shape.
    writeSourceYaml(src, VALID_YAML);
    const outFile = join(dir, 'exported2.json');
    await exportSharedAllowlist({ out: outFile, fromHome: src });
    const exportBytes = readFileSync(outFile, 'utf8');
    const nested = join(src, 'consumer-inside-source');
    const res = await syncSharedAllowlist({ toHome: nested, fromHome: src, fromFile: outFile });
    assert.equal(res.written, syncedAllowlistPath(nested));
    assert.equal(readFileSync(res.written, 'utf8'), exportBytes, 'verbatim copy inside the irrelevant fromHome');
  });

  it('self-sync refusal: toHome === fromHome throws (can-fail: the wall)', async () => {
    writeSourceYaml(src, VALID_YAML);
    await assert.rejects(() => syncSharedAllowlist({ toHome: src, fromHome: src }), /itself/);
  });

  it('ONE-WAY: the source home gains nothing and its yaml is byte-untouched', async () => {
    const yamlPath = writeSourceYaml(src, VALID_YAML);
    const before = readdirSync(src).sort();
    const beforeContent = readFileSync(yamlPath, 'utf8');
    const beforeMtime = statSync(yamlPath).mtimeMs;
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    assert.deepStrictEqual(readdirSync(src).sort(), before, 'sync wrote into the SOURCE home — the wall is breached');
    assert.equal(readFileSync(yamlPath, 'utf8'), beforeContent, 'source yaml content changed');
    assert.equal(statSync(yamlPath).mtimeMs, beforeMtime, 'source yaml mtime changed');
  });

  it('exportOut writes the snapshot to the export path instead of toHome', async () => {
    writeSourceYaml(src, VALID_YAML);
    const outFile = join(dir, 'via-sync-out.json');
    const res = await syncSharedAllowlist({ toHome: dst, fromHome: src, exportOut: outFile });
    assert.equal(res.written, outFile);
    assert.equal(existsSync(syncedAllowlistPath(dst)), false, 'exportOut diverts the write from toHome');
    assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).version, 1);
  });
});

describe('readSyncedAllowlist + syncedAllowlistPath', () => {
  it('absent → null; corrupt → null (tolerant)', () => {
    assert.equal(readSyncedAllowlist(dst), null);
    writeFileSync(syncedAllowlistPath(dst), '{nope', 'utf8');
    assert.equal(readSyncedAllowlist(dst), null);
    writeFileSync(syncedAllowlistPath(dst), JSON.stringify({ version: 2, rules: [] }), 'utf8');
    assert.equal(readSyncedAllowlist(dst), null, 'version !== 1 artifact → null');
  });

  it('valid artifact round-trips; absent identity/rules → empties', async () => {
    writeSourceYaml(src, VALID_YAML);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const snap = readSyncedAllowlist(dst);
    assert.ok(snap !== null);
    assert.deepStrictEqual(snap.rules, ['WhatsApp drafts are formatted for reading', 'never invent data']);
    writeFileSync(syncedAllowlistPath(dst), JSON.stringify({ version: 1, synced_at: 'x', source: 's' }), 'utf8');
    const sparse = readSyncedAllowlist(dst);
    assert.deepStrictEqual(sparse?.rules, []);
    assert.deepStrictEqual(sparse?.identity, {});
  });
});

describe('renderSharedAllowlistSection', () => {
  it('attribution: names the source + synced_at, carries each rule/fact', async () => {
    writeSourceYaml(src, VALID_YAML);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const section = renderSharedAllowlistSection(dst);
    assert.ok(section.includes('## Shared context (from '), `missing attribution header: ${JSON.stringify(section)}`);
    assert.ok(section.includes('src-home'), 'source label rides the header');
    assert.ok(section.includes('- WhatsApp drafts are formatted for reading'));
    assert.ok(section.includes('- never invent data'));
    assert.ok(section.includes('### Identity'));
    assert.ok(section.includes('- prefers concise answers'));
    assert.ok(section.includes('- reads on a phone'), 'single-person identity facts render WITHOUT [person] prefix');
  });

  it('multi-person identity renders [person] prefixes', async () => {
    writeSourceYaml(src, `version: 1
identity:
  operator:
    - "likes terseness"
  spouse:
    - "allergic to peanuts"
rules:
  - "r1"
`);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const section = renderSharedAllowlistSection(dst);
    assert.ok(section.includes('- [operator] likes terseness'), `expected [operator] prefix: ${JSON.stringify(section)}`);
    assert.ok(section.includes('- [spouse] allergic to peanuts'), `expected [spouse] prefix: ${JSON.stringify(section)}`);
  });

  it('fail-open: no artifact → \'\'; corrupt artifact → \'\'', () => {
    assert.equal(renderSharedAllowlistSection(dst), '');
    writeFileSync(syncedAllowlistPath(dst), '{corrupt', 'utf8');
    assert.equal(renderSharedAllowlistSection(dst), '');
  });

  it('the SOURCE home itself renders \'\' — the artifact lives only downstream', async () => {
    writeSourceYaml(src, VALID_YAML);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    assert.equal(renderSharedAllowlistSection(src), '', 'source never self-consumes');
    assert.ok(renderSharedAllowlistSection(dst) !== '');
  });

  it('line cap: 30 rules → 20 rendered + the refresh overflow line', async () => {
    const rules = Array.from({ length: 30 }, (_, i) => `rule ${String(i).padStart(2, '0')}`);
    writeSourceYaml(src, `version: 1\nrules:\n${rules.map((r) => `  - "${r}"`).join('\n')}\n`);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const section = renderSharedAllowlistSection(dst);
    assert.ok(section.includes('- rule 19'), 'the 20th candidate renders');
    assert.ok(!section.includes('- rule 20'), 'the 21st candidate does not');
    assert.ok(section.includes('(+10 more — pa profile sync-allowlist refreshes)'), `missing overflow line: ${JSON.stringify(section.slice(-160))}`);
  });

  it('char cap trips BEFORE the line cap on fat rules', async () => {
    // 25 rules × 202 rendered chars ('- ' + 200) — 12 fit under 2500
    // (12×203 = 2436), the 13th breaches (2639 > 2500) while still under the
    // 20-line cap: proves the char cap binds first.
    const fat = 'x'.repeat(200);
    const rules = Array.from({ length: 25 }, (_, i) => `${i}:${fat}`);
    writeSourceYaml(src, `version: 1\nrules:\n${rules.map((r) => `  - "${r}"`).join('\n')}\n`);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    const section = renderSharedAllowlistSection(dst);
    const bulletCount = section.split(`- `).length - 1;
    assert.ok(bulletCount < 20, `char cap must bind before the line cap — got ${bulletCount} bullets`);
    assert.ok(section.includes('(+13 more — pa profile sync-allowlist refreshes)'), `wrong overflow count: ${JSON.stringify(section.slice(-160))}`);
  });
});

describe('standingRulesSectionFor — the composed section (WP-04 ONE seam)', () => {
  it('rules + artifact → both sections, shared AFTER standing rules', async () => {
    writeSourceYaml(src, VALID_YAML);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    process.env.PA_HOME = dst;
    writeFileSync(join(dst, 'feedback-rules.yaml'), `version: 1
rules:
  - id: r-a1b2c3d4e5f6
    key: a-rule
    text: "standing rule text"
    scope: global
    status: active
    check: null
    origin: { thread_id: null, message_id: null, refId: null, ts: "2026-11-13T00:00:00.000Z", decision_ids: [] }
    created_at: "2026-11-13T00:00:00.000Z"
    superseded_by: null
`, 'utf8');
    const composed = standingRulesSectionFor({});
    const standingIdx = composed.indexOf('## Standing rules');
    const sharedIdx = composed.indexOf('## Shared context');
    assert.ok(standingIdx !== -1, 'standing rules half missing');
    assert.ok(sharedIdx !== -1, 'shared half missing');
    assert.ok(standingIdx < sharedIdx, 'shared section must render AFTER the standing rules');
  });

  it('either half absent → the other still renders (fail-open per half)', async () => {
    writeSourceYaml(src, VALID_YAML);
    await syncSharedAllowlist({ toHome: dst, fromHome: src });
    process.env.PA_HOME = dst;   // artifact present, no feedback-rules.yaml
    const sharedOnly = standingRulesSectionFor({});
    assert.ok(sharedOnly.includes('## Shared context'), 'artifact present ⇒ shared section renders');
    assert.ok(!sharedOnly.includes('## Standing rules'), 'no rules file ⇒ no standing section');
    const clean = join(dir, 'clean-home');
    mkdirSync(clean, { recursive: true });
    process.env.PA_HOME = clean;  // neither half present
    assert.equal(standingRulesSectionFor({}), '');
  });
});

describe('deep-recheck F-A2: self-sync refusal is alias-aware', () => {
  it('case-variant toHome spelling still throws and writes nothing into the source', { skip: process.platform !== 'win32' && process.platform !== 'darwin' }, async () => {
    writeSourceYaml(src, VALID_YAML);
    const variant = join(dir, 'SRC-HOME');
    const before = new Set(readdirSync(src));
    await assert.rejects(
      () => syncSharedAllowlist({ toHome: variant, fromHome: src }),
      /cannot sync a home onto itself/,
    );
    assert.deepStrictEqual(
      readdirSync(src).filter((f) => !before.has(f)),
      [],
      'a file landed in the SOURCE home — one-way wall breach',
    );
  });
});

describe('deep-recheck F-G: sync never lands the artifact inside the source tree', () => {
  it('toHome nested inside fromHome → throws, nothing written', async () => {
    writeSourceYaml(src, VALID_YAML);
    const nested = join(src, 'consumer-inside-source');
    const before = new Set(readdirSync(src));
    await assert.rejects(
      () => syncSharedAllowlist({ toHome: nested, fromHome: src }),
      /cannot sync a home onto itself/,
    );
    assert.deepStrictEqual(readdirSync(src).filter((f) => !before.has(f)), [],
      'a file landed inside the SOURCE tree — one-way wall breach');
    assert.equal(existsSync(nested), false, 'nested consumer dir created anyway');
  });
});
