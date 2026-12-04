// WP-RP12 — apply and undo (plans/2026-09-30-routing-policy-as-prose-SPEC.md
// §2.7, §4.15 Edit 3).
//
// `applyPolicyDelta` is the ONLY writer of `config.yaml` in this wave, and it is
// built so that a bad compile cannot reach the file:
// 1. the targets the ops were computed against must still be the targets on disk
//    (else `drifted` — nothing written, the cycle job cards it and recompiles);
// 2. the spliced text must re-parse with NO `[config]` warning (`parse`) and every
//    changed path must PARSE to the intended value (`mismatch`) — this is RP10's
//    ninth reject code, `value`, and it belongs to the caller because only the
//    caller has the spliced text;
// 3. every byte outside the splice's written ranges must be the byte that was
//    there (`collateral`);
// 4. the pre-edit bytes go to PT6 FIRST, then the write is re-read from disk and
//    every check re-run against the re-read text — the artifact is probed, not
//    the in-memory block. A failure restores PT6 and marks the record
//    `restored`.
// 5. only then is PT5 written and `state.expectedTargetsHash` advanced, so the
//    next tick's drift trigger sees the hash this apply actually verified.
//
// Everything runs inside LK1 (§2.2): the PT3/PT5 read-modify-write and the
// `config.yaml` snapshot + write + re-read, and nothing else. Card opening,
// answer reading and spawns run AFTER the section returns.

import { mkdir, readFile } from 'fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseConfigTextCapturingWarnings } from '../../../config.js';
import { configPath } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { isTapRequired, targetsHash, type DeltaOp } from './artifact.js';
import { firstCollateralOffset, spliceConfigText, SpliceError } from './yaml-splice.js';
import {
  applySnapshotPath,
  mutatePolicyState,
  newApplyId,
  policyDir,
  readApplyRecord,
  readPendingTapRecord,
  readPolicyState,
  snapshotsDir,
  withPolicyLock,
  writeApplyRecord,
  type ApplyOpRecord,
  type ApplyOpValue,
  type ApplyRecord,
} from './store.js';
import type { PaConfig } from '../../../types.js';

/** Every seam the tests drive; the defaults are the live install's. */
export interface ApplyDeps {
  configPathFn?: () => string;
  nowFn?: () => Date;
  parse?: typeof parseConfigTextCapturingWarnings;
}

export type ApplyRefusal = 'drifted' | 'parse' | 'mismatch' | 'collateral' | 'expired' | 'restored';

export interface ApplyResult {
  status: 'applied' | 'refused';
  reason?: ApplyRefusal;
  record?: ApplyRecord;
  paths?: string[];
}

export interface ApplyPolicyDeltaInput {
  /** The ops to apply NOW: the auto part on an initial apply, the tap part on a
   *  tap Apply. */
  ops: DeltaOp[];
  /** PT2's `targetsHash` — the base of an INITIAL apply. */
  compiledTargetsHash: string;
  policyHash: string;
  /** DEFINED ⇒ this is a tap Apply (§2.7 step 2/3): the drift base becomes the
   *  pending record's `postTargetsHash ?? preTargetsHash`, and every op is
   *  recorded `tap: true`. On an initial apply these are the tap-required ops of
   *  the same compile — recorded `applied: false`, never auto-applied. */
  tapOps?: DeltaOp[];
}

const DAY_MS = 86_400_000;
const DEFAULT_UNDO_RETENTION_DAYS = 7;

/** The PARSED value at a dotted target path, or undefined when it is absent.
 *  `workers.<name>.<field>` reads the worker whose `name` equals `<name>`. */
export function readTargetPath(cfg: PaConfig, path: string): unknown {
  const segments = path.split('.');
  if (segments[0] === 'workers') {
    const worker = (cfg.workers ?? []).find((w) => w.name === segments[1]);
    if (worker === undefined) return undefined;
    return segments.length === 2 ? worker : (worker as unknown as Record<string, unknown>)[segments[2]];
  }
  let cur: unknown = (cfg as unknown as Record<string, unknown>)[segments[0]];
  for (let i = 1; i < segments.length; i++) {
    if (cur === undefined || cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[segments[i]];
  }
  return cur;
}

function snapshotValue(cfg: PaConfig, path: string): ApplyOpValue {
  const value = readTargetPath(cfg, path);
  return value === undefined ? { present: false } : { present: true, value };
}

function intendedValue(op: DeltaOp): ApplyOpValue {
  return op.op === 'set' ? { present: true, value: op.value } : { present: false };
}

type Check = { ok: true } | { ok: false; reason: ApplyRefusal; paths?: string[] };

/** Steps 4 and 6's checks, run against a candidate text. `preRaw` is the text the
 *  splice replaced (`ranges` are offsets into the candidate). */
function verifyCandidate(
  text: string,
  preRaw: string,
  ops: DeltaOp[],
  ranges: Array<[number, number]>,
  sourcePath: string,
  parse: typeof parseConfigTextCapturingWarnings,
): Check {
  let parsed: { config: PaConfig; warnings: string[] };
  try {
    parsed = parse(text, sourcePath);
  } catch {
    return { ok: false, reason: 'parse' };
  }
  if (parsed.warnings.length > 0) return { ok: false, reason: 'parse' };
  const bad: string[] = [];
  for (const op of ops) {
    const got = readTargetPath(parsed.config, op.path);
    const want = op.op === 'set' ? op.value : undefined;
    if (!isDeepStrictEqual(got, want)) bad.push(op.path);
  }
  if (bad.length > 0) return { ok: false, reason: 'mismatch', paths: bad };
  if (firstCollateralOffset(preRaw, { text, ranges }) !== null) return { ok: false, reason: 'collateral' };
  return { ok: true };
}

function spliceOrRefuse(raw: string, ops: DeltaOp[]): { ok: true; text: string; ranges: Array<[number, number]> } | ApplyResult {
  try {
    const spliced = spliceConfigText(raw, ops);
    return { ok: true, text: spliced.text, ranges: spliced.ranges };
  } catch (err) {
    if (!(err instanceof SpliceError)) throw err;
    // `unknown-worker` and `unresolvable` are op-level failures: the change cannot
    // be realized as intended, which is the same class as a value mismatch.
    const reason: ApplyRefusal = err.code === 'parse' ? 'parse' : err.code === 'collateral' ? 'collateral' : 'mismatch';
    return { status: 'refused', reason, paths: ops.map((o) => o.path) };
  }
}

function resolveDeps(deps: ApplyDeps) {
  return {
    path: deps.configPathFn ?? configPath,
    now: deps.nowFn ?? (() => new Date()),
    parse: deps.parse ?? parseConfigTextCapturingWarnings,
  };
}

function parseOrNull(
  text: string,
  sourcePath: string,
  parse: typeof parseConfigTextCapturingWarnings,
): PaConfig | null {
  try {
    return parse(text, sourcePath).config;
  } catch {
    return null;
  }
}

export async function applyPolicyDelta(
  input: ApplyPolicyDeltaInput,
  deps: ApplyDeps = {},
): Promise<ApplyResult> {
  const { path: configPathFn, now, parse } = resolveDeps(deps);
  return withPolicyLock(async () => {
    const configPathNow = configPathFn();
    const preRaw = await readFile(configPathNow, 'utf8');
    const current = parseOrNull(preRaw, configPathNow, parse);
    if (current === null) return { status: 'refused', reason: 'parse' };
    const preTargetsHash = targetsHash(current);

    // --- step 2: the ops must have been computed against THESE targets -------
    let base: string | null;
    if (input.tapOps !== undefined) {
      const pending = await readPendingTapRecord();
      base = pending ? pending.postTargetsHash ?? pending.preTargetsHash : (await readPolicyState()).expectedTargetsHash;
    } else {
      base = input.compiledTargetsHash;
    }
    if (base === null || preTargetsHash !== base) return { status: 'refused', reason: 'drifted' };

    // --- step 3: splice -----------------------------------------------------
    const opsToApply = input.ops;
    const spliced = spliceOrRefuse(preRaw, opsToApply);
    if ('status' in spliced) return spliced;

    // --- step 4: check the spliced text BEFORE anything is written ----------
    const check = verifyCandidate(spliced.text, preRaw, opsToApply, spliced.ranges, configPathNow, parse);
    if (!check.ok) {
      return { status: 'refused', reason: check.reason, paths: check.paths };
    }

    // --- step 5: snapshot, then write --------------------------------------
    const id = newApplyId();
    const appliedAt = now().toISOString();
    await mkdir(snapshotsDir(), { recursive: true });
    await writeFileAtomic(applySnapshotPath(id), preRaw);
    await writeFileAtomic(configPathNow, spliced.text);

    // --- step 6: probe the artifact, not the block -------------------------
    const postRaw = await readFile(configPathNow, 'utf8');
    const postCheck = verifyCandidate(postRaw, preRaw, opsToApply, spliced.ranges, configPathNow, parse);
    if (!postCheck.ok) {
      await writeFileAtomic(configPathNow, preRaw);
      const restored = (await readFile(configPathNow, 'utf8')) === preRaw;
      const rec = buildRecord({
        id,
        at: appliedAt,
        policyHash: input.policyHash,
        compiledTargetsHash: input.compiledTargetsHash,
        preTargetsHash,
        postTargetsHash: null,
        ops: opRecords(current, input, opsToApply),
        snapshot: `snapshots/${id}.yaml`,
        cardKind: null,
        status: 'restored',
      });
      await writeApplyRecord(rec);
      if (!restored) {
        // Fail LOUD, not quiet: the snapshot did not come back byte-for-byte, so
        // config.yaml is in an unknown state and only the operator can settle it.
        throw new Error(
          `routing-policy apply ${id}: the pre-edit snapshot did NOT restore byte-for-byte; ${configPathNow} needs a human`,
        );
      }
      return { status: 'refused', reason: 'restored', record: rec, paths: postCheck.paths };
    }

    // --- step 7: the record, then the expected hash ------------------------
    const postCfg = parseOrNull(postRaw, configPathNow, parse);
    if (postCfg === null) return { status: 'refused', reason: 'parse' };
    const postTargetsHash = opsToApply.length > 0 ? targetsHash(postCfg) : null;
    const rec = buildRecord({
      id,
      at: appliedAt,
      policyHash: input.policyHash,
      compiledTargetsHash: input.compiledTargetsHash,
      preTargetsHash,
      postTargetsHash,
      ops: opRecords(current, input, opsToApply),
      snapshot: `snapshots/${id}.yaml`,
      cardKind: input.tapOps !== undefined ? 'tap' : opsToApply.length > 0 ? 'applied' : 'nothing',
      status: cardStatus(input, opsToApply),
    });
    await writeApplyRecord(rec);
    await mutatePolicyState((state) => {
      state.expectedTargetsHash = targetsHash(postCfg);
    });
    return { status: 'applied', record: rec };
  });
}

function cardStatus(input: ApplyPolicyDeltaInput, opsToApply: DeltaOp[]): ApplyRecord['status'] {
  // A tap Apply's ops ARE the tap, so it lands as `applied`. On an initial apply
  // a non-empty `tapOps` means part of the compile waits for the operator.
  const pendingTaps = input.tapOps === undefined ? 0 : input.tapOps.length;
  if (input.tapOps !== undefined) return opsToApply.length > 0 ? 'applied' : 'pending-tap';
  if (pendingTaps > 0) return opsToApply.length > 0 ? 'partially-applied' : 'pending-tap';
  return 'applied';
}

function opRecords(current: PaConfig, input: ApplyPolicyDeltaInput, opsToApply: DeltaOp[]): ApplyOpRecord[] {
  const tapMode = input.tapOps !== undefined;
  const applied: ApplyOpRecord[] = opsToApply.map((op) => ({
    path: op.path,
    tap: tapMode || isTapRequired(op, current, current.model_router?.policy),
    applied: true,
    before: snapshotValue(current, op.path),
    after: intendedValue(op),
  }));
  if (tapMode) return applied;
  // The tap-required ops of the same compile: recorded, NOT applied.
  const pending: ApplyOpRecord[] = (input.tapOps ?? []).map((op) => ({
    path: op.path,
    tap: true,
    applied: false,
    before: snapshotValue(current, op.path),
    after: intendedValue(op),
  }));
  return [...applied, ...pending];
}

function buildRecord(input: {
  id: string;
  at: string;
  policyHash: string;
  compiledTargetsHash: string;
  preTargetsHash: string;
  postTargetsHash: string | null;
  ops: ApplyOpRecord[];
  snapshot: string;
  cardKind: ApplyRecord['cardKind'];
  status: ApplyRecord['status'];
}): ApplyRecord {
  return { schemaVersion: 1, ...input };
}

/**
 * Undo an apply. Builds the INVERSE ops from each applied op's `before` value and
 * puts them through the SAME splice + checks as an apply. Refuses `drifted` (with
 * the paths that moved) when the current parsed value at an applied path no longer
 * equals the recorded `after` — unless `force`, which is the card's "Undo anyway".
 * Allowed only within `undo_retention_days` of the apply (else `expired`).
 * `forceSnapshot` is the CLI-only emergency path: it restores PT6 over the WHOLE
 * file, and never writes a new snapshot of its own (PT5's `snapshot` path must
 * keep pointing at the bytes that restore this apply).
 */
export async function undoApply(
  id: string,
  opts: { force?: boolean; forceSnapshot?: boolean } = {},
  deps: ApplyDeps = {},
): Promise<ApplyResult> {
  const { path: configPathFn, now, parse } = resolveDeps(deps);
  return withPolicyLock(async () => {
    const rec = await readApplyRecord(id);
    if (rec === null) {
      throw new Error(`no apply record '${id}' under ${policyDir()}/applies — nothing to undo`);
    }
    const configPathNow = configPathFn();
    const preRaw = await readFile(configPathNow, 'utf8');
    const current = parseOrNull(preRaw, configPathNow, parse);
    if (current === null) return { status: 'refused', reason: 'parse' };

    const retentionDays = current.model_router?.policy?.undo_retention_days ?? DEFAULT_UNDO_RETENTION_DAYS;
    if (now().getTime() - Date.parse(rec.at) > retentionDays * DAY_MS) {
      return { status: 'refused', reason: 'expired', record: rec };
    }

    if (opts.forceSnapshot === true) {
      const snapshot = await readFile(applySnapshotPath(id), 'utf8');
      await writeFileAtomic(configPathNow, snapshot);
      const written = await readFile(configPathNow, 'utf8');
      if (written !== snapshot) return { status: 'refused', reason: 'collateral', record: rec };
      const restored = buildRecord({
        id: rec.id,
        at: rec.at,
        policyHash: rec.policyHash,
        compiledTargetsHash: rec.compiledTargetsHash,
        preTargetsHash: rec.preTargetsHash,
        postTargetsHash: rec.postTargetsHash,
        ops: rec.ops,
        snapshot: rec.snapshot,
        cardKind: rec.cardKind,
        status: 'restored',
      });
      await writeApplyRecord(restored);
      await setExpectedHashFrom(snapshot, configPathNow, parse);
      return { status: 'applied', record: restored };
    }

    const appliedOps = rec.ops.filter((o) => o.applied);
    if (opts.force !== true) {
      const drifted = appliedOps
        .filter((o) => !isDeepStrictEqual(readTargetPath(current, o.path), o.after.present ? o.after.value : undefined))
        .map((o) => o.path);
      if (drifted.length > 0) return { status: 'refused', reason: 'drifted', record: rec, paths: drifted };
    }

    const inverse: DeltaOp[] = appliedOps.map((o) =>
      o.before.present ? { op: 'set' as const, path: o.path, value: o.before.value } : { op: 'remove' as const, path: o.path },
    );
    if (inverse.length === 0) return { status: 'applied', record: rec };

    const spliced = spliceOrRefuse(preRaw, inverse);
    if ('status' in spliced) return { ...spliced, record: rec };
    const check = verifyCandidate(spliced.text, preRaw, inverse, spliced.ranges, configPathNow, parse);
    if (!check.ok) return { status: 'refused', reason: check.reason, record: rec, paths: check.paths };

    await writeFileAtomic(configPathNow, spliced.text);
    const postRaw = await readFile(configPathNow, 'utf8');
    const postCheck = verifyCandidate(postRaw, preRaw, inverse, spliced.ranges, configPathNow, parse);
    if (!postCheck.ok) {
      await writeFileAtomic(configPathNow, preRaw);
      const restored = buildRecord({
        id: rec.id,
        at: rec.at,
        policyHash: rec.policyHash,
        compiledTargetsHash: rec.compiledTargetsHash,
        preTargetsHash: rec.preTargetsHash,
        postTargetsHash: rec.postTargetsHash,
        ops: rec.ops,
        snapshot: rec.snapshot,
        cardKind: rec.cardKind,
        status: 'restored',
      });
      await writeApplyRecord(restored);
      return { status: 'refused', reason: 'restored', record: restored, paths: postCheck.paths };
    }

    const undone = buildRecord({
      id: rec.id,
      at: rec.at,
      policyHash: rec.policyHash,
      compiledTargetsHash: rec.compiledTargetsHash,
      preTargetsHash: rec.preTargetsHash,
      postTargetsHash: rec.postTargetsHash,
      ops: rec.ops,
      snapshot: rec.snapshot,
      cardKind: rec.cardKind,
      status: 'undone',
    });
    await writeApplyRecord(undone);
    await setExpectedHashFrom(postRaw, configPathNow, parse);
    return { status: 'applied', record: undone };
  });
}

async function setExpectedHashFrom(
  text: string,
  sourcePath: string,
  parse: typeof parseConfigTextCapturingWarnings,
): Promise<void> {
  const cfg = parseOrNull(text, sourcePath, parse);
  if (cfg === null) return;
  const hash = targetsHash(cfg);
  await mutatePolicyState((state) => {
    state.expectedTargetsHash = hash;
  });
}
