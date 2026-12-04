import { randomBytes } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../../paths.js';
import { dictationRoot, readDictationRecord } from '../../dictation-records.js';
import { DICTATION_APP_PROFILES } from '../../dictation-cleanup.js';
import { saveDraft } from '../../../drafts.js';
import type { DraftProposal } from '../../../types.js';
import type { MaintenanceJob } from '../types.js';

const DAY = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 7;
const PROPOSAL_THRESHOLD = 3;
const STATE_FILE = 'dictation-app-profile-review-state.json';

export interface DictationAppProfileDeps {
  readFileSync?: typeof readFileSync;
  readdirSync?: typeof readdirSync;
  statSync?: typeof statSync;
  writeFileSync?: typeof writeFileSync;
  unlinkSync?: typeof unlinkSync;
  now?: number;
  paHome?: typeof paHome;
  dictationRoot?: typeof dictationRoot;
  readDictationRecord?: typeof readDictationRecord;
  saveDraft?: typeof saveDraft;
}

interface AppProfileEntry {
  app: string;
  count: number;
  hasProfile: boolean;
  cleanup: Record<string, number>;
}

interface AppProfileReport {
  generated_at: string;
  window_days: number;
  apps: AppProfileEntry[];
  proposed: string[];
}

interface AppProfileState {
  last_proposed: string[];
  generated_at: string;
}

function writeAtomic(path: string, data: string): void {
  const tmpPath = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data, 'utf8');
    require('node:fs').renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* nothing to clean up */
    }
    throw err;
  }
}

function readStateFile(statePath: string): AppProfileState {
  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed.last_proposed && Array.isArray(parsed.last_proposed)) {
      return { last_proposed: parsed.last_proposed, generated_at: parsed.generated_at ?? '' };
    }
  } catch {
    /* absent or corrupt → empty state */
  }
  return { last_proposed: [], generated_at: '' };
}

function writeStateFile(statePath: string, state: AppProfileState): void {
  writeAtomic(statePath, JSON.stringify(state, null, 2));
}

function readCleanupSidecar(dictationRootDir: string, id: string): { decided_by: string; reason?: string } | null {
  const path = join(dictationRootDir, id, 'cleanup.json');
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed.decided_by && typeof parsed.decided_by === 'string') {
      return { decided_by: parsed.decided_by, reason: parsed.reason };
    }
  } catch {
    /* missing, unreadable, or wrong shape → no sidecar data */
  }
  return null;
}

export async function runDictationAppProfileReview(deps: DictationAppProfileDeps = {}): Promise<{
  touched: number;
  detail: { appsScanned: number; proposedCount: number };
}> {
  const readFile = deps.readFileSync ?? readFileSync;
  const readdir = deps.readdirSync ?? readdirSync;
  const stat = deps.statSync ?? statSync;
  const writeFile = deps.writeFileSync ?? writeFileSync;
  const unlink = deps.unlinkSync ?? unlinkSync;
  const now = deps.now ?? Date.now();
  const getPaHome = deps.paHome ?? paHome;
  const getDictationRoot = deps.dictationRoot ?? dictationRoot;
  const readRecord = deps.readDictationRecord ?? readDictationRecord;
  const saveDraftFn = deps.saveDraft ?? saveDraft;

  const root = getDictationRoot();
  const statePath = join(getPaHome(), STATE_FILE);
  const reportPath = join(getPaHome(), 'dictation-app-profiles.json');

  const windowStart = now - WINDOW_DAYS * DAY;

  let entries: string[];
  try {
    entries = readdir(root);
  } catch {
    entries = [];
  }

  const appCounts = new Map<string, number>();
  const appCleanup = new Map<string, Map<string, number>>();
  const appFailureReasons = new Map<string, Map<string, number>>();

  for (const id of entries) {
    const dir = join(root, id);
    try {
      if (!stat(dir).isDirectory()) continue;
    } catch {
      continue;
    }

    const rec = readRecord(root, id);
    if (rec === undefined) continue;

    const recordTime = Date.parse(rec.updated_at);
    const createdTime = Date.parse(rec.created_at);
    const effectiveTime = Number.isNaN(recordTime) ? createdTime : recordTime;
    if (Number.isNaN(effectiveTime) || effectiveTime < windowStart) continue;

    const app = rec.target_app ?? '(none)';
    appCounts.set(app, (appCounts.get(app) ?? 0) + 1);

    const sidecar = readCleanupSidecar(root, id);
    if (sidecar) {
      const cleanupCounts = appCleanup.get(app) ?? new Map<string, number>();
      cleanupCounts.set(sidecar.decided_by, (cleanupCounts.get(sidecar.decided_by) ?? 0) + 1);
      appCleanup.set(app, cleanupCounts);

      if (sidecar.reason) {
        const reasonCounts = appFailureReasons.get(app) ?? new Map<string, number>();
        reasonCounts.set(sidecar.reason, (reasonCounts.get(sidecar.reason) ?? 0) + 1);
        appFailureReasons.set(app, reasonCounts);
      }
    }
  }

  const profileKeys = new Set(Object.keys(DICTATION_APP_PROFILES));
  const state = readStateFile(statePath);
  const alreadyProposed = new Set(state.last_proposed);

  const apps: AppProfileEntry[] = [];
  const newlyProposed: string[] = [];

  for (const [app, count] of appCounts) {
    const hasProfile = profileKeys.has(app);
    const cleanupCounts = appCleanup.get(app) ?? new Map();
    const cleanupObj: Record<string, number> = {};
    for (const [key, value] of cleanupCounts) {
      cleanupObj[key] = value;
    }
    const failureCounts = appFailureReasons.get(app) ?? new Map();
    for (const [key, value] of failureCounts) {
      cleanupObj[`failure:${key}`] = value;
    }

    apps.push({ app, count, hasProfile, cleanup: cleanupObj });

    // "(none)" is the no-app-known pseudo-row: a formatting profile cannot
    // exist for it, so it never enters the proposal path (live-run finding
    // 2026-11-06 — it proposed "(none)" while the phone is still pre-1.3.7).
    if (app !== '(none)' && !hasProfile && count >= PROPOSAL_THRESHOLD && !alreadyProposed.has(app)) {
      newlyProposed.push(app);
    }
  }

  apps.sort((a, b) => b.count - a.count || a.app.localeCompare(b.app));

  const report: AppProfileReport = {
    generated_at: new Date(now).toISOString(),
    window_days: WINDOW_DAYS,
    apps,
    proposed: newlyProposed,
  };

  writeAtomic(reportPath, JSON.stringify(report, null, 2));

  if (newlyProposed.length > 0) {
    const newState: AppProfileState = {
      last_proposed: [...state.last_proposed, ...newlyProposed],
      generated_at: new Date(now).toISOString(),
    };
    writeStateFile(statePath, newState);

    for (const app of newlyProposed) {
      const count = appCounts.get(app) ?? 0;
      const proposal: DraftProposal = {
        name: `dictation-profile-${app.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
        reason: `Add DICTATION_APP_PROFILES entry for ${app} (${count} dictations in 7-day window)`,
        source_message_ids: [],
        frontmatter: {
          description: `Dictation cleanup formatting profile for ${app}`,
          trigger_description: `Research ${app}'s native markup rendering and add a DICTATION_APP_PROFILES entry following the per-app shape landed 2026-11-06: markers sparingly, only what the app renders, spoken instructions win.`,
          worker: 'claude',
          cost_tier: 'anytime',
        },
        prompt: `Add a formatting profile for the dictation target app "${app}" (package ID: ${app}, ${count} dictations in the last 7 days).

Research this app's native text rendering capabilities:
- What markup does it support? (bold, italic, strikethrough, monospace, spoiler, code, links, etc.)
- What does it render literally?
- Are there any platform-specific variants (web, desktop, business)?

Then add a DICTATION_APP_PROFILES entry in pa/src/lib/dictation-cleanup.ts following the exact pattern of the existing profiles (WhatsApp, Telegram, Signal, Slack, Google Chat).

Rules for the profile text (per the 2026-11-06 v2 contract):
- Markers sparingly, only what the app renders
- Spoken instructions win (the "Formatting: ... Content: ..." marker in dictation)
- Plain standard text by default; use formatting only for words the speaker clearly stressed
- Never use markup the app does not render
- No bullet lists unless the speaker explicitly asked for one
- Separate paragraphs with a blank line
- Lead with the main point
- Keep the speaker's own voice and tone

The profile will be appended to the cleanup system message so one cleanup pass shapes output for this app.`,
        target_kind: 'maintenance-job',
        target_skill: 'dictation-app-profile-review',
        code_target: 'pa/src/lib/dictation-cleanup.ts',
      };

      try {
        await saveDraftFn(proposal, 'failure');
      } catch (err) {
        console.warn(`[dictation-app-profile-review] Failed to save draft for ${app}: ${err}`);
      }
    }
  }

  return {
    touched: newlyProposed.length,
    detail: { appsScanned: apps.length, proposedCount: newlyProposed.length },
  };
}

export const dictationAppProfileReviewJob: MaintenanceJob = {
  name: 'dictation-app-profile-review',
  host: 'pa',
  everyMs: 24 * 60 * 60 * 1000,
  description: 'Daily: review dictation target_app usage over the last 7 days, compare against DICTATION_APP_PROFILES, and propose new profiles for apps with >=3 dictations and no profile. Report written to ~/.pa/dictation-app-profiles.json; proposals filed as self-improvement drafts for human review.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx) {
    return runDictationAppProfileReview({
      now: ctx.now,
    });
  },
};