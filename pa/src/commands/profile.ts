/**
 * `pa profile` — profiles wave Phase 2 (WP-02): the operator-facing verbs over
 * the `profile:` self-description block + the machine index
 * (`pa/src/lib/profiles.ts`, contract 1 — the index is user-home level, never
 * inside a profile home).
 *
 * Verbs: list / create / adopt / sync-allowlist / export-allowlist.
 * Exit codes: 0 ok, 2 usage error, 1 operational error.
 *
 * `create` scaffolds a NEW home by re-running `initCommand` under a
 * temporarily repointed PA_HOME (restored in `finally`), then splices the
 * derived vi port into the generated `voice_inbox:` block, appends the
 * `profile:` block with the contract-4 `cli_env` seed
 * (`CLAUDE_CONFIG_DIR=<home>/cli-config/claude` — the empty dir IS the
 * isolation wall), and records the index entry.
 *
 * `adopt` marks the CURRENT (or `--home`) install as a named profile without
 * changing any behavior: it appends a `cli_env`-free block and records the
 * config's OWN `voice_inbox.port` in the index — never a re-derived port.
 *
 * The `sync-allowlist`/`export-allowlist` argv shape + lazy-import seam are
 * pinned HERE; WP-04 implements `../lib/shared-allowlist.js` behind them —
 * until that module exists the verbs print "not available in this build" and
 * exit 1.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { paHome } from '../paths.js';
import { initCommand } from './init.js';
import {
  PROFILE_NAME_RE,
  appendProfileBlockSync,
  deriveViPort,
  pathsEqual,
  pathsOverlap,
  readMachineIndex,
  readProfileBlockSync,
  spliceVoiceInboxPortSync,
  writeMachineIndex,
  type MachineIndex,
} from '../lib/profiles.js';

const USAGE = [
  'Usage: pa profile <verb> [args]',
  '  pa profile list',
  '  pa profile create <name> --home <abs> [--machine <label>] [--services <csv>]',
  '  pa profile adopt <name> [--home <abs>] [--machine <label>]',
  '  pa profile sync-allowlist --to <name|abs-path> [--from <abs-home>] [--from-file <snapshot.json>]',
  '  pa profile export-allowlist --out <file> [--from <abs-home>]',
].join('\n');

interface FlagParse {
  positional: string[];
  flags: Record<string, string>;
  error?: string;
}

function parseFlags(args: string[], known: Set<string>): FlagParse {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      if (!known.has(a)) return { positional, flags, error: `unknown flag ${a}` };
      if (i + 1 >= args.length) return { positional, flags, error: `missing value for ${a}` };
      flags[a.slice(2)] = args[++i];
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export type HomeDataRepo =
  | { state: 'no-config' }
  | { state: 'unparseable'; error: string }
  | { state: 'ok'; dataRepo?: string };

/**
 * Reads `profile.data_repo` from a home's config.yaml (restructure WP-18;
 * spec §6 discovery: the one fact lives in the home's config, the machine
 * index is NOT extended, OQ-9). Never throws. Mirrors the resolver's reader
 * (roots.ts readDataRepoConfig): independent of `profile.name` validity.
 */
export function readHomeDataRepo(configFile: string): HomeDataRepo {
  let raw: string;
  try {
    raw = readFileSync(configFile, 'utf8');
  } catch {
    return { state: 'no-config' };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (e) {
    return { state: 'unparseable', error: String(e instanceof Error ? e.message : e).split('\n')[0] };
  }
  const block = (parsed as Record<string, unknown> | null)?.['profile'];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return { state: 'ok' };
  const d = (block as Record<string, unknown>)['data_repo'];
  return typeof d === 'string' && d !== '' ? { state: 'ok', dataRepo: d } : { state: 'ok' };
}

/** Roots column cell for one home: `single`, `two-root:<data_repo>`, `?` (unparseable config), `-` (no config). */
export function rootsColumn(home: string): string {
  const r = readHomeDataRepo(join(home, 'config.yaml'));
  if (r.state === 'no-config') return '-';
  if (r.state === 'unparseable') return '?';
  return r.dataRepo ? `two-root:${r.dataRepo}` : 'single';
}

function cmdList(out: (l: string) => void, err: (l: string) => void, args: string[]): number {
  const parsed = parseFlags(args, new Set());
  if (parsed.error || parsed.positional.length > 0) {
    err(USAGE);
    return 2;
  }
  const index = readMachineIndex();
  const home = paHome();
  const homeResolved = resolve(home);
  const names = Object.keys(index.profiles).sort();
  const block = readProfileBlockSync();
  const rows: string[] = [];
  for (const name of names) {
    const e = index.profiles[name];
    const current = pathsEqual(e.paHome, homeResolved) ? '  [current]' : '';
    rows.push(`${name}  ${e.paHome}  ${e.machine}  ${e.viPort === null ? '-' : e.viPort}  ${rootsColumn(e.paHome)}${current}`);
  }
  if (block && index.profiles[block.name] === undefined) {
    rows.push(`${block.name}  ${home}  -  -  ${rootsColumn(home)}  [current, unindexed]`);
  }
  if (rows.length === 0) {
    out('No profiles registered — see \'pa profile create/adopt\'.');
    return 0;
  }
  for (const r of rows) out(r);
  return 0;
}

async function cmdCreate(
  out: (l: string) => void,
  err: (l: string) => void,
  args: string[],
  deps: NonNullable<Parameters<typeof profileCommand>[1]>,
): Promise<number> {
  const parsed = parseFlags(args, new Set(['--home', '--machine', '--services']));
  const name = parsed.positional[0];
  if (parsed.error || !name || parsed.positional.length > 1) {
    err(USAGE);
    return 2;
  }
  if (!PROFILE_NAME_RE.test(name)) {
    err(`profile name "${name}" is invalid — must match ${PROFILE_NAME_RE} (lowercase alnum + dashes, ≤31 chars).`);
    err(USAGE);
    return 2;
  }
  const homeArg = parsed.flags['home'];
  if (!homeArg || !isAbsolute(homeArg)) {
    err(`--home is required and must be an absolute path (got: ${homeArg ?? '(none)'}).`);
    err(USAGE);
    return 2;
  }
  const home = resolve(homeArg);
  const index = readMachineIndex();
  if (index.profiles[name]) {
    err(`profile "${name}" is already registered (home: ${index.profiles[name].paHome}).`);
    return 1;
  }
  for (const [other, e] of Object.entries(index.profiles)) {
    if (pathsOverlap(e.paHome, home)) {
      // overlap = same home, one inside the other, or an aliased spelling —
      // every variant puts one profile inside another's reach.
      err(`the home ${home} overlaps registered profile "${other}" (home: ${e.paHome}) — nesting or aliasing one profile's home inside another's breaks the wall.`);
      return 1;
    }
  }

  // File-level guard (deep-recheck F-A1): the index only covers REGISTERED
  // homes — an unindexed or aliased home that already carries a `profile:`
  // block must refuse BEFORE init/splice run, or create would splice a fresh
  // derived port into a foreign profile's live config and only then die on
  // the duplicate-block guard. Reads the raw text (same /^profile:/m rule as
  // appendProfileBlockSync) so even an INVALID block refuses, never mutates.
  const configFile = join(home, 'config.yaml');
  if (existsSync(configFile) && /^profile:/m.test(readFileSync(configFile, 'utf8'))) {
    err(`the home ${home} already carries a profile: block — it is already a named profile; refusing to create over it.`);
    return 1;
  }

  const prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = home;
  try {
    try {
      if (deps.initFn) await deps.initFn();
      else await initCommand();
    } catch (e) {
      err(`create "${name}" failed during init: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  } finally {
    if (prevPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prevPaHome;
  }

  try {
    // The empty dir IS the isolation wall (contract 4).
    const claudeDir = join(home, 'cli-config', 'claude');
    mkdirSync(claudeDir, { recursive: true });
    const viPort = deriveViPort(name, index);
    spliceVoiceInboxPortSync(configFile, viPort);
    const machine = parsed.flags['machine'] ?? hostname();
    appendProfileBlockSync(configFile, {
      name,
      machine,
      services: parsed.flags['services'] ? parsed.flags['services'].split(',').map((s) => s.trim()).filter((s) => s !== '') : undefined,
      cli_env: { CLAUDE_CONFIG_DIR: claudeDir },
    });
    index.profiles[name] = {
      paHome: home,
      viPort,
      machine,
      createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
    };
    writeMachineIndex(index);
    out(`Profile "${name}" created at ${home}`);
    out(`port: ${viPort}`);
    out(`Next: PA_HOME=${home} pa schedules sync`);
    if (process.platform === 'darwin') out(`       pa svc start voice-inbox`);
    return 0;
  } catch (e) {
    err(`create "${name}" failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function cmdAdopt(
  out: (l: string) => void,
  err: (l: string) => void,
  args: string[],
  deps: NonNullable<Parameters<typeof profileCommand>[1]>,
): number {
  const parsed = parseFlags(args, new Set(['--home', '--machine']));
  const name = parsed.positional[0];
  if (parsed.error || !name || parsed.positional.length > 1) {
    err(USAGE);
    return 2;
  }
  if (!PROFILE_NAME_RE.test(name)) {
    err(`profile name "${name}" is invalid — must match ${PROFILE_NAME_RE} (lowercase alnum + dashes, ≤31 chars).`);
    err(USAGE);
    return 2;
  }
  const home = parsed.flags['home'] ? resolve(parsed.flags['home']) : resolve(paHome());
  const configFile = join(home, 'config.yaml');
  if (!existsSync(configFile)) {
    err(`no config.yaml at ${home} — nothing to adopt (create a profile instead).`);
    return 1;
  }
  const existing = readProfileBlockSync(configFile);
  if (existing) {
    err(`this home is already adopted as profile "${existing.name}" (${configFile} already carries a profile: block).`);
    return 1;
  }
  const index = readMachineIndex();
  if (index.profiles[name]) {
    err(`profile "${name}" is already registered (home: ${index.profiles[name].paHome}).`);
    return 1;
  }
  for (const [other, e] of Object.entries(index.profiles)) {
    if (pathsOverlap(e.paHome, home)) {
      err(`the home ${home} overlaps registered profile "${other}" (home: ${e.paHome}) — remove the index row first if that is stale.`);
      return 1;
    }
  }

  try {
    // The index records the config's OWN voice_inbox.port — adopt NEVER
    // rewrites the live install's port (a missing/absent value is null, not a
    // re-derived port).
    let viPort: number | null = null;
    try {
      const parsedYaml = parseYaml(readFileSync(configFile, 'utf8')) as Record<string, unknown> | null;
      const vi = parsedYaml?.['voice_inbox'];
      if (vi && typeof vi === 'object' && typeof (vi as Record<string, unknown>)['port'] === 'number') {
        viPort = (vi as Record<string, unknown>)['port'] as number;
      }
    } catch { /* unreadable yaml → null; the block append below still fails loud if needed */ }

    const machine = parsed.flags['machine'] ?? hostname();
    // Contract 4: adopt appends NO cli_env — zero behavior change.
    appendProfileBlockSync(configFile, { name, machine });
    index.profiles[name] = {
      paHome: home,
      viPort,
      machine,
      createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
    };
    writeMachineIndex(index);
    out(`Profile "${name}" adopted at ${home}${viPort === null ? '' : ` (port: ${viPort})`}`);
    return 0;
  } catch (e) {
    err(`adopt "${name}" failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

interface SharedAllowlistModule {
  syncSharedAllowlist?: (opts: { toHome: string; fromHome?: string; fromFile?: string }) => Promise<{ written: string; rules: number; identity: number }>;
  exportSharedAllowlist?: (opts: { exportOut: string; fromHome?: string }) => Promise<unknown>;
}

async function cmdAllowlist(
  out: (l: string) => void,
  err: (l: string) => void,
  verb: 'sync-allowlist' | 'export-allowlist',
  args: string[],
  deps: NonNullable<Parameters<typeof profileCommand>[1]>,
): Promise<number> {
  const known = verb === 'sync-allowlist'
    ? new Set(['--to', '--from', '--from-file'])
    : new Set(['--out', '--from']);
  const parsed = parseFlags(args, known);
  if (parsed.error || parsed.positional.length > 0) {
    err(USAGE);
    return 2;
  }
  // Required-flag checks come BEFORE the lazy import: a missing `--to`/`--out`
  // is a usage error (exit 2) even while the WP-04 module is absent — the
  // import failure must not mask argv validation.
  if ((verb === 'sync-allowlist' && !parsed.flags['to']) || (verb === 'export-allowlist' && !parsed.flags['out'])) {
    err(USAGE);
    return 2;
  }
  const fromHome = parsed.flags['from'] ?? paHome();

  let syncFn = deps.syncAllowlistFn;
  let exportFn: SharedAllowlistModule['exportSharedAllowlist'];
  if (!syncFn || verb === 'export-allowlist') {
    // LAZY-IMPORT: WP-04 owns ../lib/shared-allowlist.js — until it exists the
    // verb reports unavailable, never throws. A computed specifier keeps tsc
    // from resolving a module that does not exist yet (CJS dynamic import is
    // legal on Node 22).
    let m: SharedAllowlistModule;
    try {
      const specifier: string = '../lib/shared-allowlist.js';
      m = await import(specifier);
    } catch {
      err(`${verb === 'sync-allowlist' ? 'sync-allowlist' : 'export-allowlist'} is not available in this build`);
      return 1;
    }
    syncFn = syncFn ?? m.syncSharedAllowlist;
    exportFn = m.exportSharedAllowlist;
  }

  if (verb === 'sync-allowlist') {
    const toArg = parsed.flags['to'];
    if (!toArg) {
      err(USAGE);
      return 2;
    }
    if (!syncFn) {
      err('sync-allowlist is not available in this build');
      return 1;
    }
    // Exact index-name match wins; otherwise --to is treated as a path.
    const index = readMachineIndex();
    const entry = index.profiles[toArg];
    const toHome = entry ? entry.paHome : resolve(toArg);
    try {
      const res = await syncFn({ toHome, fromHome, fromFile: parsed.flags['from-file'] });
      out(`Synced shared allowlist → ${res.written} (rules: ${res.rules}, identity: ${res.identity})`);
      return 0;
    } catch (e) {
      // Strict-read throws (absent/malformed source yaml, self-sync refusal)
      // surface as a clean error — never an uncaught stack (deep-recheck F-E).
      err(`sync-allowlist failed: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  const outFile = parsed.flags['out'];
  if (!outFile) {
    err(USAGE);
    return 2;
  }
  if (!exportFn) {
    err('export-allowlist is not available in this build');
    return 1;
  }
  try {
    await exportFn({ exportOut: resolve(outFile), fromHome });
    out(`Exported shared allowlist → ${resolve(outFile)}`);
    return 0;
  } catch (e) {
    err(`export-allowlist failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

export async function profileCommand(
  args: string[] = process.argv.slice(3),
  deps?: {
    initFn?: () => Promise<void>;
    out?: (line: string) => void;
    err?: (line: string) => void;
    now?: () => number;
    syncAllowlistFn?: (opts: { toHome: string; fromHome?: string; fromFile?: string; exportOut?: string }) => Promise<{ written: string; rules: number; identity: number }>;
  },
): Promise<number> {
  const out = deps?.out ?? ((line: string) => console.log(line));
  const err = deps?.err ?? ((line: string) => console.error(line));
  const depsSafe = deps ?? {};
  const verb = args[0];
  const rest = args.slice(1);
  switch (verb) {
    case 'list':
      return cmdList(out, err, rest);
    case 'create':
      return cmdCreate(out, err, rest, depsSafe);
    case 'adopt':
      return cmdAdopt(out, err, rest, depsSafe);
    case 'sync-allowlist':
      return cmdAllowlist(out, err, 'sync-allowlist', rest, depsSafe);
    case 'export-allowlist':
      return cmdAllowlist(out, err, 'export-allowlist', rest, depsSafe);
    default:
      err(USAGE);
      return 2;
  }
}
