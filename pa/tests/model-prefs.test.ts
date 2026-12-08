// Model/CLI preferences reader + dispatch enforcement (settings-models wave,
// WP2, 2026-10-25).
//
// The prefs file is written by the Settings → Models page and read by dispatch.
// Two properties matter more than the happy path, and each has cases below:
//   1. A corrupt or absent file must never disable, throw, or page — dispatch
//      has to keep working on a machine where nobody ever opened the page, and
//      on one where a half-written file landed.
//   2. Only a LITERAL `false` disables, and model keys are the RAW `--model`
//      spelling (`${cli}/${model}`, no normalisation) — WP1's writer keys them
//      that way, so any tidying on this side silently un-disables a model.
//
// Enforcement is pinned at both seams dispatch uses: the failover chain's entry
// filter (`filterDispatchCandidates`, called by runWithFailover) and the single
// args-assembly site that feeds `--model` to a CLI (`stripDisabledModelArgs`).

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  MODEL_PREFS_FILE,
  filterEnabledWorkers,
  isCliEnabled,
  isModelEnabled,
  loadModelPrefs,
  modelPrefsPath,
} from '../src/model-prefs.js';
import { filterDispatchCandidates, stripDisabledModelArgs } from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

let home: string;

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

async function writePrefs(content: unknown): Promise<void> {
  const body = typeof content === 'string' ? content : JSON.stringify(content);
  await writeFile(join(home, MODEL_PREFS_FILE), body, 'utf8');
}

/** Minimal worker stubs — only `name` is read by the chain filter. */
function pool(...names: string[]): WorkerConfig[] {
  return names.map((name) => ({ name, args: [] } as unknown as WorkerConfig));
}

const ALL = ['agy', 'claude', 'codex'];

describe('model-prefs — fail-soft reading (contract 3 & 4)', () => {
  it('MP1: no file at all reads as everything enabled and returns the pool untouched', () => {
    assert.equal(modelPrefsPath(), join(home, MODEL_PREFS_FILE));
    assert.deepEqual(loadModelPrefs(), { cli: {}, model: {} });
    assert.equal(isCliEnabled('agy'), true);
    assert.equal(isModelEnabled('agy', 'gemini-3.8-flash-high'), true);

    const workers = pool(...ALL);
    assert.deepEqual(
      filterDispatchCandidates(workers).map((w) => w.name),
      ALL,
    );
  });

  it('MP2: malformed JSON degrades to enabled, never throws', async () => {
    await writePrefs('{ "cli": { "agy": fal');
    assert.deepEqual(loadModelPrefs(), { cli: {}, model: {} });
    assert.equal(isCliEnabled('agy'), true);
    assert.equal(isModelEnabled('agy', 'x'), true);
    assert.deepEqual(filterDispatchCandidates(pool(...ALL)).map((w) => w.name), ALL);
  });

  it('MP3: a non-object top level and non-object sections degrade to enabled', async () => {
    await writePrefs('[1, 2, 3]');
    assert.deepEqual(loadModelPrefs(), { cli: {}, model: {} });

    await writePrefs({ cli: false, model: 'nope' });
    assert.deepEqual(loadModelPrefs(), { cli: {}, model: {} });
    assert.equal(isCliEnabled('agy'), true);
  });

  it('MP4: repeated reads of a corrupt file never throw and never yield a disable', async () => {
    await writePrefs('not json at all');
    for (let i = 0; i < 25; i++) {
      assert.equal(isCliEnabled('agy'), true);
      assert.equal(isModelEnabled('agy', 'm'), true);
    }
  });

  it('MP5: a toggle takes effect on the NEXT read — no cache to go stale', async () => {
    await writePrefs({ cli: { agy: false } });
    assert.equal(isCliEnabled('agy'), false);

    await writePrefs({ cli: { agy: true } });
    assert.equal(isCliEnabled('agy'), true);
  });
});

describe('model-prefs — only a literal false disables', () => {
  it('MP6: missing key and explicit true both mean enabled', async () => {
    await writePrefs({ cli: { agy: true }, model: { 'claude/sonnet': true } });
    assert.equal(isCliEnabled('agy'), true);
    assert.equal(isCliEnabled('codex'), true);
    assert.equal(isModelEnabled('claude', 'sonnet'), true);
  });

  it('MP7: a string "false" (hand-edited file) is NOT a disable', async () => {
    await writePrefs({ cli: { agy: 'false' }, model: { 'agy/gemini-3.8-flash-high': 'false' } });
    assert.equal(isCliEnabled('agy'), true);
    assert.equal(isModelEnabled('agy', 'gemini-3.8-flash-high'), true);
  });

  it('MP8: model keys are the RAW --model value — the kilo double-prefix shape', async () => {
    // kilo's configured value is already `kilo/kilo-auto/free`, so WP1 writes
    // the key `kilo/kilo/kilo-auto/free`. A "tidied" lookup would miss it.
    await writePrefs({ model: { 'kilo/kilo/kilo-auto/free': false } });
    assert.equal(isModelEnabled('kilo', 'kilo/kilo-auto/free'), false);
    assert.equal(isModelEnabled('kilo', 'kilo-auto/free'), true);
  });

  it('MP9: a disabled CLI does not disable its models (independent switches)', async () => {
    await writePrefs({ cli: { claude: false } });
    assert.equal(isCliEnabled('claude'), false);
    assert.equal(isModelEnabled('claude', 'sonnet'), true);
  });
});

// Block-list amendment (2026-12-06 prompt-model-steering SPEC §2.6): the
// three semantics pinned exactly — literal-false disables (MP6-MP9 above),
// absent enables, and the alias inheritance: an alias has no row of its own,
// so it is off ONLY when ALL its targets are explicitly off.
describe('model-prefs — block-list alias inheritance (§2.6, isModelEnabled aliasTargets)', () => {
  const TARGETS = { fable: ['claude-fable-5-2', 'claude-fable-5-1'] };

  it('MP-AL1: absent rows enable the alias and every target (fail-open)', () => {
    assert.equal(isModelEnabled('claude', 'fable', undefined, TARGETS), true);
    assert.equal(isModelEnabled('claude', 'claude-fable-5-2', undefined, TARGETS), true);
  });

  it('MP-AL2: ALL targets explicitly false disable the alias — fail-closed', async () => {
    await writePrefs({ model: { 'claude/claude-fable-5-2': false, 'claude/claude-fable-5-1': false } });
    const prefs = loadModelPrefs();
    assert.equal(isModelEnabled('claude', 'fable', prefs, TARGETS), false);
    assert.equal(isModelEnabled('claude', 'claude-fable-5-2', prefs, TARGETS), false);
  });

  it('MP-AL3: ONE enabled target keeps the alias on', async () => {
    await writePrefs({ model: { 'claude/claude-fable-5-2': false, 'claude/claude-fable-5-1': true } });
    assert.equal(isModelEnabled('claude', 'fable', loadModelPrefs(), TARGETS), true);
  });

  it('MP-AL4: an alias with NO targets map obeys its own row alone', async () => {
    await writePrefs({ model: { 'claude/fable': false } });
    assert.equal(isModelEnabled('claude', 'fable', loadModelPrefs(), TARGETS), false);
    assert.equal(isModelEnabled('claude', 'ghost', loadModelPrefs(), undefined), true,
      'no map and no row = absent enables');
  });
});

describe('model-prefs — failover chain entry (contract 1)', () => {
  it('MP10: a disabled CLI is absent from the chain; order of the rest is preserved', async () => {
    await writePrefs({ cli: { claude: false } });
    assert.deepEqual(
      filterDispatchCandidates(pool(...ALL)).map((w) => w.name),
      ['agy', 'codex'],
    );
  });

  it('MP11: several disabled CLIs drop together; an all-disabled pool yields an empty chain', async () => {
    await writePrefs({ cli: { agy: false, codex: false } });
    assert.deepEqual(filterDispatchCandidates(pool(...ALL)).map((w) => w.name), ['claude']);

    await writePrefs({ cli: { agy: false, claude: false, codex: false } });
    assert.deepEqual(filterDispatchCandidates(pool(...ALL)), []);
  });

  it('MP12: a pinned-but-disabled CLI cannot be re-added by pinning (filter is on the pool)', async () => {
    // runWithFailover pins from the FILTERED pool, so pinning `claude` finds
    // nothing and falls back to the chain — the CLI stays out.
    await writePrefs({ cli: { claude: false } });
    const chain = filterDispatchCandidates(pool(...ALL));
    const pinned = chain.find((w) => w.name === 'claude');
    assert.equal(pinned, undefined);
    assert.deepEqual(chain.map((w) => w.name), ['agy', 'codex']);
  });

  it('MP13: filterEnabledWorkers is the shared helper and honours a preloaded prefs object', () => {
    const prefs = { cli: { agy: false }, model: {} };
    assert.deepEqual(filterEnabledWorkers(pool(...ALL), prefs).map((w) => w.name), ['claude', 'codex']);
  });
});

describe('model-prefs — model launch guard (contract 2)', () => {
  it('MP14: a disabled model is dropped in both spellings, other args untouched', async () => {
    await writePrefs({ model: { 'agy/gemini-3.8-flash-high': false } });

    assert.deepEqual(
      stripDisabledModelArgs('agy', ['--print', '--model', 'gemini-3.8-flash-high', '--verbose']),
      ['--print', '--verbose'],
    );
    assert.deepEqual(
      stripDisabledModelArgs('agy', ['--print', '--model=gemini-3.8-flash-high']),
      ['--print'],
    );
  });

  it('MP15: an enabled model passes through byte-identically', async () => {
    await writePrefs({ model: { 'agy/other-model': false } });
    const args = ['--print', '--model', 'gemini-3.8-flash-high', '{prompt}'];
    assert.deepEqual(stripDisabledModelArgs('agy', args), args);
  });

  it('MP16: no prefs file ⇒ the args array is returned unchanged', () => {
    const args = ['--model', 'sonnet', '-p', '{prompt}'];
    assert.deepEqual(stripDisabledModelArgs('claude', args), args);
  });

  it('MP17: the last --model flag on a line wins — only a disabled LAST value is dropped', async () => {
    // Every CLI here is last-wins for --model, so a disabled override must be
    // dropped even when an earlier (enabled) flag would otherwise survive.
    await writePrefs({ model: { 'claude/image-model': false } });
    assert.deepEqual(
      stripDisabledModelArgs('claude', ['--model', 'sonnet', '--model', 'image-model', '-p']),
      ['--model', 'sonnet', '-p'],
    );
  });

  it('MP18: a dangling --model at the end of the line is left alone (never silently mangled)', async () => {
    await writePrefs({ model: { 'agy/x': false } });
    assert.deepEqual(stripDisabledModelArgs('agy', ['--print', '--model']), ['--print', '--model']);
  });

  it('MP19: a stdin marker and subcommand position survive a strip (codex shape)', async () => {
    await writePrefs({ model: { 'codex/gpt-5-codex': false } });
    assert.deepEqual(
      stripDisabledModelArgs('codex', ['resume', 'abc', '--model', 'gpt-5-codex', '-']),
      ['resume', 'abc', '-'],
    );
  });

  it('MP20: one CLI’s disabled model does not touch another CLI with the same model id', async () => {
    await writePrefs({ model: { 'agy/shared-id': false } });
    assert.deepEqual(stripDisabledModelArgs('agy', ['--model', 'shared-id']), []);
    assert.deepEqual(stripDisabledModelArgs('claude', ['--model', 'shared-id']), ['--model', 'shared-id']);
  });
});
