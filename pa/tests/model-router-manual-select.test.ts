// The operator model-select pure resolver (operator model-select wave,
// 2026-11-13, SPEC §1.2). ONE module owns pick semantics; these tests pin the
// parser, the resolvability checks (in order), the apply semantics (reorder +
// hop override, suffix translation, purity) and the effort vocabulary rule.
//
// Everything here is hand-built DEPS over a small fixture catalog — the
// resolver is pure and takes ModelResolutionDeps, so no PA_HOME reads happen.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseManualSelect,
  resolveManualSelect,
  applyManualSelect,
  effortVocabularyFor,
} from '../src/lib/model-router/manual-select.js';
import type { ManualSelectEnvelope } from '../src/lib/model-router/manual-select.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { DispatchHop } from '../src/lib/model-router/dispatch-hops.js';
import type { ModelRouterEffortProjection } from '../src/types.js';
import { modelTag } from '../src/lib/model-concurrency.js';

// ---------------------------------------------------------------------------

const FIXTURE_CATALOG: NonNullable<ModelResolutionDeps['catalog']> = {
  version: 1,
  generatedAt: '2026-11-13T00:00:00.000Z',
  workers: {
    claude: {
      live: ['claude-opus-4-5', 'claude-sonnet-4-5'],
      source: 'test fixture',
      probed: false,
      default: 'claude-opus-4-5',
    },
    codex: {
      live: ['gpt-5.1', 'gpt-5.1-codex'],
      source: 'test fixture',
      probed: false,
      default: 'gpt-5.1',
    },
    // agy is a SUFFIX_EFFORT_WORKERS member (effort encoded in the model id).
    agy: {
      live: ['gemini-3-pro', 'gemini-3-pro-high', 'gemini-3-pro-max', 'gemini-3-flash'],
      source: 'test fixture',
      probed: false,
      default: 'gemini-3-pro',
    },
  },
  deprecated: {},
};

function deps(over: Partial<ModelResolutionDeps> = {}): ModelResolutionDeps {
  return {
    catalog: FIXTURE_CATALOG,
    prefs: { cli: {}, model: {} },
    runtime: null,
    ...over,
  };
}

const CHAIN_ORDER = ['codex', 'claude', 'agy'];
const CHAIN_HOPS: DispatchHop[] = [
  { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
  { worker: 'claude', model: 'claude-sonnet-4-5', effort: 'low' },
  { worker: 'agy', model: 'gemini-3-flash' },
];

// ---------------------------------------------------------------------------

describe('parseManualSelect — the ONE tolerant parser (JSON-TEXT -> envelope | undefined)', () => {
  it('parses the full envelope (cli + model + effort)', () => {
    assert.deepEqual(
      parseManualSelect('{"cli":"claude","model":"claude-opus-4-5","effort":"high"}'),
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
    );
  });

  it('parses cli-only', () => {
    assert.deepEqual(parseManualSelect('{"cli":"codex"}'), { cli: 'codex' });
  });

  it('parses cli + model (no effort)', () => {
    assert.deepEqual(
      parseManualSelect('{"cli":"agy","model":"gemini-3-pro"}'),
      { cli: 'agy', model: 'gemini-3-pro' },
    );
  });

  it('absent optional keys are omitted from the envelope, never set to undefined', () => {
    const e = parseManualSelect('{"cli":"claude"}');
    assert.ok(e);
    assert.ok(!('model' in e));
    assert.ok(!('effort' in e));
  });

  it('rejects effort WITHOUT model (the prefix rule)', () => {
    assert.equal(parseManualSelect('{"cli":"claude","effort":"high"}'), undefined);
  });

  it('rejects unknown keys', () => {
    assert.equal(parseManualSelect('{"cli":"claude","why":"because"}'), undefined);
    assert.equal(parseManualSelect('{"cli":"claude","model":"m","extra":1}'), undefined);
  });

  it('rejects non-string values (numbers, booleans, null, nested)', () => {
    assert.equal(parseManualSelect('{"cli":42}'), undefined);
    assert.equal(parseManualSelect('{"cli":"claude","model":42}'), undefined);
    assert.equal(parseManualSelect('{"cli":true}'), undefined);
    assert.equal(parseManualSelect('{"cli":"claude","model":null}'), undefined);
    assert.equal(parseManualSelect('{"cli":{"nested":1}}'), undefined);
  });

  it('rejects an empty cli', () => {
    assert.equal(parseManualSelect('{"cli":""}'), undefined);
    assert.equal(parseManualSelect('{"cli":"","model":"m"}'), undefined);
  });

  it('rejects junk JSON and non-object JSON — never throws', () => {
    assert.equal(parseManualSelect('not json'), undefined);
    assert.equal(parseManualSelect('{"cli":"claude"'), undefined);
    assert.equal(parseManualSelect('null'), undefined);
    assert.equal(parseManualSelect('[]'), undefined);
    assert.equal(parseManualSelect('"a string"'), undefined);
    assert.equal(parseManualSelect('42'), undefined);
  });

  it('absent/empty raw is undefined (NULL = Auto), never a throw', () => {
    assert.equal(parseManualSelect(undefined), undefined);
    assert.equal(parseManualSelect(null), undefined);
    assert.equal(parseManualSelect(''), undefined);
  });
});

// ---------------------------------------------------------------------------

describe('resolveManualSelect — resolvability + resolution, checks in order', () => {
  it('happy cli-only pick resolves to { cli }', () => {
    assert.deepEqual(
      resolveManualSelect({ cli: 'claude' }, deps(), { workerNames: ['claude', 'codex', 'agy'] }),
      { cli: 'claude' },
    );
  });

  it('a cli outside workerNames (when provided) is not resolvable', () => {
    assert.equal(
      resolveManualSelect({ cli: 'zclaude' }, deps(), { workerNames: ['claude', 'codex', 'agy'] }),
      undefined,
    );
  });

  it('rejects a cli-disabled worker (prefs cli.<cli>: false)', () => {
    const d = deps({ prefs: { cli: { claude: false }, model: {} } });
    assert.equal(resolveManualSelect({ cli: 'claude' }, d), undefined);
  });

  it('rejects a cli-benched worker (deps.benches.cli)', () => {
    const d = deps({ benches: { cli: new Set(['claude']), models: new Set() } });
    assert.equal(resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, d), undefined);
  });

  it('rejects a model-retired pick (not in the live candidate pool)', () => {
    assert.equal(
      resolveManualSelect({ cli: 'claude', model: 'claude-3-retired' }, deps()),
      undefined,
    );
  });

  it('rejects a model-disabled pick (prefs model.<cli>/<model>: false)', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-opus-4-5': false } } });
    assert.equal(resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, d), undefined);
  });

  it('rejects a model-benched pick (deps.benches.models by modelTag)', () => {
    const d = deps({ benches: { cli: new Set(), models: new Set([modelTag('claude', 'claude-opus-4-5')]) } });
    assert.equal(resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, d), undefined);
    // The OTHER model of the same worker stays resolvable — the bench is per model.
    assert.deepEqual(resolveManualSelect({ cli: 'claude', model: 'claude-sonnet-4-5' }, d), {
      cli: 'claude', model: 'claude-sonnet-4-5',
    });
  });

  it('rejects an effort out of the worker effort vocabulary', () => {
    // claude's DEFAULT projection map is low/medium/high/max — no 'minimal'.
    assert.equal(
      resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5', effort: 'minimal' }, deps()),
      undefined,
    );
  });

  it('rejects effort WITHOUT model at the resolver too (SPEC §1.1 prefix rule, defense-in-depth)', () => {
    // parseManualSelect is the production gate, but the resolver must also
    // refuse a HAND-BUILT {cli, effort} envelope — "effort without model is
    // invalid everywhere (endpoint 400; resolver not-resolvable)".
    assert.equal(resolveManualSelect({ cli: 'claude', effort: 'high' }, deps()), undefined);
    // Same on a suffix worker: the translation needs a picked base model.
    assert.equal(resolveManualSelect({ cli: 'agy', effort: 'high' }, deps()), undefined);
  });

  it('an in-vocabulary effort on a tunable-effort worker resolves verbatim', () => {
    assert.deepEqual(
      resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5', effort: 'high' }, deps()),
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
    );
  });

  it('an effort pick on a SUFFIX worker resolves the SUFFIXED model id (Ruling 7)', () => {
    const r = resolveManualSelect({ cli: 'agy', model: 'gemini-3-pro', effort: 'high' }, deps());
    assert.deepEqual(r, { cli: 'agy', model: 'gemini-3-pro-high', effort: 'high' });
    assert.notEqual(r?.model, 'gemini-3-pro', 'the resolved model is the suffixed id, never the base');
  });

  it('a suffix-worker pick WITHOUT effort keeps the picked model verbatim', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'agy', model: 'gemini-3-flash' }, deps()), {
      cli: 'agy', model: 'gemini-3-flash',
    });
  });

  it('a manual_only worker IS resolvable — the explicit pick is what releases it (Ruling 6)', () => {
    // Resolvability never consults availability: a worker named in the roster,
    // enabled, unbenched, with no catalog blockers, resolves even though the
    // runtime would refuse it unpicked (manual_only).
    assert.deepEqual(
      resolveManualSelect({ cli: 'claude' }, deps(), { workerNames: ['claude'] }),
      { cli: 'claude' },
    );
  });

  it('a deps FAULT (throwing catalog read) is not resolvable — never throws', () => {
    const faulty = {
      get catalog(): ModelResolutionDeps['catalog'] {
        throw new Error('simulated read fault');
      },
      prefs: { cli: {}, model: {} },
      runtime: null,
    } as unknown as ModelResolutionDeps;
    assert.equal(
      resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, faulty),
      undefined,
    );
    // And a cli-only pick on the same faulty deps still resolves — the fault
    // only matters for the checks that need the catalog.
    assert.deepEqual(resolveManualSelect({ cli: 'claude' }, faulty), { cli: 'claude' });
  });

  it('an absent pick is undefined (NULL = Auto)', () => {
    assert.equal(resolveManualSelect(undefined, deps()), undefined);
  });

  it('never mutates the pick', () => {
    const pick: ManualSelectEnvelope = { cli: 'agy', model: 'gemini-3-pro', effort: 'high' };
    const before = JSON.stringify(pick);
    resolveManualSelect(pick, deps());
    assert.equal(JSON.stringify(pick), before);
  });
});

// ---------------------------------------------------------------------------

describe('applyManualSelect — THE resolver: reorder + hop override', () => {
  it('head reorder + hop override on a tunable-effort worker (both levels pinned)', () => {
    const r = applyManualSelect(
      CHAIN_ORDER, CHAIN_HOPS,
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['claude', 'codex', 'agy'], 'the picked worker heads the order');
    assert.deepEqual(r.hops[0], { worker: 'claude', model: 'claude-opus-4-5', effort: 'high' });
    // The other hops ride along unchanged, in chain order.
    assert.deepEqual(r.hops.slice(1), [
      { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
      { worker: 'agy', model: 'gemini-3-flash' },
    ]);
    assert.deepEqual(r.resolved, { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' });
  });

  it('suffix worker: the resolved model is the SUFFIXED id and the hop carries NO effort field', () => {
    const r = applyManualSelect(
      CHAIN_ORDER, CHAIN_HOPS,
      { cli: 'agy', model: 'gemini-3-pro', effort: 'high' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['agy', 'codex', 'claude']);
    assert.deepEqual(r.hops[0], { worker: 'agy', model: 'gemini-3-pro-high' },
      'effort is encoded in the model id — no effort field on the hop');
    assert.ok(!('effort' in r.hops[0]), 'the hop must not carry an effort key at all');
    assert.ok(!JSON.stringify(r.hops).includes('"effort":"high"'));
  });

  it('a cli-only pick reorders and overrides ONLY the pinned level (existing hop tunables stay)', () => {
    const r = applyManualSelect(
      CHAIN_ORDER, CHAIN_HOPS,
      { cli: 'codex' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['codex', 'claude', 'agy']);
    assert.deepEqual(r.hops[0], { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
      'nothing pinned beyond the worker — the brain hop tunables stay');
  });

  it('an added-if-absent hop: a picked worker outside the chain gets a bare hop and heads the order', () => {
    const r = applyManualSelect(
      ['codex', 'claude'],
      [
        { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
        { worker: 'claude', model: 'claude-sonnet-4-5' },
      ],
      { cli: 'agy', model: 'gemini-3-pro' },
      deps(),
      { workerNames: ['codex', 'claude', 'agy'] },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['agy', 'codex', 'claude']);
    assert.deepEqual(r.hops[0], { worker: 'agy', model: 'gemini-3-pro' },
      'a pick added-if-absent carries only what the pick pinned');
  });

  it('a NOT-resolvable pick returns the inputs byte-identical with honored false', () => {
    const order = [...CHAIN_ORDER];
    const hops = CHAIN_HOPS.map((h) => ({ ...h }));
    const r = applyManualSelect(
      order, hops,
      { cli: 'claude', model: 'claude-3-retired' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    assert.equal(r.honored, false);
    assert.equal(r.resolved, undefined);
    assert.deepEqual(r.order, CHAIN_ORDER);
    assert.deepEqual(r.hops, CHAIN_HOPS);
    // An absent pick behaves the same way.
    const absent = applyManualSelect(order, hops, undefined, deps());
    assert.equal(absent.honored, false);
    assert.deepEqual(absent.order, CHAIN_ORDER);
    assert.deepEqual(absent.hops, CHAIN_HOPS);
  });

  it('NEVER mutates its inputs (frozen arrays + hop objects)', () => {
    const order = Object.freeze([...CHAIN_ORDER]);
    const hops = Object.freeze(CHAIN_HOPS.map((h) => Object.freeze({ ...h })));
    const pick: ManualSelectEnvelope = Object.freeze({ cli: 'claude', model: 'claude-opus-4-5', effort: 'high' });
    const r = applyManualSelect(order as unknown as readonly string[], hops, pick, deps(), { workerNames: CHAIN_ORDER });
    assert.equal(r.honored, true);
    assert.deepEqual(order, CHAIN_ORDER);
    assert.deepEqual(hops, CHAIN_HOPS);
    assert.equal(JSON.stringify(pick), '{"cli":"claude","model":"claude-opus-4-5","effort":"high"}');
  });

  it('is PURE — two identical calls return deep-equal results', () => {
    const a = applyManualSelect(
      CHAIN_ORDER, CHAIN_HOPS,
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    const b = applyManualSelect(
      CHAIN_ORDER, CHAIN_HOPS,
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
      deps(),
      { workerNames: CHAIN_ORDER },
    );
    assert.deepEqual(a, b);
    assert.deepEqual(a.order, b.order);
    assert.deepEqual(a.hops, b.hops);
  });
});

// ---------------------------------------------------------------------------

describe('effortVocabularyFor — THE vocabulary rule (picker level 3, endpoint, resolver)', () => {
  it('declared config efforts win over the projection, config order preserved', () => {
    assert.deepEqual(
      effortVocabularyFor('claude', { declaredEfforts: ['max', 'low'], effortProjection: { claude: { tunable: 'effort', map: { 3: 'medium' } } } }),
      ['max', 'low'],
    );
  });

  it('projection values are deduped and ordered by EFFORT_RANK', () => {
    // claude's DEFAULT map: {1:low, 2:low, 3:medium, 4:high, 5:max} — 'low'
    // appears twice and must dedupe; the order is the EFFORT_RANK order.
    assert.deepEqual(effortVocabularyFor('claude'), ['low', 'medium', 'high', 'max']);
    // codex: {1:minimal, 2:low, 3:medium, 4:medium, 5:high}
    assert.deepEqual(effortVocabularyFor('codex'), ['minimal', 'low', 'medium', 'high']);
  });

  it('an effortProjection override entry is used instead of the DEFAULT for that worker', () => {
    const proj: Record<string, ModelRouterEffortProjection> = {
      claude: { tunable: 'effort', map: { 3: 'max', 5: 'low' } },
    };
    assert.deepEqual(effortVocabularyFor('claude', { effortProjection: proj }), ['low', 'max']);
  });

  it('a projection entry with tunable none => [] (only Auto)', () => {
    assert.deepEqual(
      effortVocabularyFor('knobless', { effortProjection: { knobless: { tunable: 'none' } } }),
      [],
    );
  });

  it('no projection entry and no declared values => [] (unknown worker)', () => {
    assert.deepEqual(effortVocabularyFor('no-such-worker'), []);
  });

  it('is PURE and never throws on junk input', () => {
    assert.deepEqual(effortVocabularyFor('claude', { declaredEfforts: [] }), ['low', 'medium', 'high', 'max'],
      'an empty declared list is no declared values — the projection answers');
    assert.deepEqual(effortVocabularyFor('claude', { effortProjection: { claude: { tunable: 'effort' } } }),
      [], 'an entry with no map has no values');
  });
});
