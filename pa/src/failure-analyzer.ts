import { readdir, stat, readFile } from 'fs/promises';
import { exec as execCb } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { logsDir, draftsDir, paHome } from './paths.js';
import {
  readFailureAnalyzerState,
  writeFailureAnalyzerState,
  readNotes,
  appendRunNote,
  renderNotesForPrompt,
} from './lib/failure-analyzer-state.js';
import { loadConfig } from './config.js';
import { resolveTrunkRefs, resolveFlow } from './lib/git-cadence.js';
import { readLogs } from './logger.js';
import { listSkills } from './skills.js';
import { listDrafts, isDuplicate, computeFingerprint, uniqueDraftName } from './drafts.js';
import { readAuditRecords, acceptedRollbackCommits, findAcceptancePrefixTolerant, normalizeCommitKey, ciVerificationStates, appendAuditRecord } from './lib/improvement-audit.js';
import { isEnvironmentalCIText, probeLatestBranchCi, type CiVerdict } from './lib/ci-verdict.js';
import { readLedger } from './lib/maintenance/state.js';
import { runWithFailover } from './workers.js';
import { parseProposalResponse, stripMarkdownFences } from './analyzer.js';
import { notifyUser } from './lib/notify.js';
import { redactSecrets } from './lib/redact.js';
import { isReportOnlyPath, isSafeRepoRelPath } from './lib/report-only-paths.js';
import { SUBSYSTEM_OWNERS } from './lib/systemic-types.js';
import type { DraftProposal, DraftMeta, RunMeta } from './types.js';
import type { AlertCensus, CensusFamily } from './lib/alert-census.js';
import type { RcaFixClass, RcaRow, SystemicProposalInput, SystemicRcaResult } from './lib/systemic-types.js';
import {
  RATE_LIMIT_UNPARSEABLE_FILENAME,
  readClassificationCatalog,
  evaluateQuotaContractDrift,
  draftQuotaContractPatch,
  type QuotaContractLedgerRow,
} from './lib/quota-contract-drift.js';

export interface FailureRecord {
  skillName: string;
  error: string;
  timestamp: string;
  duration: number;
  worker: string;
}

/** Reads error runs recorded STRICTLY AFTER `sinceIso` (all error runs when absent).
 *  This is the watermark window's primitive — there is no day-count anywhere in this
 *  contract (operator directive 2026-10-28). */
export async function readFailuresSince(sinceIso: string | undefined): Promise<FailureRecord[]> {
  const failures: FailureRecord[] = [];

  let skillDirs: string[];
  try {
    skillDirs = await readdir(logsDir());
  } catch {
    return [];
  }

  for (const skillName of skillDirs) {
    // Skip non-directory entries (e.g. telegram-bot.log)
    try {
      const s = await stat(join(logsDir(), skillName));
      if (!s.isDirectory()) continue;
    } catch {
      continue;
    }

    let logs: Array<{ meta: RunMeta; logPath: string }>;
    try {
      logs = await readLogs(skillName, 50);
    } catch {
      continue;
    }

    for (const { meta } of logs) {
      if (meta.status !== 'error') continue;
      if (sinceIso !== undefined && !(meta.timestamp > sinceIso)) continue; // strict >
      failures.push({
        skillName,
        error: meta.error || 'unknown error',
        timestamp: meta.timestamp,
        duration: meta.duration,
        worker: meta.worker,
      });
    }
  }

  return failures;
}

export async function readRecentFailures(days: number): Promise<FailureRecord[]> {
  // Retained as the generic day-windowed reader for the NON-analysis evidence callers
  // (validator.ts's eval-judge context, self-improver's code-fix evidence lookup) — the
  // analysis path itself is watermark-driven (analyzeFailurePatterns / readFailuresSince)
  // and carries no day-count (operator directive 2026-10-28).
  return readFailuresSince(new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString());
}

/** The newest error-run timestamp across all skill logs — the bootstrap seed for the
 *  watermark: the first run after this change processes NOTHING (everything up to the
 *  newest failure is history), and every run after it is purely incremental. */
async function newestFailureTimestamp(): Promise<string | undefined> {
  const failures = await readFailuresSince(undefined);
  let newest: string | undefined;
  for (const f of failures) {
    if (newest === undefined || f.timestamp > newest) newest = f.timestamp;
  }
  return newest;
}

/** Groups failures by skill for the prompt: every skill with ≥1 failure in the window,
 *  with counts, sorted by count desc. The proposal bar (2+ in-window, or notes-documented
 *  recurrence with a fresh failure) is stated in the prompt, not filtered here — a
 *  once-per-night recurring skill must stay visible for the notes-based recurrence rule. */
function groupFailuresBySkill(failures: FailureRecord[]): Array<{ skillName: string; count: number; errors: string[]; latest: string }> {
  const bySkill = new Map<string, { count: number; errors: string[]; latest: string }>();
  for (const f of failures) {
    const existing = bySkill.get(f.skillName);
    if (existing) {
      existing.count++;
      if (!existing.errors.includes(f.error)) existing.errors.push(f.error);
      if (f.timestamp > existing.latest) existing.latest = f.timestamp;
    } else {
      bySkill.set(f.skillName, { count: 1, errors: [f.error], latest: f.timestamp });
    }
  }
  return Array.from(bySkill.entries())
    .map(([skillName, v]) => ({ skillName, ...v }))
    .sort((a, b) => b.count - a.count);
}

export function buildFailurePrompt(
  failures: FailureRecord[],
  existingSkills: string[],
  existingDrafts: string[],
  opts?: { windowLabel?: string; notesBlock?: string }
): string {
  const patterns = groupFailuresBySkill(failures);

  const failureBlock = patterns
    .map((p) => `- **${p.skillName}**: ${p.count} ${p.count === 1 ? 'failure' : 'failures'}\n  Errors: ${p.errors.map((e) => `"${e}"`).join(', ')}\n  Last failed: ${p.latest}`)
    .join('\n');

  const exclusionList = [...existingSkills, ...existingDrafts].join(', ') || 'none';
  const notesBlock = opts?.notesBlock?.trim() ? opts.notesBlock : '(no notes yet — this is the first incremental run)';
  const windowLabel = opts?.windowLabel ?? 'since the last successful run';

  // pii-scan:ignore-start
  return `You are analyzing a personal assistant's skill execution failures to identify patterns that warrant a fix.

## Skill Failures (${windowLabel})

${failureBlock || '(no failures recorded in this period)'}

## Notes from previous runs (what earlier runs saw, proposed, or had rejected)

${notesBlock}

## Existing Skills
${exclusionList}

## Task

For each failing skill pattern above, propose a fix: a modified skill prompt that addresses the root cause. Name the draft "<skill-name>-fix" and set "target_skill" to the exact existing skill name being fixed — this proposal will *replace* that skill's behavior, not create a new one.

When to propose:
- A skill with 2+ failures in this window: propose a fix if the errors look non-transient.
- A skill with a single failure in this window: propose a fix ONLY if the notes above show the same skill failing in earlier runs too (a recurring pattern, not a one-off).
- Ignore transient errors (network timeouts, one-off upstream blips).
- Never propose a brand-new standalone skill or a purely investigative skill that only studies the failure; this pipeline changes system behavior, it does not add observers. When no concrete fix is warranted, respond with an empty array.

The "target_skill" field is REQUIRED on every proposal and MUST be the exact existing skill name being fixed — a null or omitted "target_skill" is a malformed proposal and will be discarded.

If the failure evidence clearly points to a specific source file (e.g. a Python script path mentioned in a traceback or error message) that most likely causes the recurring failure, include it as "code_target": a repo-relative file path such as "projects/daily-mail-brief/scripts/run_brief.py". Omit "code_target" (or set it to null) whenever you are not confident of the exact file — it is optional and most proposals should leave it out.

Respond with ONLY a JSON array (no markdown fences, no explanation):

[
  {
    "name": "skill-name-fix",
    "reason": "Why this fix addresses the failure pattern (1-2 sentences)",
    "source_message_ids": [],
    "target_skill": "skill-name",
    "code_target": null,
    "frontmatter": {
      "timeout": 600,
      "idle_timeout": 180
    },
    "prompt": "The revised skill prompt in markdown"
  }
]

If no fixes are warranted, respond with: []`;
  // pii-scan:ignore-end
}

export async function analyzeFailurePatterns(
  runner: typeof runWithFailover = runWithFailover
): Promise<DraftProposal[]> {
  const ph = paHome();
  const { state } = await readFailureAnalyzerState(ph);
  const runStart = new Date().toISOString();

  // Incremental watermark (operator directive 2026-10-28): process only failures recorded
  // STRICTLY AFTER the last successful run's watermark. Bootstrap: with no watermark on
  // file, seed it from the newest existing failure record — the first run is a no-op and
  // every run after is purely incremental. Deliberately NOT a fixed multi-day lookback:
  // processing all history once would immediately re-draft already-recovered conditions
  // (the exact defect this change removes).
  let watermark = state.watermark;
  if (!watermark) watermark = await newestFailureTimestamp();

  const failures = await readFailuresSince(watermark);

  // Nothing new since the watermark: advance the watermark to now (or the bootstrap seed),
  // write no note (a quiet run carries no signal a future run needs), skip the LLM call.
  if (failures.length === 0) {
    await writeFailureAnalyzerState(ph, { version: 1, watermark: watermark ?? runStart, lastRunAt: runStart });
    return [];
  }

  const skills = await listSkills();
  const drafts = await listDrafts();

  const existingSkills = skills.map((s) => s.name);
  const existingDrafts = drafts.map((d) => d.skill.name);

  const notes = await readNotes(ph);
  const prompt = buildFailurePrompt(failures, existingSkills, existingDrafts, {
    windowLabel: `failures since the last run, after ${watermark ?? 'the beginning'}`,
    notesBlock: renderNotesForPrompt(notes),
  });

  const { result } = await runner(prompt, {
    resource: 'skill-failure-analyzer',
    timeout: 300,
    idleTimeout: 120,
  });

  if (!result.success) {
    await notifyUser(
      'Failure analyzer terminal failure',
      `The failure pattern analyzer LLM run failed.\nError: ${(result.error ?? 'unknown').slice(0, 300)}`,
      { dedupKey: 'failure-analyzer-terminal', severity: 'error' },
    ).catch(() => {});
  }

  // The watermark advances ONLY after a fully processed run: a runner failure OR an
  // unparseable/non-array response leaves it untouched, so the next run re-sees this
  // window (losing activity is worse than re-processing it — the same discipline as
  // systemic-findings.json's lastWindowUntil). A parsed `[]` (no fixes warranted) IS a
  // completed run and advances it.
  let parsedOk = false;
  let proposals: DraftProposal[] = [];
  if (result.success) {
    try {
      const parsed: unknown = JSON.parse(stripMarkdownFences(result.output));
      if (Array.isArray(parsed)) {
        parsedOk = true;
        proposals = parseProposalResponse(result.output);
      }
    } catch {
      parsedOk = false;
    }
  }

  // Operator directive 2026-10-28: this analyzer proposes ONLY in-place fixes to existing
  // skills — the prompt no longer offers a new-skill/investigative option, so a response
  // without target_skill is malformed here and is dropped. parseProposalResponse itself
  // stays permissive because its other callers (conversation analyzer, learn.ts) still
  // legitimately propose brand-new skills.
  proposals = proposals.filter((p) => typeof p.target_skill === 'string' && p.target_skill.trim().length > 0);

  // Deduplicate within batch and against saved state
  const seenNames = new Set<string>();
  const seenFingerprints = new Set<string>();
  const unique: DraftProposal[] = [];

  for (const proposal of proposals) {
    // A fix/reinforce proposal must never collide on the fixed "<target>-fix" name with an
    // earlier, unrelated fix for the same skill — that would make isDuplicate()'s by-name
    // check silently drop a genuinely new fix forever after the first one.
    proposal.name = await uniqueDraftName(proposal.name);
    const fingerprint = computeFingerprint(proposal.name, proposal.prompt);
    if (seenNames.has(proposal.name)) continue;
    if (seenFingerprints.has(fingerprint)) continue;
    if (await isDuplicate(proposal)) continue;
    seenNames.add(proposal.name);
    seenFingerprints.add(fingerprint);
    unique.push(proposal);
  }

  if (parsedOk) {
    await writeFailureAnalyzerState(ph, { version: 1, watermark: runStart, lastRunAt: runStart }).catch(() => {});
  }
  await appendRunNote(ph, {
    at: runStart,
    outcome: parsedOk ? 'ok' : 'failed',
    windowSince: watermark ?? null,
    patterns: groupFailuresBySkill(failures).slice(0, 10).map((p) => `${p.skillName} ×${p.count}`),
    proposals: unique.map((u) => ({ name: u.name, target_skill: u.target_skill })),
    detail: parsedOk
      ? undefined
      : (redactSecrets(result.error ?? 'unparseable analyzer response') as string).slice(0, 200),
    transcript: `logs/self-improver/ (run started ${runStart})`,
  });

  return unique;
}

// ---------------------------------------------------------------------------
// Alert-census -> deterministic proposal mapping (2026-08-23 alerts wave,
// the alerts-wave spec §WP-J2b step 1). No LLM call, no I/O:
// every input the mapping needs (the census, the skill list, the maintenance
// job names, and a file-existence predicate) is passed in by the caller, so
// this stays a pure function and is unit-tested directly.
// ---------------------------------------------------------------------------

export interface CensusProposalInput {
  /** From listSkills(); only name + frontmatter.cmd are read. */
  skills: Array<{ name: string; frontmatter: { cmd?: string } }>;
  /** MAINTENANCE_JOBS names, pa host only. */
  maintenanceJobNames: string[];
  /** Predicate for "does pa/src/lib/maintenance/jobs/<name>.ts exist" — injected
   *  so this stays pure; the caller passes an existsSync-backed closure. */
  jobFileExists: (relPath: string) => boolean;
  /** The DETECTED repo root (repoRootFromModule), normalized by the caller or
   *  here to forward slashes — never a hardcoded path segment (WB-53): any
   *  clone directory yields code targets. */
  repoRoot: string;
  /** Subsystem code-fix proposal input (2026-09-28, the systemic-failure spec §3.9) — absent
   *  when the systemic detector pass did not run or found nothing systemic. */
  systemic?: SystemicProposalInput;
}

/** Extracts the LAST `File "<path>", line N` traceback frame whose path
 *  resolves under `repoRoot`, normalized to forward slashes and repo-relative.
 *  undefined when no frame in `text` resolves under the repo. `repoRoot` is
 *  injected (WB-53) — matching used to key on a hardcoded `<repo-name>/`
 *  segment, so a clone into any other directory yielded no code targets. */
export function tracebackCodeTarget(text: string, repoRoot: string): string | undefined {
  const FILE_LINE_RE = /File "([^"]+)", line \d+/g;
  const root = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  let match: RegExpExecArray | null;
  let result: string | undefined;
  while ((match = FILE_LINE_RE.exec(text)) !== null) {
    const normalized = match[1].replace(/\\/g, '/');
    if (root && normalized.startsWith(`${root}/`)) {
      result = normalized.slice(root.length + 1);
    } else if (!root) {
      // No detectable root (extracted tarball, CI export): fall back to the first
      // path-bearing frame rather than returning nothing.
      result = normalized;
    }
  }
  return result;
}

/**
 * Deterministic census -> DraftProposal mapping (spec §WP-J1 step 1g classification feeds
 * this directly: only 'deterministic-defect' families are considered here). Evidence travels
 * WITH each proposal (decision (i) — gateAndApprove's own evidence lookup returns [] for a
 * maintenance job, since computeFailureRates()/readRecentFailures() are skill-log-directory-
 * driven and a declared job has no such directory).
 */
export function censusProposals(
  census: AlertCensus,
  input: CensusProposalInput,
): Array<{ proposal: DraftProposal; evidence: FailureRecord[] }> {
  const results: Array<{ proposal: DraftProposal; evidence: FailureRecord[] }> = [];
  const seenNames = new Set<string>();

  // families is already sorted by sent desc (alert-census.ts) — preserved here, so the
  // higher-volume family for a given owner wins the name-collision skip below.
  for (const family of census.families) {
    if (family.classification !== 'deterministic-defect') continue;
    if (family.suppressedBy) continue; // known-fixed (fix-record/green-signal overlay) — do not re-propose; regressed families carry no suppressedBy and stay eligible (PLAN §5)
    if ((family.ownerStatus?.consecutiveFailures ?? 0) === 0) continue; // healthy now — skip

    const owner = family.owner;
    if (!owner) continue; // worker/system/unknown families carry no attributable owner name

    let targetKind: 'skill' | 'maintenance-job';
    let codeTarget: string | undefined;

    if (family.ownerKind === 'skill') {
      const skill = input.skills.find((s) => s.name === owner);
      // Not cmd-based, or unknown skill: a prompt fix cannot repair a deterministic defect in
      // a script, and this loop does not author prompt fixes — no proposal either way.
      if (!skill || !skill.frontmatter.cmd) continue;
      targetKind = 'skill';
      codeTarget = tracebackCodeTarget(family.ownerStatus?.lastError ?? family.bodySample ?? '', input.repoRoot);
    } else if (family.ownerKind === 'maintenance-job') {
      if (!input.maintenanceJobNames.includes(owner)) continue;
      const jobPath = `pa/src/lib/maintenance/jobs/${owner}.ts`;
      if (!input.jobFileExists(jobPath)) continue; // job names match filenames for all current
      // jobs; this predicate guards the exception rather than assuming it can never happen.
      targetKind = 'maintenance-job';
      codeTarget = jobPath;
    } else {
      continue; // 'worker' / 'system' / 'unknown' — no proposal
    }

    const name = `${owner}-alert-fix`;
    if (seenNames.has(name)) continue; // never emit two proposals with the same name

    const errorText = (family.ownerStatus?.lastError ?? family.bodySample ?? '').slice(0, 200);
    const proposal: DraftProposal = {
      name,
      reason: `${family.family}: ${family.sent} alerts in ${census.windowDays}d — ${errorText}`,
      source_message_ids: [],
      frontmatter: {},
      prompt: '(code fix; see reason)',
      target_skill: owner,
      target_kind: targetKind,
      ...(codeTarget ? { code_target: codeTarget } : {}),
    };
    const evidence: FailureRecord[] = [{
      skillName: owner,
      error: (family.ownerStatus?.lastError ?? family.bodySample ?? family.family).slice(0, 2000),
      timestamp: family.lastSeen,
      duration: 0,
      worker: 'census',
    }];

    seenNames.add(name);
    results.push({ proposal, evidence });
  }

  // Subsystem code-fix proposals (2026-09-28, the systemic-failure spec §3.9): a detector MAJOR
  // finding the batched RCA call diagnosed as a code defect, allowlisted into
  // `auto_apply_families`, whose code_target is not a report-only path, exists on disk, and
  // whose owner is not in a post-fix cooldown. Visited in census order (already sorted by
  // count/sent desc); the loop above's `seenNames` is shared so a subsystem name can never
  // collide with a skill/job alert-fix name either.
  if (input.systemic) {
    const sys = input.systemic;
    for (const family of census.families) {
      if (family.classification !== 'systemic') continue;
      if (family.suppressedBy) continue;
      if (family.ownerKind !== 'subsystem') continue;
      const owner = family.owner;
      if (!owner || !(SUBSYSTEM_OWNERS as readonly string[]).includes(owner)) continue;

      const rca = sys.rcaByFamily.get(family.family);
      if (!rca || rca.fix_class !== 'code' || rca.code_target === null) continue;
      if (!sys.autoApplyFamilies.includes(family.family)) continue;
      if (isReportOnlyPath(rca.code_target, sys.reportOnlyExtra) !== null) continue;
      if (!input.jobFileExists(rca.code_target)) continue;
      if (sys.recentSubsystemTargets.has(owner)) continue;

      const name = `sys-${owner}-fix`;
      if (seenNames.has(name)) continue;

      const proposal: DraftProposal = {
        name,
        reason: `${family.family}: ${family.count} in the detector window — ${rca.diagnosis.slice(0, 200)}`,
        source_message_ids: [], frontmatter: {}, prompt: '(code fix; see reason)',
        target_skill: owner, target_kind: 'subsystem', code_target: rca.code_target, family: family.family,
      };
      const evidence: FailureRecord[] = (family.evidence ?? []).slice(0, 10).map((e) => ({
        skillName: owner, error: `${e.kind} ${e.ref}${e.excerpt ? ` — ${e.excerpt}` : ''}`.slice(0, 2000),
        timestamp: e.at, duration: 0, worker: 'census',
      }));

      seenNames.add(name);
      results.push({ proposal, evidence });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Systemic-failure RCA (2026-09-28, the systemic-failure spec §3.7). One batched LLM call
// over unsuppressed systemic families, diagnosing root cause / fix class / code target.
// ---------------------------------------------------------------------------

const SYSTEMIC_RCA_FAMILY_CAP = 12;

/** Binding prompt template (spec §3.7) — renders at most SYSTEMIC_RCA_FAMILY_CAP families;
 *  the caller is responsible for capping and for passing families already sorted by count desc. */
export function buildSystemicRcaPrompt(families: CensusFamily[], windowHours: number): string {
  const familyBlocks = families.map((f) => {
    const lines: string[] = [];
    lines.push(`### ${f.family} (owner: ${f.owner ?? 'unknown'}, ${f.count ?? 0} occurrence(s), rule: ${f.majorRule ?? 'unknown'})`);
    for (const e of (f.evidence ?? []).slice(0, 3)) {
      lines.push(`- ${e.kind} ${e.ref} at ${e.at}: ${e.excerpt ?? ''}`);
    }
    const statsEntries = Object.entries(f.stats ?? {});
    if (statsEntries.length > 0) {
      lines.push(`Stats: ${statsEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    const openClusters = (f.complaintClusters ?? []).filter((c) => c.disposition === 'open').slice(0, 5);
    openClusters.forEach((c, idx) => {
      lines.push(`Open complaint cluster ${idx + 1}: ${c.threads} thread(s), first ${c.firstComplaintAt}, open (${c.openReason ?? 'unknown'})`);
      for (const s of c.complaints.slice(0, 5)) {
        lines.push(`- complaint ${s.taskId} [${s.state}]: "${s.text}"`);
        lines.push(`  answer: ${s.answer ? `"${s.answer}"` : '(none)'}`);
      }
    });
    return lines.join('\n');
  });

  // pii-scan:ignore-start
  return `You are diagnosing systemic failures in a personal-assistant automation system. Each item below was detected deterministically from durable records in the last ${windowHours} hours. For each item give the most likely root cause, grounded ONLY in the evidence shown.

## Systemic families
${familyBlocks.join('\n')}
## Task
Respond with ONLY a JSON array (no markdown fences, no explanation), one object per family listed above:
[{"family":"<exact family key>","diagnosis":"<at most 400 characters: the most likely root cause and the evidence that supports it>","confidence":0.0,"fix_class":"code|config|operator|unknown","code_target":"<repo-relative path of the file most likely at fault, or null>"}]
Use "operator" when a human must act (re-authenticate, top up, approve). Use "config" when a settings change fixes it. Use "code" only for a code defect; set code_target only when the evidence points at a specific file.`;
  // pii-scan:ignore-end
}

/** Parses the LLM's RCA JSON array. Never throws: an unparseable/non-array response yields an
 *  empty map (the caller — analyzeSystemicFailures — independently detects that case to report
 *  `status:'failed'`). Per item: family must be one of `knownFamilies` (else dropped); diagnosis
 *  must be a non-empty string (whitespace-collapsed, redacted, ≤400); fix_class defaults to
 *  'unknown' when not one of the four valid values; confidence is clamped to [0,1], defaulting
 *  to 0; code_target survives only `isSafeRepoRelPath` (shared with analyzer.ts, never
 *  reimplemented), else null. First row per family wins. */
export function parseSystemicRcaResponse(raw: string, knownFamilies: ReadonlySet<string>): Map<string, RcaRow> {
  const rows = new Map<string, RcaRow>();
  const cleaned = stripMarkdownFences(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rows;
  }
  if (!Array.isArray(parsed)) return rows;

  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const { family, diagnosis, fix_class, confidence, code_target } = item as Record<string, unknown>;

    if (typeof family !== 'string' || !knownFamilies.has(family)) continue;
    if (rows.has(family)) continue; // first row per family wins
    if (typeof diagnosis !== 'string' || !diagnosis.trim()) continue;

    const cleanDiagnosis = (redactSecrets(diagnosis.trim().replace(/\s+/g, ' ')) as string).slice(0, 400);
    const fc: RcaFixClass = fix_class === 'code' || fix_class === 'config' || fix_class === 'operator' ? fix_class : 'unknown';
    const conf = typeof confidence === 'number' && Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0;
    const target = isSafeRepoRelPath(code_target) ? code_target : null;

    rows.set(family, { family, diagnosis: cleanDiagnosis, confidence: conf, fix_class: fc, code_target: target });
  }

  return rows;
}

/** One batched RCA call over unsuppressed systemic families (spec §3.7). Empty input skips the
 *  runner entirely (status 'skipped-nothing-systemic'). A runner failure never pages (C-16) —
 *  it reports `status:'failed'` with a redacted, truncated error for the nightly report's
 *  "report-only: RCA unavailable" disposition. `families` must already be sorted by count desc
 *  and contain only unsuppressed systemic families; at most SYSTEMIC_RCA_FAMILY_CAP are sent,
 *  the rest are returned in `capped`. */
export async function analyzeSystemicFailures(
  families: CensusFamily[],
  windowHours: number,
  runner: typeof runWithFailover = runWithFailover,
): Promise<SystemicRcaResult> {
  if (families.length === 0) {
    return { status: 'skipped-nothing-systemic', rows: new Map(), capped: [] };
  }

  const included = families.slice(0, SYSTEMIC_RCA_FAMILY_CAP);
  const capped = families.slice(SYSTEMIC_RCA_FAMILY_CAP).map((f) => f.family);

  const prompt = buildSystemicRcaPrompt(included, windowHours);
  const { result } = await runner(prompt, {
    resource: 'systemic-rca',
    timeout: 300,
    idleTimeout: 120,
  });

  if (!result.success) {
    return {
      status: 'failed',
      rows: new Map(),
      error: (redactSecrets(result.error ?? 'unknown') as string).slice(0, 200),
      capped,
    };
  }

  const knownFamilies = new Set(included.map((f) => f.family));
  const cleaned = stripMarkdownFences(result.output);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { status: 'failed', rows: new Map(), error: 'unparseable RCA response', capped };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'failed', rows: new Map(), error: 'unparseable RCA response', capped };
  }

  const rows = parseSystemicRcaResponse(result.output, knownFamilies);
  return { status: 'ok', rows, capped };
}

export interface RollbackFlag {
  kind: 'restore' | 'delete' | 'git-revert';
  skillName: string;   // for 'restore': the target skill to restore; for 'delete': the skill to delete; for 'git-revert': the skill whose code fix gets reverted
  draftName: string;   // the draft whose meta.json records the change (used to update its status)
  commitHash?: string; // 'git-revert' only — the applied-code-fix commit to revert (from its audit record)
  /** 'subsystem' when this git-revert flag came from the census-driven subsystem rollback arm
   *  (2026-09-28, the systemic-failure spec §3.9) rather than the skill/maintenance-job arms. */
  targetKind?: 'subsystem';
}

const ROLLBACK_FAILURE_RATE_THRESHOLD = 0.5; // >50% failures in the window
const ROLLBACK_WINDOW_DAYS = 1; // 24 hours
const ROLLBACK_LOOKBACK_DAYS = 7; // only consider autonomous changes reviewed within the last 7 days
const ROLLBACK_MIN_SAMPLE_SIZE = 3; // a single bad run (100% of n=1) must not trigger a rollback — need enough runs for the rate to mean anything
// After this many failed rollback attempts for the same commit, stop retrying — the
// revert is evidently blocked (merge conflict, protected WIP) and each retry is a
// doomed `git revert` paying full run cost. 2026-09-26/27: commit 17f939e accumulated
// 45 rollback-failed records in two days with zero chance of success. The commit stays
// visible in `pa improvements`' FAILED ROLLBACKS banner; only a human
// `pa improvements accept <hash>` (or the 7-day lookback expiring) ends the state
// permanently. Mirrors the rollback-accepted suppression below — same decision point,
// same "fail toward not retrying" direction.
const ROLLBACK_MAX_ATTEMPTS = 3;
// 200, not the usual 50: this read specifically feeds a safety-critical rollback decision, and
// a hypothetical high-frequency autonomously-managed skill (e.g. running every few minutes)
// would otherwise have its "24 hour" window silently truncated to well under an hour by the
// default cap. No currently-deployed skill is affected, but the cost of reading a few hundred
// small .meta JSON files is negligible next to getting this decision right.
const ROLLBACK_LOG_SAMPLE_SIZE = 200;
// Never let the self-improvement loop roll back (restore or delete) itself, regardless of what
// the rest of this function's logic would otherwise conclude — matches the same protection
// validator.ts's PROTECTED_SKILLS and self-improver.ts's excludesSelf filter apply elsewhere.
// Currently also true structurally (self-improver was hand-authored, so it has no matching
// draftsDir() entry either path checks for) — this makes it true by explicit design as well.
const SELF_NAME = 'self-improver';

/** Default exec for the deferred-CI recovery probe (gh run list). windowsHide per the
 *  repo's spawn convention — this runs nightly inside the catchup loop. */
const defaultCiExec: (command: string, options?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }> =
  (command, options) => promisify(execCb)(command, { ...options, windowsHide: true });

/** The recovery probe for the ref map's merge branch (build-spec 2.1, WP-18). With
 *  `git_workflow.flow.public_repo` set, `gh run list` gets `-R <public_repo>`; the
 *  repo rides the exec the probe already takes. No config or no refs = `main`, as before. */
async function defaultBranchProbe(): Promise<() => Promise<CiVerdict>> {
  let branch = 'main';
  let repo: string | undefined;
  try {
    const cfg = await loadConfig();
    branch = resolveTrunkRefs(cfg.git_workflow).merge_branch;
    repo = resolveFlow(cfg.git_workflow).public_repo;
  } catch { /* no readable config: today's probe */ }
  const exec: typeof defaultCiExec = repo
    ? (command, options) => defaultCiExec(command.replace(/^gh run list /, `gh run list -R ${repo} `), options)
    : defaultCiExec;
  return () => probeLatestBranchCi(branch, exec);
}

async function computeFailureRates(): Promise<Map<string, { total: number; failed: number; errors: string[] }>> {
  const rates = new Map<string, { total: number; failed: number; errors: string[] }>();
  let skillDirs: string[];
  try {
    skillDirs = await readdir(logsDir());
  } catch {
    return rates;
  }

  const cutoff = new Date(Date.now() - ROLLBACK_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  for (const skillName of skillDirs) {
    try {
      const s = await stat(join(logsDir(), skillName));
      if (!s.isDirectory()) continue;
    } catch {
      continue;
    }

    let logs: Array<{ meta: RunMeta; logPath: string }>;
    try {
      logs = await readLogs(skillName, ROLLBACK_LOG_SAMPLE_SIZE);
    } catch {
      continue;
    }

    let total = 0;
    let failed = 0;
    const errors: string[] = [];
    for (const { meta } of logs) {
      if (new Date(meta.timestamp) < cutoff) continue;
      total++;
      if (meta.status === 'error') {
        failed++;
        // Bounded: enough text for the environmental-CI guard below, never the whole log.
        if (errors.length < 10) errors.push(meta.error ?? '');
      }
    }
    if (total >= ROLLBACK_MIN_SAMPLE_SIZE) rates.set(skillName, { total, failed, errors });
  }

  return rates;
}

/**
 * Find autonomously-approved changes whose target skill is now failing at a high rate,
 * and flag them for rollback — restoring an in-place fix from its backup, or deleting a
 * brand-new autonomously-created skill entirely.
 *
 * `opts.ciProbeFn` (2026-10-17 environmental-CI gate) injects the recovery probe that
 * clears active deferred CI verifications when the branch is green again; the default
 * probes the real branch through gh. Absent deferred records mean the probe is NEVER
 * called, so existing callers and tests see no new I/O.
 */
export async function checkForRollbacks(
  census?: AlertCensus,
  opts?: { ciProbeFn?: () => Promise<CiVerdict> },
): Promise<RollbackFlag[]> {
  const rates = await computeFailureRates();
  const flags: RollbackFlag[] = [];

  for (const [skillName, { total, failed }] of rates) {
    if (skillName === SELF_NAME) continue;
    if (failed / total <= ROLLBACK_FAILURE_RATE_THRESHOLD) continue;

    // First: is skillName itself the TARGET of a recent in-place fix? (applyFix overwrites
    // the target's own skillsDir()/<skillName>/skill.md, so the draft recording that fix
    // lives at a different path — search by meta.target_skill, not by directory name.)
    const inPlaceFixes = await listDrafts();
    const matchingFixes = inPlaceFixes.filter(
      (d) => d.meta.target_skill === skillName && d.meta.applied_in_place === true
        && d.meta.status === 'approved' && d.meta.reviewed_at
        && new Date(d.meta.reviewed_at) >= new Date(Date.now() - ROLLBACK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000),
    );
    if (matchingFixes.length > 0) {
      const mostRecent = matchingFixes.reduce((a, b) =>
        (a.meta.reviewed_at! > b.meta.reviewed_at!) ? a : b);
      flags.push({ kind: 'restore', skillName, draftName: mostRecent.skill.name });
      continue;
    }

    // Second (2026-07-11, autonomous code-fix capability): did a recent applied-code-fix
    // commit target this skill? Code fixes live in git, not in a draft's backup file, so the
    // evidence is the audit trail — the most recent 'applied-code-fix' record for this skill
    // inside the lookback window supplies the commit hash to `git revert`. Checked AFTER the
    // in-place prompt-fix branch (restore is cheaper and more targeted when both exist).
    const codeFixes = (await readAuditRecords()).filter(
      (r) => r.action === 'applied-code-fix' && r.target_skill === skillName && r.commit_hash
        && new Date(r.ts) >= new Date(Date.now() - ROLLBACK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000),
    );
    if (codeFixes.length > 0) {
      const mostRecent = codeFixes.reduce((a, b) => (a.ts > b.ts ? a : b));
      flags.push({ kind: 'git-revert', skillName, draftName: mostRecent.draft, commitHash: mostRecent.commit_hash });
      continue;
    }

    // Otherwise: was skillName itself deployed as a brand-new autonomously-approved skill?
    let meta: DraftMeta;
    try {
      meta = JSON.parse(await readFile(join(draftsDir(), skillName, 'draft.meta.json'), 'utf8'));
    } catch {
      continue; // not an autonomous change we know about — leave it alone
    }
    if (
      meta.status === 'approved'
      && meta.approved_autonomously === true
      && meta.applied_in_place !== true
      && meta.reviewed_at
      && new Date(meta.reviewed_at) >= new Date(Date.now() - ROLLBACK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    ) {
      flags.push({ kind: 'delete', skillName, draftName: skillName });
    }
  }

  // Maintenance-job code fixes (2026-08-23). computeFailureRates() reads
  // ~/.pa/logs/<skill>/, and a declared MaintenanceJob has no such directory —
  // so the loop above is structurally blind to them. The ledger is the only
  // instrument that can see a job regress.
  //
  // Single audit-trail read (2026-09-28, the systemic-failure spec §3.9): reused by the
  // maintenance-job arm below, the subsystem arm, and the acceptance/attempt filter at the
  // end of this function — was three separate readAuditRecords() calls.
  const auditRecords = await readAuditRecords();
  const ledger = await readLedger();
  const flagged = new Set(flags.map((f) => f.skillName));

  // --- Environmental-CI recovery arm (2026-10-17, the Oct 14 infra-sweep F6 item) ---
  // A deferred CI verification clears when the branch's latest run is green: a green HEAD
  // that post-dates the billing outage verifies every landed fix beneath it, so each
  // active deferred commit gets a 'ci-verification-completed' record (latest-wins clears
  // the deferred state — see ciVerificationStates). Still-red / unprobeable leaves the
  // state active SILENTLY: the environmental class is FULLY SILENT (operator amendment
  // 2026-10-17 — zero pages; the audit trail is the surface), so recovery stays quiet
  // too, and a nightly "still deferred" page is exactly the storm this gate stops. Zero
  // CI I/O when nothing is deferred —
  // the common path, so existing callers and tests never see a probe.
  const ciStates = ciVerificationStates(auditRecords);
  const activeDeferred = [...ciStates.values()].filter((s) => s.state === 'deferred'
    && new Date(s.record.ts).getTime() >= Date.now() - ROLLBACK_LOOKBACK_DAYS * 86_400_000);
  if (activeDeferred.length > 0) {
    const probe = opts?.ciProbeFn ?? (await defaultBranchProbe());
    try {
      const verdict = await probe();
      if (verdict.kind === 'branch-green') {
        for (const s of activeDeferred) {
          await appendAuditRecord({
            ts: new Date().toISOString(),
            draft: s.record.draft,
            source_type: 'failure',
            target_skill: s.record.target_skill,
            action: 'ci-verification-completed',
            risk_flags: [],
            reason: `Deferred CI verification cleared — branch run concluded green (head ${'headSha' in verdict && verdict.headSha ? verdict.headSha.slice(0, 12) : 'unknown'}).`,
            commit_hash: s.record.commit_hash,
            ci_probe: 'success',
          });
        }
        console.log(`[failure-analyzer] cleared ${activeDeferred.length} deferred CI verification(s) — latest branch run is green`);
      }
    } catch (err: unknown) {
      // Recovery is best-effort bookkeeping — never break the rollback pass over it.
      console.warn('[failure-analyzer] deferred-CI recovery probe failed:', err instanceof Error ? err.message : String(err));
    }
  }

  for (const r of auditRecords) {
    if (r.action !== 'applied-code-fix' || r.target_kind !== 'maintenance-job') continue;
    if (!r.commit_hash || !r.target_skill || flagged.has(r.target_skill)) continue;
    if (new Date(r.ts) < new Date(Date.now() - ROLLBACK_LOOKBACK_DAYS * 86_400_000)) continue;
    const st = ledger.jobs[r.target_skill];
    if (!st || (st.consecutiveFailures ?? 0) < 2) continue;
    const attemptMs = st.lastAttemptAt ? new Date(st.lastAttemptAt).getTime() : NaN;
    if (!Number.isFinite(attemptMs) || attemptMs <= new Date(r.ts).getTime()) continue;
    flags.push({ kind: 'git-revert', skillName: r.target_skill, draftName: r.draft, commitHash: r.commit_hash });
    flagged.add(r.target_skill);
  }

  // Subsystem code-fix rollback arm (2026-09-28, the systemic-failure spec §3.9): a census
  // family the detector pass has re-flagged as `regressedAfterFix` (lastSeen > the latest
  // fix-ledger record's fixedAt) whose `fixCommit` matches an `applied-code-fix` audit record
  // for a `target_kind:'subsystem'` proposal gets the same git-revert treatment as a
  // maintenance-job regression. Correlated on commit hash, not family name (a subsystem owner
  // name can collide with a maintenance-job name — C-14).
  if (census) {
    const lookbackMs = Date.now() - ROLLBACK_LOOKBACK_DAYS * 86_400_000;
    const flaggedCommits = new Set(flags.map((f) => normalizeCommitKey(f.commitHash)).filter(Boolean));
    for (const fam of census.families) {
      if (!fam.regressedAfterFix || !fam.fixCommit) continue;
      const famKey = normalizeCommitKey(fam.fixCommit);
      if (!famKey) continue;
      const rec = auditRecords
        .filter((r) => r.action === 'applied-code-fix' && r.target_kind === 'subsystem' && r.commit_hash && r.target_skill
          && new Date(r.ts).getTime() >= lookbackMs)
        .filter((r) => { const k = normalizeCommitKey(r.commit_hash)!; return k === famKey || k.startsWith(famKey) || famKey.startsWith(k); })
        .sort((a, b) => (a.ts < b.ts ? 1 : -1))[0];
      if (!rec) continue;
      const key = normalizeCommitKey(rec.commit_hash)!;
      if (flaggedCommits.has(key)) continue;
      flags.push({ kind: 'git-revert', skillName: rec.target_skill!, draftName: rec.draft, commitHash: rec.commit_hash, targetKind: 'subsystem' });
      flaggedCommits.add(key);
    }
  }

  // Suppress any 'git-revert' flag whose commit a human already reviewed and decided to KEEP
  // (a 'rollback-accepted' audit record — see improvements.ts's acceptRollbackCommand). Reuses
  // the SAME reader `pa improvements` uses to build its own ACCEPTED FAILED ROLLBACKS banner
  // (acceptedRollbackCommits over readAuditRecords) rather than a second parser — unify, don't
  // fork. Without this, the executor retries `git revert` on an accepted commit every run
  // forever (see self-improver.ts's rollback()). Logged once at info level, never alerted —
  // this is expected, human-decided behavior, not a failure.
  //
  // Attempt cap (2026-09-28): the SAME single readAuditRecords() pass also counts
  // 'rollback-failed' records per commit, prefix-tolerantly the same way
  // findAcceptancePrefixTolerant matches (a short sha and its full sha are the same commit).
  // Once a commit has ROLLBACK_MAX_ATTEMPTS failed attempts on record, the revert is
  // evidently blocked — drop the flag instead of re-attempting a doomed `git revert` every
  // run. Acceptance still wins when both apply (it is the explicit human decision).
  const acceptedMap = acceptedRollbackCommits(auditRecords);
  const rollbackFailedRecords = auditRecords.filter(
    (r) => r.action === 'rollback-failed' && r.commit_hash,
  );
  // C-8 arm (2026-09-28 approval wave): a commit whose `git revert` already
  // succeeded — an operator Undo or an autonomous rollback wrote a 'rolled-back'
  // record carrying revert_commit_hash — must never be re-flagged. Without this,
  // checkForRollbacks re-flags the commit every night and rollback() retries a
  // doomed `git revert` on an already-reverted commit forever.
  const rolledBackRecords = auditRecords.filter(
    (r) => r.action === 'rolled-back' && r.commit_hash && r.revert_commit_hash,
  );
  return flags.filter((f) => {
    if (f.kind !== 'git-revert' || !f.commitHash) return true;

    // Environmental-CI guard (2026-10-17, the Oct 14 infra-sweep F6 item): when EVERY
    // failure in the condemned skill's window is the billing-blocked class, the elevated
    // rate is not evidence the fix is bad — the remote CI never ran. Drop the flag: the
    // pushed fix stays live with its verification deferred (code-fixer's post-push arm
    // records that state). ANY real failure in the window keeps the flag — fail-toward-
    // today's-behavior. errors are capped at the 10 most recent (computeFailureRates).
    const rate = rates.get(f.skillName);
    if (rate && rate.errors.length > 0 && rate.errors.every((e) => isEnvironmentalCIText(e))) {
      console.log(`[failure-analyzer] skipping rollback of commit ${f.commitHash} (${f.skillName}) — all ${rate.errors.length} window failure(s) are environmental CI (billing-blocked); verification deferred, not condemned`);
      return false;
    }

    const revertKey = normalizeCommitKey(f.commitHash);
    const alreadyReverted = rolledBackRecords.some((r) => {
      const recordKey = normalizeCommitKey(r.commit_hash);
      return recordKey !== undefined && revertKey !== undefined
        && (recordKey === revertKey || recordKey.startsWith(revertKey) || revertKey.startsWith(recordKey));
    });
    if (alreadyReverted) {
      console.log(`[failure-analyzer] skipping rollback of commit ${f.commitHash} (${f.skillName}) — already reverted (a 'rolled-back' record carries revert_commit_hash)`);
      return false;
    }
    const acceptance = findAcceptancePrefixTolerant(acceptedMap, f.commitHash);
    if (acceptance) {
      console.log(`[failure-analyzer] skipping rollback of commit ${f.commitHash} (${f.skillName}) — accepted ${acceptance.accepted_at ?? acceptance.ts} by ${acceptance.accepted_by ?? 'human'}: ${acceptance.reason}`);
      return false;
    }
    const key = normalizeCommitKey(f.commitHash);
    const matchCount = rollbackFailedRecords.filter((r) => {
      const recordKey = normalizeCommitKey(r.commit_hash);
      return recordKey !== undefined && key !== undefined
        && (recordKey === key || recordKey.startsWith(key) || key.startsWith(recordKey));
    }).length;
    if (matchCount >= ROLLBACK_MAX_ATTEMPTS) {
      console.log(`[failure-analyzer] skipping rollback of commit ${f.commitHash} (${f.skillName}) — ${matchCount} failed rollback attempts on record (>= ${ROLLBACK_MAX_ATTEMPTS}); needs human review via \`pa improvements accept\`.`);
      return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Quota contract drift prompt & drafter (AI-413 phase-2, 2026-10-11)
// ---------------------------------------------------------------------------

export interface QuotaContractDriftPromptInput {
  worker: string;
  misses: number;
  firstMiss: string;
  lastMiss: string;
  lastClassifiedAt: string;
  samples: string[];
}

export function buildQuotaContractDriftPrompt(input: QuotaContractDriftPromptInput): string {
  // The ledger stores miss bodies verbatim (truncated only) — redact here, at the
  // LLM egress seam, like every other prompt path (redactSecrets contract).
  const sampleLines = input.samples.length > 0
    ? input.samples.map((s) => `- ${(redactSecrets(s) as string).slice(0, 300)}`).join('\n')
    : '- (none captured)';

  return `You are diagnosing quota contract drift in worker '${input.worker}'.
Rate-limit parsing produced ${input.misses} unparseable misses between ${input.firstMiss} and ${input.lastMiss}.
The worker previously classified rate limits normally until ${input.lastClassifiedAt}.

## Code Target
pa/src/rate-limits.ts

## Raw Miss Samples
${sampleLines}

## Task
Diagnose why the upstream provider's error response body or status code changed.
Draft a parser patch for pa/src/rate-limits.ts that recognizes this new error shape,
along with can-fail test fixtures proving discrimination.`;
}

export interface DraftQuotaContractDriftOptions {
  paHome: string;
  sinceMs: number;
  untilMs: number;
  runner?: typeof runWithFailover;
  minMisses?: number;
}

export interface QuotaDriftDraftOutcome {
  worker?: string;
  name?: string;
  status: 'saved' | 'skipped-pending-exists' | 'duplicate-skipped' | 'failed';
  proposal?: DraftProposal;
  error?: string;
}

export async function draftQuotaContractDriftPatches(
  opts: DraftQuotaContractDriftOptions,
): Promise<QuotaDriftDraftOutcome[]> {
  const runner = opts.runner ?? runWithFailover;
  let raw = '';
  try {
    raw = await readFile(join(opts.paHome, RATE_LIMIT_UNPARSEABLE_FILENAME), 'utf8');
  } catch {
    return [];
  }
  const rows: QuotaContractLedgerRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  const catalog = await readClassificationCatalog(opts.paHome);
  const drifted = evaluateQuotaContractDrift({
    catalog,
    ledgerRows: rows,
    sinceMs: opts.sinceMs,
    untilMs: opts.untilMs,
    minMisses: opts.minMisses,
  });
  if (drifted.length === 0) return [];

  const pendingDrafts = await listDrafts('pending');
  const outcomes: QuotaDriftDraftOutcome[] = [];

  for (const c of drifted) {
    // Full seam-name prefix (`…-parser-fix`), never the bare `quota-contract-<worker>`
    // prefix: a worker whose name prefixes another's must not swallow that
    // worker's pending proposals.
    const alreadyPending = pendingDrafts.some((d) => d.skill.name.startsWith(`quota-contract-${c.worker}-parser-fix`));
    if (alreadyPending) {
      outcomes.push({
        worker: c.worker,
        status: 'skipped-pending-exists',
      });
      continue;
    }

    const prompt = buildQuotaContractDriftPrompt(c);
    let runRes;
    try {
      runRes = await runner(prompt, {
        resource: 'quota-contract-drift-draft',
        timeout: 300,
        idleTimeout: 120,
      });
    } catch (err: unknown) {
      outcomes.push({
        worker: c.worker,
        status: 'failed',
        error: (redactSecrets(err instanceof Error ? err.message : String(err)) as string).slice(0, 200),
      });
      continue;
    }

    if (!runRes.result.success) {
      outcomes.push({
        worker: c.worker,
        status: 'failed',
        error: (redactSecrets(runRes.result.error ?? 'worker failed') as string).slice(0, 200),
      });
      continue;
    }

    // The draft run returns free text (the patch), possibly fenced — strip fences,
    // scrub secret-shaped strings (the worker's stdout is unredacted at the exec seam;
    // the proposal persists verbatim), then refuse an empty patch rather than landing
    // a contentless proposal.
    const draftedPatch = (redactSecrets(stripMarkdownFences(runRes.result.output)) as string).trim();
    if (!draftedPatch) {
      outcomes.push({
        worker: c.worker,
        status: 'failed',
        error: 'empty draft response',
      });
      continue;
    }

    try {
      const draftRes = await draftQuotaContractPatch({
        worker: c.worker,
        misses: c.misses,
        lastClassifiedAt: c.lastClassifiedAt,
        evidence: c.samples.map((s) => (redactSecrets(s) as string).slice(0, 300)),
        draftedPatch,
      });
      outcomes.push({
        worker: c.worker,
        name: draftRes.name,
        status: draftRes.status,
        proposal: draftRes.proposal,
      });
    } catch (err: unknown) {
      outcomes.push({
        worker: c.worker,
        status: 'failed',
        error: (redactSecrets(err instanceof Error ? err.message : String(err)) as string).slice(0, 200),
      });
    }
  }

  return outcomes;
}
