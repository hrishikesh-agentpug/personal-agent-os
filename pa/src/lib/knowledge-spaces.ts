// Knowledge-spaces resolver (account-isolation W1, SPEC §3.1).
//
// The ONE owner of the spaces layout under <PA_HOME>: every other TS part
// asks this module for a spaces path — no other TS file composes
// 'spaces/...' path strings itself. The python guard hook carries the same
// three relative prefixes as constants, pinned equal to this module by
// WP-3's test.
//
// Layout (see SPEC §3.1):
//   <PA_HOME>/spaces/
//     common/            published copies (publisher-only writer), readable by every member
//     members/<t-id>/    one member's own notes (her turns read+write; nobody else)
//     approvals.json     operator approvals (operator-only)
//     approval-asks.json open approval cards (operator-only)
//     proposals/         classification/migration manifests (operator-only)

import { mkdirSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';

export const SPACES_DIR = 'spaces';
export const COMMON_DIR = 'common';
export const MEMBERS_DIR = 'members';
export const MEMBER_SPACE_ENV = 'PA_MEMBER_SPACE_DIR';
export const COMMON_SPACE_ENV = 'PA_COMMON_SPACE_DIR';
export const MEMBER_SPACE_TENANT_RE = /^t-\d+$/;

/** The ONLY topic-brain / lane dir names an operator view may include: the bare
 *  operator grammar. Anything else (a `.t-<id>` member dir, any unknown shape)
 *  is excluded — the fail-closed direction (C20). Twin of topic_brains.py
 *  `_OPERATOR_BRAIN_KEY_RE`; WP-2's test pins the two sources equal. */
export const OPERATOR_BRAIN_DIR_RE = /^-?\d+_\d+$/;

/** <PA_HOME>/spaces — the root every other resolver here composes from. */
export function spacesRoot(home: string = paHome()): string {
  return join(home, SPACES_DIR);
}

/** spaces/common — published copies. Publisher-owned; nothing in this module
 *  ever creates it. */
export function commonSpaceDir(root: string = spacesRoot()): string {
  return join(root, COMMON_DIR);
}

/** spaces/members/<tenantId>, or null when tenantId is not a well-formed
 *  member space id (fail-closed: callers treat null as "no member space"). */
export function memberSpaceDir(tenantId: string, root: string = spacesRoot()): string | null {
  if (!MEMBER_SPACE_TENANT_RE.test(tenantId)) return null;
  return join(root, MEMBERS_DIR, tenantId);
}

/** spaces/approvals.json — operator approvals (operator-only). */
export function approvalsStorePath(root: string = spacesRoot()): string {
  return join(root, 'approvals.json');
}

/** spaces/approval-asks.json — open approval cards (operator-only). */
export function approvalAsksPath(root: string = spacesRoot()): string {
  return join(root, 'approval-asks.json');
}

/** spaces/proposals — classification/migration manifests (operator-only). */
export function proposalsDir(root: string = spacesRoot()): string {
  return join(root, 'proposals');
}

/** The env pair a member turn needs to reach its own space plus the common
 *  space. Creates the member dir (recursive) so her first turn lands in a
 *  real directory; never creates the common dir (the publisher owns it).
 *  Returns null when the tenant id is malformed or the member dir cannot be
 *  created — like every function here, it does not throw. */
export function memberReachEnv(
  tenantId: string,
  root: string = spacesRoot()
): { PA_MEMBER_SPACE_DIR: string; PA_COMMON_SPACE_DIR: string } | null {
  const memberDir = memberSpaceDir(tenantId, root);
  if (memberDir === null) return null;
  try {
    mkdirSync(memberDir, { recursive: true });
  } catch {
    return null;
  }
  // Literal env keys; MEMBER_SPACE_ENV/COMMON_SPACE_ENV are pinned to exactly
  // these strings by the WP-2 test, so the exported constants stay truthful.
  return {
    PA_MEMBER_SPACE_DIR: memberDir,
    PA_COMMON_SPACE_DIR: commonSpaceDir(root),
  };
}
