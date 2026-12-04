/**
 * name-corpus-refresh — daily regeneration of the dictation canonical-name
 * corpus (dictation grounding wave WP1, 2026-11-24).
 *
 * The dictation cleanup pass grounds name repairs in a canonical-terms corpus
 * (`name_corpus.json`, parsed by `lib/dictation-cleanup.ts`'s
 * `parseNameCorpus`, which rejects anything older than 30 days). Without a
 * fresh corpus every name-grounding behavior silently disables. This job
 * re-runs the deterministic stdlib-only generator daily so the corpus never
 * goes stale:
 *
 *   projects/voice-inbox/scripts/generate_name_corpus.py
 *
 * The generator walks every existing memory dir (the `~/.claude/projects` and
 * `$PA_HOME/cli-config/<cli>/projects` memory subtrees, plus the legacy
 * Windows dir when present) and both hand-appendable extra files, and writes
 * `$PA_HOME/data/name_corpus.json` (its own PA_HOME default: ~/.pa-work when
 * it exists, else ~/.pa).
 *
 * NON-DESTRUCTIVE: it only writes its own output file — no retention target,
 * so `targets` stays empty (same as reminders-liveness). The job never
 * throws: a failed generation is `touched: 0` with the error in `detail`,
 * and the stale corpus simply keeps serving until the next pass.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { repoRootFromModule } from '../../git-root.js';
import { resolvePythonCommand } from '../../python.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const execFileAsync = promisify(execFile);

/** The generator is a fast local walk + one small write; 60 s is generous. */
const GENERATOR_TIMEOUT_MS = 60_000;

/** Bounded detail strings — a chatty stdout must not flood the ledger row. */
function clip(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…(clipped)` : text;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const nameCorpusRefreshJob: MaintenanceJob = {
  name: 'name-corpus-refresh',
  host: 'pa',
  everyMs: 24 * 60 * 60 * 1000,
  description:
    'Daily: regenerate the dictation canonical-name corpus ($PA_HOME/data/name_corpus.json) by ' +
    'running projects/voice-inbox/scripts/generate_name_corpus.py over every memory dir and ' +
    'both name_corpus.extra.txt files, so the 30-day-fresh corpus the cleanup pass grounds ' +
    'name repairs in never goes stale. Non-destructive.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(_ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    try {
      const repoRoot = await repoRootFromModule(__filename);
      const scriptPath = join(
        repoRoot, 'projects', 'voice-inbox', 'scripts', 'generate_name_corpus.py'
      );
      // resolvePythonCommand, not a bare 'python3': the maintenance runner can
      // launch from a daemon with a thin PATH where python3 is absent (or the
      // Store stub on Windows) — the same seam every sibling python-spawning
      // job uses. argv-array spawn, so a resolved absolute path with spaces is
      // safe without quoteForShell (that is for shell-string call sites only).
      const { stdout, stderr } = await execFileAsync(
        resolvePythonCommand(process.env),
        [scriptPath],
        { timeout: GENERATOR_TIMEOUT_MS }
      );
      return {
        touched: 1,
        detail: { scriptPath, stdout: clip(stdout.trim()), stderr: clip(stderr.trim()) },
      };
    } catch (err) {
      // Never throw: the corpus stays whatever it was; the next pass retries.
      return { touched: 0, detail: { error: errText(err) } };
    }
  },
};
