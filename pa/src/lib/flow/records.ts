/** Records of the branch-merge-flow in the private working repo (build-spec 2.2): one writer and one parser
 *  per record kind. The parsers are strict (every line, fixed order, typed values) and throw RecordError;
 *  WP-18 and the detectors import them. A record body never carries a matched private string. */
import { createHash } from 'crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { gitOut, runGit, isSha40 } from './run-git.js';

export class RecordError extends Error {
  constructor(public readonly kind: string, message: string) {
    super(`${kind}: ${message}`);
    this.name = 'RecordError';
  }
}

export const APPROVAL_V1 = 'pa-flow-approval v1';
export const VERDICT_V1 = 'pa-flow-verdict v1';
export const OUTCOME_V1 = 'pa-flow-outcome v1';

const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const STAMP_RE = /^\d{8}T\d{6}Z$/;
const NAME_RE = /^[a-z][a-z0-9-]*$/;

export const sha256Hex = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

/** `YYYYMMDDTHHMMSSZ` (UTC) of a date. */
export function stampOf(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}
/** `YYYY-MM-DDTHH:MM:SSZ` (UTC) of a date. */
export function isoOf(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, 'Z');
}
/** The date a stamp names. */
export function dateOfStamp(stamp: string): Date {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(stamp);
  if (!m) throw new RecordError('stamp', 'malformed');
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

export interface RecordName { kind: 'approval' | 'verdict' | 'outcome'; machine: string; stamp: string; scanner?: string }

/** `approval/<machine>/<stamp>` -> parts; throws RecordError on any other shape. */
export function parseApprovalName(name: string): { machine: string; stamp: string } {
  const m = /^approval\/([a-z][a-z0-9-]*)\/(\d{8}T\d{6}Z)$/.exec(name);
  if (!m) throw new RecordError('approval', 'malformed tag name');
  return { machine: m[1], stamp: m[2] };
}
export const approvalName = (machine: string, stamp: string): string => `approval/${machine}/${stamp}`;
export const verdictName = (scanner: string, machine: string, stamp: string): string => `verdict/${scanner}/${machine}/${stamp}`;
export const outcomeName = (machine: string, stamp: string): string => `outcome/${machine}/${stamp}`;

/** The message body of a raw annotated-tag object (`git cat-file tag`): everything after the first blank line. */
export function tagBodyOf(raw: string): string {
  const i = raw.indexOf('\n\n');
  return i < 0 ? '' : raw.slice(i + 2);
}

// ------------------------------------------------------------------ line parsing helpers ----
function headerLines(kind: string, body: string, first: string, keys: string[], opts: { terminator?: string } = {}): { values: Record<string, string>; rest: string } {
  const lines = body.split('\n');
  if (lines[0] !== first) throw new RecordError(kind, `first line must be "${first}"`);
  const values: Record<string, string> = {};
  let i = 1;
  for (const key of keys) {
    const line = lines[i];
    if (line === undefined || !line.startsWith(`${key}: `)) throw new RecordError(kind, `missing line "${key}:"`);
    values[key] = line.slice(key.length + 2);
    i++;
  }
  if (opts.terminator !== undefined) {
    if (lines[i] !== opts.terminator) throw new RecordError(kind, `missing "${opts.terminator}" line`);
    return { values, rest: lines.slice(i + 1).join('\n') };
  }
  const tail = lines.slice(i);
  if (tail.some((l) => l !== '')) throw new RecordError(kind, 'unexpected extra line');
  return { values, rest: '' };
}
function need(kind: string, key: string, ok: boolean): void {
  if (!ok) throw new RecordError(kind, `invalid value for "${key}"`);
}

// --------------------------------------------------------------------------- approval ----
export interface Approval {
  machine: string;
  candidate: string;
  baseMerge: string;
  task: string;
  requestedAt: string;
  messageSha256: string;
  /** The public commit message, bytes after the `---` line. */
  message: string;
}
const APPROVAL_KEYS = ['machine', 'candidate', 'base-merge', 'task', 'requested-at', 'message-sha256'];

export function writeApproval(a: Omit<Approval, 'messageSha256'> & { messageSha256?: string }): string {
  const hash = a.messageSha256 ?? sha256Hex(Buffer.from(a.message, 'utf8'));
  return [APPROVAL_V1, `machine: ${a.machine}`, `candidate: ${a.candidate}`, `base-merge: ${a.baseMerge}`, `task: ${a.task}`,
    `requested-at: ${a.requestedAt}`, `message-sha256: ${hash}`, '---', ''].join('\n') + a.message;
}

export function parseApproval(body: string): Approval {
  const { values: v, rest } = headerLines('approval', body, APPROVAL_V1, APPROVAL_KEYS, { terminator: '---' });
  need('approval', 'machine', NAME_RE.test(v['machine']));
  need('approval', 'candidate', isSha40(v['candidate']));
  need('approval', 'base-merge', isSha40(v['base-merge']));
  need('approval', 'task', /^\S+$/.test(v['task']));
  need('approval', 'requested-at', ISO_RE.test(v['requested-at']));
  need('approval', 'message-sha256', SHA256_RE.test(v['message-sha256']));
  return { machine: v['machine'], candidate: v['candidate'], baseMerge: v['base-merge'], task: v['task'],
    requestedAt: v['requested-at'], messageSha256: v['message-sha256'], message: rest };
}

// ---------------------------------------------------------------------------- verdict ----
export type VerdictResult = 'CLEAN' | 'DIRTY' | 'INCOMPLETE';
export interface Verdict {
  scanner: string;
  approval: string;
  candidate: string;
  contentId: string;
  messageSha256: string;
  lists: { tripwires: string; identifiers: string };
  tools: { ci: number; sep: number; guard: number; strict: string; judged: string; engine: string };
  result: VerdictResult;
  finishedAt: string;
  /** `path:a-b` entries; empty when the record says `none`. */
  locations: string[];
}
const VERDICT_KEYS = ['scanner', 'approval', 'candidate', 'content-id', 'message-sha256', 'lists', 'tools', 'result', 'finished-at', 'locations'];

export function writeVerdict(v: Verdict): string {
  const t = v.tools;
  return [VERDICT_V1, `scanner: ${v.scanner}`, `approval: ${v.approval}`, `candidate: ${v.candidate}`, `content-id: ${v.contentId}`,
    `message-sha256: ${v.messageSha256}`, `lists: tripwires=${v.lists.tripwires} identifiers=${v.lists.identifiers}`,
    `tools: ci=${t.ci} sep=${t.sep} guard=${t.guard} strict=${t.strict} judged=${t.judged} engine=${t.engine}`,
    `result: ${v.result}`, `finished-at: ${v.finishedAt}`, `locations: ${v.locations.length ? v.locations.join(',') : 'none'}`].join('\n') + '\n';
}

export function parseVerdict(body: string): Verdict {
  const { values: v } = headerLines('verdict', body, VERDICT_V1, VERDICT_KEYS);
  need('verdict', 'scanner', NAME_RE.test(v['scanner']));
  need('verdict', 'approval', /^approval\/[a-z][a-z0-9-]*\/\d{8}T\d{6}Z$/.test(v['approval']));
  need('verdict', 'candidate', isSha40(v['candidate']));
  need('verdict', 'content-id', SHA256_RE.test(v['content-id']));
  need('verdict', 'message-sha256', SHA256_RE.test(v['message-sha256']));
  const lm = /^tripwires=([0-9a-f]{64}|absent) identifiers=([0-9a-f]{64}|absent)$/.exec(v['lists']);
  if (!lm) throw new RecordError('verdict', 'invalid value for "lists"');
  const tm = /^ci=(\d+) sep=(\d+) guard=(\d+) strict=(CLEAN|VIOLATIONS|INCOMPLETE|SKIPPED) judged=(\d+\/\d+) engine=(\S+)$/.exec(v['tools']);
  if (!tm) throw new RecordError('verdict', 'invalid value for "tools"');
  need('verdict', 'result', v['result'] === 'CLEAN' || v['result'] === 'DIRTY' || v['result'] === 'INCOMPLETE');
  need('verdict', 'finished-at', ISO_RE.test(v['finished-at']));
  need('verdict', 'locations', v['locations'].length > 0);
  return {
    scanner: v['scanner'], approval: v['approval'], candidate: v['candidate'], contentId: v['content-id'],
    messageSha256: v['message-sha256'], lists: { tripwires: lm[1], identifiers: lm[2] },
    tools: { ci: Number(tm[1]), sep: Number(tm[2]), guard: Number(tm[3]), strict: tm[4], judged: tm[5], engine: tm[6] },
    result: v['result'] as VerdictResult, finishedAt: v['finished-at'],
    locations: v['locations'] === 'none' ? [] : v['locations'].split(','),
  };
}

// ---------------------------------------------------------------------------- outcome ----
export type OutcomeResult = 'published' | 'refused' | 'superseded';
export interface Outcome {
  approval: string;
  result: OutcomeResult;
  /** 40-hex publication or fix commit, or `none`. */
  published: string;
  mergeBefore: string;
  mergeAfter: string;
  /** Reason key of section 2.5, or `none`. */
  reason: string;
  at: string;
}
const OUTCOME_KEYS = ['approval', 'result', 'published', 'merge-before', 'merge-after', 'reason', 'at'];

export function writeOutcome(o: Outcome): string {
  return [OUTCOME_V1, `approval: ${o.approval}`, `result: ${o.result}`, `published: ${o.published}`, `merge-before: ${o.mergeBefore}`,
    `merge-after: ${o.mergeAfter}`, `reason: ${o.reason}`, `at: ${o.at}`].join('\n') + '\n';
}

export function parseOutcome(body: string): Outcome {
  const { values: v } = headerLines('outcome', body, OUTCOME_V1, OUTCOME_KEYS);
  need('outcome', 'approval', /^approval\/[a-z][a-z0-9-]*\/\d{8}T\d{6}Z$/.test(v['approval']));
  need('outcome', 'result', v['result'] === 'published' || v['result'] === 'refused' || v['result'] === 'superseded');
  need('outcome', 'published', v['published'] === 'none' || isSha40(v['published']));
  need('outcome', 'merge-before', isSha40(v['merge-before']));
  need('outcome', 'merge-after', isSha40(v['merge-after']));
  need('outcome', 'reason', /^[a-z][a-z0-9-]*$/.test(v['reason']) || v['reason'] === 'none');
  need('outcome', 'at', ISO_RE.test(v['at']));
  return { approval: v['approval'], result: v['result'] as OutcomeResult, published: v['published'], mergeBefore: v['merge-before'],
    mergeAfter: v['merge-after'], reason: v['reason'], at: v['at'] };
}

// ----------------------------------------------------------------------------- status ----
export interface StatusRecord {
  v: 1;
  machine: string;
  at: string;
  phase: string;
  run: string | null;
  heartbeatAt: string;
  night: string | null;
  result: string | null;
}
export const STATUS_PHASE_RE = /^(idle|backup-done|peer-alive|release-running:[A-Za-z0-9._-]+|release-done:[A-Za-z0-9._-]+)$/;

export function writeStatus(s: StatusRecord): string {
  return JSON.stringify({ v: 1, machine: s.machine, at: s.at, phase: s.phase, run: s.run, heartbeatAt: s.heartbeatAt, night: s.night, result: s.result });
}

export function parseStatus(message: string): StatusRecord {
  let o: unknown;
  try { o = JSON.parse(message.trim()); } catch { throw new RecordError('status', 'not JSON'); }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new RecordError('status', 'not an object');
  const r = o as Record<string, unknown>;
  const str = (k: string, nullable: boolean): string | null => {
    const x = r[k];
    if (x === null && nullable) return null;
    if (typeof x !== 'string' || x === '') throw new RecordError('status', `invalid value for "${k}"`);
    return x;
  };
  if (r.v !== 1) throw new RecordError('status', 'invalid value for "v"');
  const machine = str('machine', false) as string;
  const at = str('at', false) as string;
  const heartbeatAt = str('heartbeatAt', false) as string;
  const phase = str('phase', false) as string;
  need('status', 'machine', NAME_RE.test(machine));
  need('status', 'at', ISO_RE.test(at));
  need('status', 'heartbeatAt', ISO_RE.test(heartbeatAt));
  need('status', 'phase', STATUS_PHASE_RE.test(phase));
  return { v: 1, machine, at, phase, run: str('run', true), heartbeatAt, night: str('night', true), result: str('result', true) };
}

// ------------------------------------------------------------------------------ tags ----
export interface RepoRef { gitDir?: string; cwd?: string }

/** Message body of an annotated tag, or null when the tag is absent or not annotated. */
export function readTagBody(repo: RepoRef, name: string): string | null {
  const ref = `refs/tags/${name}`;
  const t = runGit(['cat-file', '-t', ref], repo);
  if (t.code !== 0 || t.stdout.trim() !== 'tag') return null;
  const r = runGit(['cat-file', 'tag', ref], repo);
  return r.code === 0 ? tagBodyOf(r.stdout) : null;
}
/** The commit an annotated or lightweight tag peels to, or null. */
export function tagCommit(repo: RepoRef, name: string): string | null {
  const r = runGit(['rev-parse', '--verify', '-q', `refs/tags/${name}^{commit}`], repo);
  const s = r.stdout.trim();
  return r.code === 0 && isSha40(s) ? s : null;
}

export const FLOW_TAGGER = { GIT_COMMITTER_NAME: 'pa-flow', GIT_COMMITTER_EMAIL: 'pa-flow@localhost', GIT_AUTHOR_NAME: 'pa-flow', GIT_AUTHOR_EMAIL: 'pa-flow@localhost' };

/** Create an annotated tag with a verbatim message (written through a temp file). Throws when it exists. */
export function createTag(repo: RepoRef, name: string, target: string, body: string, tmpDir: string): void {
  mkdirSync(tmpDir, { recursive: true });
  const f = join(tmpDir, `tag-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.txt`);
  writeFileSync(f, body);
  try {
    gitOut(['tag', '-a', '--cleanup=verbatim', '-F', f, name, target], { ...repo, env: { ...FLOW_TAGGER, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'tag.gpgSign', GIT_CONFIG_VALUE_0: 'false' } });
  } finally {
    try { unlinkSync(f); } catch { /* gone */ }
  }
}
