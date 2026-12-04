import { exec, execFile } from 'child_process';
import { existsSync, statSync } from 'fs';
import { delimiter, join } from 'path';
import { arch, cpus, platform, release, totalmem } from 'os';
import { paHome } from '../paths.js';
import { repoRootFromModule } from '../lib/git-root.js';
import { listForDoctor, type CoexistenceEntrySummary } from '../lib/coexistence.js';
import { integrationsForDoctor, type IntegrationDoctorEntry } from '../lib/integrations/store.js';
import { resolveChannels } from '../lib/channels.js';
import { channelSecretRequirements } from '../lib/bot-mode.js';
import { resolveRoots, ProfileRootError, type ResolveOpts } from '../lib/roots.js';
import { pathsEqual } from '../lib/profiles.js';
import { readHomeDataRepo } from './profile.js';
import { homedir } from 'os';

/**
 * `pa doctor [--json] [--text]` — detect and emit a machine profile as JSON
 * (default) or a human table (--text). Read-only: every probe only reads or
 * spawns a version/help query; nothing on this machine is written.
 *
 * Probe contract: every probe is individually wrapped and degrades to
 * 'unknown'/false — a probe failure NEVER throws and never fails the command.
 * Total runtime is bounded well under 30 s (slow probes carry their own
 * timeouts and the independent ones run concurrently).
 *
 * Generalization substrate: downstream tooling keys off `derivedProfile`
 * (resourceClass / diskClass / suggestedSerializeSuites) instead of re-poking
 * the OS, so the thresholds live HERE as named constants.
 */

export type SsdLikely = boolean | 'unknown';
export type SchedulerBackend = 'task-scheduler' | 'cron' | 'launchd' | 'unknown';
export type ResourceClass = 'low' | 'mid' | 'high';
export type DiskClass = 'hdd' | 'ssd' | 'unknown';

export interface DiskEntry {
  mount: string;
  gb: number;
  /** Machine-level conservative spindle evidence (see machineDiskVerdict):
   *  true = confirmed non-rotational media, false = a rotational disk IS
   *  present, 'unknown' = could not tell. On non-Windows this is always
   *  'unknown' (the rotational flag comes from Get-PhysicalDisk). */
  ssdLikely: SsdLikely;
}

export interface WorkerEntry {
  name: string;
  available: boolean;
  version?: string;
}

export interface ProbeResults {
  os: { platform: string; release: string; arch: string };
  shell: { powershell: boolean; pwsh: boolean; bash: boolean };
  cpus: number;
  memTotalBytes: number;
  disk: DiskEntry[];
  paHome: string;
  paths: { repoRoot: string; nodeVersion: string };
  schedulerBackend: SchedulerBackend;
  workers: WorkerEntry[];
  /** Entries PA wrote to the user's CLI configs per the coexistence registry
   *  (Wave C WP-C2). Empty on a machine PA has not modified; a registry read
   *  failure degrades to [] (probe-degrades-to-unknown contract). */
  coexistence: CoexistenceEntrySummary[];
  /** Installed integration packages with their RECORDED health (installed.json);
   *  doctor never runs package code. Absent or [] when nothing is installed. */
  integrations?: IntegrationDoctorEntry[];
  /** Channel posture (channel wave W5, D14; pwa-only posture since the
   *  telegram-elimination wave, WP-06): resolved mint channel and the secrets
   *  matrix posture (exactly PA_OPERATOR_USER_ID). Posture only — `pa health`
   *  carries the verdicts. 'unknown' when config/secrets can't be read (the
   *  probe-degrades contract); absent on profiles built before the field
   *  existed. */
  channels?: ChannelPosture;
}

export interface ChannelPosture {
  pwaEnabled: boolean | 'unknown';
  mintChannel: string;
  /** The post-excision matrix (WP-06); empty when the posture is unknown. */
  secrets: Array<{ name: string; required: boolean; present: boolean }>;
}

export interface DerivedProfile {
  resourceClass: ResourceClass;
  diskClass: DiskClass;
  suggestedSerializeSuites: boolean;
}

export type MachineProfile = ProbeResults & { derivedProfile: DerivedProfile };

// resourceClass thresholds (cpus/mem). Deliberate named constants, not knobs:
// doctor is read-only detection and downstream consumers key off the CLASS,
// not the raw numbers.
const LOW_CPUS = 2;
const LOW_MEM_BYTES = 4 * 1024 ** 3;
const HIGH_CPUS = 8;
const HIGH_MEM_BYTES = 16 * 1024 ** 3;

export function resourceClassFor(cpuCount: number, memTotalBytes: number): ResourceClass {
  if (cpuCount <= LOW_CPUS || memTotalBytes <= LOW_MEM_BYTES) return 'low';
  if (cpuCount >= HIGH_CPUS && memTotalBytes >= HIGH_MEM_BYTES) return 'high';
  return 'mid';
}

/**
 * Machine-level disk class from per-mount spindle evidence. One CONFIRMED
 * rotational disk anywhere => 'hdd' (the machine has a spindle, whatever else
 * it has); all mounts confirmed non-rotational => 'ssd'; otherwise (nothing
 * probed, probe failed, or only partial evidence) => 'unknown'.
 */
export function diskClassFor(disk: DiskEntry[]): DiskClass {
  if (disk.length === 0) return 'unknown';
  if (disk.some((d) => d.ssdLikely === false)) return 'hdd';
  if (disk.every((d) => d.ssdLikely === true)) return 'ssd';
  return 'unknown';
}

export function deriveProfile(p: ProbeResults): DerivedProfile {
  const diskClass = diskClassFor(p.disk);
  return {
    resourceClass: resourceClassFor(p.cpus, p.memTotalBytes),
    diskClass,
    suggestedSerializeSuites: diskClass === 'hdd',
  };
}

export function buildProfile(p: ProbeResults): MachineProfile {
  return { ...p, derivedProfile: deriveProfile(p) };
}

// ---------------------------------------------------------------------------
// Probe plumbing
// ---------------------------------------------------------------------------

const WORKER_PROBE_TIMEOUT_MS = 5000;
// The physical-disk probe loads PowerShell's Storage module — cold starts
// measured 3 s standalone but >10 s on a busy machine, so this is the one
// probe with a retry (2x this budget = 24 s, still inside the 30 s command cap).
const DISK_PROBE_TIMEOUT_MS = 12000;

// Fallback fleet when config has no workers (the historic four, in
// failover-chain order). WP-E2: the live list derives from config `workers:`.
const FLEET_CLIS = ['claude', 'zclaude', 'agy', 'codex'] as const;

/** The CLI names doctor probes: config `workers:` names in config order
 *  (deduped; malformed rows skipped); the historic four when config carries
 *  none — fail-open, so an unreadable config never empties the report. */
export function fleetClisFromConfig(config: unknown): string[] {
  const rows = (config as { workers?: unknown } | null | undefined)?.workers;
  const names: string[] = [];
  if (Array.isArray(rows)) {
    for (const r of rows) {
      const n = (r as { name?: unknown } | null)?.name;
      if (typeof n === 'string' && n.trim() && !names.includes(n.trim())) names.push(n.trim());
    }
  }
  return names.length > 0 ? names : [...FLEET_CLIS];
}

interface ProbeOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Shell-routed probe (resolves .cmd shims on Windows). Resolves, never
 *  rejects; `ok` is the child's exit status under the timeout. */
function shellProbe(command: string, timeoutMs: number): Promise<ProbeOutput> {
  return new Promise((resolve) => {
    exec(command, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
}

/** Direct argv probe (no cmd.exe layer, so no quoting hazards). Resolves,
 *  never rejects. */
function toolProbe(cmd: string, args: string[], timeoutMs: number): Promise<ProbeOutput> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
}

// PATH scan for tool availability — no spawns, so shell/scheduler probes are
// effectively free. Well-known Windows locations cover tools installed but
// not on PATH.
const WIN_KNOWN_TOOLS: Record<string, string> = {
  powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  schtasks: 'C:\\Windows\\System32\\schtasks.exe',
  bash: 'C:\\Program Files\\Git\\bin\\bash.exe',
};

function findOnPath(name: string): string | null {
  const pathVar = process.env.PATH || process.env.Path || '';
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not here — keep scanning
      }
    }
  }
  return null;
}

function toolAvailable(name: string): boolean {
  if (findOnPath(name) !== null) return true;
  const known = process.platform === 'win32' ? WIN_KNOWN_TOOLS[name] : undefined;
  return known !== undefined && existsSync(known);
}

function probeShells(): ProbeResults['shell'] {
  return {
    powershell: toolAvailable('powershell'),
    pwsh: toolAvailable('pwsh'),
    bash: toolAvailable('bash'),
  };
}

function detectSchedulerBackend(): SchedulerBackend {
  switch (process.platform) {
    case 'win32':
      return toolAvailable('schtasks') ? 'task-scheduler' : 'unknown';
    case 'darwin':
      return (existsSync('/bin/launchctl') || existsSync('/sbin/launchd')) ? 'launchd' : 'unknown';
    default:
      return toolAvailable('crontab') ? 'cron' : 'unknown';
  }
}

// The Telegram direct-reachability probe (WP-06 tombstone, api.telegram.org
// HEAD) died with the bot at WP-12 — there is no bot left to reach.

/** Probe one fleet CLI via `<cli> --version`. available = exit 0 AND a
 *  non-empty version line (stdout first, stderr as fallback — some CLIs print
 *  the version there). */
async function probeWorker(name: string, timeoutMs: number): Promise<WorkerEntry> {
  try {
    const r = await shellProbe(`${name} --version`, timeoutMs);
    const raw = r.stdout.trim() || r.stderr.trim();
    const version = raw.split(/\r?\n/)[0]?.trim() ?? '';
    if (r.ok && version.length > 0) return { name, available: true, version };
    return { name, available: false };
  } catch {
    return { name, available: false };
  }
}

async function probeWorkers(timeoutMs = WORKER_PROBE_TIMEOUT_MS): Promise<WorkerEntry[]> {
  // Parallel: the fleet's worst case then costs ONE timeout, not N.
  let config: unknown;
  try {
    const { loadConfig } = await import('../config.js');
    config = await loadConfig();
  } catch { /* unreadable config => historic four */ }
  return Promise.all(fleetClisFromConfig(config).map((name) => probeWorker(name, timeoutMs)));
}

// --- disk probes -----------------------------------------------------------

interface MountSize {
  mount: string;
  gb: number;
}

/** Physical-disk spindle evidence, one entry per physical disk:
 *  spindle = rotational media confirmed; ssd = non-rotational confirmed;
 *  both false = the drive reported neither (USB/unspecified media). */
interface PhysicalVerdict {
  spindle: boolean;
  ssd: boolean;
}

/**
 * Conservative MACHINE-level verdict from per-physical-disk evidence:
 * any rotational disk => 'hdd'; else any confirmed SSD/NVMe => 'ssd';
 * else 'unknown'. This verdict is what each MOUNT's ssdLikely reports —
 * doctor does not map volumes to platters, so a mixed machine reads
 * honestly as 'hdd' (spindle present) rather than guessing per letter.
 */
function machineDiskVerdict(entries: PhysicalVerdict[]): DiskClass {
  if (entries.length === 0) return 'unknown';
  if (entries.some((e) => e.spindle)) return 'hdd';
  if (entries.some((e) => e.ssd)) return 'ssd';
  return 'unknown';
}

function parseJsonArray<T>(raw: string): T[] {
  const parsed: unknown = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed as T[];
  if (parsed !== null && typeof parsed === 'object') return [parsed as T];
  return [];
}

async function probeWindowsMounts(timeoutMs: number): Promise<MountSize[]> {
  try {
    const r = await toolProbe(
      'powershell',
      ['-NoProfile', '-Command',
        '@(Get-CimInstance Win32_LogicalDisk -Filter \'DriveType=3\' | Select-Object DeviceID,Size) | ConvertTo-Json -Compress'],
      timeoutMs
    );
    if (!r.ok) return [];
    const rows = parseJsonArray<{ DeviceID?: string; Size?: string | number }>(r.stdout);
    const out: MountSize[] = [];
    for (const row of rows) {
      if (!row.DeviceID) continue;
      const bytes = Number(row.Size);
      if (!Number.isFinite(bytes) || bytes <= 0) continue;
      out.push({ mount: row.DeviceID.endsWith('\\') ? row.DeviceID : row.DeviceID + '\\', gb: Math.round(bytes / 2 ** 30) });
    }
    return out;
  } catch {
    return [];
  }
}

async function probeWindowsPhysicalVerdict(timeoutMs: number): Promise<PhysicalVerdict[]> {
  // MediaType arrives as the enum name OR its number depending on
  // PowerShell/CIM version, so both spellings are matched. SpindleSpeed is
  // RPM: >0 (and not the unknown sentinel) = rotational; 0 = non-rotational.
  try {
    const r = await toolProbe(
      'powershell',
      ['-NoProfile', '-Command',
        '@(Get-PhysicalDisk | ForEach-Object { ' +
        '$mt = $_.MediaType; $rpm = $_.SpindleSpeed; $bt = $_.BusType; ' +
        '$rpmUnknown = ($rpm -eq [uint64]::MaxValue); ' +
        '$spindle = (($mt -eq \'HDD\') -or ($mt -eq 3) -or (($rpm -gt 0) -and (-not $rpmUnknown))); ' +
        '$ssd = (($mt -eq \'SSD\') -or ($mt -eq 4) -or ($bt -eq \'NVMe\') -or (($rpm -eq 0) -and ($mt -ne \'HDD\') -and ($mt -ne 3))); ' +
        '[pscustomobject]@{ spindle = [bool]$spindle; ssd = [bool]$ssd } }) ' +
        '| ConvertTo-Json -Compress'],
      timeoutMs
    );
    if (!r.ok) return [];
    return parseJsonArray<PhysicalVerdict>(r.stdout).map((e) => ({
      spindle: e.spindle === true,
      ssd: e.ssd === true,
    }));
  } catch {
    return [];
  }
}

async function probeUnixMounts(timeoutMs: number): Promise<MountSize[]> {
  try {
    const r = await toolProbe('df', ['-P', '-k'], timeoutMs);
    if (!r.ok) return [];
    const out: MountSize[] = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      if (!line.startsWith('/')) continue; // real filesystems only
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const kb = Number(parts[1]);
      if (!Number.isFinite(kb) || kb <= 0) continue;
      out.push({ mount: parts.slice(5).join(' '), gb: Math.round(kb / 2 ** 20) });
    }
    return out;
  } catch {
    return [];
  }
}

/** Channel posture probe (W5, D14; pwa-only since WP-06): resolves the
 *  `channels:` block and checks each matrix secret's presence
 *  (PA_OPERATOR_USER_ID by the principal's env→secrets.env order). Every leg
 *  is individually wrapped — an unreadable config or secrets file degrades
 *  fields to 'unknown', never throws. */
async function probeChannelPosture(): Promise<ChannelPosture> {
  const unknown: ChannelPosture = {
    pwaEnabled: 'unknown', mintChannel: 'unknown', secrets: [],
  };
  let channels;
  try {
    const { loadConfig } = await import('../config.js');
    channels = resolveChannels((await loadConfig()).channels);
  } catch {
    return unknown;
  }
  let secrets: Record<string, string> = {};
  try {
    const { loadSecrets } = await import('../secrets.js');
    secrets = await loadSecrets();
  } catch { /* empty is fine — presence just reads false */ }
  const present = (name: string): boolean =>
    name === 'PA_OPERATOR_USER_ID'
      ? Boolean(process.env.PA_OPERATOR_USER_ID || secrets[name])
      : Boolean(secrets[name]);
  return {
    pwaEnabled: channels.pwa.enabled,
    mintChannel: channels.default_mint_channel,
    secrets: channelSecretRequirements().map((r) => ({
      name: r.name, required: r.required, present: present(r.name),
    })),
  };
}

async function probeDisks(timeoutMs = DISK_PROBE_TIMEOUT_MS): Promise<DiskEntry[]> {
  if (process.platform === 'win32') {
    const [mounts, phys] = await Promise.all([
      probeWindowsMounts(timeoutMs),
      (async (): Promise<PhysicalVerdict[]> => {
        const first = await probeWindowsPhysicalVerdict(timeoutMs);
        if (first.length > 0) return first;
        // Cold Storage-module enumeration loses to its own timeout on a busy
        // machine (observed: >10 s under concurrent load, 3 s standalone).
        return probeWindowsPhysicalVerdict(timeoutMs);
      })(),
    ]);
    const verdict = machineDiskVerdict(phys);
    const ssdLikely: SsdLikely = verdict === 'hdd' ? false : verdict === 'ssd' ? true : 'unknown';
    return mounts.map((m) => ({ ...m, ssdLikely }));
  }
  const mounts = await probeUnixMounts(timeoutMs);
  return mounts.map((m) => ({ ...m, ssdLikely: 'unknown' }));
}

// ---------------------------------------------------------------------------
// Collection + rendering
// ---------------------------------------------------------------------------

/** Run every probe (independent ones concurrently) and assemble the raw
 *  ProbeResults. No derived fields here — that is buildProfile's job. */
export async function collectProbes(): Promise<ProbeResults> {
  const [repoRoot, disk, workers] = await Promise.all([
    (async (): Promise<string> => {
      try {
        return await repoRootFromModule(__filename);
      } catch {
        return 'unknown';
      }
    })(),
    probeDisks(),
    probeWorkers(),
  ]);
  return {
    os: { platform: platform(), release: release(), arch: arch() },
    shell: probeShells(),
    cpus: cpus().length,
    memTotalBytes: totalmem(),
    disk,
    paHome: paHome(),
    paths: { repoRoot, nodeVersion: process.version },
    schedulerBackend: detectSchedulerBackend(),
    workers,
    coexistence: await listForDoctor(),
    integrations: await integrationsForDoctor(),
    channels: await probeChannelPosture(),
  };
}

/**
 * `roots` check lines (restructure WP-18, spec §5.3 R3 / §6). Always one
 * PASS|FAIL line; plus optional WARN lines:
 *   roots: PASS mode=<single|two-root> framework=<F>[ profile=<P> source=<env|config>]
 *   roots: FAIL <CODE>: <detail>
 *   roots: WARN env PA_PROFILE_ROOT overrides profile.data_repo   (R3: both set and different)
 *   roots: WARN config.yaml unparseable (<error>); profile.data_repo ignored  (WP-10 open item)
 * Never throws; read-only.
 */
export async function rootsCheckLines(opts: ResolveOpts & { modulePath?: string } = {}): Promise<string[]> {
  const env = opts.env ?? process.env;
  const configFile = opts.configPath ?? join(env.PA_HOME || join(homedir(), '.pa'), 'config.yaml');
  const lines: string[] = [];
  const cfg = readHomeDataRepo(configFile);
  if (cfg.state === 'unparseable') {
    lines.push(`roots: WARN config.yaml unparseable (${cfg.error}); profile.data_repo ignored`);
  }
  const envVal = env.PA_PROFILE_ROOT;
  if (cfg.state === 'ok' && cfg.dataRepo !== undefined && envVal !== undefined && envVal !== '') {
    const expanded = cfg.dataRepo === '~' ? homedir()
      : /^~[\\/]/.test(cfg.dataRepo) ? join(homedir(), cfg.dataRepo.slice(2)) : cfg.dataRepo;
    if (!pathsEqual(envVal, expanded)) lines.push('roots: WARN env PA_PROFILE_ROOT overrides profile.data_repo');
  }
  try {
    const r = await resolveRoots(opts.modulePath ?? __filename, { env, configPath: configFile });
    lines.unshift(r.mode === 'single'
      ? `roots: PASS mode=single framework=${r.framework}`
      : `roots: PASS mode=two-root framework=${r.framework} profile=${r.profile} source=${r.source}`);
  } catch (e) {
    const msg = e instanceof ProfileRootError ? e.message : `ROOTS_UNRESOLVED: ${e instanceof Error ? e.message : String(e)}`;
    lines.unshift(`roots: FAIL ${msg}`);
  }
  return lines;
}

export function renderText(p: MachineProfile, rootsLines: string[] = []): string {
  const lines: string[] = [];
  lines.push('pa doctor — machine profile');
  lines.push(`os         ${p.os.platform} ${p.os.release} ${p.os.arch}`);
  lines.push(`shell      powershell=${p.shell.powershell ? 'yes' : 'no'} pwsh=${p.shell.pwsh ? 'yes' : 'no'} bash=${p.shell.bash ? 'yes' : 'no'}`);
  lines.push(`cpu/mem    ${p.cpus} cpus, ${p.memTotalBytes} bytes (${(p.memTotalBytes / 2 ** 30).toFixed(1)} GB)`);
  if (p.disk.length === 0) {
    lines.push('disk       (none detected)');
  } else {
    for (const d of p.disk) lines.push(`disk       ${d.mount} ${d.gb} GB ssdLikely=${d.ssdLikely}`);
  }
  lines.push(`paHome     ${p.paHome}`);
  lines.push(`paths      repoRoot=${p.paths.repoRoot} node=${p.paths.nodeVersion}`);
  lines.push(`scheduler  ${p.schedulerBackend}`);
  for (const l of rootsLines) lines.push(l);
  // Channel wave W5, D14: three posture lines, no verdicts — `pa health`
  // carries the verdict logic; doctor reports the resolved posture only.
  const ch = p.channels;
  if (ch) {
    const secretsSummary = ch.secrets.length === 0
      ? 'unknown'
      : ch.secrets.map((s) => `${s.name} ${s.present ? 'present' : 'missing'}${s.required ? '' : ' (optional)'}`).join(', ');
    lines.push('channels:');
    lines.push(`  pwa: enabled=${ch.pwaEnabled}; mint channel: ${ch.mintChannel}; secrets: ${secretsSummary}`);
  }
  for (const w of p.workers) {
    lines.push(`worker     ${w.name}: ${w.available ? `available${w.version ? ` (${w.version})` : ''}` : 'unavailable'}`);
  }
  for (const c of p.coexistence ?? []) {
    lines.push(`coexist    ${c.cli} ${c.id} addedKeys=${c.addedKeys.join(',') || '(none)'}`);
  }
  for (const i of p.integrations ?? []) {
    lines.push(`integ      ${i.name} ${i.status} ref=${i.ref.slice(0, 7)} checked=${i.checkedAt} warnings=${i.warnings.join(',') || 'none'}`);
  }
  lines.push(`derived    resourceClass=${p.derivedProfile.resourceClass} diskClass=${p.derivedProfile.diskClass} suggestedSerializeSuites=${p.derivedProfile.suggestedSerializeSuites}`);
  return lines.join('\n');
}

/** `pa doctor [--json] [--text]` — JSON is the default output; --json is
 *  accepted explicitly for symmetry with other pa commands. Read-only. */
export async function doctorCommand(args: string[] = []): Promise<void> {
  const profile = buildProfile(await collectProbes());
  if (args.includes('--text')) {
    console.log(renderText(profile, await rootsCheckLines()));
    return;
  }
  console.log(JSON.stringify(profile, null, 2));
}
