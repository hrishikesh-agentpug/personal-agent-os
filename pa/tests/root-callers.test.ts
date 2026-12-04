/**
 * Root-caller manifest checker (restructure WP-04, spec 5.7 / G04.1).
 *
 * Every non-test file under pa/src that calls repoRootFromModule( /
 * resolveRepoRoot( / walkUpToRepoRoot( (outside git-root.ts and roots.ts)
 * must be listed in pa/src/lib/root-callers.json with a class per call
 * site. Files named in any pa/tests/root-callers-enforce/<wp>.json have been
 * migrated and must no longer call repoRootFromModule( directly.
 * Paths in the manifest and enforce files are repo-root-relative
 * (e.g. pa/src/lib/idle-gate.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

const CLASSES = ['F', 'P', 'SET', 'WORKDIR'];
const CALL_RE = /\b(repoRootFromModule|resolveRepoRoot|walkUpToRepoRoot)\(/g;
const EXEMPT = new Set(['src/lib/git-root.ts', 'src/lib/roots.ts']);

interface Site { file: string; fn: string; fns: Set<string>; }

/** Strip a trailing // comment and skip pure comment lines. */
function codeOf(line: string): string {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
  const i = line.indexOf('//');
  return i >= 0 ? line.slice(0, i) : line;
}

/**
 * Name of the top-level declaration (column 0 function / class / const) that
 * encloses line index `idx`. Nested closures are deliberately not named: the
 * top-level name is stable under refactors inside a function.
 */
function enclosingFn(lines: string[], idx: number): string {
  for (let i = idx; i >= 0; i--) {
    const m = lines[i].match(/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(?:async\s+)?function\s*\*?\s*|abstract\s+class\s+|class\s+|(?:const|let|var)\s+)(\w+)/);
    if (m) return m[1];
  }
  return '<module>';
}

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listTsFiles(p, out);
    else if (e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * Scan `srcDir` (a pa/src-shaped dir); returns sites keyed by
 * "<prefix>/<path relative to the dir containing src>:<fn>" with the set of
 * called function names. `prefix` is the repo-relative dir of the package (pa).
 */
function scan(srcDir: string, pkgDir: string, prefix = 'pa'): Map<string, Site> {
  const sites = new Map<string, Site>();
  for (const abs of listTsFiles(srcDir)) {
    const relPkg = relative(pkgDir, abs).split(sep).join('/');
    if (EXEMPT.has(relPkg)) continue;
    const text = readFileSync(abs, 'utf8');
    const localResolve = /\bfunction\s+resolveRepoRoot\b/.test(text);
    const lines = text.split('\n');
    lines.forEach((raw, idx) => {
      const code = codeOf(raw);
      for (const m of code.matchAll(CALL_RE)) {
        if (m[1] === 'resolveRepoRoot' && localResolve) continue; // file-local helper, not the lib one
        if (/\bfunction\s+\w+\s*$/.test(code.slice(0, m.index))) continue; // a declaration
        const file = `${prefix}/${relPkg}`;
        const fn = enclosingFn(lines, idx);
        const key = `${file}:${fn}`;
        const s = sites.get(key) ?? { file, fn, fns: new Set<string>() };
        s.fns.add(m[1]);
        sites.set(key, s);
      }
    });
  }
  return sites;
}

interface Manifest { version: number; enforce: Record<string, unknown>; files: Record<string, { sites: { fn: string; class: string; why: string }[] }>; }

/** Pure checker: returns the failure lines (empty = pass). */
function check(sites: Map<string, Site>, manifest: Manifest, migrated: Set<string>): string[] {
  const problems: string[] = [];
  const listed = new Set<string>();
  for (const [file, ent] of Object.entries(manifest.files)) {
    for (const s of ent.sites) {
      listed.add(`${file}:${s.fn}`);
      if (!CLASSES.includes(s.class)) problems.push(`root-callers: bad class ${s.class} for ${file}:${s.fn}`);
      if (!s.why || !s.why.trim()) problems.push(`root-callers: missing why for ${file}:${s.fn}`);
    }
  }
  for (const [key] of sites) {
    if (!listed.has(key)) problems.push(`root-callers: unlisted call site ${key}`);
  }
  for (const [key, s] of sites) {
    if (migrated.has(s.file) && s.fns.has('repoRootFromModule')) problems.push(`root-callers: unmigrated call site ${key}`);
  }
  return problems;
}

function loadMigrated(enforceDir: string): Set<string> {
  const out = new Set<string>();
  for (const name of readdirSync(enforceDir)) {
    if (!name.endsWith('.json')) continue;
    const list = JSON.parse(readFileSync(join(enforceDir, name), 'utf8'));
    assert.ok(Array.isArray(list), `root-callers: ${name} must be a JSON list of paths`);
    for (const p of list) out.add(String(p).replace(/^\.?\//, ''));
  }
  return out;
}

// dist/tests/root-callers.test.js -> pa package dir is two levels up.
const PKG = join(__dirname, '..', '..');
const MANIFEST_PATH = join(PKG, 'src', 'lib', 'root-callers.json');
const ENFORCE_DIR = join(PKG, 'tests', 'root-callers-enforce');

test('root-callers: real tree matches the manifest and enforce lists', () => {
  const manifest: Manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.version, 1);
  const sites = scan(join(PKG, 'src'), PKG);
  for (const [k, v] of scan(join(PKG, 'bin'), PKG)) sites.set(k, v); // pa/bin/pa.ts also calls it
  const problems = check(sites, manifest, loadMigrated(ENFORCE_DIR));
  assert.deepEqual(problems, []);
});

// ---- can-fail fixtures (temp dirs, never real source edits) ----

function fixture(files: Record<string, string>): { pkg: string; done: () => void } {
  const pkg = mkdtempSync(join(tmpdir(), 'root-callers-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(pkg, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  return { pkg, done: () => rmSync(pkg, { recursive: true, force: true }) };
}

const emptyManifest = (): Manifest => ({ version: 1, enforce: {}, files: {} });

test('root-callers: unlisted call site fails with the exact message (idle-gate scratch copy)', () => {
  const real = readFileSync(join(PKG, 'src', 'lib', 'idle-gate.ts'), 'utf8');
  const fx = fixture({ 'src/lib/idle-gate.ts': `${real}\nexport function addedProbe(): unknown { return repoRootFromModule(__filename); }\n` });
  try {
    const problems = check(scan(join(fx.pkg, 'src'), fx.pkg), emptyManifest(), new Set());
    assert.ok(problems.includes('root-callers: unlisted call site pa/src/lib/idle-gate.ts:addedProbe'), problems.join('\n'));
  } finally { fx.done(); }
});

test('root-callers: listed site passes; git-root.ts, roots.ts, tests, comments are exempt', () => {
  const fx = fixture({
    'src/lib/a.ts': 'export async function go() {\n  return repoRootFromModule(__filename);\n}\n',
    'src/lib/git-root.ts': 'export function repoRootFromModule(f: string) { return walkUpToRepoRoot(f); }\n',
    'src/lib/roots.ts': 'const x = walkUpToRepoRoot(__dirname);\n',
    'src/lib/b.test.ts': 'repoRootFromModule(__filename);\n',
    'src/lib/c.ts': '// repoRootFromModule(__filename)\nexport const k = 1; // walkUpToRepoRoot(x)\n',
  });
  try {
    const m = emptyManifest();
    m.files['pa/src/lib/a.ts'] = { sites: [{ fn: 'go', class: 'SET', why: 'fixture' }] };
    assert.deepEqual(check(scan(join(fx.pkg, 'src'), fx.pkg), m, new Set()), []);
  } finally { fx.done(); }
});

test('root-callers: unmigrated call site fails with the exact message', () => {
  const fx = fixture({
    'src/lib/a.ts': 'export async function go() {\n  return repoRootFromModule(__filename);\n}\n',
    'src/lib/ok.ts': 'export async function fine() {\n  return profileRoot(__filename);\n}\n',
  });
  try {
    const m = emptyManifest();
    m.files['pa/src/lib/a.ts'] = { sites: [{ fn: 'go', class: 'P', why: 'fixture' }] };
    const problems = check(scan(join(fx.pkg, 'src'), fx.pkg), m, new Set(['pa/src/lib/a.ts', 'pa/src/lib/ok.ts']));
    assert.deepEqual(problems, ['root-callers: unmigrated call site pa/src/lib/a.ts:go']);
    // Not listed as migrated -> no unmigrated complaint.
    assert.deepEqual(check(scan(join(fx.pkg, 'src'), fx.pkg), m, new Set()), []);
  } finally { fx.done(); }
});

test('root-callers: enforce lists are unioned across files', () => {
  const fx = fixture({
    'enf/wp-12.json': '["pa/src/lib/a.ts"]',
    'enf/wp-13.json': '["pa/src/lib/b.ts"]',
    'enf/.gitkeep': '',
  });
  try {
    assert.deepEqual([...loadMigrated(join(fx.pkg, 'enf'))].sort(), ['pa/src/lib/a.ts', 'pa/src/lib/b.ts']);
  } finally { fx.done(); }
});

test('root-callers: bad class and missing why are rejected', () => {
  const m = emptyManifest();
  m.files['pa/src/lib/a.ts'] = { sites: [{ fn: 'go', class: 'X', why: '' }] };
  const problems = check(new Map(), m, new Set());
  assert.equal(problems.length, 2);
});
