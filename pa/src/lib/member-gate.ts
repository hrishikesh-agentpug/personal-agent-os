/**
 * Deterministic member gates (member gates wave, 2026-11-23; operator: "there
 * should be deterministic checks around this"). A dispatch for a member tenant
 * carries env PA_WORKER_TENANT_ROLE=member (lane-executor / thread-brain-
 * dispatch stamp it). `pa run <skill>` and `pa recall` read the operator's
 * skills, memory and conversations, so they refuse outright for that role.
 */

export const MEMBER_ROLE_ENV = 'PA_WORKER_TENANT_ROLE';

/** The ONE member-facing refusal sentence (member-day wording rule,
 *  2026-11-23): plain, no command names, ids, paths or account internals. */
export const MEMBER_REFUSAL_TEXT = "That isn't available from this account.";

export function isMemberRole(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  return env[MEMBER_ROLE_ENV] === 'member';
}

/** The plain refusal a member sees — identical for every gated surface. */
export function memberRefusalMessage(): string {
  return MEMBER_REFUSAL_TEXT;
}

/** Throws the plain refusal when the caller is a member dispatch. `what`
 *  names the refused surface for logs and stacks only (the error's `cause`,
 *  `member-gate:<what>`), never the member-facing message. */
export function assertNotMemberRole(
  what: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): void {
  if (isMemberRole(env)) throw new Error(MEMBER_REFUSAL_TEXT, { cause: `member-gate:${what}` });
}
