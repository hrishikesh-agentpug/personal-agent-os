import { spawnSync } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';

/**
 * Resolves the python command to invoke, in priority order:
 *   1. $PYTHON (trimmed, non-empty) — used verbatim, never probed, never cached.
 *   2. Windows — the NEWEST `%LOCALAPPDATA%\Programs\Python\Python3*\python.exe`
 *      that exists (python.org build), else bare 'python'. A candidate path
 *      containing `WindowsApps` or `PythonSoftwareFoundation` (the Microsoft Store
 *      build, which can hang at launch with zero CPU) is NEVER returned from the
 *      Programs scan. The `py` launcher is deliberately not used. The result is
 *      memoized module-level (one resolution per process).
 *   3. POSIX — probe 'python3' first; falls back to 'python' if the probe
 *      fails. The probe result is memoized module-level (one spawnSync per
 *      process lifetime) since it doesn't change at runtime.
 *
 * `probe`, `platform` and `candidatesFn` are injectable for testing; production
 * call sites omit them and get the real host platform, a real `--version`
 * spawnSync and a real filesystem scan.
 */

export type PythonProbe = (cmd: string) => boolean;

/** Lists existing python.exe paths under `<LOCALAPPDATA>\Programs\Python`. */
export type PythonCandidatesFn = (env: NodeJS.ProcessEnv) => string[];

const defaultProbe: PythonProbe = (cmd) => {
  const result = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return !result.error && result.status === 0;
};

const defaultCandidates: PythonCandidatesFn = (env) => {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData) return [];
  const root = join(localAppData, 'Programs', 'Python');
  try {
    return readdirSync(root)
      .filter((d) => /^Python3\d*$/i.test(d))
      .map((d) => join(root, d, 'python.exe'))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
};

const STORE_BUILD_RE = /windowsapps|pythonsoftwarefoundation/i;

/** Pure: drops Store-build paths, then returns the python.exe of the highest
 *  `Python3<minor>` directory (numeric, so Python313 beats Python39). */
export function pickProgramsPython(dirs: string[]): string | undefined {
  const minorOf = (p: string): number => {
    const m = /Python3(\d*)/i.exec(p);
    return m && m[1] !== '' ? Number(m[1]) : -1;
  };
  const kept = dirs.filter((p) => !STORE_BUILD_RE.test(p));
  kept.sort((a, b) => minorOf(b) - minorOf(a));
  return kept[0];
}

/** Quotes a resolved interpreter for a SHELL-STRING call site (spawn shell:true, exec of a
 *  command string). The resolver can now return an absolute path under the user profile, which
 *  may contain spaces. Also used for path ARGUMENTS of those spawns. A value with no whitespace or
 *  shell metacharacter is returned unchanged (byte-identical commands), as is a value that is
 *  already wrapped in a matching pair of quotes. */
export function quoteForShell(cmd: string, platform: NodeJS.Platform = process.platform): string {
  if (cmd.length >= 2 && (cmd[0] === '"' || cmd[0] === "'") && cmd[cmd.length - 1] === cmd[0]) return cmd;
  if (!/[\s&()^%!;,=]/.test(cmd)) return cmd;
  if (platform === 'win32') return `"${cmd.replace(/"/g, '\\"')}"`;
  return `'${cmd.replace(/'/g, `'\\''`)}'`;
}

let cachedPosixCommand: string | null = null;
let cachedWin32Command: string | null = null;

export function resolvePythonCommand(
  env: NodeJS.ProcessEnv = process.env,
  probe: PythonProbe = defaultProbe,
  platform: NodeJS.Platform = process.platform,
  candidatesFn: PythonCandidatesFn = defaultCandidates
): string {
  const envPython = env.PYTHON?.trim();
  if (envPython) return envPython;

  if (platform === 'win32') {
    if (cachedWin32Command !== null) return cachedWin32Command;
    // Only a FOUND install is memoized: an empty scan may just mean this caller's env lacked
    // LOCALAPPDATA, and caching bare 'python' would pin that for every later caller.
    const found = pickProgramsPython(candidatesFn(env));
    if (found === undefined) return 'python';
    cachedWin32Command = found;
    return found;
  }

  if (cachedPosixCommand === null) {
    cachedPosixCommand = probe('python3') ? 'python3' : 'python';
  }
  return cachedPosixCommand;
}

/** Test-only: clears the memoized win32 and POSIX results. */
export function _resetPythonCacheForTest(): void {
  cachedPosixCommand = null;
  cachedWin32Command = null;
}
