// Member gates (2026-11-23, operator-decided fence follow-up): the pa-side
// proofs for items 1-3 — the member secret allowlist, the deterministic
// skill/recall refusals (CLI + MCP, driven through the REAL built entry), and
// member placement never touching the operator's topics.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTempPaHome, cleanup } from './helpers.js';
import { MEMBER_SECRET_ALLOWLIST, filterSecretsForMember, memberEnvBlanks } from '../src/lib/member-env.js';
import { MEMBER_REFUSAL_TEXT, assertNotMemberRole, isMemberRole, memberRefusalMessage } from '../src/lib/member-gate.js';
import { dispatchBrainTurn, type BrainTurnInput } from '../src/lib/thread-brain-dispatch.js';
import { runCommand } from '../src/commands/run.js';
import { recallCommand } from '../src/commands/recall.js';
import { pa_recall } from '../mcp/tools.js';
import {
  routeVoiceInboxTaskTyped,
  type RouteClaim,
  type TypedRouteContext,
  type TypedRouteDeps,
  type TypedRouteTaskRow,
} from '../src/lib/voice-inbox-typed-route-action.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import type { PaConfig, RunOptions } from '../src/types.js';

const PERSONAL = {
  CREDIT_CARD_PASSWORDS: 'cc', PA_BACKUP_PASSPHRASE: 'bk', COROS_EMAIL: 'e', COROS_PASSWORD: 'p',
  STRAVA_CLIENT_ID: 'a', STRAVA_CLIENT_SECRET: 'b', STRAVA_REFRESH_TOKEN: 'c',
  BRIEF_STATEMENT_PROVIDER: 'x', PORTFOLIO_CONTEXT_OWNER: 'o', PA_USER_NAME: 'n',
  PA_ALERTS_CHAT_ID: '1', PA_ALERTS_THREAD_ID: '2', PA_PLANS_DRIVE_FOLDER_ID: 'd',
  OBSIDIAN_BRIEFS_DIR: 'dir', GOOGLE_AUTH_REDIRECT_URI: 'u', GEMINI_OAUTH_CLIENT_ID: 'g', GEMINI_OAUTH_CLIENT_SECRET: 'gs',
};
const CLI_KEYS = { ZHIPU_API_KEY: 'z', TAVILY_API_KEY: 't', CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe' };
const ALL_EXTRA = { OPENAI_API_KEY: 'o' };
const ALL_SECRETS: Record<string, string> = { ...PERSONAL, ...CLI_KEYS, ...ALL_EXTRA, GEMINI_CMD: 'gem', AGY_CMD: 'agy', CLAUDE_CMD: 'cl' };

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    saved[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  return fn().finally(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

describe('member gates item 1 - the member secret allowlist', () => {
  it('MG1: the allowlist is default-deny - only the AI-CLI login keys survive, nothing personal', () => {
    const out = filterSecretsForMember(ALL_SECRETS);
    assert.deepEqual(Object.keys(out).sort(), [...MEMBER_SECRET_ALLOWLIST].sort());
    assert.deepEqual(out, CLI_KEYS);
    for (const k of Object.keys(PERSONAL)) assert.equal(k in out, false, `${k} must not reach a member`);
    for (const k of ['GEMINI_CMD', 'AGY_CMD', 'CLAUDE_CMD', 'GEMINI_OAUTH_CLIENT_ID', 'OPENAI_API_KEY']) assert.equal(k in out, false);
  });

  it('MG2: ambient copies in the dispatching env are blanked, absent keys are not invented, allowlisted keys are never blanked', () => {
    const blanks = memberEnvBlanks(ALL_SECRETS, { COROS_PASSWORD: 'leak', ZHIPU_API_KEY: 'z', TYPESAFE_API_KEY: 'ts', PATH: '/bin' });
    assert.deepEqual(blanks, { COROS_PASSWORD: '', TYPESAFE_API_KEY: '' });
  });

  it('MG2b (verifier 2026-11-23): an env-supplied session-signing secret is blanked even when secrets.env does not hold it', () => {
    const blanks = memberEnvBlanks({ ZHIPU_API_KEY: 'z' }, { VOICE_INBOX_JWT_SECRET: 'jwt', VOICE_INBOX_RELAY_SECRET: 'r', ZHIPU_API_KEY: 'z', PATH: '/bin' });
    assert.deepEqual(blanks, { VOICE_INBOX_JWT_SECRET: '', VOICE_INBOX_RELAY_SECRET: '' });
  });
});

const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const QUIET_TURN = '2026-11-18T09:00:00.000Z';
const COVERS = '2026-11-01T00:00:00.000Z';
const MEMBER_KEY = '0_5.t-1700000000001';

describe('member gates item 1 - the REAL thread-brain dispatch composes the member env', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  async function seed(key: string): Promise<void> {
    const brainDir = join(dir, 'topic-brains', key);
    await mkdir(brainDir, { recursive: true });
    await writeFile(join(brainDir, 'BRAIN.md'), `<!-- topic-brain: consolidated=${COVERS} covers=${COVERS} -->\n# F\n\nbody\n`, 'utf8');
    const storeDir = join(dir, 'voice-inbox', 'lane-threads');
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, `${key}.json`), JSON.stringify({
      't-1': { id: 't-1', n: 1, title: 'F', goal: 'x', status: 'done', createdAt: QUIET_TURN, updatedAt: QUIET_TURN, workdir: brainDir, runSeq: 1, attempts: 0, pendingInput: [] },
    }), 'utf8');
  }
  function harness() {
    const calls: Array<{ options: RunOptions }> = [];
    const deps = {
      laneSessionValidFn: (async () => false) as any,
      resumeArgsFn: (() => undefined) as any,
      runWithFailoverFn: (async (_p: string, options: RunOptions) => {
        calls.push({ options });
        return { result: { success: true, output: 'ok', exitCode: 0 }, worker: 'claude' };
      }) as any,
      loadSecretsFn: (async () => ({ ...ALL_SECRETS })) as any,
      acquireLockFn: (async () => true) as any,
      releaseLockFn: (async () => {}) as any,
      nowFn: () => new Date(NOW),
      appendTrailFn: (async () => {}) as any,
    };
    return { deps: deps as Parameters<typeof dispatchBrainTurn>[1], calls };
  }
  const input = (key: string): BrainTurnInput => ({ key, turnTsMs: Date.parse(QUIET_TURN), coversMs: Date.parse(COVERS) }) as BrainTurnInput;

  it('MG3: a member brain turn carries ONLY the CLI keys in env, blanks ambient personal keys in getEnv, and keeps the member stamps', async () => {
    await seed(MEMBER_KEY);
    const h = harness();
    await withEnv({ COROS_PASSWORD: 'ambient', CLAUDE_CONFIG_DIR: 'C:/profile-dir' }, async () => {
      const out = await dispatchBrainTurn(input(MEMBER_KEY), h.deps);
      assert.equal(out.ok, true);
      assert.deepEqual(h.calls[0].options.env, CLI_KEYS, 'only the AI-CLI keys');
      const env = h.calls[0].options.getEnv?.({ name: 'claude' } as any) as Record<string, string>;
      assert.equal(env.COROS_PASSWORD, '', 'ambient personal secret blanked');
      assert.equal(env.PA_WORKER_TENANT_ROLE, 'member');
      assert.equal('CLAUDE_CONFIG_DIR' in env, false, 'profile cli_env is never touched by the member filter');
      assert.equal(process.env.CLAUDE_CONFIG_DIR, 'C:/profile-dir', 'the base env keeps the profile config dir (worker-exec spreads it)');
    });
  });

  it('MG3b: a member brain turn whose filtered secrets are EMPTY still passes an OBJECT env (workers.ts treats undefined as "load every secret")', async () => {
    await seed(MEMBER_KEY);
    const h = harness();
    (h.deps as unknown as { loadSecretsFn: () => Promise<Record<string, string>> }).loadSecretsFn = async () => ({ COROS_PASSWORD: 'p' });
    await dispatchBrainTurn(input(MEMBER_KEY), h.deps);
    assert.deepEqual(h.calls[0].options.env, {});
    assert.notEqual(h.calls[0].options.env, undefined);
  });

  it('MG4 control: an OPERATOR brain turn is byte-identical - the full secrets map, getEnv exactly { PA_WORKER_CLI }', async () => {
    await seed('0_9');
    const h = harness();
    await dispatchBrainTurn(input('0_9'), h.deps);
    assert.deepEqual(h.calls[0].options.env, ALL_SECRETS);
    assert.deepEqual(h.calls[0].options.getEnv?.({ name: 'claude' } as any), { PA_WORKER_CLI: 'claude' });
  });
});

describe('member gates item 2 - skill and recall refusals', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('MG5: the gate helpers key on exactly PA_WORKER_TENANT_ROLE=member', () => {
    assert.equal(isMemberRole({ PA_WORKER_TENANT_ROLE: 'member' }), true);
    assert.equal(isMemberRole({ PA_WORKER_TENANT_ROLE: 'operator' }), false);
    assert.equal(isMemberRole({}), false);
    assert.throws(() => assertNotMemberRole('pa run', { PA_WORKER_TENANT_ROLE: 'member' }), (e: Error) => e.message === memberRefusalMessage() && e.cause === 'member-gate:pa run');
    // Member-facing wording rule (2026-11-23): one plain sentence — no command names, ids, paths or account internals.
    assert.equal(MEMBER_REFUSAL_TEXT, "That isn't available from this account.");
    assert.equal(/\bpa\b|member|tenant|lane|[/\\]/i.test(MEMBER_REFUSAL_TEXT), false);
    assert.doesNotThrow(() => assertNotMemberRole('pa run', {}));
  });

  it('MG6: runCommand refuses EVERY skill for a member before any lookup, lock or dispatch', async () => {
    await withEnv({ PA_WORKER_TENANT_ROLE: 'member' }, async () => {
      await assert.rejects(() => runCommand('commit'), (e: Error) => e.message === MEMBER_REFUSAL_TEXT && e.cause === 'member-gate:pa run');
      await assert.rejects(() => runCommand('definitely-not-a-skill'), (e: Error) => e.message === MEMBER_REFUSAL_TEXT, 'refused before the skill lookup could say "not found"');
    });
  });

  it('MG7 control: the same call without the member stamp reaches the normal skill lookup', async () => {
    await withEnv({ PA_WORKER_TENANT_ROLE: undefined }, async () => {
      await assert.rejects(() => runCommand('definitely-not-a-skill'), (e: Error) => !/member account/.test(e.message));
    });
  });

  it('MG8: recallCommand refuses for a member with the plain line, exit 1, and never builds the index', async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
    try {
      const code = await withEnv({ PA_WORKER_TENANT_ROLE: 'member' }, () => recallCommand(['anything', '--json']));
      assert.equal(code, 1);
    } finally {
      console.error = orig;
    }
    assert.deepEqual(errs, [MEMBER_REFUSAL_TEXT]);
    assert.equal(existsSync(join(dir, 'recall.sqlite')), false, 'the recall store was never opened');
  });

  it('MG9: the MCP pa_recall tool refuses on the caller env before spawning anything', async () => {
    await withEnv({ PA_WORKER_TENANT_ROLE: 'member' }, async () => {
      await assert.rejects(() => pa_recall.handler({ q: 'anything' }), (e: Error) => e.message === MEMBER_REFUSAL_TEXT && e.cause === 'member-gate:pa_recall');
    });
  });

  it('MG10: the REAL built CLI entry refuses `pa recall` and `pa run` for a member (exit nonzero, plain line) - the MCP tool spawns exactly this', () => {
    const cli = join(__dirname, '..', 'bin', 'pa.js');
    assert.equal(existsSync(cli), true, `built CLI entry present at ${cli}`);
    const env = { ...process.env, PA_HOME: dir, PA_WORKER_TENANT_ROLE: 'member' };
    // Re-anchored (verifier 2026-11-23): the member CLI deny-by-default gate
    // (member-cli-gate.ts, same day) refuses EVERY subcommand at the entry,
    // ahead of these per-command gates — either layer's plain line is a
    // refusal; MG6/MG8 still pin the per-command gates directly.
    const REFUSED = /available from (a member|this) account\./;
    const recall = spawnSync(process.execPath, [cli, 'recall', 'anything'], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.notEqual(recall.status, 0);
    assert.match(recall.stderr, REFUSED);
    const run = spawnSync(process.execPath, [cli, 'run', 'commit'], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, REFUSED);
  });
});

describe('member gates item 3 - a member root task is never filed into the operator topics', () => {
  const REGISTRY: TopicRegistryEntry[] = [
    { chatId: '-100123', threadId: 0, key: '-100123_0', name: 'general-knowledge', legacyString: false },
    { chatId: '-100123', threadId: 5, key: '-100123_5', name: 'health-and-doctor-visits', description: 'Doctor visits', legacyString: false },
    { chatId: '-100123', threadId: 900, key: '-100123_900', name: 'voice-inbox', legacyString: false },
  ];
  const CTX: TypedRouteContext = {
    caller: 'test', repoRoot: 'R', ledgerPath: 'L',
    fileConfig: { keywordTopics: { invoice: '-100123_5' }, inboxTopic: '-100123_900', pwaBrain: 'live' } as any,
  };
  const ROW: TypedRouteTaskRow = {
    task_id: 'vi-111111111111', tenant_id: 't-9', state: 'received', source: 'text',
    request_text: 'pay the invoice at the doctor visit', transcript: null,
    conversation_id: 'vi-111111111111', feedback_about: null,
  };
  const claim = async (): Promise<RouteClaim | null> => ({ release: async () => {} });
  function setup(role: 'operator' | 'member', placement?: unknown, ctx: TypedRouteContext = CTX) {
    const calls: string[][] = [];
    const run: RunScriptFn = async (_s, args) => { calls.push(args); return { stdout: '', stderr: '', code: 0 }; };
    const items: Array<{ candidates?: { areas?: unknown[] }; ladderMode?: string }> = [];
    const deps: TypedRouteDeps = {
      claimFn: claim,
      readTaskFn: () => ROW,
      readRegistryFn: () => REGISTRY,
      tenantRoleFn: () => role,
      runScript: run,
      loadPaConfigFn: async () => ({ workers: [{ name: 'wa' }], model_router: { table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }] } }) as unknown as PaConfig,
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: (async (item: { candidates?: { areas?: unknown[] } }) => {
        items.push(item);
        return placement === undefined
          ? { decision: undefined, decline: 'unavailable' }
          : { decision: { placement, carry: { tier: 'rich_toolchain', score: 3, chain: ['wa'], hops: [] }, confidenceLabel: 'high' } };
      }) as any,
    };
    return { deps, calls, items, ctx };
  }
  const reasonOf = (argv: string[]): string => argv[argv.indexOf('--reason') + 1];

  it('MG11: a member keyword match is ignored, no operator area is offered to the brain, and the reason names no operator topic', async () => {
    const { deps, calls, items } = setup('member');
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(items.length, 1, 'the brain was asked');
    assert.deepEqual(items[0].candidates?.areas, [], 'no operator area candidates');
    assert.equal(items[0].ladderMode, 'no-judge', 'member text never reaches the rung-2 backup judge (an operator-privileged fleet worker)');
    const argv = calls[0];
    assert.equal(argv[argv.indexOf('--topic') + 1], '-100123_900', 'lands at the default place (the inbox lane), never the pinned operator topic');
    assert.match(reasonOf(argv), /^Sent to your inbox automatically/);
    for (const name of ['health-and-doctor-visits', 'general-knowledge', 'voice-inbox', 'invoice']) {
      assert.equal(reasonOf(argv).includes(name), false, `${name} must not appear`);
    }
  });

  it('MG12: a brain answer that places a member into an operator area is floored to the default place', async () => {
    const { deps, calls } = setup('member', { kind: 'place', areaKey: '-100123_5' });
    await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    const argv = calls[0];
    assert.equal(argv[argv.indexOf('--topic') + 1], '-100123_900');
    assert.equal(reasonOf(argv).includes('health'), false);
  });

  it('MG11b (verifier 2026-11-23): with NO role seam and NO ledger file the role read fails CLOSED to member (no operator default)', async () => {
    const { deps, calls } = setup('operator');
    delete (deps as { tenantRoleFn?: unknown }).tenantRoleFn;
    const ctx = { ...CTX, ledgerPath: join(__dirname, 'no-such-dir', 'ledger.sqlite') };
    await routeVoiceInboxTaskTyped('vi-111111111111', ctx, deps);
    const argv = calls[0];
    assert.equal(argv[argv.indexOf('--topic') + 1], '-100123_900', 'an unresolvable role places like a member: the inbox, never the keyword-pinned operator topic');
    assert.equal(reasonOf(argv).includes('health'), false);
  });

  // Split siblings (verifier 2026-11-23): part 0 rides brainPlaceRoot's floor,
  // the REST rode routeSplitSiblings with no member fence.
  function splitSetup(role: 'operator' | 'member') {
    const s = setup(role, { kind: 'split', parts: [{ kind: 'bucket' }, { kind: 'place', areaKey: '-100123_5' }, { kind: 'bucket' }] });
    const proposals: unknown[] = [];
    s.deps.createSplitSiblingsFn = (async (input: { parts: Array<{ kind: string }> }) =>
      input.parts.map((part, i) => ({ taskId: `vi-00000000000${i + 2}`, part }))) as any;
    s.deps.appendTopicEventFn = (async (_c: number, _t: number, ev: unknown) => { proposals.push(ev); }) as any;
    s.deps.loadPaConfigFn = async () => ({
      workers: [{ name: 'wa' }],
      model_router: { table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }] },
      channels: { telegram: { default_conversation: '-100123_0' } },
    }) as unknown as PaConfig;
    return { ...s, proposals };
  }
  const topicOf = (argv: string[]): string => argv[argv.indexOf('--topic') + 1];
  // No keyword pins here: an operator keyword match would skip the brain (and so the split) entirely.
  const SPLIT_CTX = { ...CTX, fileConfig: { ...CTX.fileConfig, keywordTopics: {} } } as TypedRouteContext;

  it('MG14: a MEMBER split never files a sibling part into an operator area and never feeds the area proposals', async () => {
    const { deps, calls, proposals } = splitSetup('member');
    await routeVoiceInboxTaskTyped('vi-111111111111', SPLIT_CTX, deps);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 3, 'root + two siblings routed');
    assert.deepEqual(calls.map(topicOf), ['-100123_900', '-100123_900', '-100123_900'], 'every part lands in the member inbox');
    for (const argv of calls) assert.equal(/health|general-knowledge/.test(reasonOf(argv)), false, reasonOf(argv));
    assert.deepEqual(proposals, [], 'member text never reaches the operator area proposals');
  });

  it('MG14 control: the OPERATOR split keeps the sibling area placement and records the bucket proposal', async () => {
    const { deps, calls, proposals } = splitSetup('operator');
    await routeVoiceInboxTaskTyped('vi-111111111111', SPLIT_CTX, deps);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 3);
    assert.equal(topicOf(calls[1]), '-100123_5', 'the operator sibling is placed in its area');
    assert.ok(proposals.length >= 1, 'the operator bucket parts still record an area proposal');
  });

  it('MG13 control: the OPERATOR row keeps the keyword pin, the area candidates and the real topic name', async () => {
    const { deps, calls } = setup('operator');
    await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.deepEqual(calls[0].slice(0, 4), ['--task', 'vi-111111111111', '--topic', '-100123_5']);
    assert.equal(reasonOf(calls[0]), 'Sent to health-and-doctor-visits automatically — it matches the rule for “invoice”.');
    const noPinCtx = { ...CTX, fileConfig: { ...CTX.fileConfig, keywordTopics: {} } } as TypedRouteContext;
    const noPin = setup('operator');
    await routeVoiceInboxTaskTyped('vi-111111111111', noPinCtx, noPin.deps);
    assert.ok((noPin.items[0].candidates?.areas ?? []).length > 0, 'operator brain still sees the areas');
    assert.equal(noPin.items[0].ladderMode, 'full', 'the operator keeps the full ladder (backup judge included)');
  });
});
