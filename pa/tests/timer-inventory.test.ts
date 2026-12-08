/**
 * AI-100 enforcement gate: no NEW hidden timer / due-check idiom may be added
 * to pa/src or pa/bin outside the declared maintenance framework
 * (src/lib/maintenance/) without either (a) becoming a declared job in
 * registry.ts, or (b) an explicit, justified TIMER_ALLOWLIST entry below.
 *
 * This exists because the old architecture hid destructive scheduling logic
 * behind ad-hoc setInterval/next*At/Date.now()>= idioms scattered across the
 * codebase — one such hidden timer (the bot's 24h session GC, since replaced
 * by the declared `session-gc` job) deleted 248 real Claude Code transcripts
 * on 2026-08-02. See the session-gc scoping plan.
 */
import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// This file lands at <pa>/dist/tests/timer-inventory.test.js after build, so
// __dirname there is pa/dist/tests — walk back up to the pa/ package root,
// then one more level to the repo root so the bot's source tree (a sibling
// package, not under pa/) can be scanned too.
const PA_ROOT = join(__dirname, '..', '..');
const REPO_ROOT = join(PA_ROOT, '..');
const SCAN_ROOTS = [
  join(PA_ROOT, 'src'),
  join(PA_ROOT, 'bin'),
  // (the projects/telegram-bot/src scan root died with the bot tree at WP-12)
  join(REPO_ROOT, 'projects', 'voice-inbox', 'src'),
];
const SKIP_DIR_SEGMENTS = new Set(['node_modules', 'dist', 'tests']);

const PATTERNS = [
  { id: 'setInterval', re: /\bsetInterval\s*\(/g },
  // BUGWAVE-MECH (recheck F3, 2026-10-11): the WP10 test seam replaced the bare
  // heartbeat call with an injectable clock resolved through a null-coalesced
  // alias, so the plain call pattern no longer sees the timer. This alias
  // pattern keeps that (still-running, still in-flight-only) timer visible to
  // the gate instead of letting its allowlist entry retire into invisibility.
  { id: 'setInterval-alias', re: /\?\?\s*setInterval\b/g },
  { id: 'next-at-idiom', re: /\bnext[A-Z]\w*At\b/g },
  { id: 'due-check', re: /Date\.now\(\)\s*>=/g },
] as const;

interface TimerAllowlistEntry { file: string; pattern: string; count: number; reason: string; }

export const TIMER_ALLOWLIST: TimerAllowlistEntry[] = [
  { file: 'pa/src/lib/browser-launcher.ts', pattern: 'due-check', count: 1,
    reason: 'NOT a schedule (member capabilities wave, 2026-11-30): the `Date.now() >= deadline` in openMemberProfile is a bounded foreground wait for her Chrome profile window to appear, inside ONE `pa browser ensure` CLI call; it throws on the deadline, uses no setInterval, and leaves nothing running or persisted afterwards. Not a hidden background schedule.' },
  { file: 'pa/src/worker-exec.ts', pattern: 'setInterval-alias', count: 1,
    reason: 'In-flight only: 30s heartbeat for ONE worker process; cleared when the child exits. Re-keyed 2026-10-11 (BUGWAVE-MECH, recheck F3): the AI-406 deflake wave moved the bare call behind the _setHeartbeatClockForTest injectable clock (null default = the global timer), so the entry now pins the clock-resolution site instead of a direct call — same single timer, same in-flight-only justification, runtime behavior unchanged.' },
  { file: 'pa/src/blackboard.ts', pattern: 'setInterval', count: 1,
    reason: 'AI-113: startLockRenewal() heartbeats ONE (resource, agent, contextId) lock row for the lifetime of a single long-running holder (e.g. one Telegram dispatch), stopped via its own stop() or the maxMs cap (default 6h). No durable side effect beyond refreshing an existing lock\'s heartbeat field. Now the ONLY lock-heartbeat timer in the codebase — run.ts, catchup.ts and code-fixer.ts were migrated onto this helper on 2026-08-23 so a purged row fires onLost instead of being silently discarded.' },
  { file: 'pa/src/lib/auth/broker-api.ts', pattern: 'due-check', count: 2,
    reason: 'Auth broker `waitRequest`\'s foreground poll loop (Phase A 2026-09-10 in commands/auth.ts; the loop moved verbatim into broker-api.ts in the Phase-B relogin wave 2026-09-23 so the driver polls in-process — this entry was re-keyed, not re-justified): bounded to ONE call (returns on answer/expiry/timeout, default 300s) inside one CLI invocation or one relogin run — no setInterval, no persistent daemon, nothing left running after the call returns. First due-check is the broker row\'s own expires_at; second is the timeout deadline itself. Neither writes durable state beyond the answer it was already polling for (markDelivered on the SAME row `pa auth answer`/`answerAndResume` already own) — a CLI wait idiom, not a hidden background schedule of the kind this gate exists to catch.' },
  { file: 'pa/src/lib/worker-availability.ts', pattern: 'next-at-idiom', count: 6,
    reason: 'WP-12 fix round (2026-11-15): read-only display mapping — `nextOkAt` is a stored bench-record DATA FIELD, never a scheduled timer: the six idiom hits are the field name in a doc comment, its destructure, its bounds check and the ISO conversion in the availability health reader. Nothing schedules; there is no job to declare. Row added because the availability-unification wave landed the module without one and the landing pass needs the AI-100 gate green; that wave owns amending the reason at its own landing.' },
  { file: 'pa/src/commands/catchup.ts', pattern: 'setInterval', count: 1,
    reason: 'The catchup loop\'s lane timer (2026-09-10 launch-cadence wave). Not a hidden schedule: it is the process\'s ONLY reason to stay alive, it drives the two topic lanes that used to be two per-minute Task Scheduler tasks, it writes no durable state of its own beyond re-asserting its own PID file, and it is cleared in the loop\'s shutdown path on a signal or a lost lock. Deliberately NOT unref\'d — startLockRenewal\'s interval is, so nothing else would hold the event loop open.' },
  { file: 'pa/src/commands/bus.ts', pattern: 'due-check', count: 1,
    reason: '`pa bus wait`\'s foreground poll loop (agent-bus wave, 2026-09-15): bounded to ONE CLI invocation (returns on first fresh message or the --timeout deadline, default wait) and exits the process — the same CLI-wait idiom as `pa auth wait` (see the auth.ts entry above), no setInterval, no daemon, no durable state beyond the inbox cursor the command already owns. Not a hidden background schedule.' },
  // --- unified routing brain phase D (2026-09-29): pa-core lane engine ---
  { file: 'pa/src/lib/lane-engine/executor.ts', pattern: 'setInterval', count: 1,
    reason: 'Lane-engine executor activity pump (unified routing brain phase D): scoped to ONE in-flight lane thread execution, cleared in its finally and unref()d; the updatedAt touch it writes IS that record\'s stale-demotion heartbeat — the same pump the thread-executor entry allowlists, moved into pa core for both channels.' },
  // --- channel wave W2 WP-4 (2026-09-26): projects/voice-inbox/src root ---
  { file: 'projects/voice-inbox/src/event-stream.ts', pattern: 'setInterval', count: 2,
    reason: 'In-flight only, both bound to live SSE plumbing: the per-connection SSE heartbeat (cleared on req close) and the reload-nudge debounce window. Neither mutates durable state — they carry live socket traffic only.' },
  { file: 'projects/voice-inbox/src/screencast-store.ts', pattern: 'setInterval', count: 1,
    reason: 'In-memory TTL eviction for the live-screencast frame store — the store is deliberately memory-only (no disk, no durable state to retain).' },
  { file: 'projects/voice-inbox/src/server.ts', pattern: 'setInterval', count: 1,
    reason: 'The waiting sweep (waiting-sweep.ts, 10 s, unref\'d, cleared on shutdown): a server-process cadence that finds follow-ups stuck WAITING behind already-finished work and calls the router\'s own startWaitingNow — the same handler as POST /tasks/:id/redirect. It DOES drive durable ledger transitions, but only through that handler\'s transition gate, never by its own writes; same class as the channel-engine row below. Deliberately an allowlist row, not a MaintenanceJob: it needs the live server\'s in-process handler (catchup is a separate process with no session), and it self-gates (45 s grace, per-task retry throttle). Count re-keyed 2026-11-10 (2→1): the per-connection SSE heartbeat was removed by the ws-push cutover (edda281) — /api/v1/ws is the only change channel now.' },
  { file: 'pa/src/lib/model-concurrency.ts', pattern: 'setInterval', count: 1,
    reason: 'Slot-claim heartbeat (per-model concurrency governor, stuck-threads wave 10f2d2e): ONE interval per held slot dir (stale-check/4, min 100 ms, unref\'d), cleared by stopSlotHeartbeat on release — refreshes the claim\'s ts file so a live claim is not reclaimed as stale after PA_MODEL_CAP_STALE_SLOT_MS. In-flight only, scoped to the lifetime of one slot claim; writes no durable state beyond that refresh.' },
  { file: 'projects/voice-inbox/src/system-status.ts', pattern: 'setInterval', count: 1,
    reason: 'In-memory status poll refresh — re-reads worker/system liveness into a cached snapshot; no durable state is mutated by the cadence.' },
  { file: 'projects/voice-inbox/src/channel-engine.ts', pattern: 'setInterval', count: 1,
    reason: 'The PWA channel engine\'s core sweep (channel wave W2 WP-4, spec §0 D-drain-clock + plan §5.1): the engine\'s own event loop — same class as the bot\'s poll tick, an in-process cadence that re-reads the route-queue file; every durable mutation it drives belongs to the drain/lane-store ops it invokes, not to the timer itself. Deliberately an allowlist row, not a declared MaintenanceJob: it is the product loop of the server process, not maintenance housekeeping (the 2026-09-11 lesson that kept the engine off the catchup lanes).' },
  { file: 'projects/voice-inbox/src/doctor.ts', pattern: 'setInterval', count: 1,
    reason: 'Doctor completion watcher (wp-doctor reconcile, 2026-10-26): ONE 30 s poll for a single in-flight doctor run — armed once at server boot (and re-armed by handleDoctorRun), unref()d, cleared on shutdown and resettable via __resetDoctorForTests. A tick only reads the run\'s lock + the newest report-*.md in the report dir and, on completion, clears the lock and fires the one card spawn (the report file itself is written once per RUN by the doctor engine, never per tick). Rides no shared cadence because the channel-engine tick invokes its steps via hard-coded per-feature calls (lane-reconcile pattern) and lives in a file this wave does not own — plus the doctor run must complete even with the pwa engine disabled.' },
  { file: 'projects/voice-inbox/src/pwa-thread-adapter.ts', pattern: 'setInterval', count: 1,
    reason: 'Run heartbeat (2026-12-04): ONE shared interval helper (startBeatLoop), unref()d, with a 5-failure circuit breaker. Two callers: startRunHeartbeat (per in-flight lane-thread run with voice task ids, stopped from the finally around the dispatch await) and startLivenessSweep (one per server, 60 s, started and stopped by the channel engine; covers restart-adopted workers and live tracked runs, which have no dispatch await). A tick only stamps tasks.last_heartbeat_at through the spawnLedgerScript seam.' },
  { file: 'projects/voice-inbox/src/settings-models.ts', pattern: 'next-at-idiom', count: 6,
    reason: 'NOT a timer: readModelHealth reads the producer-owned `nextOkAt` field out of `~/.pa/opencode-model-health.json` (pa/scripts/opencode-free-models.js owns the write — the name matches the field on the wire, not a next-due schedule); the value only feeds a per-row `limitedUntil` display map, no state is mutated or scheduled.' },
  { file: 'projects/voice-inbox/src/ledger.ts', pattern: 'next-at-idiom', count: 3,
    reason: 'NOT a timer (scheduled-visibility S2, 2d47d53): the scheduled-marker scan reads the producer-owned `next_check_at` field off a stored scheduled_callback payload into the local `nextCheckAt` (3 matches: the declaration plus its two uses in the Date.parse ternary) and feeds `input.scheduled.next_check_ms` — a wire-field name echoed into a summary row, never a schedule this file arms or checks; the reminder timer itself lives in the reminders pipeline, outside this scan.' },
  { file: 'pa/src/lib/flow/publish.ts', pattern: 'due-check', count: 1,
    reason: 'NOT a schedule (branch-merge-flow, 2026-12-07): the `Date.now() >= deadline` in publish() is the bounded wait for the OTHER machines\' verdict tags inside ONE `pa flow publish --wait-min` call (build spec 2.5.1); on the deadline it returns FLOW PUBLISH QUEUED and arms nothing.' },
];

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIR_SEGMENTS.has(entry)) continue;
    const full = join(dir, entry);
    let st: Stats;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
}

function toRelKey(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/');
}

/** Conservative comment stripper: removes /*...*\/ blocks and lines that
 * (after trimming) start with // or *. Can produce false negatives on an
 * inline trailing comment, but never a false positive that blocks a build. */
function stripComments(src: string): string {
  const noBlockComments = src.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlockComments
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith('//') || trimmed.startsWith('*'));
    })
    .join('\n');
}

const files: string[] = [];
for (const root of SCAN_ROOTS) walk(root, files);

function countPattern(stripped: string, id: (typeof PATTERNS)[number]['id']): number {
  const pattern = PATTERNS.find((p) => p.id === id)!;
  return (stripped.match(pattern.re) ?? []).length;
}

describe('timer inventory (AI-100 enforcement gate)', () => {
  it('scans a sane number of source files (guards against broken path resolution)', () => {
    assert.ok(files.length > 90, `expected > 90 .ts files under pa/src + pa/bin + projects/voice-inbox/src, got ${files.length}`);
  });

  it('every TIMER_ALLOWLIST entry is real: reason is justified and the count matches the source exactly', () => {
    for (const entry of TIMER_ALLOWLIST) {
      assert.ok(
        entry.reason.length >= 40,
        `TIMER_ALLOWLIST entry for '${entry.file}' (${entry.pattern}) needs a real justification (>=40 chars), not a placeholder.`,
      );
      assert.ok(
        PATTERNS.some((p) => p.id === entry.pattern),
        `TIMER_ALLOWLIST entry for '${entry.file}' references unknown pattern id '${entry.pattern}'.`,
      );

      const absPath = join(REPO_ROOT, ...entry.file.split('/'));
      let src: string;
      try {
        src = readFileSync(absPath, 'utf8');
      } catch {
        assert.fail(`stale TIMER_ALLOWLIST entry for '${entry.file}' (${entry.pattern}); remove it.`);
        continue;
      }

      const actual = countPattern(stripComments(src), entry.pattern as (typeof PATTERNS)[number]['id']);
      assert.equal(
        actual,
        entry.count,
        `stale TIMER_ALLOWLIST entry for '${entry.file}' (${entry.pattern}); remove it.`,
      );
    }
  });

  it('every hidden-timer pattern outside src/lib/maintenance/ is declared in TIMER_ALLOWLIST with the exact count', () => {
    for (const absPath of files) {
      const relKey = toRelKey(absPath);
      // Declared jobs live here by construction — this is where the
      // framework's own decision logic (decideJob/resolveEveryMs and
      // similar due-check-shaped comparisons) is allowed to live.
      if (relKey.startsWith('pa/src/lib/maintenance/')) continue;

      const stripped = stripComments(readFileSync(absPath, 'utf8'));

      for (const pattern of PATTERNS) {
        const count = countPattern(stripped, pattern.id);
        if (count === 0) continue;

        const entry = TIMER_ALLOWLIST.find((e) => e.file === relKey && e.pattern === pattern.id);
        const allowedCount = entry?.count ?? 0;

        assert.equal(
          count,
          allowedCount,
          `${relKey}: found ${count} occurrence(s) of '${pattern.id}' but TIMER_ALLOWLIST allows ${allowedCount}. ` +
          `Declare this as a maintenance job in pa/src/lib/maintenance/registry.ts, or add a TIMER_ALLOWLIST entry with a written reason (see AI-100).`,
        );
      }
    }
  });
});
