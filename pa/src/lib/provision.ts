import { execFile } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { chmod, copyFile, mkdir, readFile, unlink } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { applyAdditive, KeyCollisionError } from './coexistence.js';
import { paHome } from '../paths.js';
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js';
import { gitRemoteUrl, resolveGitWorkflowEnabled } from './git-cadence.js';
import { repoRootFromModule } from './git-root.js';

/** CLI-config home for the ladder's default surfaces (deliberately the user
 *  home, not PA_HOME). */
function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? homedir();
}

/**
 * Capability ladder (Wave C / WP-C3, spec
 * plans/2026-09-17-public-install-package-WAVE-C-SPEC.md §WP-C3 + D11 + D12).
 *
 * `pa init --provision` runs this ladder after scaffolding:
 *   1. discover()  — probe PATH for claude/codex/opencode/devin; probe env for
 *      API keys BY PRESENCE ONLY (values are never read out, never printed).
 *   2. ask()       — one typed question set per found/existing CLI; collision
 *      answers route here from the coexistence engine's KeyCollisionError.
 *      2b. keys-only branch (D12b): only API keys + a provider link, no CLI on
 *          PATH → install a harness that accepts base-URL + key directly.
 *      2c. escape hatch (D12c): every ask ends with "something else? describe
 *          it" — a user-described setup maps to the nearest supported shape;
 *          the user's answer outranks the offered defaults.
 *   3. configure() — wire the chosen set via the WP-C2 coexistence engine
 *      (registered, reversible, additive; never overwrites a user key).
 *   4. preserve ask (C4/D11) — optional copy of the assistant's own changes
 *      via git_workflow.enabled; destination is the USER'S fork opened as a
 *      PR against the public repository, never a direct push.
 *   5. degraded floor — zero workers provisioned: install completes and says
 *      so plainly ("your assistant runs but can't think yet") + how to add a
 *      worker later.
 *
 * Delivery floor: the local-file outbox (~/.pa/outbox/) is created
 * regardless of Telegram; Telegram is configured only if the user opted in.
 *
 * Generated config carries ZERO operator paths: every generated blob passes
 * assertNoOperatorPaths against the A6 placeholder pattern set and — on a
 * machine where the Wave A pattern file exists — the real pattern set (G5
 * re-gate).
 */

/** The four public ladder rows (D2/D7). Operator-private CLIs (agy, zclaude,
 *  kgzclaude, kgqclaude) are deliberately absent — they are not public ladder rows. */
export const LADDER_CLIS = ['claude', 'codex', 'opencode', 'devin'] as const;
export type LadderCli = (typeof LADDER_CLIS)[number];

/** Free tier ordering per D7: opencode first-class, Devin best-effort. */
export const FREE_TIER_ORDER: LadderCli[] = ['opencode', 'devin'];

/** API-key env names probed by presence only — never values. */
export const KEY_ENV_NAMES = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'DEEPSEEK_API_KEY',
  'MISTRAL_API_KEY',
] as const;

export const DEGRADED_FLOOR_MESSAGE = "Your assistant runs but can't think yet";
export const DEGRADED_FLOOR_HINT =
  'No worker CLI was connected, so your assistant can run skills but cannot think yet. ' +
  'To add thinking later: install a CLI such as opencode (free tier) and run `pa init --provision` again.';

export const ESCAPE_HATCH_PROMPT = 'something else? describe it';
export const FORK_PR_NOTE =
  'Preserved changes go to YOUR OWN fork and open a pull request against the public repository ' +
  '(the main branch is gated; contributions arrive as pull requests only).';
export const CANONICAL_ORIGIN_NOTE =
  'This clone points at the canonical framework repo — automatic commits stay off; updates come from your own changes. See docs/DEPLOYMENT.md.';
export const PRESERVE_VIA_NOTE = 'Changes are preserved through the git-workflow skills, never raw git.';
export const OUTBOX_FLOOR_NOTE =
  'Delivery floor: notifications also land as local files under ~/.pa/outbox/ — no Telegram account is required.';

export interface DiscoveredCli {
  name: LadderCli;
  onPath: boolean;
}

export interface Discovery {
  clis: DiscoveredCli[];
  /** API-key env names PRESENT in the environment — names only, never values. */
  keys: string[];
}

export interface ProvisionIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
}

/** A6 placeholder pattern set (spec §1) — the pre-Wave-A stand-in. SHAPE
 *  classes only: this file is public-tracked, so it must never carry a real
 *  operator name — those live in the private operator-identifiers.txt that
 *  loadOperatorPatterns() reads (the G5 re-gate asserts them). */
export const PLACEHOLDER_PATH_PATTERNS: RegExp[] = [
  /D:\\/i,
  /C:\\Users\\/i,
  /\d{9,}/, // chat-id shape: 9 or more consecutive digits
];

/** Load the real Wave A operator pattern set (~/.pa/operator-identifiers.txt,
 *  one Python regex per line, '#' comments). Returns [] when the file is
 *  absent — the placeholder set covers the pre-Wave-A case. NOTE: this reads
 *  the OPERATOR-MACHINE pattern file under the real user home, deliberately
 *  NOT PA_HOME — it is a placement input, not runtime state, and tests run
 *  with PA_HOME pointed at temp dirs. Used by the G5 re-gate; the real set is
 *  a superset of the placeholders by design. */
export function loadOperatorPatterns(path?: string): RegExp[] {
  const file = path ?? join(homeDir(), '.pa', 'operator-identifiers.txt');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      try {
        return new RegExp(line, 'i');
      } catch {
        return null;
      }
    })
    .filter((re): re is RegExp => re !== null);
}

/** Throws on ANY operator-path-shaped substring in generated config text.
 *  `extraPatterns` extends the placeholder set (the real A6 set on re-gate). */
export function assertNoOperatorPaths(text: string, extraPatterns: RegExp[] = []): void {
  for (const re of [...PLACEHOLDER_PATH_PATTERNS, ...extraPatterns]) {
    if (re.test(text)) {
      throw new Error(`generated config contains an operator-path-shaped value (matched ${re.source})`);
    }
  }
}

async function probeOnPath(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cmd, ['--version'], { timeout: 10_000, windowsHide: true }, (err) => {
      // Err absent = found on PATH and ran; ENOENT / non-zero exit / timeout
      // all count as absent — presence on PATH is the only ladder signal.
      resolve(!err);
    });
  });
}

/** Step 1 — discover. Probe PATH for the four ladder CLIs and the environment
 *  for API keys by presence only. Injectable for tests: `probe` and `env`. */
export async function discover(
  probe: (cmd: string) => Promise<boolean> = probeOnPath,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Discovery> {
  const clis = await Promise.all(
    LADDER_CLIS.map(async (name): Promise<DiscoveredCli> => ({ name, onPath: await probe(name) })),
  );
  const keys = KEY_ENV_NAMES.filter((k) => {
    const v = env[k];
    return typeof v === 'string' && v.length > 0;
  });
  return { clis, keys };
}

/** Per-CLI default config surfaces (absolute paths resolved at call time) and
 *  the additive MCP key each registers. The injection seam keeps tests offline
 *  and lets a platform pack override a surface path later. */
export function defaultSurface(cli: LadderCli): string {
  const home = homeDir();
  switch (cli) {
    case 'claude':
      return join(home, '.claude', 'settings.json');
    case 'opencode':
      return join(home, '.config', 'opencode', 'opencode.jsonc');
    case 'codex':
      return join(home, '.codex', 'mcp.json');
    case 'devin':
      return join(home, '.config', 'devin', 'mcp.json');
  }
}

export function defaultMcpEntry(cli: LadderCli): { key: string; value: unknown } {
  const server = { command: 'pa', args: ['mcp', 'serve'] };
  switch (cli) {
    case 'claude':
      return { key: 'mcpServers.pa-mcp', value: server };
    case 'opencode':
      return { key: 'mcp.pa-mcp', value: server };
    case 'codex':
      return { key: 'mcp_servers.pa-mcp', value: server };
    case 'devin':
      return { key: 'mcpServers.pa-mcp', value: server };
  }
}

/** CLIs with a documented in-place hook surface (docs/cli-onboarding.md §B).
 *  opencode's plugin-dir wiring is a filed signpost, not built. */
export const HOOK_CLIS: LadderCli[] = ['claude'];

/** The one launcher every bus hook command goes through (SPEC 3.9). The shell
 *  expands `$HOME` at hook time, so the settings text carries no user path. */
export const BUS_HOOK_LAUNCHER = '$HOME/.claude/hooks/pa-hook.sh';

/** `sh "$HOME/.claude/hooks/pa-hook.sh" <script> <event>` — the only command
 *  shape the bus writes into CLI settings. No generated hook command may
 *  depend on a bare `python`: the launcher resolves the interpreter. */
export function busHookCommand(script: string, event: string): string {
  return `sh "${BUS_HOOK_LAUNCHER}" ${script} ${event}`;
}

/** SPEC 3.9: the five Claude hook entries, appended BESIDE a user's own hooks
 *  (array-append mode). Claude only. `_repoRoot` is accepted for call-site
 *  stability; commands are repo-independent because the launcher finds the
 *  hook directory through `<PA_HOME>/bus/hooks-dir`. */
export function hookEntriesForCli(cli: LadderCli, _repoRoot?: string): Array<{ key: string; value: unknown }> {
  if (!HOOK_CLIS.includes(cli)) return [];
  return [
    {
      key: 'hooks.SessionStart',
      value: [{ hooks: [{ type: 'command', command: busHookCommand('bus-session-start.py', 'SessionStart'), timeout: 10 }] }],
    },
    {
      key: 'hooks.UserPromptSubmit',
      value: [{ hooks: [{ type: 'command', command: busHookCommand('bus-inject-claude.py', 'UserPromptSubmit'), timeout: 10 }] }],
    },
    {
      key: 'hooks.PostToolUse',
      value: [{
        matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash',
        hooks: [{ type: 'command', command: busHookCommand('bus-inject-claude.py', 'PostToolUse'), timeout: 10 }],
      }],
    },
    {
      key: 'hooks.Stop',
      value: [{ hooks: [{ type: 'command', command: busHookCommand('bus-inject-claude.py', 'Stop'), timeout: 20 }] }],
    },
    {
      key: 'hooks.FileChanged',
      value: [{
        hooks: [{ type: 'command', command: busHookCommand('bus-watch-claude.py', 'FileChanged'), asyncRewake: true, timeout: 30 }],
      }],
    },
  ];
}

// ---------------------------------------------------------------------------
// Bus hook launcher + settings installer (SPEC P3)
// ---------------------------------------------------------------------------

const BUS_SCRIPT_RE = /bus-session-start\.py|bus-inject-claude\.py/;
const BUS_ANY_SCRIPT_RE = /bus-session-start\.py|bus-inject-claude\.py|bus-watch-claude\.py/;

interface BusHookPaths {
  recordPath: string;
  launcherPath: string;
  repoLauncher: string;
  hooksDir: string;
  pointerPath: string;
  paHomeAbs: string;
}

function busHookPaths(opts: { repoRoot: string; paHomeDir?: string; homeDir?: string }): BusHookPaths {
  const pa = opts.paHomeDir ?? paHome();
  const home = opts.homeDir ?? homeDir();
  const hooksDir = join(opts.repoRoot, 'pa', 'scripts', 'hooks').replace(/\\/g, '/');
  return {
    recordPath: join(pa, 'bus', 'hooks-dir'),
    launcherPath: join(home, '.claude', 'hooks', 'pa-hook.sh'),
    repoLauncher: join(opts.repoRoot, 'pa', 'scripts', 'hooks', 'pa-hook.sh'),
    hooksDir,
    pointerPath: join(home, '.pa-home'),
    paHomeAbs: pa,
  };
}

async function readOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

/** Write the hooks-dir record, copy the launcher byte-identical (mode 0755) and
 *  write the one-line `~/.pa-home` pointer (ORCHESTRATOR-ANSWERS Q1: the
 *  absolute install home, for sessions that start without PA_HOME). */
export async function ensureBusHookLauncher(opts: {
  repoRoot: string;
  paHomeDir?: string;
  homeDir?: string;
  dryRun?: boolean;
}): Promise<{ recordPath: string; launcherPath: string; recordChanged: boolean; launcherChanged: boolean }> {
  const p = busHookPaths(opts);
  const want = Buffer.from(`${p.hooksDir}\n`, 'utf8');
  const src = await readFile(p.repoLauncher);
  const recordChanged = !(await readOrNull(p.recordPath))?.equals(want);
  const cur = await readOrNull(p.launcherPath);
  const launcherChanged = !cur?.equals(src);
  const pointer = Buffer.from(`${p.paHomeAbs}\n`, 'utf8');
  const pointerChanged = !(await readOrNull(p.pointerPath))?.equals(pointer);
  if (!opts.dryRun) {
    if (recordChanged) {
      await mkdir(dirname(p.recordPath), { recursive: true });
      await writeFileAtomic(p.recordPath, want.toString('utf8'));
    }
    if (launcherChanged) {
      await mkdir(dirname(p.launcherPath), { recursive: true });
      await copyFile(p.repoLauncher, p.launcherPath);
    }
    if (process.platform !== 'win32') await chmod(p.launcherPath, 0o755);
    if (pointerChanged) await writeFileAtomic(p.pointerPath, pointer.toString('utf8'));
  }
  return { recordPath: p.recordPath, launcherPath: p.launcherPath, recordChanged, launcherChanged };
}

type HookObj = { command?: unknown };
type HookGroup = { hooks?: HookObj[] } & Record<string, unknown>;

function commandOf(h: HookObj): string {
  return typeof h?.command === 'string' ? h.command : '';
}

function isLegacyBusCommand(cmd: string): boolean {
  return BUS_SCRIPT_RE.test(cmd) && !cmd.includes('pa-hook.sh');
}

function hooksOf(cfg: Record<string, unknown>, file: string): Record<string, unknown> {
  const h = cfg['hooks'];
  if (h === undefined) return {};
  if (h === null || typeof h !== 'object' || Array.isArray(h)) {
    throw new Error(`${file}: "hooks" is not an object — refusing to edit`);
  }
  return h as Record<string, unknown>;
}

function groupsOf(hooks: Record<string, unknown>, event: string, file: string): HookGroup[] {
  const v = hooks[event];
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${file}: hooks.${event} is not an array — refusing to edit`);
  return v as HookGroup[];
}

function countLegacy(cfg: Record<string, unknown>, file: string): number {
  const hooks = hooksOf(cfg, file);
  let n = 0;
  for (const event of Object.keys(hooks)) {
    for (const g of groupsOf(hooks, event, file)) {
      for (const h of g?.hooks ?? []) if (isLegacyBusCommand(commandOf(h))) n++;
    }
  }
  return n;
}

function stamp(now = new Date()): string {
  const z = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${now.getFullYear()}${z(now.getMonth() + 1)}${z(now.getDate())}${z(now.getHours())}${z(now.getMinutes())}${z(now.getSeconds())}`;
}

async function readSettings(path: string): Promise<{ cfg: Record<string, unknown>; existed: boolean }> {
  const raw = await readOrNull(path);
  if (raw === null) return { cfg: {}, existed: false };
  const text = raw.toString('utf8');
  if (text.trim() === '') return { cfg: {}, existed: true };
  const parsed = JSON.parse(text) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path}: settings root is not an object — refusing to edit`);
  }
  return { cfg: parsed as Record<string, unknown>, existed: true };
}

/** Install the launcher and merge the SPEC 3.9 entries into each settings
 *  file: append the missing entries, remove the legacy per-script hook objects,
 *  leave every unrelated hook and key as it was. A second run changes nothing. */
export async function installBusHooks(opts: {
  repoRoot: string;
  paHomeDir?: string;
  homeDir?: string;
  settingsPaths: string[];
  dryRun?: boolean;
}): Promise<{
  recordPath: string;
  launcherPath: string;
  launcherChanged: boolean;
  settings: Array<{ path: string; added: string[]; removedLegacy: number; backup?: string }>;
}> {
  const home = opts.homeDir ?? homeDir();
  const lr = await ensureBusHookLauncher(opts);
  const wanted = hookEntriesForCli('claude');
  const settings: Array<{ path: string; added: string[]; removedLegacy: number; backup?: string }> = [];
  let stillReferenced = false;

  for (const path of opts.settingsPaths) {
    const { cfg, existed } = await readSettings(path);
    const before = JSON.stringify(cfg);
    const hooks = hooksOf(cfg, path);
    let removedLegacy = 0;

    for (const event of Object.keys(hooks)) {
      const groups = groupsOf(hooks, event, path);
      const kept: HookGroup[] = [];
      const removedBefore = removedLegacy;
      for (const g of groups) {
        const list = Array.isArray(g?.hooks) ? g.hooks : null;
        const legacy = list ? list.filter((h) => isLegacyBusCommand(commandOf(h))) : [];
        if (!list || legacy.length === 0) {
          kept.push(g);
          continue;
        }
        removedLegacy += legacy.length;
        const rest = list.filter((h) => !isLegacyBusCommand(commandOf(h)));
        if (rest.length > 0) kept.push({ ...g, hooks: rest });
      }
      if (removedLegacy > removedBefore) {
        if (kept.length === 0) delete hooks[event];
        else hooks[event] = kept;
      }
    }

    const added: string[] = [];
    for (const entry of wanted) {
      const event = entry.key.split('.')[1];
      const mine = (entry.value as HookGroup[])[0].hooks as HookObj[];
      const cmd = commandOf(mine[0]);
      const groups = groupsOf(hooks, event, path);
      const present = groups.some((g) => (g?.hooks ?? []).some((h) => commandOf(h) === cmd));
      if (present) continue;
      hooks[event] = [...groups, ...(entry.value as HookGroup[])];
      added.push(entry.key);
    }

    cfg['hooks'] = hooks;
    const changed = JSON.stringify(cfg) !== before || !existed;
    let backup: string | undefined;
    if (changed && !opts.dryRun) {
      await mkdir(dirname(path), { recursive: true });
      if (existed) {
        const base = `${path}.bak-pa-bus-${stamp()}`;
        backup = base;
        for (let i = 1; existsSync(backup); i++) backup = `${base}-${i}`;
        await copyFile(path, backup);
      }
      await writeJsonAtomic(path, cfg);
    }
    settings.push({ path, added, removedLegacy, ...(backup ? { backup } : {}) });
    if (countLegacy(cfg, path) > 0) stillReferenced = true;
  }

  if (!opts.dryRun && !stillReferenced) {
    // No processed settings file references a legacy per-script hook any more.
    const old = join(home, '.claude', 'hooks', 'bus-session-start.py');
    await unlink(old).catch(() => {});
  }
  return { recordPath: lr.recordPath, launcherPath: lr.launcherPath, launcherChanged: lr.launcherChanged, settings };
}

/** Read-only status of the bus hook wiring (feeds verify-install). */
export async function busHooksStatus(opts: {
  repoRoot: string;
  paHomeDir?: string;
  homeDir?: string;
  settingsPaths: string[];
  projectSettingsPath?: string;
}): Promise<{
  recordOk: boolean;
  launcherMatches: boolean;
  settings: Array<{ path: string; present: string[]; missing: string[]; legacy: number }>;
  projectDuplicates: string[];
}> {
  const p = busHookPaths(opts);
  const rec = await readOrNull(p.recordPath);
  const recordOk = rec !== null && rec.toString('utf8').split(/\r?\n/)[0] === p.hooksDir;
  const src = await readOrNull(p.repoLauncher);
  const cur = await readOrNull(p.launcherPath);
  const launcherMatches = src !== null && cur !== null && src.equals(cur);

  const wanted = hookEntriesForCli('claude').map((e) => ({
    event: e.key.split('.')[1],
    cmd: commandOf(((e.value as HookGroup[])[0].hooks as HookObj[])[0]),
  }));
  const settings: Array<{ path: string; present: string[]; missing: string[]; legacy: number }> = [];
  for (const path of opts.settingsPaths) {
    const { cfg } = await readSettings(path).catch(() => ({ cfg: {} as Record<string, unknown> }));
    const hooks = hooksOf(cfg, path);
    const present: string[] = [];
    const missing: string[] = [];
    for (const w of wanted) {
      const has = groupsOf(hooks, w.event, path).some((g) => (g?.hooks ?? []).some((h) => commandOf(h) === w.cmd));
      (has ? present : missing).push(w.event);
    }
    settings.push({ path, present, missing, legacy: countLegacy(cfg, path) });
  }

  const projectDuplicates: string[] = [];
  if (opts.projectSettingsPath) {
    const { cfg } = await readSettings(opts.projectSettingsPath).catch(() => ({ cfg: {} as Record<string, unknown> }));
    const hooks = hooksOf(cfg, opts.projectSettingsPath);
    for (const event of Object.keys(hooks)) {
      if (groupsOf(hooks, event, opts.projectSettingsPath).some((g) => (g?.hooks ?? []).some((h) => BUS_ANY_SCRIPT_RE.test(commandOf(h))))) {
        projectDuplicates.push(event);
      }
    }
  }
  return { recordOk, launcherMatches, settings, projectDuplicates };
}

export type ConfigureReason ='accepted-existing' | 'free-tier' | 'keys-only';

export interface ConfigureOutcome {
  ok: boolean;
  detail: string;
}

/** WP-P1: the jev-browser-wingman MCP entry per CLI (§ 3.16, C7). Additive
 *  only — never registered unconditionally, because before npm publish the
 *  command may not exist on PATH (probed by probeWingmanOnPath). */
export function wingmanMcpEntry(cli: LadderCli): { key: string; value: unknown } {
  switch (cli) {
    case 'claude':
      return { key: 'mcpServers.jev-browser-wingman', value: { command: 'jev-browser-wingman', args: ['mcp'] } };
    case 'opencode':
      return { key: 'mcp.jev-browser-wingman', value: { command: 'jev-browser-wingman', args: ['mcp'] } };
    case 'devin':
      return { key: 'mcpServers.jev-browser-wingman', value: { command: 'jev-browser-wingman', args: ['mcp'] } };
    case 'codex':
      return {
        key: 'mcp_servers.jev-browser-wingman',
        value: { command: 'jev-browser-wingman', args: ['mcp'], tool_timeout_sec: 90 },
      };
  }
}

/** Presence-only probe for the wingman command, run through a shell on
 *  win32 because npm-link shims are `.cmd` files that execFile cannot start
 *  directly (C7, mirroring provision.ts:138-146's probeOnPath). */
export async function probeWingmanOnPath(run: typeof execFile = execFile): Promise<boolean> {
  return new Promise((resolve) => {
    run(
      'jev-browser-wingman',
      ['--version'],
      { shell: process.platform === 'win32', windowsHide: true, timeout: 10_000 },
      (err) => resolve(!err),
    );
  });
}

/** Default configure step: additive MCP registration through the WP-C2
 *  coexistence engine (snapshot → additive keys → registry row). A
 *  KeyCollisionError propagates to the caller, which routes it to the ask
 *  flow — never an overwrite. Devin free-tier is best-effort per D7: report,
 *  never block. The wingman entry is added only when probeWingman() finds
 *  the command on PATH; a collision on the wingman key alone retries with
 *  just the pa-mcp entry so an already-registered wingman never blocks
 *  pa-mcp's own registration (C7). */
export async function defaultConfigureCli(
  cli: LadderCli,
  reason: ConfigureReason,
  deps: { probeWingman: () => Promise<boolean>; apply: typeof applyAdditive } = {
    probeWingman: probeWingmanOnPath,
    apply: applyAdditive,
  },
): Promise<ConfigureOutcome> {
  if (reason === 'free-tier' && cli === 'devin') {
    return { ok: false, detail: 'devin CLI not set up — best-effort row skipped (never blocks)' };
  }
  const surface = defaultSurface(cli);
  const paEntry = defaultMcpEntry(cli);
  const wEntry = wingmanMcpEntry(cli);
  const entries = (await deps.probeWingman()) ? [paEntry, wEntry] : [paEntry];
  try {
    const result = await deps.apply(cli, surface, entries);
    return { ok: true, detail: `registered ${result.added.join(', ')} in ${surface}` };
  } catch (err) {
    if (err instanceof KeyCollisionError && err.keys.length === 1 && err.keys[0] === wEntry.key) {
      const result = await deps.apply(cli, surface, [paEntry]);
      return { ok: true, detail: `registered ${result.added.join(', ')} in ${surface}; jev-browser-wingman already registered` };
    }
    throw err;
  }
}

/** D12c: map a user-described setup onto the nearest supported shape. The
 *  description always wins over the offered defaults. */
export type LadderShape =
  | { kind: 'connect'; cli: LadderCli }
  | { kind: 'keys-only' }
  | { kind: 'free-tier'; cli: LadderCli }
  | { kind: 'degraded' };

export function classifyDescription(description: string, keysPresent: boolean): LadderShape {
  const d = description.toLowerCase();
  if (d.includes('opencode')) return { kind: 'free-tier', cli: 'opencode' };
  if (d.includes('devin')) return { kind: 'free-tier', cli: 'devin' };
  for (const cli of LADDER_CLIS) {
    if (d.includes(cli)) return { kind: 'connect', cli };
  }
  if (d.includes('key') || d.includes('api') || d.includes('base url') || d.includes('endpoint')) {
    return { kind: 'keys-only' };
  }
  return keysPresent ? { kind: 'keys-only' } : { kind: 'free-tier', cli: 'opencode' };
}

export interface ProvisionResult {
  state: 'configured' | 'degraded-floor';
  provisioned: LadderCli[];
  /** Collisions surfaced through the ask flow (never overwritten). */
  collisions: { cli: LadderCli; keys: string[] }[];
  gitWorkflow: boolean;
  /** Verbatim transcript of everything printed — test seam (G7 asserts the
   *  degraded-floor message verbatim against this). */
  transcript: string[];
}

export interface ProvisionOptions {
  io: ProvisionIo;
  discovery: Discovery;
  /** Test seam; defaults to the coexistence-engine-backed defaultConfigureCli. */
  configure?: (cli: LadderCli, reason: ConfigureReason) => Promise<ConfigureOutcome>;
  /** Directory the generated config lands in (defaults to PA_HOME). */
  paHomeDir?: string;
  /** Extra operator-path patterns for the generated-config gate (real A6 set
   *  on the Wave-A-complete re-gate). */
  extraPatterns?: RegExp[];
  /** Repo checkout root the hook commands point into (defaults to this
   *  module's repo root). */
  repoRoot?: string;
  /** Test seam for the hook arm; defaults to the coexistence engine's applyAdditive. */
  applyHooks?: typeof applyAdditive;
}

/** One typed question with the escape hatch (D12c) always available. Returns
 *  'yes'/'no' for a plain answer, or the LadderShape the user described. */
async function askWithEscape(
  io: ProvisionIo,
  question: string,
  keysPresent: boolean,
): Promise<'yes' | 'no' | LadderShape> {
  const answer = (await io.ask(`${question} (yes/no, or: ${ESCAPE_HATCH_PROMPT})`)).trim();
  const lowered = answer.toLowerCase();
  if (lowered.startsWith('y')) return 'yes';
  if (lowered.startsWith('n')) return 'no';
  // Anything else — treat the free text as the user's described setup.
  return classifyDescription(answer, keysPresent);
}

/** Run the ladder. Never throws for user-level outcomes — every branch ends in
 *  a state; only programmer/environment errors propagate. */
export async function runProvisionLadder(opts: ProvisionOptions): Promise<ProvisionResult> {
  const io = opts.io;
  const transcript: string[] = [];
  const print = (line: string) => {
    transcript.push(line);
    io.print(line);
  };
  const configure = opts.configure ?? defaultConfigureCli;
  const keysPresent = opts.discovery.keys.length > 0;
  const provisioned: LadderCli[] = [];
  const collisions: ProvisionResult['collisions'] = [];
  let acceptedAny = false;

  const found = opts.discovery.clis.filter((c) => c.onPath);

  /** Configure with the collision rule wired at the call site: a
   *  KeyCollisionError routes to the ask flow — never an overwrite. */
  async function tryConfigure(cli: LadderCli, reason: ConfigureReason): Promise<boolean> {
    try {
      const outcome = await configure(cli, reason);
      if (outcome.ok) {
        provisioned.push(cli);
        acceptedAny = true;
        print(`[+] connected ${cli} (${outcome.detail})`);
        await offerHooks(cli);
        return true;
      }
      print(`[!] ${cli}: ${outcome.detail}`);
      return false;
    } catch (err) {
      if (err instanceof KeyCollisionError) {
        await routeCollision(cli, err);
        return false;
      }
      throw err;
    }
  }

  /** The EXISTING collision ask flow (never an overwrite) — shared by the
   *  MCP registration and the hook arm. */
  async function routeCollision(cli: LadderCli, err: KeyCollisionError): Promise<void> {
    collisions.push({ cli, keys: err.keys });
    print(`PA found existing settings for ${cli} it will not overwrite: ${err.keys.join(', ')}.`);
    const answer = await askWithEscape(
      io,
      'keep your existing settings and skip this connection?',
      keysPresent,
    );
    if (answer === 'yes') {
      print(`[i] kept your ${cli} settings; nothing was changed.`);
    } else if (answer === 'no') {
      print(`[i] skipping ${cli} for now; you can connect it later.`);
    } else {
      await applyShape(answer);
    }
  }

  /** Hook coexistence arm (AI-264 WP-4): after a CLI's MCP registration
   *  succeeds, ask ONCE (plain language, no escape hatch) and on YES append the
   *  CLI's hook entries beside the user's own through the coexistence engine's
   *  array-append mode. A collision routes to the existing ask flow. */
  async function offerHooks(cli: LadderCli): Promise<void> {
    if (!HOOK_CLIS.includes(cli)) return;
    const answer = (await io.ask(
      `may the assistant also notice when you are using ${cli}, so they can work together? (yes/no)`,
    ))
      .trim()
      .toLowerCase();
    if (!answer.startsWith('y')) {
      // No re-run promise: a re-run finds pa already registered, routes to the
      // keep-settings ask, and never reaches this hook ask (deep-recheck 2026-10-30).
      print(`[i] skipped: ${cli} hooks not added.`);
      return;
    }
    const root = opts.repoRoot ?? (await repoRootFromModule(__filename));
    try {
      await ensureBusHookLauncher({ repoRoot: root, paHomeDir: opts.paHomeDir });
      const result = await (opts.applyHooks ?? applyAdditive)(cli, defaultSurface(cli), hookEntriesForCli(cli, root));
      print(`[+] ${cli} hooks added beside yours (${result.added.join(', ')}); undo with \`pa coexistence restore\`.`);
    } catch (err) {
      if (err instanceof KeyCollisionError) {
        await routeCollision(cli, err);
        return;
      }
      throw err;
    }
  }

  async function applyShape(shape: LadderShape): Promise<void> {
    if (shape.kind === 'connect') {
      await tryConfigure(shape.cli, 'accepted-existing');
    } else if (shape.kind === 'keys-only') {
      await keysOnlyBranch();
    } else if (shape.kind === 'free-tier') {
      await provisionFreeTier(shape.cli);
    } else {
      print('[i] keeping the default setup — run `pa init --provision` again any time.');
    }
  }

  // Step 2b — D12b keys-only branch: entry condition is key presence with
  // ZERO configured CLIs accepted.
  async function keysOnlyBranch(): Promise<void> {
    if (provisioned.length > 0) return;
    print('You have an API key but no assistant CLI on PATH. A harness that works directly with a base URL and a key can be set up.');
    const answer = await askWithEscape(io, 'set up opencode as your assistant harness?', keysPresent);
    if (answer === 'yes') {
      await provisionFreeTier('opencode');
    } else if (answer === 'no') {
      print('[i] skipped. Your key stays in your environment; nothing was written.');
    } else {
      await applyShape(answer);
    }
  }

  // Free-tier fallback: opencode first-class, Devin best-effort (D7).
  async function provisionFreeTier(cli: LadderCli): Promise<void> {
    await tryConfigure(cli, cli === 'devin' ? 'free-tier' : 'keys-only');
  }

  // Step 2 — ask about each discovered CLI.
  for (const cli of found) {
    const answer = await askWithEscape(io, `you already use ${cli.name} — may the assistant connect to it?`, keysPresent);
    if (answer === 'yes') {
      await tryConfigure(cli.name, 'accepted-existing');
    } else if (answer === 'no') {
      // declined — nothing to do
    } else {
      // User-described setup outranks the default question (D12c).
      await applyShape(answer);
      break;
    }
  }
  if (!found.length) {
    print('No assistant CLIs found on PATH.');
  }

  // Nothing accepted → keys-only branch (if keys exist), else the free-tier
  // fallback offer: opencode first-class, Devin best-effort.
  if (!acceptedAny && provisioned.length === 0) {
    if (keysPresent) {
      await keysOnlyBranch();
    } else {
      print('No assistant CLIs or API keys found. Free tiers are available:');
      print('  - opencode: free tier, first-class support.');
      print('  - devin:    free tier, best-effort (attempted, never blocks).');
      const answer = await askWithEscape(io, 'provision the free tiers now?', keysPresent);
      if (answer === 'yes') {
        for (const cli of FREE_TIER_ORDER) {
          await provisionFreeTier(cli);
        }
      } else if (answer === 'no') {
        print('[i] skipped free-tier setup.');
      } else {
        await applyShape(answer);
      }
    }
  }

  // Step 4 — preserve ask (C4, D11). Asked once.
  const preserveAnswer = (await io.ask("keep a copy of your assistant's own changes? (yes/no)")).trim().toLowerCase();
  const gitWorkflow = preserveAnswer.startsWith('y');
  if (gitWorkflow) {
    print(PRESERVE_VIA_NOTE);
    // Phase 3 (C9): the fork+PR copy mechanism only applies to a clone of
    // YOUR OWN repo/fork. A canonical-framework origin stays run-only — say
    // so plainly instead of promising a fork PR (init then keeps the
    // scaffold's enabled: false).
    const originUrl = await gitRemoteUrl(process.cwd(), 'origin');
    if (resolveGitWorkflowEnabled(undefined, originUrl).enabled) {
      print(FORK_PR_NOTE);
    } else {
      print(CANONICAL_ORIGIN_NOTE);
    }
  }

  // Delivery floor (D4): the local outbox exists regardless of Telegram.
  const home = opts.paHomeDir ?? paHome();
  mkdirSync(join(home, 'outbox'), { recursive: true });
  print(OUTBOX_FLOOR_NOTE);

  // Step 5 — degraded floor. Loud, plain language; install still completes.
  if (provisioned.length === 0) {
    print(DEGRADED_FLOOR_MESSAGE);
    print(DEGRADED_FLOOR_HINT);
    return { state: 'degraded-floor', provisioned: [], collisions, gitWorkflow, transcript };
  }

  // Generate the worker config for everything provisioned. The generated
  // config carries ZERO operator paths (placeholder set + any re-gate set).
  const config = generateWorkerConfig(provisioned);
  assertNoOperatorPaths(config, opts.extraPatterns ?? []);
  await writeFileAtomic(join(home, 'config.yaml.provisioned'), config);
  print(
    `[+] wrote ${join(home, 'config.yaml.provisioned')} — review it, then merge the workers: block into ~/.pa/config.yaml.`,
  );
  return { state: 'configured', provisioned, collisions, gitWorkflow, transcript };
}

/** Worker rows for the provisioned set. Command values are PATH names — the
 *  config-time resolution emits per-OS command values and never absolute
 *  operator paths. API keys are referenced by env NAME only, never a value. */
export function generateWorkerConfig(provisioned: LadderCli[]): string {
  const rows = provisioned
    .map((name, i) => {
      switch (name) {
        case 'claude':
          return `  - name: claude
    command: claude
    args: ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"]
    input_mode: stdin-json
    output_format: stream-json
    check: claude --version
    priority: ${i + 1}`;
        case 'codex':
          return `  - name: codex
    command: codex
    args: ["exec", "--color", "never", "--json", "-"]
    input_mode: stdin-text
    output_format: stream-json
    check: codex --version
    priority: ${i + 1}`;
        case 'opencode':
          return `  # opencode free tier — reads your API key from the environment
  # (OPENAI_API_KEY / ANTHROPIC_API_KEY or a provider-specific env var).
  # PA never writes your key into this file.
  - name: opencode
    command: opencode
    args: ["run", "{prompt}"]
    input_mode: arg
    output_format: plain-text
    check: opencode --version
    priority: ${i + 1}`;
        case 'devin':
          return `  - name: devin
    command: devin
    args: ["--prompt-file", "{prompt_file}", "-p", "--respect-workspace-trust", "false", "--permission-mode", "dangerous"]
    input_mode: arg
    output_format: plain-text
    check: devin --version
    manual_only: true
    priority: ${i + 1}`;
      }
    })
    .join('\n');
  return `# Generated by 'pa init --provision'. Review before merging into ~/.pa/config.yaml.
# Worker commands resolve from PATH — adjust per platform if a CLI is not on it.
workers:
${rows}
`;
}
