import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import type { GitRunner } from '../src/lib/tree-drift.js';
import type { DailyReconDeps } from '../src/lib/maintenance/jobs/daily-recon.js';
import type { CatalogEntry, ReadCatalogOptions } from '../src/lib/integrations/catalog.js';
import type { WriteFragmentInput } from '../src/lib/backlog-merge.js';
import type { TopicOwnershipRegistry, TopicOwnershipRow } from '../src/lib/topic-ownership.js';
import type { OrphanLedgerRecord } from '../src/lib/orphan-ledger.js';

// Deterministic clock point. This suite pins PA_TZ_OFFSET_MINUTES=330 (the
// owner's configured offset) because its day keys and window points follow
// toIST(): 15:15Z → 20:45 local, inside the 20:40–21:10 window; the local
// date of the run is 2026-09-02.
process.env.PA_TZ_OFFSET_MINUTES = '330'; // per-file process — nothing to restore
const INSIDE = Date.parse('2026-09-02T15:15:00Z'); // 20:45 local (+05:30)
const RUN_DATE_IST = '2026-09-02';

/** Synthetic catalog entry mirroring the whatsapp overlay entry's manifest
 *  shape (catalog fields included so it satisfies CatalogEntry). */
function whatsappEntry(): CatalogEntry {
  return {
    schema: 1,
    name: 'whatsapp',
    when_to_use:
      'Draft a WhatsApp message to a saved contact and return a one-tap wa.me link that opens it ready to send.',
    visibility: 'public',
    placement_tier: 2,
    tos_review: 'not-required: builds only documented click-to-chat links',
    secrets: [],
    requires: ['bin:python3|python'],
    health: { command: ['{python}', 'src/health.py'], timeout_s: 30 },
    skill: { name: 'whatsapp-reply', path: 'skill/skill.md' },
    adapt: 'dispatch',
    repo: 'https://example.invalid/pa-integration-whatsapp',
    ref: 'a'.repeat(40),
    origin: 'overlay',
    file: 'overlay/whatsapp.md',
    body: '',
  };
}

/** Answers `status --porcelain` with `statusOutput` and every other
 *  invocation (notably `ls-files -z …`) with `lsFilesOutput`. Records calls. */
function reconGitRunner(lsFilesOutput: string, statusOutput = '') {
  const calls: string[][] = [];
  const fn: GitRunner = async (_root: string, args: string[]) => {
    calls.push([...args]);
    if (args[0] === 'ls-files') {
      return { stdout: Buffer.from(lsFilesOutput, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
    }
    return { stdout: Buffer.from(statusOutput, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
  };
  return { calls, fn };
}

interface AppendCall {
  chatId: number;
  threadId: number;
  task: { title: string; prompt: string; createdBy: string; mode: string; quiet: boolean | undefined };
}

function recorderAppendTask() {
  // Spy for the follow-up seam: records one call per delivered card, with the
  // lane key split back into chatId/threadId so the assertions read per lane.
  const calls: AppendCall[] = [];
  const fn: NonNullable<DailyReconDeps['deliverFollowUpFn']> = async (input) => {
    const cut = input.key.lastIndexOf('_');
    calls.push({
      chatId: Number(input.key.slice(0, cut)),
      threadId: Number(input.key.slice(cut + 1)),
      task: { title: input.title, prompt: input.prompt, createdBy: input.createdBy, mode: input.mode, quiet: input.quiet },
    });
    return { status: 'card', delivery: { delivered: true } } as never;
  };
  return { calls, fn };
}

function recorderWriteFragment() {
  const calls: Array<{ repoRoot: string; fragment: WriteFragmentInput; session: string }> = [];
  const fn = async (repoRoot: string, fragment: WriteFragmentInput, session: string) => {
    calls.push({ repoRoot, fragment, session });
    return '20260902-151500-deadbe-daily-recon';
  };
  return { calls, fn };
}

function makeDeps(
  repoRoot: string,
  opts: { lsFiles: string; status?: string; entries?: CatalogEntry[] },
  overrides: Partial<DailyReconDeps> = {},
): {
  deps: DailyReconDeps;
  git: ReturnType<typeof reconGitRunner>;
  append: ReturnType<typeof recorderAppendTask>;
  wf: ReturnType<typeof recorderWriteFragment>;
  catalogCalls: () => number;
} {
  const git = reconGitRunner(opts.lsFiles, opts.status ?? '');
  const append = recorderAppendTask();
  const wf = recorderWriteFragment();
  let catalogCalls = 0;
  const readCatalogFn = async (_o?: ReadCatalogOptions) => {
    catalogCalls++;
    return { entries: opts.entries ?? [whatsappEntry()], problems: [] };
  };
  const deps: DailyReconDeps = {
    now: INSIDE,
    gitRunner: git.fn,
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    readLedgerFn: async () => [],
    deliverFollowUpFn: append.fn,
    repoRootFn: async () => repoRoot,
    loadSupportTopicFn: async () => undefined,
    loadRegistryFn: async () => new Map<string, TopicOwnershipRow>() as TopicOwnershipRegistry,
    readCatalogFn,
    writeFragmentFn: wf.fn,
    ...overrides,
  };
  return { deps, git, append, wf, catalogCalls: () => catalogCalls };
}

async function seedPriorState(knownProjects: string[] | undefined): Promise<void> {
  const { dailyReconStatePath } = await import('../src/lib/maintenance/jobs/daily-recon.js');
  const state = {
    ran_at: '2026-09-01T15:15:00.000Z', // previous local day — passes the once-per-day gate
    groups: [] as unknown[],
    unknown_n: 0,
    registry_rows: 0,
    catch_all: null,
    live_owned_n: 0,
    ...(knownProjects !== undefined ? { known_projects: knownProjects } : {}),
  };
  await writeFile(dailyReconStatePath(), JSON.stringify(state), 'utf8');
}

async function readStateFile(): Promise<{
  ran_at: string;
  groups: Array<{ owner: string; paths_n: number; filed: boolean; source?: string }>;
  unknown_n: number;
  known_projects?: string[];
  duplicates_n?: number;
} | null> {
  const { dailyReconStatePath } = await import('../src/lib/maintenance/jobs/daily-recon.js');
  try {
    return JSON.parse(await readFile(dailyReconStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

function ledgerRec(paths: string[], ownerTopic: string | null): OrphanLedgerRecord {
  return {
    ts: '2026-09-02T12:00:00.000Z',
    paths,
    owner_session: 's-someone',
    owner_topic: ownerTopic,
    source: 'dispatch-close',
    released_at: null,
  };
}

describe('daily-recon duplicates (phase 2, SPEC §4.12)', () => {
  let home: string;
  let repoRoot: string;

  beforeEach(async () => {
    home = await createTempPaHome();
    repoRoot = await mkdtemp(join(tmpdir(), 'pa-dup-repo-'));
    await mkdir(join(repoRoot, 'projects'), { recursive: true });
  });

  afterEach(async () => {
    await cleanup(home);
    await rm(repoRoot, { recursive: true, force: true });
  });

  async function addProject(name: string, readme?: string): Promise<void> {
    await mkdir(join(repoRoot, 'projects', name), { recursive: true });
    if (readme !== undefined) {
      await writeFile(join(repoRoot, 'projects', name, 'README.md'), readme, 'utf8');
    }
  }

  describe('pure scorers', () => {
    it('duplicateTokens drops short words and stopwords', async () => {
      const { duplicateTokens } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      const toks = duplicateTokens('The WA-Sender and one how-to guide via USE');
      assert.deepEqual([...toks].sort(), ['guide', 'sender']);
    });

    it('duplicateScore computes shared and overlap', async () => {
      const { duplicateTokens, duplicateScore } = await import(
        '../src/lib/maintenance/jobs/daily-recon.js'
      );
      const p = duplicateTokens('whatsapp sender tap link messages');
      const e = { name: 'whatsapp', when_to_use: 'Draft a WhatsApp message with one tap' };
      const r = duplicateScore(p, e);
      assert.equal(r.shared, 2, 'whatsapp + tap are shared; message ≠ messages');
      assert.ok(Math.abs(r.overlap - 2 / 5) < 1e-9, `overlap is 2/5, got ${r.overlap}`);
      assert.deepEqual(duplicateScore(new Set(), e), { shared: 0, overlap: 0 }, 'empty P → zeros');
    });
  });

  describe('runDailyRecon phase 2', () => {
    it('the first run seeds known_projects and files nothing', async () => {
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await addProject('wa-sender', 'Send WhatsApp messages with a one-tap link');
      const { deps, wf } = makeDeps(repoRoot, {
        lsFiles: 'projects/wa-sender/README.md\0projects/wa-sender/src/a.py',
      });

      const result = await runDailyRecon(deps);

      assert.equal(result.touched, 0);
      assert.deepEqual(wf.calls, [], 'the baseline run checks nothing and files nothing');
      const state = await readStateFile();
      assert.deepEqual(state?.known_projects, ['wa-sender'], 'sorted unique project names seeded');
      assert.equal(state?.duplicates_n, 0);
    });

    it('a new project overlapping a catalog entry files one fragment with the exact title when backlog/ exists', async () => {
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await mkdir(join(repoRoot, 'backlog'), { recursive: true });
      await addProject('wa-sender', 'Send WhatsApp messages with a one-tap link');
      await addProject('unrelated-old', 'Something already known');
      await seedPriorState(['unrelated-old']);
      const { deps, wf } = makeDeps(repoRoot, {
        lsFiles: 'projects/unrelated-old/README.md\0projects/wa-sender/README.md',
      });

      const result = await runDailyRecon(deps);

      assert.equal(result.touched, 1, 'groups.size (0) + duplicates_n (1)');
      assert.equal(wf.calls.length, 1);
      const call = wf.calls[0];
      assert.equal(call.repoRoot, repoRoot);
      assert.equal(call.session, 'daily-recon');
      assert.equal(call.fragment.verb, 'add');
      assert.equal(call.fragment.section, 'process');
      assert.equal(call.fragment.title, 'Possible duplicate of the whatsapp integration: projects/wa-sender');
      assert.equal(
        call.fragment.body,
        'projects/wa-sender (first seen 2026-09-02) shares 67% of its name and README words with the ' +
          'whatsapp integration ("Draft a WhatsApp message to a saved contact and return a one-tap wa.me ' +
          'link that opens it ready to send."). If it rebuilds that capability, reuse the integration ' +
          'instead (pa integration show whatsapp); otherwise close this item.',
      );
      const state = await readStateFile();
      assert.deepEqual(state?.known_projects, ['unrelated-old', 'wa-sender']);
      assert.equal(state?.duplicates_n, 1);
    });

    it('without backlog/ the finding is logged, not filed', async () => {
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await addProject('wa-sender', 'Send WhatsApp messages with a one-tap link');
      await addProject('unrelated-old', 'Something already known');
      await seedPriorState(['unrelated-old']);
      const { deps, wf } = makeDeps(repoRoot, {
        lsFiles: 'projects/unrelated-old/README.md\0projects/wa-sender/README.md',
      });

      const result = await runDailyRecon(deps);

      assert.deepEqual(wf.calls, [], 'no backlog/ dir — nothing is filed');
      assert.equal(result.detail?.duplicates_n, 1, 'the finding still counts as detected');
      const state = await readStateFile();
      assert.equal(state?.duplicates_n, 1);
      assert.deepEqual(state?.known_projects, ['unrelated-old', 'wa-sender']);
    });

    it('an unrelated new project files nothing', async () => {
      // KNOWN-BAD control: a detector that files every new project fails this.
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await mkdir(join(repoRoot, 'backlog'), { recursive: true });
      await addProject('quantum-ledger', 'Track quantum experiments across labs');
      await addProject('unrelated-old', 'Something already known');
      await seedPriorState(['unrelated-old']);
      const { deps, wf } = makeDeps(repoRoot, {
        lsFiles: 'projects/unrelated-old/README.md\0projects/quantum-ledger/README.md',
      });

      const result = await runDailyRecon(deps);

      assert.deepEqual(wf.calls, []);
      assert.equal(result.touched, 0);
      assert.equal(result.detail?.duplicates_n, 0);
      const state = await readStateFile();
      assert.deepEqual(state?.known_projects, ['quantum-ledger', 'unrelated-old']);
    });

    it('a known project is never re-checked', async () => {
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await mkdir(join(repoRoot, 'backlog'), { recursive: true });
      await addProject('wa-sender', 'Send WhatsApp messages with a one-tap link');
      await seedPriorState(['wa-sender']);
      const { deps, wf, catalogCalls } = makeDeps(repoRoot, {
        lsFiles: 'projects/wa-sender/README.md',
      });

      const result = await runDailyRecon(deps);

      assert.equal(catalogCalls(), 0, 'no fresh projects → the catalog is never consulted');
      assert.deepEqual(wf.calls, []);
      assert.equal(result.detail?.duplicates_n, 0);
      const state = await readStateFile();
      assert.deepEqual(state?.known_projects, ['wa-sender']);
    });

    it('a catalog read failure sets duplicatesError and leaves known_projects unchanged; phase 1 still runs', async () => {
      const { runDailyRecon } = await import('../src/lib/maintenance/jobs/daily-recon.js');
      await addProject('known-one', 'A known project');
      await addProject('new-two', 'A brand new project');
      await seedPriorState(['known-one']);
      const { deps, git, append, wf } = makeDeps(
        repoRoot,
        {
          lsFiles: 'projects/known-one/README.md\0projects/new-two/README.md',
          status: ' M pa/src/lib/x.ts',
        },
        {
          readLedgerFn: async () => [ledgerRec(['pa/src/lib/x.ts'], '7366_42')],
          readCatalogFn: (async () => {
            throw new Error('catalog boom');
          }) as typeof deps.readCatalogFn,
        },
      );

      const result = await runDailyRecon(deps);

      assert.ok(git.calls.some((c) => c[0] === 'status'), 'phase 1 ran');
      assert.equal(append.calls.length, 1, 'phase 1 still filed its land-or-discard task');
      assert.equal(result.touched, 1, 'only the phase-1 group; duplicates_n stays 0');
      assert.equal(result.detail?.duplicatesError, true);
      assert.equal(result.detail?.duplicates_n, 0);
      assert.deepEqual(wf.calls, []);
      const state = await readStateFile();
      assert.deepEqual(state?.known_projects, ['known-one'], 'known_projects left unchanged on error');
    });
  });
});
