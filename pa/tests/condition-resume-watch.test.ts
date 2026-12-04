import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  runConditionResumeWatch,
  conditionResumeWatchJob,
  findStalledRow,
  stallThresholdMs,
  parseTsMs,
  type ConditionResumeWatchDeps,
} from '../src/lib/maintenance/jobs/condition-resume-watch.js';
import type { CardRequest } from '../src/lib/maintenance/jobs/lane-progress-watch.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;
let crDir: string;

const NOW = Date.parse('2026-10-18T12:00:00Z');
const MINUTE = 60_000;

function ctx(now = NOW): MaintenanceJobContext {
  return { now, everyMs: 5 * MINUTE };
}

function iso(msBeforeNow: number): string {
  return new Date(NOW - msBeforeNow).toISOString();
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cr-000000000001',
    label: 'billing check',
    status: 'active',
    check_in_minutes: 60,
    condition: 'Today is on or after 2026-11-10',
    action: 'run the check',
    max_attempts: 6,
    attempt: 1,
    created_at: iso(3 * 24 * 60 * MINUTE),
    history: [{ event: 'armed', at: iso(3 * 24 * 60 * MINUTE) }],
    ...overrides,
  };
}

async function writeState(name: string, data: unknown): Promise<string> {
  const p = join(crDir, name);
  await writeFile(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8');
  return p;
}

interface Page {
  req: CardRequest;
}

function depsWith(pages: Page[], extra: Partial<ConditionResumeWatchDeps> = {}): ConditionResumeWatchDeps {
  return {
    conditionResumeDirFn: () => crDir,
    statePathFn: () => join(dir, 'condition-resume-watch.json'),
    cardFn: (async (req: CardRequest) => {
      pages.push({ req });
      return true;
    }) as any,
    ...extra,
  };
}

// Newest history event = checked, well past any threshold.
function checkedOld(minutesAgo = 10 * 60): Record<string, unknown> {
  return row({
    history: [{ event: 'armed', at: iso(3 * 24 * 60 * MINUTE) }, { event: 'checked', at: iso(minutesAgo * MINUTE) }],
  });
}

beforeEach(async () => {
  dir = await createTempPaHome();
  crDir = join(dir, 'condition-resume');
  await mkdir(crDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(dir);
});

describe('condition-resume-watch job metadata', () => {
  it('is a pa-host watchdog: every 5 min, never shed, runs always, non-destructive, no targets', () => {
    assert.equal(conditionResumeWatchJob.host, 'pa');
    assert.equal(conditionResumeWatchJob.destructive, false);
    assert.equal(conditionResumeWatchJob.shedWhenDegraded, false);
    assert.equal(conditionResumeWatchJob.runWhen, 'always');
    assert.equal(conditionResumeWatchJob.everyMs, 5 * 60_000);
    assert.deepEqual(conditionResumeWatchJob.targets, []);
    assert.match(conditionResumeWatchJob.name, /^[a-z0-9][a-z0-9-]*$/);
  });
});

describe('condition-resume-watch stall detection', () => {
  it('A: stalled active row (newest=checked, old) is paged ONCE per UTC day; second pass does not re-page', async () => {
    await writeState('cr-aaaaaaaaaaaa.json', checkedOld());
    const pages: Page[] = [];
    const deps = depsWith(pages);

    const first = await runConditionResumeWatch(ctx(), deps);
    assert.equal(first.touched, 1);
    assert.equal(pages.length, 1);
    assert.match(pages[0].req.title, /billing check/);

    const second = await runConditionResumeWatch(ctx(), deps);
    assert.equal(second.touched, 0);
    assert.equal(pages.length, 1); // dedup: one page per row per UTC day
  });

  it('A-page-text: the page names the label and carries NO ids or paths', async () => {
    await writeState('cr-bbbbbbbbbbbb.json', checkedOld());
    const pages: Page[] = [];
    await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(pages.length, 1);
    const text = `${pages[0].req.title}\n${pages[0].req.short}\n${pages[0].req.long}`;
    assert.match(text, /billing check/);
    assert.match(text, /stopped responding after its last check/);
    assert.match(text, /armed again/);
    assert.doesNotMatch(text, /cr-[0-9a-f]/);
    assert.doesNotMatch(text, /[\\/]/); // no paths
  });

  it('B: a fresh checked row is skipped — no page', async () => {
    await writeState('cr-cccccccccccc.json', checkedOld(10));
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(result.touched, 0);
    assert.equal(pages.length, 0);
    assert.equal((result.detail as any)?.stalled, 0);
  });

  it('C1: a resolved row is skipped; C2: a row re-armed after its last check is skipped', async () => {
    await writeState(
      'cr-dddddddddddd.json',
      row({
        status: 'resolved',
        history: [
          { event: 'armed', at: iso(3 * 24 * 60 * MINUTE) },
          { event: 'checked', at: iso(10 * 60 * MINUTE) },
          { event: 'resolved', at: iso(9 * 60 * MINUTE) },
        ],
      })
    );
    await writeState(
      'cr-eeeeeeeeeeee.json',
      row({
        history: [
          { event: 'armed', at: iso(3 * 24 * 60 * MINUTE) },
          { event: 'checked', at: iso(10 * 60 * MINUTE) },
          { event: 'rearmed', at: iso(9 * 60 * MINUTE) },
        ],
      })
    );
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(result.touched, 0);
    assert.equal(pages.length, 0);
  });

  it('D: a row with NO history is skipped — never paged', async () => {
    await writeState('cr-ffffffffffff.json', row({ history: [] }));
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(result.touched, 0);
    assert.equal(pages.length, 0);
  });

  it('E: a corrupt state file is skipped with a warn; other rows are still processed', async () => {
    await writeState('cr-111111111111.json', '{not valid json');
    await writeState('cr-222222222222.json', checkedOld());
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(result.touched, 1);
    assert.equal(pages.length, 1);
    assert.match(pages[0].req.title, /billing check/);
  });

  it('G: the 2-hour floor — a 5-minute check row 20 minutes stale is NOT stalled', () => {
    const stale20 = checkedOld(20);
    (stale20 as any).check_in_minutes = 5;
    const stalled = findStalledRow(stale20, NOW, 'cr-g');
    assert.equal(stalled, undefined);
    assert.equal(stallThresholdMs(5), 120 * MINUTE);
  });

  it('threshold scales above the floor: a 1440-min check row is stalled only past 48 h', async () => {
    assert.equal(stallThresholdMs(1440), 48 * 60 * MINUTE);
    await writeState('cr-333333333333.json', { ...checkedOld(10 * 60), check_in_minutes: 1440 }); // 10 h stale, threshold 48 h
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), depsWith(pages));
    assert.equal(result.touched, 0);
    await writeState('cr-333333333333.json', { ...checkedOld(49 * 60), check_in_minutes: 1440 }); // 49 h stale
    const pages2: Page[] = [];
    const result2 = await runConditionResumeWatch(ctx(), depsWith(pages2));
    assert.equal(result2.touched, 1);
    assert.equal(pages2.length, 1);
  });

  it('unparseable history timestamps skip the row (no page on partial evidence)', () => {
    const bad = row({
      history: [
        { event: 'checked', at: iso(10 * 60 * MINUTE) },
        { event: 'checked', at: 'not-a-timestamp' },
      ],
    });
    assert.equal(findStalledRow(bad, NOW, 'cr-h'), undefined);
    // ...but the tolerant parser reads a non-UTC offset shape (the python
    // writer stamps the configured offset; +02:00 here).
    const offsetShape = parseTsMs('2026-10-16T22:48:51.361142+02:00');
    assert.ok(offsetShape !== undefined && Number.isFinite(offsetShape));
    assert.equal(parseTsMs('2026-10-16T22:48:51Z'), Date.parse('2026-10-16T22:48:51Z'));
    assert.equal(parseTsMs('garbage'), undefined);
  });

  it('an absent condition-resume directory is a silent zero', async () => {
    const pages: Page[] = [];
    const result = await runConditionResumeWatch(ctx(), {
      ...depsWith(pages),
      conditionResumeDirFn: () => join(dir, 'condition-resume-absent'),
    });
    assert.equal(result.touched, 0);
    assert.equal(pages.length, 0);
  });
});
