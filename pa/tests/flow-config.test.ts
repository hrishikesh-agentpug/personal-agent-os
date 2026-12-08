import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitWorkflow } from '../src/config.js';
import { resolveTrunkRefs, resolveFlow, isDegenerate } from '../src/lib/git-cadence.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js'); // pa/dist/tests -> pa/dist/bin/pa.js, whatever the working folder is

const MAC_REFS = {
  machine: 'mac', private_remote: 'private', machine_branch: 'mac',
  public_remote: 'public', merge_branch: 'merge', release_branch: 'main',
};

function captureWarnings<T>(fn: () => T): { value: T; warnings: string[] } {
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); };
  try { return { value: fn(), warnings }; } finally { console.warn = orig; }
}

describe('flow config', () => {
  it('defaults give the degenerate map', () => {
    const refs = resolveTrunkRefs(undefined);
    assert.deepEqual(refs, {
      machine: 'main', private_remote: 'origin', machine_branch: 'main',
      public_remote: 'origin', merge_branch: 'main', release_branch: 'main',
    });
    assert.equal(isDegenerate(refs), true);
    // a git_workflow block without refs is degenerate too
    assert.equal(isDegenerate(resolveTrunkRefs({ enabled: true, push: true })), true);
    // partial refs: public_remote follows private_remote, machine follows machine_branch
    const part = resolveTrunkRefs({ enabled: true, refs: { private_remote: 'priv', machine_branch: 'dev' } });
    assert.equal(part.public_remote, 'priv');
    assert.equal(part.machine, 'dev');
    assert.equal(part.merge_branch, 'main');
  });

  it('mac refs block parses', () => {
    const { value, warnings } = captureWarnings(() => parseGitWorkflow({ enabled: true, refs: MAC_REFS }));
    assert.deepEqual(warnings, []);
    const refs = resolveTrunkRefs(value);
    assert.deepEqual(refs, MAC_REFS);
    assert.equal(isDegenerate(refs), false);
    // each axis alone breaks degeneracy
    assert.equal(isDegenerate({ ...resolveTrunkRefs(undefined), public_remote: 'public' }), false);
    assert.equal(isDegenerate({ ...resolveTrunkRefs(undefined), merge_branch: 'merge' }), false);
    assert.equal(isDegenerate({ ...resolveTrunkRefs(undefined), release_branch: 'rel' }), false);
  });

  it('malformed refs value warns and falls back', () => {
    const { value, warnings } = captureWarnings(() =>
      parseGitWorkflow({ enabled: true, refs: { merge_branch: 42, public_remote: 'public', machine_branch: '' } }));
    assert.equal(warnings.length, 2, JSON.stringify(warnings));
    for (const w of warnings) assert.match(w, /^\[config\] /);
    assert.ok(warnings.some((w) => /git_workflow\.refs\.merge_branch/.test(w)));
    assert.ok(warnings.some((w) => /git_workflow\.refs\.machine_branch/.test(w)));
    const refs = resolveTrunkRefs(value);
    assert.equal(refs.merge_branch, 'main');
    assert.equal(refs.machine_branch, 'main');
    assert.equal(refs.public_remote, 'public');
    // a non-mapping refs block warns and is ignored
    const bad = captureWarnings(() => parseGitWorkflow({ enabled: true, refs: 'nope' }));
    assert.equal(bad.warnings.length, 1);
    assert.equal(isDegenerate(resolveTrunkRefs(bad.value)), true);
    // a malformed flow value warns and falls back to the default
    const f = captureWarnings(() => parseGitWorkflow({ enabled: true, flow: { role: 'boss', scan: { jobs: 99, engine: 'agy' }, disk_floor_gb: 'lots' } }));
    assert.equal(f.warnings.length, 3, JSON.stringify(f.warnings));
    const flow = resolveFlow(f.value);
    assert.equal(flow.role, undefined);
    assert.equal(flow.scan.jobs, 4);
    assert.equal(flow.disk_floor_gb, 8);
  });

  it('flow block parses every key in 2.1', () => {
    const block = {
      role: 'publisher',
      public_repo: 'example-owner/personal-agent-os',
      private_repo: 'example-owner/pa-framework-dev',
      publisher_clone: '/tmp/flow/publisher.git',
      publisher_push_url: 'git@github-pa-publisher:example-owner/personal-agent-os.git',
      public_identity: { name: 'pub-name', email: 'pub@example.invalid' },
      machines: ['mac', 'windows'],
      publisher_machine: 'mac',
      scan: { engine: 'zclaude', engine_cmd: '/tmp/bin/strict.sh', jobs: 8 },
      disk_floor_gb: 3,
      gh_bin: '/opt/homebrew/bin/gh',
      python_bin: '/tmp/py/bin/python',
      caps: { scan: 120, release: 410 },
      nightly: { start: '23:00', deadline: '06:00' },
    };
    const { value, warnings } = captureWarnings(() => parseGitWorkflow({ enabled: true, flow: block }));
    assert.deepEqual(warnings, []);
    assert.deepEqual(resolveFlow(value), block);
    // defaults when the block is absent
    const d = resolveFlow(undefined);
    assert.equal(d.role, undefined);
    assert.equal(d.scan.engine, 'agy');
    assert.equal(d.scan.jobs, 4);
    assert.equal(d.disk_floor_gb, 8);
    assert.equal(d.gh_bin, 'gh');
    assert.equal(d.python_bin, process.platform === 'win32' ? 'python' : 'python3');
    assert.equal(d.nightly, undefined);
    assert.deepEqual(d.caps, undefined);
    // the peer role parses; absent keys stay absent
    const peer = resolveFlow(parseGitWorkflow({ enabled: true, flow: { role: 'peer' } }));
    assert.equal(peer.role, 'peer');
    assert.equal(peer.publisher_clone, undefined);
  });

  it('pa flow config --json prints exactly the six top-level keys', () => {
    // NOTE: the title says six; section 2.1 lists five keys. The assertion follows 2.1.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'flow-config-')));
    const home = join(root, 'home');
    const trunk = join(root, 'trunk');
    mkdirSync(home); mkdirSync(trunk);
    writeFileSync(join(home, 'config.yaml'),
      'workers:\n  - name: stand-in\n    command: "true"\n    args: []\n    check: "true"\n' +
      'git_workflow:\n  enabled: true\n  refs:\n    machine: mac\n    private_remote: private\n    machine_branch: mac\n    public_remote: public\n    merge_branch: merge\n    release_branch: main\n  flow:\n    role: publisher\n');
    const env = { ...process.env, PA_HOME: home, PA_FRAMEWORK_ROOT: trunk };
    const r = spawnSync(process.execPath, [PA_JS, 'flow', 'config', '--json'], { env, encoding: 'utf8', cwd: root });
    assert.equal(r.status, 0, r.stderr);
    const obj = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(obj).sort(), ['degenerate', 'flow', 'paHome', 'refs', 'trunk']);
    assert.deepEqual(obj.refs, MAC_REFS);
    assert.equal(obj.degenerate, false);
    assert.equal(obj.flow.role, 'publisher');
    assert.equal(obj.paHome, home);
    assert.equal(obj.trunk, trunk);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'exactly one JSON line');
    // usage errors exit 2
    for (const args of [['flow'], ['flow', 'config'], ['flow', 'bogus']]) {
      const u = spawnSync(process.execPath, [PA_JS, ...args], { env, encoding: 'utf8', cwd: root });
      assert.equal(u.status, 2, `${args.join(' ')} -> ${u.status}`);
    }
  });
});
