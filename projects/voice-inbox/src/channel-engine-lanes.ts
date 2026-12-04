/**
 * PWA lane resource names and the per-lane running cap.
 *
 * A PWA conversation thread dispatches on the resource `pwa-<key>-th<n>`
 * (`key = <chatId>_<threadId>`; real keys are `0_<seq>`, optionally with a
 * member-tenant suffix). `laneResource` mints that name, `laneConcurrency`
 * answers how many dispatches one lane may run at once, and `LaneSteerKind`
 * names the steer arms a dispatch can be stamped with.
 *
 * This module is pa-free by doctrine (like config.ts): it imports nothing from
 * pa/dist, so `server --check` and fresh-worktree test gates never need pa
 * built.
 */

/** The steer marker a dispatch can carry (stamped into the worker env as
 *  PA_ROUTING_STEER): 'queue' and 'interrupt' from the thread steer handler,
 *  'deadline' from a route entry that carries `steer_mode`. */
export type LaneSteerKind = 'queue' | 'interrupt' | 'deadline';

/** Dispatch resource `pwa-<key>-th<th>` — one per lane turn. */
export function laneResource(key: string, th: number): string {
  return `pwa-${key}-th${th}`;
}

function intEnv(name: string): number | undefined {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/** Per-lane running cap (§0 D-knob): the lane analog of the bot's
 *  MAX_RUNNING_THREADS_PER_TOPIC — the explicit lane knob wins; absent, the
 *  analog's resolved value carries (a tuned deployment carries its tuning to
 *  lanes for free). */
export function laneConcurrency(): number {
  return intEnv('PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING') ?? intEnv('PA_MAX_RUNNING_THREADS_PER_TOPIC') ?? 10;
}
