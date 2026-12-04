/**
 * Idle-gate core (phase 2, docs/idle-gate.md). Resolves config, decides
 * run-vs-defer for a `run_when: 'idle'` skill/job, persists the per-skill
 * deferral/release record, and announces a gated start to live agent
 * sessions over the bus.
 *
 * `config.ts` is reached only by dynamic import inside loadResolvedIdleConfig
 * (WP-A instruction); this module never imports operator-activity.ts,
 * notify.ts, scheduler.ts or the maintenance modules.
 */
import { mkdir, readFile } from 'fs/promises';
import { join } from 'path';
import { logsDir } from '../paths.js';
import { writeJsonAtomic } from './atomic-write.js';
import { log } from './log.js';
import { readBusRegistry, readBusCursor, appendBusMessage, BUS_CURSOR_FRESH_MS, type BusRegistry } from './bus-queue.js';
import { busRepoSlug } from './observations.js';
import { isProcessAlive } from '../worker-pids.js';
import { repoRootFromModule } from './git-root.js';
import type { IdleConfig, SkillFrontmatter } from '../types.js';
import {
  DEFAULT_IDLE_AFTER_MINUTES,
  MIN_IDLE_AFTER_MINUTES,
  MAX_IDLE_AFTER_MINUTES,
  DEFAULT_IDLE_DEADLINE_HOURS,
  MAX_IDLE_DEADLINE_HOURS,
} from '../types.js';

export const IDLE_GATE_ENV = 'PA_IDLE_GATE';
export const DEFAULT_IDLE_DEADLINE_MS = DEFAULT_IDLE_DEADLINE_HOURS * 3_600_000;  // 21_600_000
export const MAX_IDLE_DEADLINE_MS = MAX_IDLE_DEADLINE_HOURS * 3_600_000;          // 86_400_000
export const IDLE_PAGE_SLACK_MS = 3_600_000;        // 1 h
export const IDLE_GATE_BUS_FROM_PREFIX = 'pa-idle-gate';
export const SKILL_IDLE_RECORD_FILE = 'idle-gate.json';

export type IdleRunGate = 'idle' | 'deadline';
export interface ResolvedIdleConfig { idleAfterMs: number; deadlineMs: number; inputSource: 'auto' | 'off' }

export function idleGateEnabled(): boolean {
  return process.env[IDLE_GATE_ENV] !== '0';
}

export function resolveIdleConfig(c?: IdleConfig): ResolvedIdleConfig {
  return {
    idleAfterMs: (c?.idle_after_minutes ?? DEFAULT_IDLE_AFTER_MINUTES) * 60_000,
    deadlineMs: (c?.deadline_hours ?? DEFAULT_IDLE_DEADLINE_HOURS) * 3_600_000,
    inputSource: c?.input_source ?? 'auto',
  };
}

export async function loadResolvedIdleConfig(): Promise<ResolvedIdleConfig> {
  try {
    const { loadConfig } = await import('../config.js');
    const cfg = await loadConfig();
    return resolveIdleConfig(cfg.idle);
  } catch {
    return resolveIdleConfig(undefined);
  }
}

export function resolveSkillDeadlineMs(fm: Pick<SkillFrontmatter, 'idle_deadline_hours'>, cfg: ResolvedIdleConfig): number {
  return fm.idle_deadline_hours !== undefined ? fm.idle_deadline_hours * 3_600_000 : cfg.deadlineMs;
}

export function idleGateDecision(args: {
  dueAtMs: number;
  nowMs: number;
  deadlineMs: number;
  activity: { active: boolean; reason: string } | null;
}): { action: 'run'; gate: IdleRunGate; reason: string } | { action: 'defer'; reason: string } {
  if (args.nowMs - args.dueAtMs >= args.deadlineMs) {
    return { action: 'run', gate: 'deadline', reason: 'idle deadline reached' };
  }
  if (args.activity === null) {
    return { action: 'defer', reason: 'unknown: activity not evaluated' };
  }
  if (args.activity.active) {
    return { action: 'defer', reason: args.activity.reason };
  }
  return { action: 'run', gate: 'idle', reason: args.activity.reason };
}

export interface SkillIdleRelease { at: string; gate: IdleRunGate; dueAt: string; deferrals: number; firstDeferredAt: string | null }
export interface SkillIdleRecord {
  version: 1;
  skill: string;
  lastSuccessAt: string | null;
  dueAt: string;
  deadlineAt: string;
  firstDeferredAt: string | null;
  lastDeferredAt: string | null;
  deferrals: number;
  lastReason: string | null;
  lastRelease: SkillIdleRelease | null;
}

export function skillIdleRecordPath(skill: string): string {
  return join(logsDir(), skill, SKILL_IDLE_RECORD_FILE);
}

const warnedUnreadableRecord = new Set<string>();

export async function readSkillIdleRecord(skill: string): Promise<SkillIdleRecord | null> {
  const path = skillIdleRecordPath(skill);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    if (!warnedUnreadableRecord.has(skill)) {
      warnedUnreadableRecord.add(skill);
      log('warn', 'idle-gate', 'unreadable idle-gate record; treating as absent', { skill });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1) throw new Error('bad version');
    return parsed as SkillIdleRecord;
  } catch {
    if (!warnedUnreadableRecord.has(skill)) {
      warnedUnreadableRecord.add(skill);
      log('warn', 'idle-gate', 'unreadable idle-gate record; treating as absent', { skill });
    }
    return null;
  }
}

export async function recordSkillDeferral(
  skill: string,
  a: { lastSuccessAt: string | null; dueAtMs: number; deadlineAtMs: number; reason: string; now: number },
): Promise<{ record: SkillIdleRecord; firstOfEpisode: boolean }> {
  const prev = await readSkillIdleRecord(skill);
  const newEpisode = prev === null || prev.firstDeferredAt === null || prev.lastSuccessAt !== a.lastSuccessAt;
  const nowIso = new Date(a.now).toISOString();
  const record: SkillIdleRecord = {
    version: 1,
    skill,
    lastSuccessAt: a.lastSuccessAt,
    dueAt: new Date(a.dueAtMs).toISOString(),
    deadlineAt: new Date(a.deadlineAtMs).toISOString(),
    firstDeferredAt: newEpisode ? nowIso : prev!.firstDeferredAt,
    lastDeferredAt: nowIso,
    deferrals: newEpisode ? 1 : prev!.deferrals + 1,
    lastReason: a.reason,
    lastRelease: prev?.lastRelease ?? null,
  };
  const path = skillIdleRecordPath(skill);
  await mkdir(join(logsDir(), skill), { recursive: true });
  await writeJsonAtomic(path, record, { spaces: 2 });
  return { record, firstOfEpisode: newEpisode };
}

export async function recordSkillRelease(
  skill: string,
  a: { lastSuccessAt: string | null; dueAtMs: number; deadlineAtMs: number; gate: IdleRunGate; now: number },
): Promise<SkillIdleRecord> {
  const prev = await readSkillIdleRecord(skill);
  const open = prev !== null && openSkillDeferral(prev, a.lastSuccessAt);
  const nowIso = new Date(a.now).toISOString();
  const dueAtIso = new Date(a.dueAtMs).toISOString();
  const record: SkillIdleRecord = {
    version: 1,
    skill,
    lastSuccessAt: a.lastSuccessAt,
    dueAt: dueAtIso,
    deadlineAt: new Date(a.deadlineAtMs).toISOString(),
    firstDeferredAt: null,
    lastDeferredAt: null,
    deferrals: 0,
    lastReason: null,
    lastRelease: {
      at: nowIso,
      gate: a.gate,
      dueAt: dueAtIso,
      deferrals: open ? prev!.deferrals : 0,
      firstDeferredAt: open ? prev!.firstDeferredAt : null,
    },
  };
  const path = skillIdleRecordPath(skill);
  await mkdir(join(logsDir(), skill), { recursive: true });
  await writeJsonAtomic(path, record, { spaces: 2 });
  return record;
}

export function openSkillDeferral(rec: SkillIdleRecord, lastSuccessAt: string | null): boolean {
  return rec.firstDeferredAt !== null && rec.lastSuccessAt === lastSuccessAt;
}

export function releasedForDue(rec: SkillIdleRecord | null, lastSuccessAt: string | null, dueAtMs: number): IdleRunGate | null {
  if (!rec?.lastRelease) return null;
  if (rec.lastSuccessAt !== lastSuccessAt) return null;
  if (rec.lastRelease.dueAt !== new Date(dueAtMs).toISOString()) return null;
  return rec.lastRelease.gate;
}

export function formatSkillIdleNote(
  fm: Pick<SkillFrontmatter, 'run_when'>,
  rec: SkillIdleRecord | null,
  lastSuccessAt: string | null,
  gateEnabled: boolean,
): string {
  if (fm.run_when !== 'idle') return '';
  if (!gateEnabled) return '  [idle-gated; gate off]';
  if (rec && openSkillDeferral(rec, lastSuccessAt)) {
    return `  [idle-gated; deferred since ${rec.firstDeferredAt}; runs by ${rec.deadlineAt}]`;
  }
  if (rec?.lastRelease) {
    return `  [idle-gated; last released ${rec.lastRelease.at} ${rec.lastRelease.gate === 'deadline' ? 'at deadline' : '(operator idle)'}]`;
  }
  return '  [idle-gated]';
}

export interface GatedStartAnnouncement { kind: 'skill' | 'job'; name: string; gate: IdleRunGate; holds: string[]; now?: number }
export interface AnnounceDeps {
  readBusRegistryFn?: () => Promise<BusRegistry>;
  readBusCursorFn?: (addr: string) => Promise<{ last_event_at?: string } | null>;
  isProcessAliveFn?: (pid: number) => boolean;
  appendBusMessageFn?: (m: { from: string; to: string; body: unknown }) => Promise<unknown>;
  repoRootFn?: () => Promise<string>;
}

export function idleGateFromAddress(repoRoot: string): string {
  return `${IDLE_GATE_BUS_FROM_PREFIX}@${busRepoSlug(repoRoot)}`.slice(0, 64);
}

export function formatGatedStartBody(a: GatedStartAnnouncement & { now: number }): string {
  const what = a.kind === 'skill' ? 'Skill' : 'Maintenance job';
  const why = a.gate === 'idle' ? 'the operator is idle' : 'its idle deadline passed, so it runs while sessions are active';
  const holds = a.holds.length > 0 ? a.holds.join('; ') : '(not declared)';
  return `[pa idle gate] ${what} "${a.name}" started at ${new Date(a.now).toISOString()} because ${why}. It may write: ${holds}. Its repo edits are published as awareness (\`pa claims\` lists them). If you are editing the same files, finish or pause those edits; no reply is needed.`;
}

export async function announceGatedStart(a: GatedStartAnnouncement, deps: AnnounceDeps = {}): Promise<{ sent: number; failed: number }> {
  const readBusRegistryFn = deps.readBusRegistryFn ?? readBusRegistry;
  const readBusCursorFn = deps.readBusCursorFn ?? readBusCursor;
  const isProcessAliveFn = deps.isProcessAliveFn ?? isProcessAlive;
  const appendBusMessageFn = deps.appendBusMessageFn ?? ((m) => appendBusMessage(m as any));
  const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));

  const now = a.now ?? Date.now();
  try {
    const registry = await readBusRegistryFn();
    const recipients: string[] = [];
    for (const [addr, entry] of Object.entries(registry)) {
      if (!entry.capabilities.some((c) => c === 'hooks' || c === 'acp')) continue;
      if (typeof entry.pid !== 'number' || !isProcessAliveFn(entry.pid)) continue;
      const cursor = await readBusCursorFn(addr);
      const t = Date.parse(cursor?.last_event_at ?? '');
      if (Number.isFinite(t) && now - t < BUS_CURSOR_FRESH_MS) recipients.push(addr);
    }
    const from = idleGateFromAddress(await repoRootFn());
    let sent = 0;
    let failed = 0;
    for (const to of recipients) {
      try {
        await appendBusMessageFn({ from, to, body: formatGatedStartBody({ ...a, now }) });
        sent++;
      } catch {
        failed++;
      }
    }
    if (sent + failed > 0) {
      log('info', 'idle-gate', 'announced gated start', { kind: a.kind, name: a.name, gate: a.gate, sent, failed });
    }
    return { sent, failed };
  } catch (err: any) {
    log('warn', 'idle-gate', 'announceGatedStart failed', { error: err?.message ?? String(err) });
    return { sent: 0, failed: 0 };
  }
}
