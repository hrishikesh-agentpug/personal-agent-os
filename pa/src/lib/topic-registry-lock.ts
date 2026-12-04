/**
 * Cross-process lock for ~/.pa/telegram-topic-names.json (channel wave W1,
 * 2026-09-25). `<file>.lock` — a proper-lockfile directory lock beside the
 * registry file, byte-equal to the voice-inbox route-queue TS twin
 * (bridge-writer.ts): stale 5_000, retries {10, 50, 500}. The python
 * replicas (route_task.py topic_registry_lock, topic_consolidation.py,
 * rename_topics.py) port the same constants (STALE_MS 5_000, RETRIES 5,
 * sleeps 0.05/0.5, vanish ceiling RETRIES*3).
 *
 * Covers every registry WRITER (pa mintConversation / setup-topics /
 * conversation mint, bot saveTopicNames, route_task.py register/mint,
 * topic_consolidation.py, rename_topics.py). Readers never take it —
 * resolveConversationChannel, readTopicRegistry and loadTopicNames stay
 * lock-free.
 *
 * Compromise policy is 'fail' (the reservations.ts mutate pattern): a
 * read-modify-write store must never run its critical section
 * unsynchronized, and onCompromised must never throw — proper-lockfile
 * invokes it inside an mtime-refresh timer callback where a throw is an
 * uncaught exception that kills the process (AI-096). The tagged error is
 * routed to the lock's rejection instead.
 *
 * Reentrancy (verifier F1, AsyncLocalStorage 2026-09-25): held state lives
 * in the ASYNC CONTEXT, not a module counter. A call made inside an
 * already-held section inherits the held context and runs fn directly —
 * proper-lockfile's lock() on a held lock throws ELOCKED and the in-process
 * mutex is held for the whole outer section, so a nested call must skip
 * BOTH (a mutex wait inside one's own section is a deadlock; a direct fn
 * inside the outer context is the documented spec-§3.1 behavior). A
 * CONCURRENT caller carries no held context — it queues on the mutex and
 * acquires the file lock like any fresh section. A nested call for a
 * DIFFERENT target refuses outright: the outer lock does not cover it
 * (nested lock acquisition inside one's own critical section is a spec
 * violation in the python twins — TS fails loud rather than run
 * unsynchronized).
 *
 * Hazard a section's fn must respect: AsyncLocalStorage context outlives
 * the release — a DEFERRED descendant (setTimeout callback, unawaited
 * promise, emitter handler created inside the section) still sees the
 * held-state and would run unsynchronized during a LATER section's hold.
 * Rule: a section's fn must not leak lock-calling callbacks past its own
 * await — await (or .finally) every lock-touching descendant before fn
 * returns. Verified residual 2026-09-26 (verifier F1 residual): every
 * in-tree section fully awaits its work; the rule keeps it that way.
 */
import lockfile from 'proper-lockfile';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { safeLockOptions } from './safe-lock.js';
import { withBoundedQueue } from './stall.js';
import { topicRegistryPath } from './topic-registry.js';

/** Held-section state propagates through the async context (F1): a nested
 *  call on the SAME async context sees its own hold; a concurrent caller
 *  sees nothing and must mutex + lock. The module-level heldSections
 *  counter this replaced made every concurrent caller a "nested" one and
 *  ran it unsynchronized. */
const lockContext = new AsyncLocalStorage<{ target: string }>();

/**
 * Ensure the registry file exists before locking — proper-lockfile lstats
 * the target, and a lock on a missing file fails. Creates the file as
 * `{}` (NOT empty: json.load of an empty file is the corrupt case).
 * Missing parent dirs are created; a present file is left untouched.
 */
export async function ensureRegistryFile(
  path: string = topicRegistryPath(),
): Promise<void> {
  try {
    await access(path, fsConstants.F_OK);
    return;
  } catch {
    // absent — create below
  }
  await mkdir(dirname(path), { recursive: true });
  // 'wx' — exclusive create: a concurrent creator neither truncates nor
  // fails us; EEXIST means someone else won the create race, which is fine.
  try {
    const handle = await open(path, 'wx');
    try {
      await handle.writeFile('{}', 'utf8');
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
  }
}

/** Marks an error routed out of onCompromised. */
type TaggedErr = Error & { compromised?: boolean };

/**
 * Run `fn` holding the cross-process registry lock for `target` (default
 * the registry file). The lock dir lives beside the file being written —
 * `<target>.lock` — so a caller operating on a seam path serializes on
 * THAT file, and the default registry is never created as a side effect
 * of a seam run (F4).
 *
 * In-process callers serialize through the bounded queue first (C8,
 * 2026-09-26 — formerly a hand-rolled mutex tail); the lock
 * acquisition is a fresh attempt each call (retries {10,50,500} cover a
 * foreign process's short hold; the vanish ceiling is proper-lockfile's
 * own retry exhaustion, which rejects — fail-loud, never silent).
 */
export function withTopicRegistryLock<T>(
  fn: () => Promise<T>,
  target: string = topicRegistryPath(),
): Promise<T> {
  const held = lockContext.getStore();
  if (held !== undefined) {
    // True call-stack reentrancy: a section nested inside this same async
    // context's already-held section runs fn directly — the outer context's
    // file lock covers it.
    if (resolve(held.target) !== resolve(target)) {
      return Promise.reject(new Error(
        `withTopicRegistryLock nested on a different target (${target} inside ${held.target}) — the outer lock does not cover it`,
      ));
    }
    return fn();
  }
  // A concurrent caller carries no held context — every such caller
  // serializes through the bounded queue BEFORE touching proper-lockfile
  // (C8, phase-4 WP-A 2026-09-26: the hand-rolled mutex tail is gone —
  // its swallowed-predecessor catch was the unbounded-serializer pattern
  // bounded-serializers.test.ts bans; withBoundedQueue keeps the FIFO
  // serialization and error propagation, adds the bounded-wait stall
  // record, and the real cross-process lock still serializes past a
  // detached predecessor).
  return withBoundedQueue(
    'topic-registry-lock',
    async () => {
      await ensureRegistryFile(target);
      return new Promise<T>((resolveSection, rejectSection) => {
        const opts = safeLockOptions(
          'topic-registry',
          {
            stale: 5_000,
            retries: { retries: 10, minTimeout: 50, maxTimeout: 500 },
            onCompromised: (err: Error) => {
              // Route the compromise to THIS section's rejection — never
              // throw (timer context; see safe-lock.ts header, AI-096).
              (err as TaggedErr).compromised = true;
              rejectSection(err);
            },
          },
          { compromisedPolicy: 'fail' },
        );
        lockfile
          .lock(target, opts)
          .then(async (release) => {
            try {
              // Held state rides the async context through fn and every
              // descendant call it spawns — a nested call sees it, a
              // concurrent caller does not.
              return await lockContext.run({ target }, fn);
            } finally {
              try {
                await release();
              } catch {
                /* cleanup-only — the section already settled */
              }
            }
          })
          .then(resolveSection, rejectSection);
      });
    },
    { store: 'topic-registry-lock' },
  );
}
