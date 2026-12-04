import { AdmissionClass } from '../types.js';
import { memoryAdmission, readPersistedAdmissionState, COMMIT_SAMPLE_MAX_AGE_MS, type MemoryAdmission, type PersistedAdmissionState, type AdmissionOverrides } from '../lib/dynamic-slots.js';

/** Injected deps for tests; production defaults resolve to the real control
 *  and the real process exit. */
export interface AdmitDeps {
  memoryAdmission?: (cls: AdmissionClass, over?: AdmissionOverrides) => MemoryAdmission;
  readPersistedAdmissionState?: (maxAgeMs: number) => PersistedAdmissionState | null;
  exit?: (code: number) => void;
  print?: (line: string) => void;
}

/** Space-form (`--class background`) and equals-form (`--class=background`)
 *  both parse; a flag followed by another flag or nothing stays boolean true
 *  (so `--json` and `--json=true` behave identically). */
function parseArgs(args: string[]): Record<string, any> {
  const result: Record<string, any> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      const value = arg.slice(eq + 1);
      result[arg.slice(2, eq)] = value === 'true' ? true : value === 'false' ? false : value;
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        result[arg.slice(2)] = next === 'true' ? true : next === 'false' ? false : next;
        i++;
      } else {
        result[arg.slice(2)] = true;
      }
    }
  }
  return result;
}

function jsonLine(className: string, admission: MemoryAdmission): string {
  return JSON.stringify({
    class: className,
    admit: admission.admit,
    commitFreeMb: admission.admit ? null : admission.commitFreeMb,
    floorMb: admission.admit ? null : admission.floorMb,
    pressured: !admission.admit,
  });
}

/** `pa admit` — ask the GLOBAL memory control (dynamic-slots.ts). This CLI is
 *  a fresh, short-lived process: it cannot measure memory (the sampler's
 *  cache is process-local) and cannot see the governor's episode flag, so it
 *  READS the state the bot persisted under PA_HOME and hands it to the
 *  control as explicit overrides. Exit codes are the contract free-stack
 *  lanes gate on: admitted 0, denied 1. Missing/stale state and any failure
 *  of the control itself fail OPEN (admit line, exit 0): an unreadable
 *  machine must never wedge dispatch. */
export function runAdmitCommand(args: string[], deps: AdmitDeps = {}): void {
  const admit = deps.memoryAdmission ?? memoryAdmission;
  const readState = deps.readPersistedAdmissionState ?? readPersistedAdmissionState;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const print = deps.print ?? ((line: string) => console.log(line));
  const parsed = parseArgs(args);
  const className: AdmissionClass = parsed.class === 'operator' ? 'operator' : 'background';
  const json = parsed.json === true;
  let admission: MemoryAdmission;
  try {
    const state = readState(COMMIT_SAMPLE_MAX_AGE_MS);
    if (state === null) {
      const failOpen: MemoryAdmission = { admit: true };
      if (json) {
        print(jsonLine(className, failOpen));
      } else {
        print('ADMIT: true (unmeasured: no fresh pressure-admission state from the bot)');
      }
      exit(0);
      return;
    }
    admission = admit(className, {
      sample: {
        physFreeMb: null,
        cpuPct: null,
        diskQueue: null,
        commitFreeMb: state.commitFreeMb,
        commitSampledAtMs: state.commitSampledAtMs,
        sampledAtMs: state.savedAtMs,
      },
      episodeActive: state.episodeActive,
    });
  } catch (error) {
    const failOpen: MemoryAdmission = { admit: true };
    if (json) {
      print(jsonLine(className, failOpen));
    } else {
      const msg = error instanceof Error ? error.message : String(error);
      print(`ADMIT: true (fail-open: ${msg})`);
    }
    exit(0);
    return;
  }
  if (json) {
    print(jsonLine(className, admission));
  } else if (admission.admit) {
    print('ADMIT: true');
  } else {
    print(`DENY: commitFreeMb=${admission.commitFreeMb}, floorMb=${admission.floorMb}`);
  }
  exit(admission.admit ? 0 : 1);
}

export async function admitCommand(args: string[]): Promise<void> {
  runAdmitCommand(args);
}
