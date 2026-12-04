// tt-980438cfd152 (AI-180): pins the build wrapper's exit-propagation contract.
// tsc failing must leave scripts/build.mjs exiting non-zero with dist/ and
// .build-stamp untouched (noEmitOnError keeps the last good dist), and print
// the loud `build: FAILED (tsc exit N)` line so tail'd logs still show it.
//
// Runs a COPY of the real wrapper in an os.tmpdir() sandbox (real tsc via a
// node_modules/typescript junction), so it always tests the current repo
// script — no hand-built fake producer. The sandbox root's parent has no
// pa/dist, so the wrapper's loadBuildLock no-ops: this test needs no @build
// reservation machinery and must NOT set PA_BUILD_LOCK.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync,
  existsSync, readFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Compiled to pa/dist/tests — __dirname is that file's directory; two ups land on pa/.
const PA_ROOT = join(__dirname, '..', '..');
const REAL_WRAPPER = join(PA_ROOT, 'scripts', 'build.mjs');
const REAL_TYPESCRIPT = join(PA_ROOT, 'node_modules', 'typescript');

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022", "module": "Node16", "moduleResolution": "Node16",
    "outDir": "./dist", "rootDir": "./src", "strict": true,
    "esModuleInterop": true, "skipLibCheck": true, "noEmitOnError": true
  },
  "include": ["src/**/*.ts"]
}
`;
const BROKEN_SRC = 'export const ok: number = 1;\nthis is not typescript ((\n';
const CLEAN_SRC = 'export const ok: number = 1;\n';

interface RunResult {
  status: number | null;
  stderr: string;
}

function buildSandbox(): string {
  const sandbox = mkdtempSync(join(tmpdir(), 'pa-build-fail-propagation-'));
  mkdirSync(join(sandbox, 'scripts'), { recursive: true });
  mkdirSync(join(sandbox, 'src'), { recursive: true });
  mkdirSync(join(sandbox, 'node_modules'), { recursive: true });
  mkdirSync(join(sandbox, 'mcp'), { recursive: true });
  copyFileSync(REAL_WRAPPER, join(sandbox, 'scripts', 'build.mjs'));
  writeFileSync(join(sandbox, 'tsconfig.json'), TSCONFIG, 'utf8');
  writeFileSync(join(sandbox, 'src', 'broken.ts'), BROKEN_SRC, 'utf8');
  writeFileSync(join(sandbox, 'mcp', 'server.mjs'), '// fixture\n', 'utf8');
  symlinkSync(REAL_TYPESCRIPT, join(sandbox, 'node_modules', 'typescript'), 'junction');
  return sandbox;
}

function runWrapper(sandbox: string): RunResult {
  const r = spawnSync(process.execPath, ['scripts/build.mjs'], {
    cwd: sandbox,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { status: r.status, stderr: r.stderr ?? '' };
}

let sandbox: string | undefined;

after(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

describe('scripts/build.mjs — tsc failure propagation (AI-180)', () => {
  it('BAD: tsc failure → non-zero exit, no dist, no stamp, loud FAILED line on stderr', () => {
    sandbox = buildSandbox();
    const r = runWrapper(sandbox);
    assert.notEqual(r.status, 0, `expected non-zero exit, got ${r.status}\nstderr:\n${r.stderr}`);
    assert.equal(existsSync(join(sandbox, 'dist')), false, 'dist must be absent on failure');
    assert.equal(existsSync(join(sandbox, 'dist', '.build-stamp')), false,
      '.build-stamp must be absent on failure');
    assert.ok(r.stderr.includes('build: FAILED (tsc exit'),
      `stderr must contain the loud FAILED line, got:\n${r.stderr}`);
  });

  it('GOOD: clean source → exit 0, stamp JSON with pkg=pa, mcp/server.mjs copied', () => {
    assert.ok(sandbox, 'BAD case must run first and create the sandbox');
    writeFileSync(join(sandbox, 'src', 'broken.ts'), CLEAN_SRC, 'utf8');
    const r = runWrapper(sandbox);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr:\n${r.stderr}`);
    const stampPath = join(sandbox, 'dist', '.build-stamp');
    assert.equal(existsSync(stampPath), true, '.build-stamp must exist on success');
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    assert.equal(stamp.pkg, 'pa');
    assert.equal(existsSync(join(sandbox, 'dist', 'mcp', 'server.mjs')), true,
      'wrapper must copy mcp/server.mjs on success');
  });
});
