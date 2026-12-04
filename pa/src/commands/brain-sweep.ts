import { loadSecrets } from '../secrets.js';
import { runBrainSweep } from '../lib/brain-sweep.js';

/**
 * `pa brain-sweep [--skill-held-lock]` — the deterministic update-brain
 * pre-update snapshot (AI-214). Prints ONE JSON object on stdout
 * `{committed:[{label,paths}],deferred:[{path,reason}],alertSent,refId}`;
 * exit 0 on success, 1 on git failure (the skill aborts with its ⚠️ message).
 */

/** Injectable IO (house pattern: EndOfDayCommitDeps). Every field defaults
 *  to the production surface; tests pin fakes per arm. */
export interface BrainSweepCommandDeps {
  loadSecretsFn?: typeof loadSecrets;
  runSweepFn?: typeof runBrainSweep;
}

export async function brainSweepCommand(args: string[] = [], deps: BrainSweepCommandDeps = {}): Promise<void> {
  const loadSecretsDep = deps.loadSecretsFn ?? loadSecrets;
  const runSweepDep = deps.runSweepFn ?? runBrainSweep;

  // CLI invocations don't auto-load secrets.env — load them so the deferral
  // alert's notifyUser can resolve the pa-alerts route.
  const secrets = await loadSecretsDep();
  for (const [k, v] of Object.entries(secrets)) {
    if (!(k in process.env)) process.env[k] = v;
  }

  const unknown = args.filter((a) => a !== '--skill-held-lock');
  if (unknown.length > 0) {
    console.error(`Usage: pa brain-sweep [--skill-held-lock] (unknown argument(s): ${unknown.join(' ')})`);
    process.exit(2);
  }

  try {
    const result = await runSweepDep({
      skillHeldLock: args.includes('--skill-held-lock'),
      // Live-owner gate (2026-10-16 sweep-pathspec wave): arm the SAME 24 h
      // window the end-of-day-commit job arms — a managed path with a live
      // observation defers as `live-owner:<label>` and never commits from
      // the update-brain sweep. The update-brain path was the last nightly
      // committer without this arm; its Step 3 prose commit was the bare
      // `git commit` that swept foreign staged work (0186dd5, 0002ddc).
      liveOwnerWindowMs: 86_400_000,
    });
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(`pa brain-sweep: ${(err as Error).message}`);
    process.exit(1);
  }
}
