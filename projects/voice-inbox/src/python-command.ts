/**
 * The ONE interpreter resolver for EVERY vi site that shells out to python
 * worker scripts (heartbeat-python brief 2026-11-30; python-converge brief,
 * 2026-11-30 — all bare-`python` spawn sites now call this).
 *
 * `spawnLedgerScript` (pwa-thread-adapter.ts) spawned bare `python`; this Mac
 * has no `python` on PATH (only `python3`), so every "still working" heartbeat
 * post failed silently — `run heartbeat progress for <task> failed (exit null)`,
 * 2211 occurrences in `~/.pa-work/logs/voice-inbox-server.log` — and long voice
 * tasks showed no progress for hours.
 *
 * Contract:
 *   1. `PA_PYTHON` set and non-empty after trim wins (returned trimmed);
 *   2. else `PYTHON` set and non-empty after trim wins (returned trimmed) —
 *      doctor.ts and system-status.ts already honoured PYTHON; kept;
 *   3. else on Windows ('win32') return 'python' — unchanged behaviour at
 *      every site ('python3' is often missing or a Store alias there);
 *   4. else the first absolute candidate that exists: /opt/homebrew/bin/python3,
 *      /usr/local/bin/python3, /usr/bin/python3;
 *   5. else 'python3' — the spawn then fails VISIBLY. On non-win32 bare
 *      'python' is NEVER returned.
 *
 * env/exists/platform are injectable for tests; production defaults are
 * process.env, fs.existsSync and process.platform.
 */
import { existsSync } from 'node:fs';

const PYTHON3_CANDIDATES: readonly string[] = [
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
  '/usr/bin/python3',
];

export function resolvePythonCommand(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = env.PA_PYTHON?.trim();
  if (configured) return configured;
  const pythonEnv = env.PYTHON?.trim();
  if (pythonEnv) return pythonEnv;
  if (platform === 'win32') return 'python';
  for (const candidate of PYTHON3_CANDIDATES) {
    if (exists(candidate)) return candidate;
  }
  return 'python3';
}
