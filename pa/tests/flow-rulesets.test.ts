// WP-13b (build-spec 2.13): `pa flow ruleset-check` compares the live rulesets and deploy keys (read through
// the configured gh) with expectedRulesets(refs). The expected JSON below is written out literally from 2.13.
import './test-env-guard.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as yamlStringify } from 'yaml';
import { expectedRulesets } from '../src/lib/flow/rulesets.js';
import { capMinutes, currentStepOf, resetCapsCache, runnerCaps } from '../src/lib/flow/detectors.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js'); // pa/dist/tests -> pa/dist/bin/pa.js, whatever the working folder is
const REFS = { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' };

type Json = Record<string, any>;
const LIVE = (): { rulesets: Json[]; keys: Json[] } => ({
  rulesets: [
    { id: 28804289, name: 'main: write path', target: 'branch', enforcement: 'active', updated_at: '2026-12-05T10:00:00Z',
      conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } }, rules: [{ type: 'update' }],
      bypass_actors: [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }] },
    { id: 28804291, name: 'merge: write path', target: 'branch', enforcement: 'active', updated_at: '2026-12-05T10:00:00Z',
      conditions: { ref_name: { include: ['refs/heads/merge'], exclude: [] } },
      rules: [
        { type: 'pull_request', parameters: { allowed_merge_methods: ['merge', 'squash'], dismiss_stale_reviews_on_push: true, require_code_owner_review: false,
          require_extra_approval_for_unattributed_changes: true, require_last_push_approval: true, required_approving_review_count: 1,
          required_review_thread_resolution: false, required_reviewers: [] } },
        { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false,
          required_status_checks: [
            { context: 'Secret + PII scan (contents and paths)', integration_id: 15368 }, { context: 'Detect affected paths', integration_id: 15368 },
            { context: 'Build + test (ubuntu-24.04)', integration_id: 15368 }, { context: 'Build + test (windows-latest)', integration_id: 15368 },
            { context: 'Build + test (macos-latest)', integration_id: 15368 }] } },
      ],
      bypass_actors: [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }] },
    { id: 30000001, name: 'integrity: main and merge', target: 'branch', enforcement: 'active', updated_at: '2026-12-05T10:00:00Z',
      conditions: { ref_name: { include: ['refs/heads/main', 'refs/heads/merge'], exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }], bypass_actors: [] },
    { id: 30000002, name: 'namespace: no other branches', target: 'branch', enforcement: 'active', updated_at: '2026-12-05T10:00:00Z',
      conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/heads/main', 'refs/heads/merge', 'refs/heads/dependabot/**'] } },
      rules: [{ type: 'creation' }], bypass_actors: [] },
  ],
  keys: [{ id: 1, title: 'pa-publisher-mac', read_only: false, key: 'ssh-ed25519 AAAA' }],
});

const FAKE_GH = (data: string, auth = 0): string => `#!${process.execPath}
const fs = require('fs');
const d = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));
const a = process.argv.slice(2);
if (a[0] === 'auth') process.exit(${auth});
if (a[0] === 'api') {
  const p = a[1];
  if (/\\/rulesets$/.test(p)) { console.log(JSON.stringify(d.rulesets.map((r) => ({ id: r.id, name: r.name, updated_at: r.updated_at })))); process.exit(0); }
  const m = /\\/rulesets\\/(\\d+)$/.exec(p);
  if (m) { const r = d.rulesets.find((x) => String(x.id) === m[1]); if (r) { console.log(JSON.stringify(r)); process.exit(0); } process.exit(1); }
  if (/\\/keys$/.test(p)) { console.log(JSON.stringify(d.keys)); process.exit(0); }
  console.log('[]'); process.exit(0);
}
process.stderr.write('fake gh: unsupported\\n'); process.exit(1);
`;

let root = '';
let home = '';
let dataFile = '';

function writeFakeGh(auth = 0): string {
  const program = FAKE_GH(dataFile, auth);
  if (process.platform === 'win32') {
    const jsPath = join(root, 'gh.js');
    writeFileSync(jsPath, program);
    const cmdPath = join(root, 'gh.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    return cmdPath;
  }
  const ghPath = join(root, 'gh');
  writeFileSync(ghPath, program);
  chmodSync(ghPath, 0o755);
  return ghPath;
}
function setLive(d: { rulesets: Json[]; keys: Json[] }): void { writeFileSync(dataFile, JSON.stringify(d)); }
function check(): { status: number; last: string; stdout: string } {
  const r = spawnSync(process.execPath, [PA_JS, 'flow', 'ruleset-check'], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: root, PA_HOME: home, PA_FRAMEWORK_ROOT: root, PA_NOTIFY_DISABLED: '1', PA_FLOW_NOTIFY_CMD: 'true' },
  });
  const lines = (r.stdout ?? '').split('\n').filter((l) => l.trim());
  return { status: r.status ?? -1, last: lines[lines.length - 1] ?? '', stdout: r.stdout ?? '' };
}

describe('ruleset-check (2.13)', () => {
  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flow-rulesets-')));
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    dataFile = join(root, 'gh-data.json');
    const gh = writeFakeGh();
    writeFileSync(join(home, 'config.yaml'), yamlStringify({
      workers: [{ name: 'stand-in', command: 'true', args: [], check: 'true' }],
      git_workflow: { refs: REFS, flow: { role: 'publisher', public_repo: 'example-owner/personal-agent-os', gh_bin: gh, machines: ['mac', 'windows'], publisher_machine: 'mac' } },
    }));
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  it('expectedRulesets builds exactly the four 2.13 objects', () => {
    const e = expectedRulesets(REFS);
    assert.deepEqual(e.map((x) => x.name), ['main: write path', 'merge: write path', 'integrity: main and merge', 'namespace: no other branches']);
    const live = LIVE().rulesets;
    for (const x of e) {
      const l = live.find((r) => r.name === x.name)!;
      assert.deepEqual({ name: x.name, target: x.target, enforcement: x.enforcement, conditions: x.conditions, rules: x.rules, bypass_actors: x.bypass_actors },
        { name: l.name, target: l.target, enforcement: l.enforcement, conditions: l.conditions, rules: l.rules, bypass_actors: l.bypass_actors });
    }
  });

  it('the 2.13 JSON is EQUAL, key order and array order ignored', () => {
    const d = LIVE();
    // reverse key order of one object and the order of the rulesets and of the status checks
    const m = d.rulesets[1];
    m.rules[1].parameters.required_status_checks.reverse();
    d.rulesets[1] = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(m).reverse())));
    d.rulesets.reverse();
    setLive(d);
    const r = check();
    assert.equal(r.last, 'FLOW RULESETS EQUAL', r.stdout);
    assert.equal(r.status, 0);
  });

  const MUTATIONS: Array<[string, string, (d: { rulesets: Json[]; keys: Json[] }) => void]> = [
    ['a bypass actor', 'merge.bypass_actors', (d) => { d.rulesets[1].bypass_actors.push({ actor_id: 5, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }); }],
    ['an include pattern', 'main.conditions', (d) => { d.rulesets[0].conditions.ref_name.include.push('refs/heads/extra'); }],
    ['a dropped rule', 'integrity.rules', (d) => { d.rulesets[2].rules.pop(); }],
    ['an extra deploy key', 'deploy_keys', (d) => { d.keys.push({ id: 2, title: 'other', read_only: false }); }],
  ];
  for (const [name, key, mutate] of MUTATIONS) {
    it(`${name} makes it DIFFER naming ${key}`, () => {
      const d = LIVE();
      mutate(d);
      setLive(d);
      const r = check();
      assert.match(r.last, /^FLOW RULESETS DIFFER /, r.stdout);
      assert.ok(r.last.slice('FLOW RULESETS DIFFER '.length).split(',').includes(key), r.last);
      assert.equal(r.status, 8);
      // only that key differs
      assert.equal(r.last, `FLOW RULESETS DIFFER ${key}`);
    });
  }

  it('a read-only deploy key and a missing ruleset DIFFER', () => {
    const d = LIVE();
    d.keys[0].read_only = true;
    d.rulesets.pop();
    setLive(d);
    const r = check();
    assert.equal(r.last, 'FLOW RULESETS DIFFER namespace.missing,deploy_keys', r.stdout);
  });

  it('an unreadable gh is cannot-check, never EQUAL', () => {
    setLive(LIVE());
    writeFakeGh(1);
    try {
      const r = check();
      assert.match(r.last, /^FLOW RULESETS CANNOT-CHECK/, r.stdout);
      assert.equal(r.status, 8);
    } finally { writeFakeGh(); }
  });
});

describe('probe write-path (2.5)', () => {
  let proot = '';
  let phome = '';
  const git = (cwd: string, args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: proot, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const probe = (extra: NodeJS.ProcessEnv = {}): { status: number; last: string; stdout: string } => {
    const r = spawnSync(process.execPath, [PA_JS, 'flow', 'probe', 'write-path'], {
      cwd: proot, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH ?? '', HOME: proot, PA_HOME: phome, PA_FRAMEWORK_ROOT: proot, PA_NOTIFY_DISABLED: '1', PA_FLOW_NOTIFY_CMD: 'true', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra },
    });
    const lines = (r.stdout ?? '').split('\n').filter((l) => l.trim());
    return { status: r.status ?? -1, last: lines[lines.length - 1] ?? '', stdout: r.stdout ?? '' };
  };
  const bare = (name: string, hook?: string): string => {
    const dir = join(proot, name);
    git(proot, ['init', '-q', '--bare', '-b', 'main', dir]);
    const seed = join(proot, `${name}-seed`);
    mkdirSync(seed);
    git(seed, ['init', '-q', '-b', 'main']);
    writeFileSync(join(seed, 'a.txt'), 'a\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'seed']);
    git(seed, ['push', '-q', dir, 'main:refs/heads/main', 'main:refs/heads/merge']);
    if (hook !== undefined) { mkdirSync(join(dir, 'hooks'), { recursive: true }); writeFileSync(join(dir, 'hooks', 'pre-receive'), hook); chmodSync(join(dir, 'hooks', 'pre-receive'), 0o755); }
    return dir;
  };
  const setPublic = (url: string): void => {
    spawnSync('git', ['remote', 'remove', 'public'], { cwd: proot });
    git(proot, ['remote', 'add', 'public', url]);
  };

  before(() => {
    proot = realpathSync.native(mkdtempSync(join(tmpdir(), 'flow-probe-test-')));
    phome = join(proot, 'home');
    mkdirSync(phome, { recursive: true });
    git(proot, ['init', '-q', '-b', 'mac']);
    writeFileSync(join(phome, 'config.yaml'), yamlStringify({
      workers: [{ name: 'stand-in', command: 'true', args: [], check: 'true' }],
      git_workflow: { refs: REFS, flow: { role: 'publisher', public_repo: 'example-owner/personal-agent-os', machines: ['mac', 'windows'] } },
    }));
  });
  after(() => { rmSync(proot, { recursive: true, force: true }); });

  it('REFUSED only when every push is declined by the remote', () => {
    setPublic(bare('refusing.git', '#!/bin/sh\necho declined by rules >&2\nexit 1\n'));
    const r = probe();
    assert.equal(r.last, 'FLOW PROBE write-path REFUSED main=refused merge=refused create=refused', r.stdout);
    assert.equal(r.status, 0);
  });
  it('ACCEPTED names what got through, exit 8', () => {
    setPublic(bare('open.git'));
    const r = probe();
    assert.equal(r.last, 'FLOW PROBE write-path ACCEPTED main,merge,create', r.stdout);
    assert.equal(r.status, 8);
  });
  it('an unreachable remote is cannot-check, never REFUSED', () => {
    setPublic(join(proot, 'does-not-exist.git'));
    const r = probe();
    assert.match(r.last, /^FLOW PROBE write-path ALARM cannot-check/, r.stdout);
    assert.doesNotMatch(r.stdout, /REFUSED/);
    assert.equal(r.status, 8);
  });
  it('an auth-style failure (push dies without [remote rejected]) is cannot-check, never REFUSED', () => {
    setPublic(bare('authfail.git'));
    const wrap = join(proot, 'bad-receive-pack.sh');
    writeFileSync(wrap, '#!/bin/sh\necho "fatal: Authentication failed" >&2\nexit 128\n');
    chmodSync(wrap, 0o755);
    const r = probe({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.receivepack', GIT_CONFIG_VALUE_0: wrap });
    assert.match(r.last, /^FLOW PROBE write-path ALARM cannot-check main=unknown merge=unknown create=unknown/, r.stdout);
    assert.doesNotMatch(r.stdout, /REFUSED/);
    assert.equal(r.status, 8);
  });
});

describe('flow verb failure lines', () => {
  let r2 = '';
  let h2 = '';
  const run = (args: string[]): { status: number; last: string; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [PA_JS, 'flow', ...args], {
      cwd: r2, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH ?? '', HOME: r2, PA_HOME: h2, PA_FRAMEWORK_ROOT: r2, PA_NOTIFY_DISABLED: '1', PA_FLOW_NOTIFY_CMD: 'true' },
    });
    const lines = (r.stdout ?? '').split('\n').filter((l) => l.trim());
    return { status: r.status ?? -1, last: lines[lines.length - 1] ?? '', stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  before(() => {
    r2 = realpathSync.native(mkdtempSync(join(tmpdir(), 'flow-verbfail-')));
    h2 = join(r2, 'home');
    mkdirSync(h2, { recursive: true });
    writeFileSync(join(h2, 'config.yaml'), yamlStringify({
      workers: [{ name: 'stand-in', command: 'true', args: [], check: 'true' }],
      git_workflow: { refs: REFS, flow: { role: 'publisher', machines: ['mac', 'windows'] } },
    }));
  });
  after(() => { rmSync(r2, { recursive: true, force: true }); });

  it('recover with an unreachable intent prints its result line last (exit 1)', () => {
    mkdirSync(join(h2, 'flow'), { recursive: true });
    writeFileSync(join(h2, 'flow', 'ledger.jsonl'), `${JSON.stringify({ v: 1, at: '2026-12-05T10:00:00Z', id: 'x1', kind: 'publish', ref: 'refs/heads/merge', old: 'a'.repeat(40), new: 'b'.repeat(40), approval: 'approval/mac/20261205T100000Z', verdicts: [], status: 'intent' })}\n`);
    const r = run(['recover']);
    assert.equal(r.last, 'FLOW RECOVER FAILED unreachable=1', r.stdout + r.stderr);
    assert.equal(r.status, 1);
    rmSync(join(h2, 'flow'), { recursive: true, force: true });
  });

  it('a thrown fs error prints a fixed form with no path', () => {
    writeFileSync(join(h2, 'flow'), 'a file where the flow directory belongs');
    const r = run(['lock', 'acquire', '--holder', 'h', '--pid', '1']);
    assert.match(r.last, /^FLOW LOCK FAILED reason=[A-Z]+$/, r.stdout + r.stderr);
    assert.equal(r.status, 1);
    assert.ok(!(r.stdout + r.stderr).includes(h2), `path leaked: ${r.stdout}${r.stderr}`);
    rmSync(join(h2, 'flow'), { force: true });
  });
});

// O33 (one home per helper): the on-host detector reads its step caps from the runner's
// `push-flow-run.mjs --print-caps`, never from a copied table.
describe('step caps read from the runner (O33)', () => {
  type Ctx = Parameters<typeof capMinutes>[0];
  const ctx = (caps?: Record<string, number>): Ctx =>
    ({ trunk: process.cwd(), paHome: join(tmpdir(), 'caps-unused-home'), flow: caps ? { caps } : {} }) as unknown as Ctx;
  const runner = (): { base: Record<string, number>; fix: Record<string, number>; order: string[] } => {
    // module-relative: the suite runs with cwd inside dist/, so resolve against this file, not the cwd
    const script = join(__dirname, '..', '..', 'scripts', 'push-flow-run.mjs');
    const r = spawnSync(process.execPath, [script, '--print-caps'], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout.trim()) as { base: Record<string, number>; fix: Record<string, number> };
    return { ...doc, order: [...Object.keys(doc.base), ...Object.keys(doc.fix)] };
  };

  it('every runner cap is the detector cap, and a step the runner does not know has none', () => {
    const doc = runner();
    resetCapsCache();
    const c = ctx();
    for (const [step, min] of Object.entries({ ...doc.base, ...doc.fix })) {
      assert.equal(capMinutes(c, step), min, `cap of ${step}`);
    }
    assert.equal(capMinutes(c, 'drift-range'), null, 'a cap the runner does not own must not exist');
    assert.deepEqual(runnerCaps(c)?.order, doc.order);
    assert.equal(currentStepOf({ startedAtMs: 0, steps: { precheck: { status: 'done', completedAtMs: 1 }, env: { status: 'done', completedAtMs: 2 } } }, doc.order).step, 'power');
  });

  it('flow.caps overrides a single entry the way the runner merges it', () => {
    const doc = runner();
    resetCapsCache();
    assert.equal(capMinutes(ctx(), 'gate'), doc.base.gate);
    assert.equal(capMinutes(ctx({ gate: 60 }), 'gate'), 60);
    assert.equal(capMinutes(ctx({ gate: 60 }), 'privacy'), doc.base.privacy, 'an untouched entry keeps the runner number');
  });
});
