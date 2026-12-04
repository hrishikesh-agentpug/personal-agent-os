/**
 * Member deny-by-default for the `pa` CLI (member CLI deny wave, 2026-11-23).
 *
 * The allowlist holds exactly the four shapes the member capabilities wave (2026-11-30) decided: `browser ensure`,
 * `ping`, `run-tracked`, `watch add` - each command scopes itself to her own tenant, tasks and notes folder
 * (lib/member-scope.ts). Any further entry is a design decision, never a quiet addition here; the read-guard hook
 * mirrors this list (MEMBER_PA_SUBCOMMANDS).
 *
 * Called at the very top of pa/bin/pa.ts main(), before command dispatch.
 */
import { isMemberRole, MEMBER_REFUSAL_TEXT } from './member-gate.js';

/** `pa` shapes a member worker may run: a one-word subcommand, or a
 *  "<subcommand> <verb>" pair. Pinned by test, mirrored by the read-guard
 *  hook's MEMBER_PA_SUBCOMMANDS. */
export const MEMBER_CLI_ALLOWLIST: readonly string[] = ['browser ensure', 'ping', 'run-tracked', 'watch add'];

export interface MemberCliVerdict {
  allowed: boolean;
  /** One plain stderr line when refused. */
  message?: string;
}

export function checkMemberCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): MemberCliVerdict {
  if (!isMemberRole(env)) return { allowed: true };
  const sub = (args[0] ?? '').trim();
  const pair = `${sub} ${(args[1] ?? '').trim()}`;
  if (sub !== '' && (MEMBER_CLI_ALLOWLIST.includes(sub) || MEMBER_CLI_ALLOWLIST.includes(pair))) {
    return { allowed: true };
  }
  return { allowed: false, message: MEMBER_REFUSAL_TEXT };
}

/** Exit-2 enforcement for the CLI entry. No-op for operator / unset role. */
export function enforceMemberCliGate(args: readonly string[]): void {
  const v = checkMemberCli(args);
  if (v.allowed) return;
  process.stderr.write((v.message ?? '') + '\n');
  process.exit(2);
}
