import { readModelConcurrency, effectiveCap, noteModelRateLimit, noteModelRunSuccess, claimModelSlot, releaseModelSlotAsync, setOperatorCap, modelTag, modelFromArgs, type ModelConcurrencyState, type ModelSlotClaim, _setDepsForTest, _resetForTest } from '../lib/model-concurrency.js';

interface CliDeps {
  exit: (code: number) => void;
  print: (line: string) => void;
  clock: () => number;
  readState: (home?: string) => Promise<ModelConcurrencyState>;
  claimSlot: (tag: string, opts?: { writer?: string; waitMs?: number; nowMs?: number; home?: string }) => Promise<ModelSlotClaim | null>;
  releaseSlot: (claim: ModelSlotClaim) => void | Promise<void>;
  setOpCap: (tag: string, cap: number, home?: string) => Promise<void>;
  noteRateLimit: (tag: string, resetSecs?: number | null, home?: string) => Promise<void>;
  noteSuccess: (tag: string, home?: string) => Promise<void>;
  tagFn: (cli: string, model?: string | null) => string;
  modelFromArgsFn: (tunableFlagArgs: readonly string[] | undefined, args: readonly string[]) => string | undefined;
}

const defaultDeps: CliDeps = {
  exit: (code) => process.exit(code),
  print: (line) => console.log(line),
  clock: () => Date.now(),
  readState: readModelConcurrency,
  claimSlot: claimModelSlot,
  releaseSlot: releaseModelSlotAsync,
  setOpCap: setOperatorCap,
  noteRateLimit: noteModelRateLimit,
  noteSuccess: noteModelRunSuccess,
  tagFn: modelTag,
  modelFromArgsFn: modelFromArgs,
};

let deps: CliDeps = defaultDeps;

export function _setDepsForModelCapTest(newDeps: Partial<CliDeps>): void {
  deps = { ...deps, ...newDeps };
  if (newDeps.clock) {
    _setDepsForTest({ clock: newDeps.clock });
  }
}

export function _resetModelCapForTest(): void {
  deps = defaultDeps;
  _resetForTest();
}

function printDefaultCapAndExit(): void {
  const defaultCap = 3;
  deps.print(String(defaultCap));
  deps.exit(0);
}

function parseArgs(argv: string[]): { cmd: string; args: string[] } {
  if (argv.length === 0) return { cmd: '', args: [] };
  const first = argv[0];
  const rest = argv.slice(1);
  if (first === '--cap' || first === '--penalize' || first === '--success' || first === '--take' || first === '--release' || first === '--list' || first === '--set') {
    return { cmd: first.slice(2), args: rest };
  }
  return { cmd: '', args: argv };
}

export async function runModelCapCommand(argv: string[], injected?: Partial<CliDeps>): Promise<void> {
  if (injected) {
    _setDepsForModelCapTest(injected);
  }
  try {
    const { cmd, args } = parseArgs(argv);
    switch (cmd) {
      case 'cap': {
        const tag = args[0];
        if (!tag) { printDefaultCapAndExit(); return; }
        try {
          const state = await deps.readState();
          const cap = effectiveCap(state, tag, deps.clock());
          deps.print(String(cap));
          deps.exit(0);
        } catch {
          printDefaultCapAndExit();
        }
        return;
      }
      case 'penalize': {
        const tag = args[0];
        if (!tag) { deps.exit(0); return; }
        let resetSecs: number | undefined;
        const resetIdx = args.indexOf('--reset');
        if (resetIdx !== -1 && resetIdx + 1 < args.length) {
          const v = parseInt(args[resetIdx + 1], 10);
          if (Number.isFinite(v)) resetSecs = v;
        }
        await deps.noteRateLimit(tag, resetSecs ?? null);
        deps.exit(0);
        return;
      }
      case 'success': {
        const tag = args[0];
        if (!tag) { deps.exit(0); return; }
        await deps.noteSuccess(tag);
        deps.exit(0);
        return;
      }
      case 'take': {
        const tag = args[0];
        if (!tag) { deps.exit(1); return; }
        try {
          const claim = await deps.claimSlot(tag, { writer: 'model-cap' });
          if (claim) {
            deps.print(claim.dir);
            deps.exit(0);
          } else {
            deps.exit(1);
          }
        } catch {
          deps.exit(1);
        }
        return;
      }
      case 'release': {
        const claimDir = args[0];
        if (!claimDir) { deps.exit(0); return; }
        try {
          await deps.releaseSlot({ tag: '', dir: claimDir });
        } catch { }
        deps.exit(0);
        return;
      }
      case 'list': {
        try {
          const state = await deps.readState();
          const now = deps.clock();
          const result: Record<string, { cap: number; effectiveCap: number; source: 'operator' | 'learned'; lastRateLimitedAtMs: number | null; lastRaiseAtMs: number | null; successSinceDrop: number; events: number }> = {};
          for (const [tag, row] of Object.entries(state.groups)) {
            result[tag] = {
              cap: row.cap,
              effectiveCap: effectiveCap(state, tag, now),
              source: row.source,
              lastRateLimitedAtMs: row.lastRateLimitedAtMs,
              lastRaiseAtMs: row.lastRaiseAtMs,
              successSinceDrop: row.successSinceDrop,
              events: row.events,
            };
          }
          deps.print(JSON.stringify(result, null, 2));
        } catch {
          deps.print('{}');
        }
        deps.exit(0);
        return;
      }
      case 'set': {
        const tag = args[0];
        const capStr = args[1];
        if (!tag || !capStr) { deps.exit(0); return; }
        const cap = parseInt(capStr, 10);
        if (!Number.isFinite(cap)) { deps.exit(0); return; }
        try {
          await deps.setOpCap(tag, cap);
        } catch { }
        deps.exit(0);
        return;
      }
      default: {
        deps.print('usage: pa model-cap --cap <tag> | --penalize <tag> [--reset <secs>] | --success <tag> | --take <tag> | --release <claimdir> | --list | --set <tag> <cap>');
        deps.exit(0);
      }
    }
  } finally {
    if (injected) _resetModelCapForTest();
  }
}