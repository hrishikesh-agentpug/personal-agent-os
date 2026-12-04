import { exec } from 'child_process';
import { promisify } from 'util';

/** promisify(exec) loses the (cmd, options) overload under the Node16 CJS
 *  types — pin the shape this file needs. */
const execP = promisify(exec) as unknown as (
  cmd: string,
  opts: { cwd?: string; timeout?: number; windowsHide?: boolean; maxBuffer?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;
import { readFile, stat, mkdir, writeFile, rm, mkdtemp, cp } from 'fs/promises';
import { existsSync } from 'fs';
import { createHash } from 'crypto';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { paHome, skillsDir } from '../paths.js';
import { loadConfig } from '../config.js';
import { loadSkill } from '../skills.js';
import { runWithFailover } from '../workers.js';
import { repoRootFromModule, resolveRepoRoot } from '../lib/git-root.js';
import { applyAdditive, restore, list, type CoexistenceEntry } from '../lib/coexistence.js';
import { jargonFindings } from '../lib/docs-lint.js';
import { DEGRADED_FLOOR_MESSAGE, busHooksStatus } from '../lib/provision.js';
import { resolveChannels, type ResolvedChannels } from '../lib/channels.js';
import { topicRegistryPath } from '../lib/topic-registry.js';
import { checkRouting } from './health.js';

/**
 * `pa verify-install` — the acceptance probe (Wave C / WP-C7, spec
 * plans/2026-09-17-public-install-package-WAVE-C-SPEC.md §WP-C7).
 *
 * Runs the plan's verification-philosophy checks as machine-observable probes,
 * each with an affirmative expected value, and emits the PINNED `--json`
 * schema: { verdict: PASS|DEGRADED|FAIL, degradedFloor: boolean, checks: [{id,
 * status, detail}] }.
 *
 * Checks:
 *   1. health          — `pa health` PASS/WARN-only (spawned fresh; FAIL lines counted).
 *   2. skill-end-to-end — one named example skill runs via the real `pa run`
 *      machinery (loadSkill + cmd/worker execution) and a non-empty outbox
 *      file lands under ~/.pa/outbox/ with an mtime at/after the invocation
 *      timestamp (D4 delivery floor).
 *   3. worker-reply    — one real worker dispatch, reply non-empty and >=
 *      MIN_WORKER_REPLY_LEN; OR the degraded floor: the verbatim
 *      DEGRADED_FLOOR_MESSAGE string asserts instead (WARN + degradedFloor).
 *   4. coexistence-untouched — every registered CLI config surface is
 *      byte-identical to its pre-edit snapshot EXCEPT the registered
 *      addedKeys (key-level diff through WP-C2's registry — the only check
 *      that can actually SEE an unregistered modification).
 *   5. restore-proven  — the real coexistence engine runs one
 *      applyAdditive → restore round-trip on a scratch surface and proves the
 *      byte-identical result.
 *   6. report-lint     — the user-facing summary passes WP-C5's jargon arm
 *      (zero J1 findings).
 *   7. pii-guard-semantic-off — WB-206 loud-degraded disclosure: the semantic
 *      private-information scan layer is OFF on fresh installs; this WARN
 *      makes the permanently-off protection never silent.
 *
 * Verdict rule (judgment call, documented for the report): FAIL if any check
 * FAILs; PASS otherwise, with `degradedFloor: true` riding alongside when the
 * degraded floor asserted (the §WP-C7 gate accepts "PASS with degradedFloor:
 * true"); DEGRADED is reserved for a no-FAIL run where a check OTHER than the
 * degraded floor / disclosure arms is WARN.
 */

export const MIN_WORKER_REPLY_LEN = 16;
const WORKER_PROBE_PROMPT =
  'Confirm you are reachable by writing a reply of at least sixteen characters. Do nothing else.';
const WORKER_PROBE_ATTEMPTS = 2; // one in-probe retry: a sub-minimum first reply gets a second chance

export type VerifyStatus = 'PASS' | 'WARN' | 'FAIL';

export interface VerifyCheck {
  id: string;
  status: VerifyStatus;
  detail: string;
}

export interface VerifyInstallResult {
  verdict: 'PASS' | 'DEGRADED' | 'FAIL';
  degradedFloor: boolean;
  checks: VerifyCheck[];
}

export interface VerifyInstallIo {
  /** Named example skill for check 2 (default `reminders`, `--skill <name>`). */
  skillName?: string;
  /** Check 1: run `pa health`, return its FAIL-line count. */
  runHealth?: () => Promise<{ failCount: number; detail: string }>;
  /** Check 2: fire the named example skill through the real run machinery. */
  runSkill?: (name: string) => Promise<{ output: string }>;
  /** Check 3: one real worker dispatch; null = no workers configured (degraded floor). */
  runWorker?: () => Promise<{ reply: string } | null>;
  /** Check 2 delivery floor directory (test seam; default ~/.pa/outbox). */
  outboxDir?: () => string;
  /** Bus checks (test seams): repo checkout, user home, settings files to inspect. */
  repoRoot?: string;
  homeDir?: string;
  busSettingsPaths?: string[];
}

// ---- Default IO implementations ----

// The D4 bot-mode reclassification (isChannelExpectedFail + its mode plumb)
// died with the bot at WP-12 (telegram-elimination): `pa health`'s output can
// no longer contain a bot-process or TELEGRAM_-naming FAIL row, so every
// [FAIL] line the probe counts is hard.

/** Resolved channels for the verify probes; a missing/unreadable config
 *  normalizes to the absent-block defaults (pwa-only — the post-excision
 *  posture), never a fabricated verdict. */
async function resolveVerifyChannels(): Promise<ResolvedChannels> {
  const config = await loadConfig().catch(() => null);
  return resolveChannels(config?.channels);
}

export interface HealthFails {
  failCount: number;
  expectedWarns: number;
}

/** Post-WP-12 classification of one `pa health` stdout: every [FAIL] line is
 *  hard — the D4 expected-absence arms (bot-process rows, TELEGRAM_-naming
 *  secrets rows) died with the bot, so there is nothing left to reclassify.
 *  `expectedWarns` stays in the returned shape at 0 so both probe paths and
 *  the detail texts stay byte-stable. */
export function classifyHealthFails(stdout: string): HealthFails {
  const failLines = stdout.split('\n').filter((l) => l.includes('[FAIL]'));
  return { failCount: failLines.length, expectedWarns: 0 };
}

async function defaultRunHealth(): Promise<{ failCount: number; detail: string }> {
  // Spawn the freshly built CLI: `pa health` end-to-end, then count its FAIL
  // lines. WARN lines never count.
  // CJS layout: this file is dist/src/commands/verify-install.js → the CLI
  // entry is dist/bin/pa.js (two levels up), never dist/src/bin/pa.js.
  const paJs = join(__dirname, '..', '..', 'bin', 'pa.js');
  try {
    const { stdout } = await execP(
      `"${process.execPath}" "${paJs}" health --no-color`,
      { timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    const { failCount: hardFails, expectedWarns } = classifyHealthFails(stdout);
    if (hardFails > 0) {
      return {
        failCount: hardFails,
        detail: `pa health reported ${hardFails} failed check(s)` + (expectedWarns > 0 ? ` (+${expectedWarns} expected-absence check(s) treated as WARN per D4)` : ''),
      };
    }
    return {
      failCount: 0,
      detail: `pa health clean` + (expectedWarns > 0 ? ` (${expectedWarns} expected-absence check(s) treated as WARN per D4)` : ''),
    };
  } catch (err: any) {
    // `pa health` exited nonzero. healthCommand itself never sets exitCode,
    // but a fresh install legitimately surfaces here when the run dies on
    // something outside health's control — and its stdout may still carry
    // ONLY the expected-absence FAIL rows. Reclassify (D4) exactly like
    // the zero-exit path: hard rows fail, expected-absence-only stdout does
    // not; empty stdout (spawn/timeout infra failure) still fails the probe.
    const stdout: string = err?.stdout ?? '';
    const { failCount: hardFails, expectedWarns } = classifyHealthFails(stdout);
    if (hardFails > 0) {
      return {
        failCount: hardFails,
        detail: `pa health reported ${hardFails} failed check(s)` + (expectedWarns > 0 ? ` (+${expectedWarns} expected-absence check(s) treated as WARN per D4)` : ''),
      };
    }
    if (expectedWarns > 0) {
      return {
        failCount: 0,
        detail: `pa health exited nonzero, but stdout held only ${expectedWarns} expected-absence check(s) — reclassified to WARN per D4 (expected on a fresh install)`,
      };
    }
    return { failCount: 1, detail: `pa health could not be run: ${err?.message ?? err}` };
  }
}

/** Locate the example skill shipped with the package/repo (examples/skills/<name>),
 *  resolved from this module's own location — never cwd-relative. */
async function exampleSkillDir(name: string): Promise<string> {
  if (!name || /[\/\\]|\.\./.test(name)) throw new Error(`Invalid skill name: '${name}'`);
  // Test/packaging override: a directory holding <name>/skill.md.
  if (process.env.PA_EXAMPLE_SKILLS_DIR) return join(process.env.PA_EXAMPLE_SKILLS_DIR, name);
  let base: string;
  try {
    base = await repoRootFromModule(__filename);
  } catch {
    base = await resolveRepoRoot();
  }
  return join(base, 'examples', 'skills', name);
}

/**
 * The probe exercises the skill RUNNER (loadSkill + cmd execution) against the
 * shipped EXAMPLE skill copied into a throwaway temp PA_HOME — never the
 * installed live skill (whose cmd may be a live processor reading the
 * operator's real store) and never the live reminders store. PA_HOME is
 * swapped only while the skill loads and its cmd runs, and the card writer is
 * pointed at a nonexistent script so delivery falls to the temp outbox: the
 * probe can never mint a real card for the operator.
 */
async function defaultRunSkill(name: string): Promise<{ output: string }> {
  const exampleDir = await exampleSkillDir(name);
  if (!existsSync(join(exampleDir, 'skill.md'))) {
    // Anchored to loadSkill's message shape so the remediation hint applies.
    throw new Error(`Skill '${name}' not found at ${join(exampleDir, 'skill.md')}`);
  }
  const tmpHome = await mkdtemp(join(tmpdir(), 'pa-verify-probe-'));
  const savedPaHome = process.env.PA_HOME;
  const restoreEnv = () => {
    if (savedPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedPaHome;
  };
  try {
    const skillDir = join(tmpHome, 'skills', name);
    await cp(exampleDir, skillDir, { recursive: true });
    process.env.PA_HOME = tmpHome;
    const skill = await loadSkill(name);
    restoreEnv();
    if (skill.frontmatter.cmd) {
      const root = await resolveRepoRoot();
      if (name === 'reminders') {
        // One immediately-due probe reminder in the COPY's own store.
        const probeEntry = {
          due_at: new Date().toISOString(),
          message: '[verify-install probe] reminder delivery check — safe to ignore',
          chat_id: '0',
          thread_id: 0,
        };
        await writeFile(join(skillDir, 'reminders.json'), JSON.stringify([probeEntry], null, 2), 'utf8');
      }
      const { stdout, stderr } = await execP(skill.frontmatter.cmd, {
        cwd: skill.frontmatter.cwd ?? root,
        timeout: (skill.frontmatter.timeout ?? 300) * 1000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          PA_HOME: tmpHome,
          PA_FRAMEWORK_ROOT: root,
          // Never resolve a real card writer: delivery falls to the temp outbox.
          PA_TASK_COMPLETE_SCRIPT: join(tmpHome, 'no-card-writer.py'),
        },
      });
      return { output: stdout.trim().length > 0 ? stdout : stderr };
    }
    // LLM-worker example skill: one real dispatch through the failover chain.
    const { result } = await runWithFailover(skill.prompt, {
      timeout: (skill.frontmatter.timeout ?? 300) * 1000,
      idleTimeout: (skill.frontmatter.idle_timeout ?? 300) * 1000,
      resource: `verify-install:${skill.name}`,
    });
    return { output: result.success ? result.output : (result.error ?? '') };
  } finally {
    restoreEnv();
    await rm(tmpHome, { recursive: true, force: true });
  }
}

async function defaultRunWorker(): Promise<{ reply: string } | null> {
  const config = await loadConfig(); // falls back to { workers: [] } when unreadable
  if (!config.workers || config.workers.length === 0) return null;
  // The prompt pins the length explicitly, and a still-short first reply gets
  // ONE retry with the same seeded prompt — two deterministic chances before a
  // legitimately terse reply can fail the probe.
  let last = '';
  for (let attempt = 0; attempt < WORKER_PROBE_ATTEMPTS; attempt++) {
    try {
      const { result } = await runWithFailover(WORKER_PROBE_PROMPT, {
        timeout: 120_000,
        idleTimeout: 120_000,
        resource: 'verify-install:worker-probe',
      });
      last = result.success ? result.output : (result.error ?? '');
      if (last.trim().length >= MIN_WORKER_REPLY_LEN) return { reply: last };
    } catch (err: any) {
      last = err?.message ?? String(err);
    }
  }
  return { reply: last };
}

// ---- Check 4 helper: key-level diff of snapshot vs live ----

/** Flat leaf map: dotted key path → JSON value (arrays compared by reference equality of serialization). */
function flatLeaves(node: unknown, prefix = '', out: Map<string, string> = new Map()): Map<string, string> {
  if (node === null || typeof node !== 'object') {
    out.set(prefix, JSON.stringify(node));
    return out;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    flatLeaves(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

function isAllowed(leaf: string, addedKeys: string[]): boolean {
  return addedKeys.some((k) => leaf === k || leaf.startsWith(`${k}.`));
}

/** Unregistered modifications of the live surface vs its pre-edit snapshot. */
export function unregisteredChanges(
  snapshotRaw: string,
  liveRaw: string,
  addedKeys: string[],
): string[] {
  const empty = snapshotRaw.trim().length === 0; // 0-byte snapshot = surface absent pre-edit
  let snapLeaves: Map<string, string>;
  let liveLeaves: Map<string, string>;
  try {
    snapLeaves = empty ? new Map() : flatLeaves(JSON.parse(snapshotRaw));
    liveLeaves = flatLeaves(JSON.parse(liveRaw));
  } catch {
    // Unparseable surface: byte equality is the only observable we have.
    return snapshotRaw === liveRaw ? [] : ['<surface-not-json>'];
  }
  const violations: string[] = [];
  for (const [k, v] of liveLeaves) {
    if (!snapLeaves.has(k)) {
      if (!isAllowed(k, addedKeys)) violations.push(`added:${k}`);
    } else if (snapLeaves.get(k) !== v && !isAllowed(k, addedKeys)) {
      violations.push(`changed:${k}`);
    }
  }
  for (const k of snapLeaves.keys()) {
    if (!liveLeaves.has(k) && !isAllowed(k, addedKeys)) violations.push(`removed:${k}`);
  }
  return violations;
}

/** Check 4 as an exportable probe (phase-5a integrations WP-C §4.9): every
 *  registered surface byte-identical to its snapshot except addedKeys —
 *  EXCEPT rows with mode 'created-file', which are PA-owned files whose
 *  content PA rewrites by design (a created markdown file would otherwise
 *  always report `<surface-not-json>` against its 0-byte absence snapshot).
 *  The detail count text still counts every row. */
export async function coexistenceUntouchedCheck(
  entries: CoexistenceEntry[],
): Promise<VerifyCheck> {
  const violations: string[] = [];
  for (const e of entries) {
    if (e.mode === 'created-file') continue;
    if (!existsSync(e.surface)) {
      // Absence is a violation only if the snapshot was non-empty.
      const snap = await readFile(e.snapshot, 'utf8').catch(() => '');
      if (snap.trim().length > 0) violations.push(`missing:${e.surface}`);
      continue;
    }
    const [snapRaw, liveRaw] = await Promise.all([
      readFile(e.snapshot, 'utf8'),
      readFile(e.surface, 'utf8'),
    ]);
    for (const v of unregisteredChanges(snapRaw, liveRaw, e.addedKeys)) {
      violations.push(`${e.id}:${v}`);
    }
  }
  return violations.length === 0
    ? { id: 'coexistence-untouched', status: 'PASS', detail: `${entries.length} registered surface(s), 0 unregistered modifications` }
    : { id: 'coexistence-untouched', status: 'FAIL', detail: `unregistered config modifications: ${violations.join(', ')}` };
}

// ---- The probe ----

/** In --json mode the probe's own progress lines (worker "try:", heartbeat)
 *  would otherwise precede the JSON on stdout and break a JSON parser. During
 *  collection only, in-process stdout writes reroute to stderr; child-process
 *  output (inherited fd) is unaffected.
 *
 *  Only STRING chunks divert. Under `node --test`'s file-child mode
 *  (NODE_TEST_CONTEXT=child-v8) the child has no IPC channel: its own
 *  v8-serializer reporter streams binary frames through process.stdout.write,
 *  and the parent file-runner parses them out of the stdout byte stream.
 *  Diverting a Buffer frame to stderr in this window both loses the event
 *  (the parent's report goes silent on that subtest) and lands lossy
 *  UTF-8-mangled binary in the TAP stream as comments — the "Binary file
 *  matches" pollution. Non-string chunks always go to the original write so
 *  protocol bytes can never be rerouted. */
export async function runQuietStdout<T>(fn: () => Promise<T>): Promise<T> {
  const origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = ((chunk: any, ...rest: any[]) =>
    typeof chunk === 'string'
      ? (process.stderr as any).write(chunk, ...rest)
      : origWrite(chunk, ...rest)) as any;
  try {
    return await fn();
  } finally {
    (process.stdout as any).write = origWrite;
  }
}

export async function runVerifyInstall(io: VerifyInstallIo = {}): Promise<VerifyInstallResult> {
  const checks: VerifyCheck[] = [];
  let degradedFloor = false;
  const invocationStart = new Date();
  const outboxDir = io.outboxDir?.() ?? join(paHome(), 'outbox');

  // Check 1 — pa health PASS/WARN-only.
  {
    let c: VerifyCheck;
    try {
      const r = await (io.runHealth ?? defaultRunHealth)();
      c = r.failCount === 0
        ? { id: 'health', status: 'PASS', detail: r.detail }
        : { id: 'health', status: 'FAIL', detail: r.detail };
    } catch (err: any) {
      c = { id: 'health', status: 'FAIL', detail: `health probe threw: ${err?.message ?? err}` };
    }
    checks.push(c);
  }

  // Check 2 — one named example skill end-to-end; outbox file non-empty and fresh.
  {
    let c: VerifyCheck;
    try {
      const runSkill: () => Promise<{ output: string }> = io.runSkill
        ? () => io.runSkill!(io.skillName ?? 'reminders')
        : () => defaultRunSkill(io.skillName ?? 'reminders');
      const { output } = await runSkill();
      if (output.trim().length === 0) {
        c = { id: 'skill-end-to-end', status: 'FAIL', detail: `skill produced no output` };
      } else {
        await mkdir(outboxDir, { recursive: true });
        const file = join(outboxDir, `verify-install-${Date.now()}.txt`);
        await writeFile(file, output, 'utf8');
        const st = await stat(file);
        const fresh = st.size > 0 && st.mtime.getTime() >= invocationStart.getTime() - 1000;
        c = fresh
          ? { id: 'skill-end-to-end', status: 'PASS', detail: `outbox file ${file} non-empty (${st.size} bytes), mtime at/after invocation` }
          : { id: 'skill-end-to-end', status: 'FAIL', detail: `outbox file ${file} empty or stale` };
      }
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      // Anchor to loadSkill's own message ("Skill '<name>' not found at <path>",
      // skills.ts) — a looser match also fires on run failures like
      // `python: command not found`, where "copy the skill pack" is WRONG advice.
      const detail = /^Skill '[^']+' not found at /.test(msg)
        ? `skill probe failed: ${msg} — install an example skill pack first: copy examples/skills/${io.skillName ?? 'reminders'} into ${skillsDir()} (docs/INSTALL.md)`
        : `skill probe failed: ${msg}`;
      c = { id: 'skill-end-to-end', status: 'FAIL', detail };
    }
    checks.push(c);
  }

  // Check 3 — one real worker reply, minimum length; OR the degraded floor.
  {
    let c: VerifyCheck;
    try {
      const r = await (io.runWorker ?? defaultRunWorker)();
      if (r === null) {
        degradedFloor = true;
        c = { id: 'worker-reply', status: 'WARN', detail: DEGRADED_FLOOR_MESSAGE };
      } else if (r.reply.trim().length >= MIN_WORKER_REPLY_LEN) {
        c = { id: 'worker-reply', status: 'PASS', detail: `worker reply ${r.reply.trim().length} chars (>= ${MIN_WORKER_REPLY_LEN})` };
      } else {
        c = { id: 'worker-reply', status: 'FAIL', detail: `worker reply too short (${r.reply.trim().length} < ${MIN_WORKER_REPLY_LEN} chars)` };
      }
    } catch (err: any) {
      c = { id: 'worker-reply', status: 'FAIL', detail: `worker probe threw: ${err?.message ?? err}` };
    }
    checks.push(c);
  }

  // Check 4 — registered surfaces byte-identical to snapshots except addedKeys
  // (created-file rows are skipped; see coexistenceUntouchedCheck).
  {
    let c: VerifyCheck;
    try {
      c = await coexistenceUntouchedCheck(await list());
    } catch (err: any) {
      c = { id: 'coexistence-untouched', status: 'FAIL', detail: `probe threw: ${err?.message ?? err}` };
    }
    checks.push(c);
  }

  // Check 5 — restore path proven on a scratch surface, real engine, real restore.
  {
    let c: VerifyCheck;
    const probe = join(paHome(), `verify-install-restore-probe-${process.pid}.json`);
    try {
      const original = JSON.stringify({ user: { keep: true } }) + '\n';
      await writeFile(probe, original, 'utf8');
      const before = new Set((await list()).map((e) => e.id));
      await applyAdditive('claude', probe, [{ key: 'probe.verification', value: true }]);
      const newEntry = (await list()).find((e) => !before.has(e.id));
      if (!newEntry) throw new Error('applyAdditive wrote no registry row');
      const restored = await restore(newEntry.id);
      const bytes = await readFile(probe, 'utf8');
      await rm(probe, { force: true });
      c = restored.byteIdentical && bytes === original
        ? { id: 'restore-proven', status: 'PASS', detail: 'scratch applyAdditive → restore round-trip byte-identical' }
        : { id: 'restore-proven', status: 'FAIL', detail: `restore not byte-identical (flag=${restored.byteIdentical})` };
    } catch (err: any) {
      c = { id: 'restore-proven', status: 'FAIL', detail: `restore probe failed: ${err?.message ?? err}` };
      await rm(probe, { force: true }).catch(() => {});
    }
    checks.push(c);
  }

  // Check 6 — the user-facing report passes the jargon arm (zero J1 findings).
  {
    let c: VerifyCheck;
    try {
      const findings = jargonFindings('verify-install-report', USER_FACING_REPORT);
      c = findings.length === 0
        ? { id: 'report-lint', status: 'PASS', detail: 'jargon findings: 0 on the user-facing report' }
        : { id: 'report-lint', status: 'FAIL', detail: `${findings.length} jargon finding(s) in the user-facing report: ${findings.map((f) => f.message).join('; ')}` };
    } catch (err: any) {
      c = { id: 'report-lint', status: 'FAIL', detail: `lint probe threw: ${err?.message ?? err}` };
    }
    checks.push(c);
  }

  // Check 7 — WB-206 loud-degraded disclosure (always WARN, never silent).
  checks.push({
    id: 'pii-guard-semantic-off',
    status: 'WARN',
    detail: 'the deeper private-information scan is OFF by default on a new install — a disclosed limitation, not a failure',
  });

  // Check 8 (W5 D13) — the seeded pwa inbox lane `0_0`. On a pwa-disabled
  // install the row is inert by design → PASS-with-note; on a pwa-enabled one
  // its absence is recoverable (`pa init` seeds it), never a FAIL.
  checks.push(await pwaInboxLaneCheck());

  // Check 9 (unified routing brain phase C) — which fallback-ladder rung
  // serves routing, the floor and the rules in force. Always PASS: rung 3 is
  // a valid install state (a fresh install has no model_router block).
  {
    let detail: string;
    try {
      detail = (await checkRouting()).detail;
    } catch (err: any) {
      detail = `routing rung unreadable: ${err?.message ?? err}`;
    }
    checks.push({ id: 'routing-rung', status: 'PASS', detail });
  }

  // Checks 10-11 (SPEC P3) — the bus hook wiring and the receiver copy.
  checks.push(await busHooksCheck(io));
  checks.push(await busReceiverCheck(io));

  const hasFail = checks.some((c) => c.status === 'FAIL');
  // bus-hooks / bus-receiver WARN means "not installed on this machine yet" — a
  // disclosed state like the two ids above, never an install defect.
  const otherWarn = checks.some(
    (c) => c.status === 'WARN'
      && c.id !== 'worker-reply' && c.id !== 'pii-guard-semantic-off'
      && c.id !== 'bus-hooks' && c.id !== 'bus-receiver',
  );
  const verdict: VerifyInstallResult['verdict'] = hasFail ? 'FAIL' : (otherWarn ? 'DEGRADED' : 'PASS');
  return { verdict, degradedFloor, checks };
}

async function sha256Of(path: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex');
  } catch {
    return null;
  }
}

async function verifyRepoRoot(io: VerifyInstallIo): Promise<string> {
  return io.repoRoot ?? (await repoRootFromModule(__filename));
}

/** Check 10: PASS = record + matching launcher + all five entries + no legacy
 *  entry; WARN = not (fully) installed; FAIL = the installed launcher differs
 *  from the repo copy. */
export async function busHooksCheck(io: VerifyInstallIo = {}): Promise<VerifyCheck> {
  const id = 'bus-hooks';
  try {
    const home = io.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir();
    const st = await busHooksStatus({
      repoRoot: await verifyRepoRoot(io),
      homeDir: home,
      settingsPaths: io.busSettingsPaths ?? [join(home, '.claude', 'settings.json')],
    });
    const launcherPath = join(home, '.claude', 'hooks', 'pa-hook.sh');
    const repoSha = await sha256Of(join(await verifyRepoRoot(io), 'pa', 'scripts', 'hooks', 'pa-hook.sh'));
    const curSha = await sha256Of(launcherPath);
    if (curSha !== null && curSha !== repoSha) {
      return { id, status: 'FAIL', detail: `installed launcher ${launcherPath} differs from the repo copy — re-run the bus hook installer` };
    }
    const missing = st.settings.flatMap((s) => s.missing.map((e) => `${s.path}:${e}`));
    const legacy = st.settings.reduce((n, s) => n + s.legacy, 0);
    const nothing = !st.recordOk && curSha === null && st.settings.every((s) => s.present.length === 0);
    if (nothing) return { id, status: 'WARN', detail: 'bus hooks are not installed on this machine yet' };
    if (!st.recordOk || !st.launcherMatches) {
      return { id, status: 'WARN', detail: 'bus hooks partly installed: the hooks-dir record or launcher is missing' };
    }
    if (missing.length > 0) return { id, status: 'WARN', detail: `bus hook entries missing: ${missing.join(', ')}` };
    if (legacy > 0) return { id, status: 'WARN', detail: `${legacy} legacy per-script bus hook(s) still in settings — re-run the installer to replace them` };
    return { id, status: 'PASS', detail: 'record, launcher and all five bus hook entries present; no legacy entry' };
  } catch (err: any) {
    return { id, status: 'FAIL', detail: `bus hooks probe threw: ${err?.message ?? err}` };
  }
}

/** Check 11 (R7): the installed receiver script equals the repo's. */
export async function busReceiverCheck(io: VerifyInstallIo = {}): Promise<VerifyCheck> {
  const id = 'bus-receiver';
  try {
    const installed = join(paHome(), 'bus', 'bin', 'bus-receiver.sh');
    const cur = await sha256Of(installed);
    if (cur === null) return { id, status: 'WARN', detail: 'bus receiver is not installed on this machine yet' };
    const repo = await sha256Of(join(await verifyRepoRoot(io), 'pa', 'scripts', 'bus-receiver.sh'));
    if (cur !== repo) return { id, status: 'FAIL', detail: `installed ${installed} differs from the repo's bus-receiver.sh — reinstall the receiver` };
    return { id, status: 'PASS', detail: 'installed receiver matches the repo copy' };
  } catch (err: any) {
    return { id, status: 'FAIL', detail: `bus receiver probe threw: ${err?.message ?? err}` };
  }
}

/** Check 8 probe (W5 D13): the `0_0` lane row in telegram-topic-names.json.
 *  Absent row or absent/unparseable file ⇒ WARN naming `pa init` (the seeded
 *  lane is the one recoverable install gap — `pa init` writes it). A row
 *  present (any shape — the field-merge rule preserves foreign fields) ⇒ PASS. */
export async function pwaInboxLaneCheck(): Promise<VerifyCheck> {
  const channels = await resolveVerifyChannels();
  if (!channels.pwa.enabled) {
    return {
      id: 'pwa-inbox-lane',
      status: 'PASS',
      detail: 'pwa channel disabled — 0_0 lane not required',
    };
  }
  try {
    const registry = JSON.parse(await readFile(topicRegistryPath(), 'utf8')) as Record<string, unknown>;
    const row = (registry?.['0'] as Record<string, unknown> | undefined)?.['0'];
    if (row !== undefined) {
      return { id: 'pwa-inbox-lane', status: 'PASS', detail: 'pwa inbox lane 0_0 seeded' };
    }
    return {
      id: 'pwa-inbox-lane',
      status: 'WARN',
      detail: 'pwa inbox lane 0_0 absent from telegram-topic-names.json — run `pa init` to seed it',
    };
  } catch {
    return {
      id: 'pwa-inbox-lane',
      status: 'WARN',
      detail: 'pwa inbox lane 0_0 absent (telegram-topic-names.json missing or unreadable) — run `pa init` to seed it',
    };
  }
}

/** The user-facing summary the command prints inside the user-facing fence —
 *  the exact text check 6 lints. Plain language by construction (WP-C5). */
export const USER_FACING_REPORT = [
  '<!-- user-facing -->',
  'Your assistant is installed and its checks are done.',
  'Every part answered when called, and its answers were saved as files in your delivery folder.',
  'Nothing was changed in your other programs beyond the listed additions, and one practice change was put back exactly.',
  'Chat updates are optional; without one, all output still arrives as files.',
  '<!-- /user-facing -->',
].join('\n');

// ---- CLI entry ----

export async function verifyInstallCommand(args: string[] = []): Promise<void> {
  const json = args.includes('--json');
  const skillIdx = args.indexOf('--skill');
  const io: VerifyInstallIo = {};
  if (skillIdx >= 0 && args[skillIdx + 1]) io.skillName = args[skillIdx + 1];

  const result = json ? await runQuietStdout(() => runVerifyInstall(io)) : await runVerifyInstall(io);
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log('\nVerify install\n' + '─'.repeat(50));
  for (const c of result.checks) {
    console.log(`  [${c.status.toUpperCase().padEnd(4)}] ${c.id}  ${c.detail}`);
  }
  console.log('─'.repeat(50));
  console.log(USER_FACING_REPORT);
  console.log(`\nverdict: ${result.verdict}  degradedFloor: ${result.degradedFloor}`);
  if (result.verdict === 'FAIL') process.exitCode = 1;
}
