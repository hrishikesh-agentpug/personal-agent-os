/**
 * knowledge-publish — common-space publication (account-isolation W2 WP-12,
 * SPEC §3.10; rulings S2/S4/S6/S13/S14).
 *
 * The family common space (`spaces/common/`, resolved by WP-2's
 * `commonSpaceDir()`) is PUBLISHER-OWNED OUTPUT, rewritten whole each run
 * (set membership: a file not in the current approved publish set is removed,
 * age irrelevant). The job:
 *
 *   1. resolves the KB folder = dirname(PA_KB_SOURCES_PATH) (env, then
 *      secrets.env — the recall.ts pattern); unset ⇒ skipped, nothing changes;
 *   2. reads the approvals store (corrupt ⇒ quarantine + ONE alert ⇒ publish
 *      NOTHING this run);
 *   3. collects answers for its own open cards — `Share with everyone` ⇒
 *      share, `Keep private` ⇒ keep-private, anything else ignored; a closed
 *      ask drops and snoozes its items 24 h (S4); a pending ask is kept;
 *   4. scans shared sources and classifies every section against the
 *      decisions AS THEY NOW STAND (the answer collected this run publishes
 *      in the same run);
 *   5. writes each file with ≥1 approved section as `# <Title>` + the
 *      approved sections joined by one blank line, MANIFEST.json, and
 *      deletes every target-matching common-dir file not written this run;
 *   6. with no open publisher ask and pending sections, opens ONE form card
 *      for the first ≤8 pending sections (S13: only the publisher writes
 *      `open`).
 *
 * No LLM. The publisher reads NO ledger (S3 WITHDRAWN: no audience variant,
 * no tenant read). Every read-modify-write of the asks store and of
 * approvals.json holds the proper-lockfile store lock (S14). Seam (S2):
 * everything card-related goes through `DecisionCardDeps`, alerts through
 * `notifyFn`, the KB folder through `kbDirFn` — `createKnowledgePublishJob()`
 * is the only constructor and `knowledgePublishJob` the registered instance.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { dirname, join } from 'path';
import { loadSecrets } from '../../../secrets.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { notifyUser } from '../../notify.js';
import {
  effectiveDecision,
  mutateLockedStore,
  readApprovals,
  recordDecisions,
  scanSharedSources,
  type ApprovalDecisionValue,
  type NotifyFn,
  type SharedSection,
} from '../../knowledge-approvals.js';
import { approvalAsksPath, commonSpaceDir } from '../../knowledge-spaces.js';
import {
  completeDecisionTask,
  openDecisionCard,
  readDecisionAnswer,
  type DecisionCardDeps,
  type DecisionFormStep,
} from '../../decision-card.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import { readVoiceInboxRoutingFileConfig } from '../../voice-inbox-routing-config.js';

// ---------------------------------------------------------------------------
// Pinned card/store vocabulary (SPEC §3.10)
// ---------------------------------------------------------------------------

const SKILL = 'knowledge';

/** The operator's inbox key (§3.10 card shape: "home topic = the operator's
 *  inbox key") — CONFIG, never a hardcoded literal (C26): `voice_inbox.inbox_topic`
 *  from the routing file config, defaulting to '0_0' when unset/malformed. The
 *  same twin the broker mint row (`auth/broker-api.ts`) and
 *  `topic_ownership.read_inbox_topic` read, so all three agree on an install
 *  with no `inbox_topic` (S7). */
function operatorInboxTopic(): string {
  return readVoiceInboxRoutingFileConfig().inboxTopic ?? '0_0';
}
const CARD_TITLE = 'Share with the family?';
const CARD_PROMPT = 'Choose for each note.';
const DECIDE_TEXT = 'Share this exact text with every family account?';
const SHARE_LABEL = 'Share with everyone';
const SHARE_NOTE = 'Family accounts can read it';
const KEEP_LABEL = 'Keep private';
const KEEP_NOTE = 'Only you can read it';
const CARD_CLOSING = 'Once shared, a family account may already have read it; un-sharing stops future reads only.';
const MAX_STEPS = 8;
const SNOOZE_MS = 24 * 60 * 60_000;

export interface ApprovalAskItem {
  stepId: string;
  file: string;
  heading: string;
  sha256: string;
}

export interface ApprovalAsk {
  requestId: string;
  taskId: string;
  /** Stored because readDecisionAnswer/completeDecisionTask take
   *  { tenantId, taskId, … } and the publisher reads no ledger. */
  tenantId: string;
  conversationId: string;
  openedAt: string;
  source: 'publisher';
  items: ApprovalAskItem[];
}

export interface SnoozedItem {
  file: string;
  heading: string;
  sha256: string;
  until: string;
}

export interface ApprovalAsksStore {
  version: 1;
  open: ApprovalAsk[];
  snoozed: SnoozedItem[];
}

export interface KnowledgePublishDeps {
  /** Passed unchanged to openDecisionCard, readDecisionAnswer and
   *  completeDecisionTask. */
  cardDeps?: DecisionCardDeps;
  /** The corrupt-store alert goes through this one seam. */
  notifyFn?: NotifyFn;
  /** The KB folder. Default: dirname(PA_KB_SOURCES_PATH) (env, then
   *  secrets.env). Null ⇒ the run is skipped. */
  kbDirFn?: () => string | null;
}

// ---------------------------------------------------------------------------
// Asks store
// ---------------------------------------------------------------------------

function emptyAsksStore(): ApprovalAsksStore {
  return { version: 1, open: [], snoozed: [] };
}

const ASKS_SKELETON = `${JSON.stringify(emptyAsksStore(), null, 2)}\n`;

function parseAsksStore(raw: string): ApprovalAsksStore {
  try {
    const v = JSON.parse(raw) as { version?: unknown; open?: unknown; snoozed?: unknown };
    if (v.version !== 1 || !Array.isArray(v.open) || !Array.isArray(v.snoozed)) return emptyAsksStore();
    return { version: 1, open: v.open as ApprovalAsk[], snoozed: v.snoozed as SnoozedItem[] };
  } catch {
    return emptyAsksStore();
  }
}

// ---------------------------------------------------------------------------
// Card seams (S2)
// ---------------------------------------------------------------------------

/** Open ONE approval card for a batch of pending sections (≤8) and append it
 *  to the asks store. Returns the stored ask, or null when the card could not
 *  be opened (nothing is appended — the next run asks again). */
export async function openApprovalForm(
  items: Array<{ file: string; heading: string; sha256: string; text: string }>,
  kind: 'publisher',
  cardDeps?: DecisionCardDeps,
): Promise<ApprovalAsk | null> {
  if (items.length === 0) return null;
  const steps: DecisionFormStep[] = items.map((item, i) => ({
    id: `s${i + 1}`,
    title: item.heading.length > 60 ? item.heading.slice(0, 60) : item.heading,
    decide: DECIDE_TEXT,
    options: [
      { label: SHARE_LABEL, note: SHARE_NOTE },
      { label: KEEP_LABEL, note: KEEP_NOTE },
    ],
    preselected: KEEP_LABEL,
  }));
  const body =
    items
      .map((item) => `### ${item.file} › ${item.heading}\n\n${item.text}`)
      .join('\n\n') + `\n\n${CARD_CLOSING}`;
  const res = await openDecisionCard(
    {
      skill: SKILL,
      title: CARD_TITLE,
      body,
      short: `${items.length} note(s) wait for your yes before family accounts can see them.`,
      homeTopic: operatorInboxTopic(),
      requestText: CARD_TITLE,
      ask: { prompt: CARD_PROMPT, steps },
    },
    cardDeps,
  );
  if (!res.ok || !res.requestId || !res.taskId || typeof res.tenantId !== 'string') return null;
  const ask: ApprovalAsk = {
    requestId: res.requestId,
    taskId: res.taskId,
    tenantId: res.tenantId,
    conversationId: res.conversationId ?? res.taskId,
    openedAt: new Date().toISOString(),
    source: kind,
    items: items.map(({ file, heading, sha256 }, i) => ({ stepId: `s${i + 1}`, file, heading, sha256 })),
  };
  await mutateLockedStore<void>(
    approvalAsksPath(),
    'knowledge-approval-asks',
    ASKS_SKELETON,
    async (raw) => {
      const store = parseAsksStore(raw);
      store.open.push(ask);
      return { value: undefined, next: `${JSON.stringify(store, null, 2)}\n` };
    },
  );
  return ask;
}

/** Map a form answer's labels to decision entries — `Share with everyone` ⇒
 *  share, `Keep private` ⇒ keep-private, ANYTHING ELSE (including an
 *  unparseable body) ignored. Ignored items simply stay pending. */
function mapAnswerToDecisions(
  ask: ApprovalAsk,
  answerValue: string,
): Array<{ file: string; heading: string; sha256: string; decision: ApprovalDecisionValue; requestId: string }> {
  let steps: unknown;
  try {
    const parsed: unknown = JSON.parse(answerValue);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      steps = (parsed as { steps?: unknown }).steps;
    }
  } catch {
    return [];
  }
  if (!steps || typeof steps !== 'object' || Array.isArray(steps)) return [];
  const byStep = steps as Record<string, unknown>;
  const out: Array<{ file: string; heading: string; sha256: string; decision: ApprovalDecisionValue; requestId: string }> = [];
  for (const item of ask.items) {
    const label = byStep[item.stepId];
    if (label === SHARE_LABEL) {
      out.push({ file: item.file, heading: item.heading, sha256: item.sha256, decision: 'share', requestId: ask.requestId });
    } else if (label === KEEP_LABEL) {
      out.push({ file: item.file, heading: item.heading, sha256: item.sha256, decision: 'keep-private', requestId: ask.requestId });
    }
  }
  return out;
}

export interface CollectedAnswers {
  /** Answered asks — decisions already recorded and the decision task
   *  completed; the caller drops them. */
  answered: ApprovalAsk[];
  /** Closed asks (cancelled/expired/missing/unreadable, or a malformed
   *  tenantId) — the caller drops them AND snoozes their items 24 h. */
  closed: ApprovalAsk[];
  /** Still waiting on the operator. */
  pending: ApprovalAsk[];
}

/** Collect the operator's answers for the given open asks: read each answer,
 *  record the mapped decisions under the S14 store lock, complete the decision
 *  task, and classify the ask answered / closed / pending. Never throws past
 *  a recordDecisions failure — that one propagates (fail-closed: the run
 *  records an error in the maintenance ledger and publishes nothing). */
export async function collectAnswers(
  asks: ApprovalAsk[],
  cardDeps?: DecisionCardDeps,
): Promise<CollectedAnswers> {
  const answered: ApprovalAsk[] = [];
  const closed: ApprovalAsk[] = [];
  const pending: ApprovalAsk[] = [];
  for (const ask of asks) {
    // An open ask without a string tenantId can never be read or completed —
    // treat it as closed (drop + snooze), never as publishable silence.
    if (typeof ask.tenantId !== 'string' || ask.tenantId === '') {
      closed.push(ask);
      continue;
    }
    const answer = await readDecisionAnswer(
      { tenantId: ask.tenantId, taskId: ask.taskId, requestId: ask.requestId },
      cardDeps,
    );
    if (answer.status === 'pending') {
      pending.push(ask);
      continue;
    }
    if (answer.status === 'answered') {
      const decisions = mapAnswerToDecisions(ask, answer.value);
      if (decisions.length > 0) await recordDecisions(decisions);
      await completeDecisionTask(
        { tenantId: ask.tenantId, taskId: ask.taskId },
        `Shared notes: ${decisions.length} decision${decisions.length === 1 ? '' : 's'} recorded.`,
        'Shared-note decisions recorded.',
        cardDeps,
      );
      answered.push(ask);
    } else {
      closed.push(ask);
    }
  }
  return { answered, closed, pending };
}

// ---------------------------------------------------------------------------
// The declared job
// ---------------------------------------------------------------------------

function resolveKbDir(deps: KnowledgePublishDeps): Promise<string | null> {
  if (deps.kbDirFn) return Promise.resolve(deps.kbDirFn());
  const env = process.env.PA_KB_SOURCES_PATH;
  if (env && env.trim() !== '') return Promise.resolve(dirname(env));
  return loadSecrets(['PA_KB_SOURCES_PATH']).then((secrets) => {
    const p = secrets.PA_KB_SOURCES_PATH;
    return p && p.trim() !== '' ? dirname(p) : null;
  });
}

function titlePrefixOf(sections: SharedSection[]): string {
  return `# ${sections[0].title}\n\n`;
}

async function runPublish(
  ctx: MaintenanceJobContext,
  deps: KnowledgePublishDeps,
  notifyFn: NotifyFn,
): Promise<MaintenanceJobResult> {
  // 1. KB folder — unresolved ⇒ skip, nothing changes.
  const kbDir = await resolveKbDir(deps);
  if (!kbDir) return { touched: 0, detail: { skipped: 'no-kb' } };

  // 2. Approvals — corrupt ⇒ quarantine + ONE alert ⇒ publish NOTHING.
  const approvals = await readApprovals({ notifyFn });
  if (approvals.corrupt) {
    return { touched: 0, detail: { skipped: 'approvals-corrupt', quarantinedTo: approvals.corrupt.renamedTo } };
  }

  // 3. Collect answers; apply the outcome to the asks store under the lock,
  //    keeping whatever a concurrent run appended, and hand back the
  //    post-write store for the snooze/pending math.
  let currentRaw = '';
  try {
    currentRaw = await readFile(approvalAsksPath(), 'utf8');
  } catch {
    // no asks store yet — nothing open to collect
  }
  const current = parseAsksStore(currentRaw);
  const collected = await collectAnswers(current.open, deps.cardDeps);
  const snoozeUntil = new Date(ctx.now + SNOOZE_MS).toISOString();
  const droppedIds = new Set([...collected.answered, ...collected.closed].map((a) => a.requestId));
  let after: ApprovalAsksStore = emptyAsksStore();
  await mutateLockedStore<void>(
    approvalAsksPath(),
    'knowledge-approval-asks',
    ASKS_SKELETON,
    async (raw) => {
      const store = parseAsksStore(raw);
      const open = store.open.filter((a) => !droppedIds.has(a.requestId));
      const snoozed = store.snoozed.slice();
      for (const ask of collected.closed) {
        for (const item of ask.items) {
          snoozed.push({ file: item.file, heading: item.heading, sha256: item.sha256, until: snoozeUntil });
        }
      }
      after = { version: 1, open, snoozed };
      return { value: undefined, next: `${JSON.stringify(after, null, 2)}\n` };
    },
  );

  // 4. Scan + classify against the decisions as they stand AFTER step 3
  //    (E7 step 2: the answer collected this run publishes in this run —
  //    re-read the store; a reread gone corrupt keeps the step-2 snapshot,
  //    which publishes nothing rather than wiping the common dir).
  const reread = await readApprovals();
  const decisionsNow = reread.corrupt ? approvals.store : reread.store;
  const sections = scanSharedSources(kbDir);
  const publishedByFile = new Map<string, SharedSection[]>();
  let withheld = 0;
  const pendingSections: SharedSection[] = [];
  for (const section of sections) {
    const eff = effectiveDecision(decisionsNow, section.file, section.heading, section.sha256);
    if (eff === 'share') {
      const list = publishedByFile.get(section.file) ?? [];
      list.push(section);
      publishedByFile.set(section.file, list);
    } else {
      withheld += 1;
      if (eff === null) {
        const snoozed = after.snoozed.some(
          (s) =>
            s.file === section.file &&
            s.heading === section.heading &&
            s.sha256 === section.sha256 &&
            Date.parse(s.until) > ctx.now,
        );
        if (!snoozed) pendingSections.push(section);
      }
    }
  }

  // 5. Publish — writes first, then the set-membership delete, then the
  //    manifest. A failed write throws (the maintenance ledger records the
  //    failed run) and the previous content stays: deletes never run before
  //    every write succeeded.
  const commonDir = commonSpaceDir();
  mkdirSync(commonDir, { recursive: true });
  const written = new Set<string>();
  let publishedFiles = 0;
  const manifestFiles: Array<{ file: string; sections: Array<{ heading: string; sha256: string }> }> = [];
  for (const [file, secs] of publishedByFile) {
    if (secs.length === 0) continue;
    const content = titlePrefixOf(secs) + secs.map((s) => s.text).join('\n\n');
    await writeFileAtomic(join(commonDir, file), content);
    written.add(file);
    publishedFiles += 1;
    manifestFiles.push({ file, sections: secs.map((s) => ({ heading: s.heading, sha256: s.sha256 })) });
  }
  const manifest = { publishedAt: new Date(ctx.now).toISOString(), files: manifestFiles };
  await writeFileAtomic(join(commonDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  written.add('MANIFEST.json');
  let deleted = 0;
  for (const name of readdirSync(commonDir)) {
    if (written.has(name)) continue;
    if (!/^[^\\/]+\.(md|json)$/.test(name)) continue;
    const full = join(commonDir, name);
    try {
      if (!statSync(full).isFile()) continue;
      rmSync(full);
      deleted += 1;
    } catch {
      // locked or vanished — the next pass retries; previous content stays
    }
  }

  // 6. ONE card when no publisher ask is open and pending sections exist.
  let pendingAsk = false;
  if (after.open.length === 0 && pendingSections.length > 0) {
    const ask = await openApprovalForm(
      pendingSections.slice(0, MAX_STEPS).map((s) => ({ file: s.file, heading: s.heading, sha256: s.sha256, text: s.text })),
      'publisher',
      deps.cardDeps,
    );
    pendingAsk = ask !== null;
  }

  // 7.
  return { touched: written.size + deleted, detail: { published: publishedFiles, withheld, pendingAsk } };
}

/** Build the job (S2 seam). */
export function createKnowledgePublishJob(deps: KnowledgePublishDeps = {}): MaintenanceJob {
  const notifyFn = deps.notifyFn ?? notifyUser;
  return {
    name: 'knowledge-publish',
    host: 'pa',
    everyMs: 15 * 60_000,
    destructive: true,
    shedWhenDegraded: true,
    description: 'Publishes operator-approved shared-note sections into the family common space; nothing else.',
    targets: [
      {
        resolve: () => commonSpaceDir(),
        match: /^[^\\/]+\.(md|json)$/,
        maxAgeMs: 60_000,
        action: 'delete',
        ownership: 'pa-owned',
        note: 'selection is set membership: a file not in the current approved publish set is removed; age is irrelevant',
        evidence: '2026-11-23 account-isolation SPEC §3.10: the common space is publisher-owned output, rewritten whole each run',
      },
    ],
    async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
      return runPublish(ctx, deps, notifyFn);
    },
  };
}

export const knowledgePublishJob: MaintenanceJob = createKnowledgePublishJob();
