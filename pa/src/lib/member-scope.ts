/**
 * member-scope — the ONE reader of a member worker's own scope from its
 * dispatch env (member capabilities wave, 2026-11-30). The voice-inbox lane
 * executor stamps PA_WORKER_TENANT_ROLE=member, PA_VOICE_INBOX_TENANT=<t-id>,
 * PA_VOICE_INBOX_TASK_IDS=<vi ids, comma list> and PA_MEMBER_SPACE_DIR on every
 * member dispatch, and the read-guard hook refuses any member command that sets
 * or unsets them. The `pa` subcommands a member may run scope themselves through
 * these helpers. Fail closed: a missing or malformed stamp reads as "no scope".
 */
import { realpathSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

/** Same grammar as task_complete.py TENANT_ID_RE. */
export const MEMBER_TENANT_ID_RE = /^t-[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const VI_TASK_ID_RE = /^vi-[0-9a-f]{12}$/;

/** Her tenant id, or undefined when the stamp is missing or malformed. */
export function memberTenantId(env: Env = process.env): string | undefined {
  const raw = (env.PA_VOICE_INBOX_TENANT ?? '').trim();
  return MEMBER_TENANT_ID_RE.test(raw) ? raw : undefined;
}

/** The voice-inbox task ids this dispatch serves (well-formed ones only). */
export function memberTaskIds(env: Env = process.env): string[] {
  return (env.PA_VOICE_INBOX_TASK_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => VI_TASK_ID_RE.test(s));
}

export function memberOwnsTask(taskId: string, env: Env = process.env): boolean {
  return memberTaskIds(env).includes(taskId);
}

/** Her own notes folder (absolute, resolved), or undefined. */
export function memberSpaceDir(env: Env = process.env): string | undefined {
  const raw = (env.PA_MEMBER_SPACE_DIR ?? '').trim();
  return raw !== '' && isAbsolute(raw) ? resolve(raw) : undefined;
}

/** Real path of `p`, or of its nearest existing ancestor with the remaining
 *  segments re-appended. Undefined on any error other than ENOENT/ENOTDIR. */
function realpathOrAncestor(p: string): string | undefined {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return undefined;
      const parent = dirname(cur);
      if (parent === cur) return undefined;
      rest.push(cur.slice(parent.length).replace(/^[\\/]+/, ''));
      cur = parent;
    }
  }
}

/** True only for an absolute path strictly INSIDE her own notes folder, judged
 *  on real paths (a junction/symlink out of the folder reads as outside).
 *  Fails closed on any unexpected filesystem error. */
export function isInsideMemberSpace(p: string, env: Env = process.env): boolean {
  const root = memberSpaceDir(env);
  if (root === undefined || typeof p !== 'string' || !isAbsolute(p)) return false;
  // The notes folder may not exist yet (first write creates it): resolve it the
  // same way as the candidate, via its nearest existing ancestor.
  const realRoot = realpathOrAncestor(root);
  if (realRoot === undefined) return false;
  const realP = realpathOrAncestor(resolve(p));
  if (realP === undefined) return false;
  const win = process.platform === 'win32';
  const rel = relative(win ? realRoot.toLowerCase() : realRoot, win ? realP.toLowerCase() : realP);
  return rel !== '' && !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
}
