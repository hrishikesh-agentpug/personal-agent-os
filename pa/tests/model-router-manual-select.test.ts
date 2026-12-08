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
    // A zclaude-SHAPED worker (2026-12-06 anomaly-A evidence): live ids carry
    // a `[1m]` context suffix, the bare words are aliases, and there is NO
    // aliasTargets mapping — the prefix rule is the only translation path.
    zcl: {
      live: ['glm-5.4[1m]', 'glm-5.3-flash[1m]'],
      aliases: ['glm-5.3', 'glm-5.3-flash', 'glm-5.4', 'ghost'],
      source: 'test fixture',
      probed: false,
    },
    // A claude-SHAPED worker: aliasTargets maps each alias to its concrete id.
    kb: {
      live: ['claude-fable-5-2', 'claude-opus-5-5'],
      aliases: ['fable', 'opus'],
      aliasTargets: { fable: ['claude-fable-5-2'], opus: ['claude-opus-5-5'] },
      source: 'test fixture',
      probed: false,
    },
    // A family-slug worker: one alias, MULTIPLE targets (catalog target order
    // is the tie-break).
    fam: {
      live: ['fam-a-high', 'fam-a-low', 'fam-b-high'],
      aliases: ['fam'],
      aliasTargets: { fam: ['fam-b-high', 'fam-a-high'] },
      source: 'test fixture',
      probed: false,
    },
    // An AMBIGUOUS prefix worker: the alias prefixes TWO live ids — no unique
    // translation, the pick stands.
    amb: {
      live: ['x-1m', 'x-2m'],
      aliases: ['x'],
      source: 'test fixture',
      probed: false,
    },
    // An IN-POOL alias (claude-shaped live carries the alias id): 'nick' has
    // no targets and no prefix hit — the verbatim fallback keeps it servable
    // as itself; 'vic' HAS a targets mapping and translates even though it
    // was already servable verbatim (the mapping wins over verbatim).
    inpool: {
      live: ['a-1', 'a-2', 'nick', 'vic'],
      aliases: ['nick', 'vic'],
      aliasTargets: { vic: ['a-2'] },
      source: 'test fixture',
      probed: false,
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
  it('happy cli-only pick resolves to the worker and FILLS its default model (§2.6)', () => {
    // claude's fixture default is claude-opus-4-5; zero prefs rows =>
    // 'worker-default' — the block-list fill, not a pin.
    assert.deepEqual(
      resolveManualSelect({ cli: 'claude' }, deps(), { workerNames: ['claude', 'codex', 'agy'] }),
      { cli: 'claude', model: 'claude-opus-4-5', modelSource: 'worker-default' },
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
      { cli: 'claude', model: 'claude-opus-4-5', modelSource: 'worker-default' },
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
    // only matters for the checks that need the catalog; the fill degrades to
    // no model and stamps the source word.
    assert.deepEqual(resolveManualSelect({ cli: 'claude' }, faulty), {
      cli: 'claude', modelSource: 'worker-default',
    });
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

describe('resolveManualSelect — model ALIAS translation (2026-12-06 SPEC §3.1 edit 3, anomaly A)', () => {
  // ANOMALY A REPRO (suspect ii): the operator picks a bare alias word
  // (`glm-5.3-flash`), the serving hop carries the LIVE id the CLI expands it
  // to (`glm-5.3-flash[1m]`), and the old resolver returned the alias
  // verbatim — so an IDENTICAL served worker+model read `overridden`. The
  // fix: an alias pick resolves to the live id it aliases.
  it('MS-AL1: a prefix-only alias pick resolves to the unique live id it prefixes (zclaude shape)', () => {
    assert.deepEqual(
      resolveManualSelect({ cli: 'zcl', model: 'glm-5.3-flash' }, deps()),
      { cli: 'zcl', model: 'glm-5.3-flash[1m]' },
      'the resolved model is the LIVE id — never the bare alias the hop cannot compare',
    );
    assert.deepEqual(
      resolveManualSelect({ cli: 'zcl', model: 'glm-5.4' }, deps()),
      { cli: 'zcl', model: 'glm-5.4[1m]' },
    );
    assert.deepEqual(
      resolveManualSelect({ cli: 'zcl', model: 'glm-5.3' }, deps()),
      { cli: 'zcl', model: 'glm-5.3-flash[1m]' },
      'the single live id sharing the prefix is the translation, however short the alias',
    );
  });

  it('MS-AL2: an aliasTargets mapping wins and takes the FIRST target in the catalog order', () => {
    assert.deepEqual(
      resolveManualSelect({ cli: 'kb', model: 'fable' }, deps()),
      { cli: 'kb', model: 'claude-fable-5-2' },
    );
    assert.deepEqual(
      resolveManualSelect({ cli: 'fam', model: 'fam' }, deps()),
      { cli: 'fam', model: 'fam-b-high' },
      'multi-target: catalog target order is the tie-break, not alphabetical luck',
    );
  });

  it('MS-AL3: an alias word outside the pool with no unique translation is NOT resolvable', () => {
    // No mapping and no live id sharing the prefix — the CLI could not serve
    // the bare word anyway.
    assert.equal(resolveManualSelect({ cli: 'zcl', model: 'ghost' }, deps()), undefined);
    // A prefix matching SEVERAL live ids is ambiguous — no guess.
    assert.equal(resolveManualSelect({ cli: 'amb', model: 'x' }, deps()), undefined);
  });

  it('MS-AL3b: an IN-POOL alias with no translation stands verbatim — it was servable as itself', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'inpool', model: 'nick' }, deps()), {
      cli: 'inpool', model: 'nick',
    });
  });

  it('MS-AL3c: an IN-POOL alias WITH a targets mapping still translates (mapping wins over verbatim)', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'inpool', model: 'vic' }, deps()), {
      cli: 'inpool', model: 'a-2',
    }, 'servable-verbatim never suppresses an explicit aliasTargets mapping');
  });

  it('MS-AL4: a NON-alias model pick is untouched by the translation', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'zcl', model: 'glm-5.3-flash[1m]' }, deps()), {
      cli: 'zcl', model: 'glm-5.3-flash[1m]',
    }, 'a live id picked verbatim resolves to itself');
    assert.deepEqual(resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, deps()), {
      cli: 'claude', model: 'claude-opus-4-5',
    });
  });

  it('MS-AL5: a bare cli pick FILLS the worker default (first live candidate — no catalog default field)', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'zcl' }, deps()), {
      cli: 'zcl', model: 'glm-5.4[1m]', modelSource: 'worker-default',
    });
  });

  it('MS-AL6: a catalog-less worker + model pick is NOT resolvable (the qwen4 case)', () => {
    assert.equal(resolveManualSelect({ cli: 'nosuchworker', model: 'm' }, deps()), undefined);
    // And a cli-only pick on the same catalog-less worker stays resolvable —
    // model stays UNDEFINED (the executor's config floor supplies it) and the
    // source word stamps 'worker-default' (§2.6, the qwen4 shape).
    assert.deepEqual(resolveManualSelect({ cli: 'nosuchworker' }, deps()), {
      cli: 'nosuchworker', modelSource: 'worker-default',
    });
  });

  it('MS-AL7: the translation is DETERMINISTIC — resolve twice, identical result (anomaly A suspect iii ruled out)', () => {
    const a = resolveManualSelect({ cli: 'zcl', model: 'glm-5.3-flash' }, deps());
    const b = resolveManualSelect({ cli: 'zcl', model: 'glm-5.3-flash' }, deps());
    assert.deepEqual(a, b);
    assert.deepEqual(a, { cli: 'zcl', model: 'glm-5.3-flash[1m]' });
  });

  it('MS-AL8: the applied hop carries the LIVE id, not the alias', () => {
    const r = applyManualSelect(
      ['codex', 'zcl'],
      [{ worker: 'codex', model: 'gpt-5.1', effort: 'medium' }, { worker: 'zcl', model: 'glm-5.4[1m]' }],
      { cli: 'zcl', model: 'glm-5.3-flash' },
      deps(),
      { workerNames: ['codex', 'zcl'] },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['zcl', 'codex']);
    assert.deepEqual(
      r.hops[0],
      { worker: 'zcl', model: 'glm-5.3-flash[1m]' },
      'the hop override speaks the translated id so the serving comparison can honor',
    );
    assert.deepEqual(r.resolved, { cli: 'zcl', model: 'glm-5.3-flash[1m]' });
  });

  it('MS-AL9: never mutates the pick — the envelope keeps the alias the operator picked', () => {
    const pick: ManualSelectEnvelope = { cli: 'zcl', model: 'glm-5.3-flash' };
    const before = JSON.stringify(pick);
    resolveManualSelect(pick, deps());
    assert.equal(JSON.stringify(pick), before);
  });
});

// ---------------------------------------------------------------------------

describe('resolveManualSelect — block-list fill + modelSource (2026-12-06 SPEC §2.6)', () => {
  it('MS-BL1: zero prefs rows => the catalog default fills and stamps worker-default', () => {
    assert.deepEqual(resolveManualSelect({ cli: 'claude' }, deps()), {
      cli: 'claude', model: 'claude-opus-4-5', modelSource: 'worker-default',
    });
  });

  it('MS-BL2: an explicit non-false prefs row on the resolved id stamps prefs-row', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-opus-4-5': true } } });
    assert.deepEqual(resolveManualSelect({ cli: 'claude' }, d), {
      cli: 'claude', model: 'claude-opus-4-5', modelSource: 'prefs-row',
    });
  });

  it('MS-BL3: an explicit FALSE row on the default removes it from the pool — the fill falls through (fail-closed on the row, fail-open on the worker)', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-opus-4-5': false } } });
    assert.deepEqual(resolveManualSelect({ cli: 'claude' }, d), {
      cli: 'claude', model: 'claude-sonnet-4-5', modelSource: 'worker-default',
    });
  });

  it('MS-BL4: a NAMED model pick is its own source — NO modelSource key, even with a prefs row present', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-opus-4-5': true } } });
    const r = resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, d);
    assert.deepEqual(r, { cli: 'claude', model: 'claude-opus-4-5' });
    assert.ok(!('modelSource' in (r as object)), 'the word rides ONLY bare picks');
  });

  it('MS-BL5: an explicit FALSE row on a NAMED model is not resolvable (fail-closed)', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-opus-4-5': false } } });
    assert.equal(resolveManualSelect({ cli: 'claude', model: 'claude-opus-4-5' }, d), undefined);
  });

  it('MS-BL6: an alias whose targets are ALL disabled is not resolvable — the alias inherits off (§2.6 block-list)', () => {
    const off = deps({ prefs: { cli: {}, model: { 'kb/claude-fable-5-2': false } } });
    assert.equal(resolveManualSelect({ cli: 'kb', model: 'fable' }, off), undefined,
      'the kb fixture maps fable to claude-fable-5-2 ONLY, so that target being off disables the alias');
    // (One enabled target keeping the alias on is pinned at the helper level:
    // model-prefs MP-AL3.)
  });
});

// ---------------------------------------------------------------------------

describe('applyManualSelect — fill-when-missing: never re-pin an existing hop model (§2.6)', () => {
  const FILL_HOPS: DispatchHop[] = [
    { worker: 'claude', model: 'brain-chose-this' },
    { worker: 'codex' },
  ];

  it('MS-BL7: a bare pick NEVER re-pins an existing hop model — the brain model stays', () => {
    const r = applyManualSelect(
      ['codex', 'claude'], FILL_HOPS, { cli: 'claude' }, deps(), { workerNames: ['claude', 'codex'] },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(r.order, ['claude', 'codex']);
    assert.deepEqual(
      r.hops[0],
      { worker: 'claude', model: 'brain-chose-this' },
      'the default fill (claude-opus-4-5) is NOT stamped over the brain-resolved model',
    );
    assert.deepEqual(r.resolved, { cli: 'claude', model: 'claude-opus-4-5', modelSource: 'worker-default' });
  });

  it('MS-BL8: a bare pick FILLS a hop that would otherwise carry none', () => {
    const r = applyManualSelect(
      ['codex', 'claude'], FILL_HOPS, { cli: 'codex' }, deps(), { workerNames: ['claude', 'codex'] },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(
      r.hops.find((h) => h.worker === 'codex'),
      { worker: 'codex', model: 'gpt-5.1' },
      'the bare hop (the carry/manual_only incident shape) receives the filled default',
    );
    assert.deepEqual(
      r.hops.find((h) => h.worker === 'claude'),
      { worker: 'claude', model: 'brain-chose-this' },
      'the other worker is untouched',
    );
  });

  it('MS-BL9: an EXPLICIT model pick still overrides the hop — the pick is the ladder top', () => {
    const r = applyManualSelect(
      ['codex', 'claude'], FILL_HOPS,
      { cli: 'claude', model: 'claude-sonnet-4-5' }, deps(), { workerNames: ['claude', 'codex'] },
    );
    assert.equal(r.honored, true);
    assert.deepEqual(
      r.hops[0],
      { worker: 'claude', model: 'claude-sonnet-4-5' },
      'a named model overrides the brain-resolved hop model — never suppressed',
    );
    assert.ok(!('modelSource' in (r.resolved as object)));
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
