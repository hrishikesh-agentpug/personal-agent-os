/** Protected paths and test weakening (build-spec 2.14). A fix touching any of these globs is never applied by
 *  the nightly (decision 4). This list lives here and nowhere else. */

export const PROTECTED_CLASSES: Record<string, string[]> = {
  'authentication-and-member-fence': [
    'pa/src/lib/auth/**', 'pa/src/commands/auth.ts', 'projects/voice-inbox/src/auth-*.ts', 'projects/voice-inbox/src/oauth-*.ts',
    '**/credential_vault.py', 'pa/scripts/hooks/tenant-read-guard.py', '**/_member_tenant_guard.py', '**/tenant_admin.py',
    '**/bus-fence.ts', '**/*tenant*', '**/*fence*',
  ],
  'data-model': [
    'projects/voice-inbox/src/ledger.ts', 'pa/src/lib/voice-inbox-ledger.ts', '**/migrat*', '**/*schema*',
  ],
  'privacy-scanners-and-hooks': [
    'pa/scripts/git-hooks/**', 'pa/scripts/pii_ci_scan.py', 'pa/scripts/public_separation_check.py', 'pa/scripts/scan_verdict.py',
    'pa/scripts/hooks/**',
  ],
  'this-flow': [
    'pa/src/lib/flow/**', 'pa/src/commands/flow.ts', 'pa/scripts/push-cadence.mjs', 'pa/scripts/push-flow-run.mjs',
    'pa/scripts/gate-push.mjs', 'pa/scripts/sync-in.mjs', 'pa/scripts/switchover.mjs',
    'pa/src/lib/maintenance/jobs/{end-of-day-commit,release-nightly,flow-watch,flow-pullback,push-flow-resume}.ts',
  ],
  'ci-and-dependencies': [
    '.github/**', '**/package.json', '**/package-lock.json', '**/requirements*.txt',
  ],
};

export const PROTECTED_GLOBS: string[] = Object.values(PROTECTED_CLASSES).flat();

/** Expand one level of `{a,b}` alternatives (the list has no nesting). */
function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1].split(',').flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const COMPILED = PROTECTED_GLOBS.flatMap(expandBraces).map((g) => ({ glob: g, re: globToRegExp(g) }));

/** The protected glob a repo-relative path falls under, or null. A path also matches through any parent
 *  directory (a directory named like a protected glob protects what it holds): fail closed. */
export function protectedGlobOf(path: string): string | null {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const segs = p.split('/');
  for (let n = segs.length; n >= 1; n--) {
    const prefix = segs.slice(0, n).join('/');
    for (const c of COMPILED) if (c.re.test(prefix)) return c.glob;
  }
  return null;
}
export const isProtectedPath = (path: string): boolean => protectedGlobOf(path) !== null;
/** The subset of `paths` that is protected (paths only, never content). */
export const protectedHits = (paths: string[]): string[] => paths.filter(isProtectedPath);

// --------------------------------------------------------------------------- test weakening ----
export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
  /** Text before and after the fix: `before` absent for an added file, `after` absent for a deleted one. */
  before?: string;
  after?: string;
}

export const isTestFile = (path: string): boolean =>
  /(^|\/)(tests?|__tests__)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)test_[^/]*\.py$/.test(path) || /_test\.py$/.test(path);

const DECL_TS = /\b(it|test)\(/g;
const DECL_PY = /^\s*def test_/gm;
const SKIP_ADDED = /\.(skip|only|todo)\(|@unittest\.skip|pytest\.mark\.(skip|xfail)|\{\s*skip:\s*true/;
const ASSERT_LINE = /\b(assert|expect)\b/;

const count = (re: RegExp, s: string): number => (s.match(re) ?? []).length;

function lineSets(before: string, after: string): { added: string[]; removed: string[] } {
  const b = before.split('\n'); const a = after.split('\n');
  const bc = new Map<string, number>(); const ac = new Map<string, number>();
  for (const l of b) bc.set(l, (bc.get(l) ?? 0) + 1);
  for (const l of a) ac.set(l, (ac.get(l) ?? 0) + 1);
  const added: string[] = []; const removed: string[] = [];
  for (const [l, n] of ac) for (let i = 0; i < n - (bc.get(l) ?? 0); i++) added.push(l);
  for (const [l, n] of bc) for (let i = 0; i < n - (ac.get(l) ?? 0); i++) removed.push(l);
  return { added, removed };
}

/** Test-weakening findings of a fix diff, one reason key per file: `deleted-test`, `renamed-test`,
 *  `declarations-down`, `skip-added`, `assertions-down`. Reports paths and keys only. */
export function testWeakening(changes: ChangedFile[]): Array<{ path: string; why: string }> {
  const out: Array<{ path: string; why: string }> = [];
  for (const c of changes) {
    // An added line matching a skip marker counts in any file, added files included (2.14 names no file kind).
    if ((c.status === 'A' || c.status === 'M') && c.after !== undefined) {
      const { added } = lineSets(c.before ?? '', c.after);
      if (added.some((l) => SKIP_ADDED.test(l))) out.push({ path: c.path, why: 'skip-added' });
    }
    if (!isTestFile(c.path)) continue;
    if (c.status === 'D') { out.push({ path: c.path, why: 'deleted-test' }); continue; }
    if (c.status === 'R') { out.push({ path: c.path, why: 'renamed-test' }); continue; }
    if (c.status !== 'M' || c.before === undefined || c.after === undefined) continue;
    const decl = c.path.endsWith('.py') ? DECL_PY : DECL_TS;
    if (count(decl, c.after) < count(decl, c.before)) out.push({ path: c.path, why: 'declarations-down' });
    const { added, removed } = lineSets(c.before, c.after);
    if (removed.filter((l) => ASSERT_LINE.test(l)).length > added.filter((l) => ASSERT_LINE.test(l)).length) out.push({ path: c.path, why: 'assertions-down' });
  }
  return out;
}
