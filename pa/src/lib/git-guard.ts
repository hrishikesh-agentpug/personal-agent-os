import { spawn } from 'child_process';
import { loadConfig } from '../config.js';
import { resolveRepos, type RepoEntry, type RepoId } from './git-repo-set.js';
import { normalizePath, pathsOverlap, readActive, sweepDeadOwners } from './reservations.js';
import type { Reservation } from './reservations.js';
import { log } from './log.js';
import { randomBytes } from 'crypto';
import type { PaConfig } from '../types.js';

/** One commit target that collides with a foreign active reservation (AI-243). */
export interface ClaimBlock {
  path: string;
  reservation: Pick<Reservation, 'id' | 'session' | 'note' | 'expiresAt'>;
}

export interface GitGuardResult {
  allowed: boolean;
  reason: string;
  /** Distinct failure class (AI-399): the guard could not resolve WHERE to
   *  check (repo-root resolution failed) — a mis-resolution, not a verdict
   *  about the tree. Callers must treat it as blocking (allowed:false) but
   *  never as "this tree is not a work tree". Absent on every other verdict. */
  kind?: 'guard-error';
  /** Populated only on a claims-gate refusal — the colliding targets plus the
   *  reservation that owns each (for reports/tests; `reason` already names
   *  the holders in prose). */
  claimBlocks?: ClaimBlock[];
}

export interface ClaimsCheckOptions {
  /** Repo-relative paths about to be committed (a pathspec commit's targets —
   *  `git commit -- <paths>` lands exactly these). When omitted/empty, the
   *  whole staged index is checked instead — what a bare `git commit` lands. */
  paths?: string[];
  /** The calling session's claim label (`pa claim --session`). Its own
   *  reservations never block — the wave exception: a builder committing
   *  pathspec'd files under its OWN claim must pass. Falls back to the
   *  PA_SESSION env var (same convention as `pa claim`). Absent both, EVERY
   *  active reservation counts as foreign. */
  session?: string;
}

export interface GitGuardOptions {
  /** Directory for the work-tree check (default: process cwd). */
  cwd?: string;
  /** AI-243 commit-claims gate. Opt-in per call site so non-commit consumers
   *  (the `pa status` probe, the self-improver's `git revert` guard) keep the
   *  legacy two-condition verdict; the `pa git-guard` CLI always sets it. */
  claimsCheck?: ClaimsCheckOptions;
  /** Test-only: replaces config loading. */
  loadConfigFn?: () => Promise<PaConfig>;
  /** Test-only: replaces the default repo-root resolution (AI-399), which is
   *  the repo set resolved from THIS module (`repoSet(__filename)`: the pa repo
   *  root, never bare process.cwd(); plus the profile repo in two-root mode).
   *  Ignored when `cwd` is set explicitly. */
  repoRootFn?: () => Promise<string>;
  /** Test-only (WP-13): replaces the whole repo set. Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  /** Restrict the default check to one repo of the set (e.g. a framework-only
   *  code-fix rollback). Omitted = every repo in the set. Ignored with `cwd`. */
  repo?: RepoId;
  /** Test-only: replaces the `git rev-parse --is-inside-work-tree` probe. */
  isInsideWorkTreeFn?: (cwd: string) => Promise<boolean>;
  /** Test-only: replaces the staged-index enumeration. */
  stagedPathsFn?: (cwd: string) => Promise<string[] | null>;
  /** Test-only: replaces reservations.ts's readActive. */
  readActiveFn?: (now: number) => Promise<Reservation[]>;
  /** Test-only: replaces the dead-holder sweep run before the active read. */
  sweepDeadOwnersFn?: (now: number) => Promise<number>;
  /** Test-only clock (ms epoch) for the reservation-expiry comparison. */
  now?: number;
}

/** `git rev-parse --is-inside-work-tree` — exit 0 AND stdout 'true'. Inside a
 *  bare repo git exits 0 with 'false'; outside a repo it exits 128. Anything
 *  that is not exit-0-'true' means "no" (git-root.ts:20-42 spawn precedent:
 *  windowsHide, piped stdio, never a visible console window). */
async function isInsideWorkTree(cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0 && out.trim() === 'true'));
  });
}

function runGit(cwd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    // stderr is piped but unread — resume() drains it so a chatty stderr can
    // never stall the child behind a full pipe buffer.
    child.stderr?.resume();
    child.on('error', () => resolve({ code: null, out: '' }));
    child.on('close', (code) => resolve({ code, out }));
  });
}

/** The paths a bare `git commit` would land — index entries that differ from
 *  HEAD (`git diff --cached --name-only -z`; `-z` keeps quoted/spaced paths
 *  unambiguous). On an unborn branch HEAD does not resolve, so fall back to
 *  `git ls-files -z`: there the whole index is staged content and a first
 *  commit lands all of it. `null` = git itself failed (the caller refuses —
 *  a gate that cannot see the index must not wave a commit through). */
async function stagedIndexPaths(cwd: string): Promise<string[] | null> {
  const diff = await runGit(cwd, ['diff', '--cached', '--name-only', '-z']);
  if (diff.code === 0) return diff.out.split('\0').filter(Boolean);
  const ls = await runGit(cwd, ['ls-files', '-z']);
  if (ls.code === 0) return ls.out.split('\0').filter(Boolean);
  return null;
}

/** Normalize a commit target the way `pa claim` normalizes reservation paths;
 *  inputs that can never be repo-relative (absolute, `..` escapes) normalize
 *  to null and simply cannot match a reservation. */
function normalizeTarget(p: string): string | null {
  try {
    return normalizePath(p);
  } catch {
    return null;
  }
}

/**
 * Single guard for "may a skill run git on the user's behalf?" —
 * the 2026-08-31 public-readiness program, WP-B. Allowed only when BOTH:
 *   1. config opted in: `git_workflow.enabled` is true, or the block is absent
 *      (legacy configs predate the knob; only an explicit false opts out), and
 *   2. the target directory is inside a git work tree.
 * Consumers: `pa git-guard` CLI (LLM skills), code-fixer's attemptCodeFix,
 * self-improver's git-revert rollback. Never inline this logic elsewhere.
 *
 * AI-243 claims gate (opt-in via `claimsCheck`; the `pa git-guard` CLI always
 * enables it): additionally REFUSES when a commit target — every staged index
 * path, or the caller's `--path` list — sits under another session's ACTIVE
 * (non-expired) `pa claim` reservation. Three sweep incidents on 2026-09-13/14
 * (a doc paragraph via pathspec, a lint delta via amend, visual-standard hunks
 * via a bare commit) were benign only because the swept text happened to be
 * final. Matching reuses reservations.ts's `pathsOverlap` — identical to
 * `pa claim`'s own conflict check: equal paths, or one beneath the other at a
 * `/` boundary (a directory reservation covers everything under it). Expired
 * reservations, own-session reservations, a missing reservations file, and
 * `@`-prefixed logical resources never block. The refusal names each holder.
 */
export async function checkGitWorkflowAllowed(opts: GitGuardOptions = {}): Promise<GitGuardResult> {
  let config: PaConfig;
  try {
    config = await (opts.loadConfigFn ?? loadConfig)();
  } catch (err: any) {
    return { allowed: false, reason: `config.yaml unreadable (${err?.message ?? err}) — git treated as not opted in` };
  }
  if (config.git_workflow?.enabled === false) {
    return { allowed: false, reason: 'git_workflow.enabled is false in config.yaml (run-only default) — set git_workflow: { enabled: true } to opt in' };
  }
  // AI-399: the default check directory is the pa repo root resolved from THIS
  // module's location — never bare process.cwd(). A shim/scheduler-spawned
  // caller can run from C:\Windows\System32 or any foreign cwd; the old
  // `opts.cwd ?? process.cwd()` then reported "not inside a git work tree" —
  // an allowed:false that skills read as a benign skip, hiding a
  // mis-resolution. An explicit opts.cwd override is still honoured
  // unchanged. A resolution FAILURE is a DISTINCT result class (`kind:
  // 'guard-error'`), logged, never silently folded into a work-tree verdict.
  // WP-13: in two-root mode the default check covers EVERY repo of the set (the
  // first refusal wins and names its directory); single mode has one entry and
  // behaves exactly as before.
  let cwds: string[];
  if (opts.cwd !== undefined) {
    cwds = [opts.cwd];
  } else {
    try {
      const repos = await resolveRepos(__filename, { repoSetFn: opts.repoSetFn, repoRootFn: opts.repoRootFn });
      cwds = repos.filter((r) => opts.repo === undefined || r.id === opts.repo).map((r) => r.root);
      if (cwds.length === 0) throw new Error(`repo "${opts.repo}" is not in the repo set`);
    } catch (err: any) {
      const reason = `guard-error: could not resolve the repo root to check (${err?.message ?? err}) — refusing without a work-tree verdict`;
      log('error', 'git-guard', 'repo root resolution failed', {
        refId: `s-${randomBytes(6).toString('hex')}`,
        reason,
      });
      return { allowed: false, reason, kind: 'guard-error' };
    }
  }
  for (const cwd of cwds) {
    let inside: boolean;
    try {
      inside = await (opts.isInsideWorkTreeFn ?? isInsideWorkTree)(cwd);
    } catch {
      inside = false;
    }
    if (!inside) {
      return { allowed: false, reason: `not inside a git work tree (${cwd})` };
    }

    if (opts.claimsCheck) {
      const claimsResult = await checkCommitClaims(cwd, opts);
      if (claimsResult) return claimsResult;
    }
  }

  return { allowed: true, reason: 'opted in (or legacy config) and inside a git work tree' };
}

/** The AI-243 half of the guard. Returns a refusing GitGuardResult, or null
 *  when nothing blocks. Deterministic — no judgment calls. */
async function checkCommitClaims(cwd: string, opts: GitGuardOptions): Promise<GitGuardResult | null> {
  const claimsCheck = opts.claimsCheck!;
  const session = claimsCheck.session ?? process.env.PA_SESSION;

  let targets: string[] | null;
  // `paths` present AND non-empty = pathspec mode; omitted OR empty falls back
  // to the staged index — the documented contract ("omitted/empty → the whole
  // staged index"). An explicit `paths: []` must NOT vacuously pass: a caller
  // meaning "check these paths" whose list came up empty would otherwise sail
  // through with zero targets examined.
  if (claimsCheck.paths !== undefined && claimsCheck.paths.length > 0) {
    targets = claimsCheck.paths;
  } else {
    targets = await (opts.stagedPathsFn ?? stagedIndexPaths)(cwd);
  }
  if (targets === null) {
    return {
      allowed: false,
      reason: `cannot enumerate the staged index in ${cwd} (git failed) — refusing; a commit here cannot be verified against active reservations`,
    };
  }

  const normalized = targets
    .map(normalizeTarget)
    .filter((t): t is string => t !== null);
  if (normalized.length === 0) return null;

  const now = opts.now ?? Date.now();

  // Dead-holder sweep (2026-10-29 incident): a reservation whose recorded
  // holder pid is dead is stale the moment its session exits — it must not sit
  // out its remaining TTL blocking a legitimate commit with no way to clear
  // it. Run the CANONICAL sweep (the same `sweepDeadOwners` reservation-gc
  // runs on its 5-minute cadence — pid fallback via parseSessionPid, AI-260
  // fresh-bus-cursor veto intact), so the stale row is RELEASED into the
  // ledger rather than merely ignored here: `pa claims`, the next gate pass,
  // and every other reader see it gone. Best-effort — a sweep failure never
  // blocks the gate; the expiry-filtered read below still decides.
  try {
    await (opts.sweepDeadOwnersFn ?? sweepDeadOwners)(now);
  } catch {
    /* advisory sweep — the guarded read below still decides */
  }

  let active: Reservation[];
  try {
    // readActive already drops expired rows; the extra filter here is
    // deliberate defense-in-depth — a gate must not trust that contract (or a
    // test double honouring it loosely) for its core expiry decision.
    active = (await (opts.readActiveFn ?? readActive)(now))
      .filter((r) => new Date(r.expiresAt).getTime() > now);
  } catch {
    // An unreadable store must not wedge every commit — reservations are
    // advisory (Rule 3); readActive itself already resets a corrupt store to
    // empty, so reaching this catch is genuinely exceptional.
    active = [];
  }
   // Secondary claims (secondaryOf set) are coexisting intent markers — they
   // do NOT block commits. Only primary (non-secondary) reservations from other
   // sessions block. (AI-330)
  const foreign = active.filter((r) => r.session !== session && !r.secondaryOf);

  const blocks: ClaimBlock[] = [];
  for (const target of normalized) {
    const hit = foreign.find((r) =>
      // `@`-prefixed logical resources ("@build") can never collide with a
      // filesystem path — same rule as the reservation-guard hook.
      r.paths.some((rp) => !rp.startsWith('@') && pathsOverlap(target, rp))
    );
    if (hit) {
      blocks.push({
        path: target,
        reservation: { id: hit.id, session: hit.session, note: hit.note, expiresAt: hit.expiresAt },
      });
    }
  }
  if (blocks.length === 0) return null;

  log('warn', 'reservations', 'commit-gate refusal', {
    refId: `s-${randomBytes(6).toString('hex')}`,
    session: session ?? '(none)',
    blocks: blocks.map((b) => ({ path: b.path, heldBy: b.reservation.session, reservationId: b.reservation.id })),
  });

  const detail = blocks
    .map((b) => `${b.path} held by "${b.reservation.session}"${b.reservation.note ? ` (${b.reservation.note})` : ''} until ${b.reservation.expiresAt}`)
    .join('; ');
  return {
    allowed: false,
    reason:
      `${blocks.length} commit target(s) sit under another session's ACTIVE reservation: ${detail}. ` +
      `Coordinate with the holder or wait for expiry (\`pa claims\` lists active reservations; never \`pa release --force\` without the holder's agreement).`,
    claimBlocks: blocks,
  };
}
