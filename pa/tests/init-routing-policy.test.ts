// WP-RP20 — the routing-policy scaffold ships INERT.
//
// Three surfaces carry the same prose: `pa init` writes ~/.pa/routing-policy.md,
// and init.ts + both example configs carry one commented config block. The
// property that matters is that a FRESH install changes nothing: the scaffold's
// body is one HTML comment (so the compiler sees no policy at all) and the
// config block is fully commented (so the parser sees no policy/scoring/
// profiles/quota keys). Both are assertions here, not comments — a scaffold
// that quietly enabled either one would silently re-route an install that never
// asked for it.
//
// Every assertion is made against the artifact an operator would actually get
// (the scaffolded file on disk, the scaffolded config.yaml), plus the two
// exported constants the spec names, so a scaffold that is correct in source but
// wrong on disk still fails.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import { createTempPaHome, cleanup } from './helpers.js';
import { DEFAULT_CONFIG, DEFAULT_ROUTING_POLICY, initCommand } from '../src/commands/init.js';
import { parseConfigText } from '../src/config.js';
import { normalizePolicyText } from '../src/lib/model-router/policy/text.js';

/** Repo root whether this runs compiled (dist/tests) or from source (tests). */
const REPO_ROOT = __dirname.includes('dist')
  ? join(__dirname, '..', '..', '..')
  : join(__dirname, '..', '..');

const EXAMPLE_POLICY_MD = join(REPO_ROOT, 'examples', 'routing-policy.example.md');
const CONFIG_EXAMPLE_YAML = join(REPO_ROOT, 'config.example.yaml');
const EXAMPLE_CONFIG_YAML = join(REPO_ROOT, 'examples', 'config.yaml.example');

/** The scaffolded policy body, byte-for-byte from SPEC §4.23 Edit 1. */
const POLICY_SCAFFOLD = `<!--
# My routing policy

Write how you want your assistants chosen, in your own words, below this comment.
Nothing here is used until model_router.policy.enabled is true in config.yaml.
The system turns your words into routing settings, checks the live routing obeys
them, and tells you in the app what it changed (with a one-tap undo).

Examples of what you can say:
- Prefer the fastest assistant for quick questions.
- Try the peak-hour-billed assistant last on weekday mornings.
- Never use <assistant> at weekends.
- Keep a tenth of my weekly allowance for <assistant> in reserve.
-->
`;

/** The commented config block, byte-for-byte from SPEC §4.23 Edits 2/3. */
const CONFIG_BLOCK = `# === routing policy in plain language (optional) ===
# Write how you want assistants chosen in ~/.pa/routing-policy.md. With
# policy.enabled the routing-policy-cycle job turns it into the settings below,
# checks them against the real router, applies them with a one-tap undo, and
# reports each change in the app. scoring ranks candidates by fit, likelihood,
# remaining allowance and your order; quota tells it where allowance is read.
# See docs/routing-policy.md. Merge into your model_router: block.
# model_router:
#   policy:
#     enabled: false
#     auto_apply: true          # false = every change waits for your tap
#     tap_required: [ban, manual_only, priority]
#     undo_retention_days: 7
#   scoring:
#     min_headroom: { default: 0.10 }
# workers:
#   - name: <worker>
#     quota: { source: estimate, plan: [{ window: 7d, limit: 1200, unit: wall_minutes, reset: rolling }] }
`;

/** `config.example.yaml` is committed CRLF (`git ls-files --eol`: i/crlf) while
 *  init.ts and examples/config.yaml.example are LF, so compare line-normalized.
 *  Line-normalized so the CRLF file compares equal to the LF scaffolds. */
function readNormalized(path: string): Promise<string> {
  return readFile(path, 'utf8').then((t) => t.replace(/\r\n/g, '\n'));
}

/** Capture console.log while an async body runs. */
async function captureLog(body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    await body();
  } finally {
    console.log = original;
  }
  return lines;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('WP-RP20: the routing-policy scaffold ships inert', () => {
  it('RP20-1: DEFAULT_ROUTING_POLICY is byte-identical to examples/routing-policy.example.md', async () => {
    assert.equal(
      DEFAULT_ROUTING_POLICY,
      // Line-normalized: the constant is a LF template literal while the file's
      // on-disk line endings depend on the git checkout (CRLF on a
      // core.autocrlf windows checkout — CI failure 2026-10-05). Same
      // normalization every other file-surface comparison in this file uses.
      await readNormalized(EXAMPLE_POLICY_MD),
      'init.ts DEFAULT_ROUTING_POLICY drifted from the published example file'
    );
  });

  it('RP20-2: normalizePolicyText of the untouched scaffold is the empty string (the whole body is one comment)', () => {
    assert.equal(
      normalizePolicyText(DEFAULT_ROUTING_POLICY),
      '',
      'the scaffold must compile to nothing: if the heading or guidance escapes the <!-- --> block it becomes policy text'
    );
  });

  it('RP20-3: parseConfigText(DEFAULT_CONFIG) exposes no policy/scoring/profiles and no worker quota', () => {
    const warns: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(' '));
    };
    let mr: Record<string, unknown>;
    try {
      mr = (parseConfigText(DEFAULT_CONFIG, 'config.yaml') as any).model_router ?? {};
    } finally {
      console.warn = original;
    }
    assert.deepEqual(warns, [], 'the scaffolded config must parse with zero warnings');
    assert.deepEqual(
      Object.keys(mr),
      [],
      `a fresh install must ship no model_router keys at all (policy/scoring/profiles included); got ${JSON.stringify(Object.keys(mr))}`
    );
    const cfg: any = parseConfigText(DEFAULT_CONFIG, 'config.yaml');
    for (const w of cfg.workers ?? []) {
      assert.equal(w.quota, undefined, `worker '${w.name}' must not ship a quota block`);
    }
  });

  it('RP20-4: the commented block is present, verbatim, in all three config surfaces', async () => {
    for (const [label, text] of [
      ['init.ts DEFAULT_CONFIG', DEFAULT_CONFIG],
      ['config.example.yaml', await readNormalized(CONFIG_EXAMPLE_YAML)],
      ['examples/config.yaml.example', await readNormalized(EXAMPLE_CONFIG_YAML)],
    ] as const) {
      assert.ok(
        text.includes(CONFIG_BLOCK),
        `${label} must carry the routing-policy block verbatim (SPEC §4.23 Edits 2/3)`
      );
    }
  });

  it('RP20-5: the block is COMMENTED in all three surfaces (nothing uncommented escapes to the parser)', async () => {
    // A block that is present but has one uncommented key is the failure this
    // exists for: C13 says the scaffold never auto-enables anything.
    const offending = CONFIG_BLOCK.split('\n').filter((line) => line.trim().length > 0 && !line.startsWith('# '));
    assert.deepEqual(offending, [], 'every block line must start with \'# \'');

    for (const [label, text] of [
      ['init.ts DEFAULT_CONFIG', DEFAULT_CONFIG],
      ['config.example.yaml', await readNormalized(CONFIG_EXAMPLE_YAML)],
      ['examples/config.yaml.example', await readNormalized(EXAMPLE_CONFIG_YAML)],
    ] as const) {
      const start = text.indexOf(CONFIG_BLOCK);
      assert.ok(start >= 0, `${label}: block missing`);
      assert.equal(
        parseYaml(text.slice(start, start + CONFIG_BLOCK.length)) ?? null,
        null,
        `${label}: the block itself must parse to nothing — every line is a comment`
      );
      const doc = parseYaml(text) as any;
      assert.equal(doc?.model_router, undefined, `${label}: no model_router key may reach the parser`);
      for (const w of doc?.workers ?? []) {
        assert.equal(w.quota, undefined, `${label}: worker '${w.name}' must not ship a quota block`);
      }
    }
  });

  it('RP20-6: the uncommented block is VALID config — parseConfigText accepts it with zero warns', () => {
    // Prose lines are not YAML; slice from the first key line. The block says
    // "merge into your model_router: block", so it is checked merged into a
    // minimal otherwise-valid config (parseConfigText validates `workers`).
    const uncommented = CONFIG_BLOCK.split('\n')
      .slice(CONFIG_BLOCK.split('\n').findIndex((l) => l === '# model_router:'))
      .map((l) => l.replace(/^# /, ''))
      .join('\n');
    // `parseConfigText` validates every worker, and the block's worker entry is
    // a documentation placeholder (`<worker>`, no command) — so give it the
    // fields the loader requires and check it end-to-end through the real
    // parser rather than a fragment. This is the ONLY line the test rewrites.
    const merged = uncommented.replace(
      '  - name: <worker>',
      '  - name: <worker>\n    command: wa\n    args: []\n    check: wa --version'
    );
    assert.notEqual(merged, uncommented, 'the placeholder worker line must be found');
    const warns: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(' '));
    };
    let cfg: any;
    try {
      cfg = parseConfigText(merged, 'uncommented.yaml');
    } finally {
      console.warn = original;
    }
    assert.deepEqual(warns, [], 'an operator who uncomments the block must get zero warnings');
    assert.deepEqual(cfg.model_router.policy, {
      enabled: false,
      auto_apply: true,
      tap_required: ['ban', 'manual_only', 'priority'],
      undo_retention_days: 7,
    });
    assert.deepEqual(cfg.model_router.scoring, { min_headroom: { default: 0.1 } });
    assert.equal(cfg.model_router.profiles, undefined);
    assert.equal(cfg.workers.length, 1);
    assert.equal(cfg.workers[0].name, '<worker>');
    assert.deepEqual(cfg.workers[0].quota, {
      source: 'estimate',
      plan: [{ window: '7d', limit: 1200, unit: 'wall_minutes', reset: 'rolling' }],
    });
  });
});

describe('WP-RP20: pa init writes the policy scaffold once', () => {
  it('RP20-7: creates routing-policy.md on the first run and skips it on the second', async () => {
    const policyPath = join(tempDir, 'routing-policy.md');

    const first = await captureLog(() => initCommand());
    assert.ok(
      first.some((l) => l.includes('[+] Created routing-policy.md (inactive until model_router.policy.enabled: true)')),
      `first run must report the created file; got: ${JSON.stringify(first)}`
    );
    assert.equal(
      await readFile(policyPath, 'utf8'),
      POLICY_SCAFFOLD,
      'the written file must be the scaffold verbatim (SPEC §4.23 Edit 2)'
    );
    assert.equal(
      await readFile(policyPath, 'utf8'),
      DEFAULT_ROUTING_POLICY,
      'what init writes and what the example file publishes must be the same bytes'
    );

    const second = await captureLog(() => initCommand());
    assert.ok(
      second.some((l) => l.includes('[skip] routing-policy.md already exists.')),
      `second run must skip; got: ${JSON.stringify(second)}`
    );
    assert.ok(
      !second.some((l) => l.includes('[+] Created routing-policy.md')),
      'the second run must not re-announce a creation'
    );
  });

  it('RP20-8: never overwrites operator text already in routing-policy.md', async () => {
    const policyPath = join(tempDir, 'routing-policy.md');
    const operatorText = 'Prefer claude for anything that touches money.\n';
    await writeFile(policyPath, operatorText, 'utf8');

    const lines = await captureLog(() => initCommand());
    assert.ok(
      lines.some((l) => l.includes('[skip] routing-policy.md already exists.')),
      `an existing policy must be skipped; got: ${JSON.stringify(lines)}`
    );
    assert.equal(await readFile(policyPath, 'utf8'), operatorText, 'init overwrote the operator policy');
  });

  it('RP20-9: the scaffolded config.yaml carries the block verbatim', async () => {
    await captureLog(() => initCommand());
    const scaffolded = await readNormalized(join(tempDir, 'config.yaml'));
    assert.ok(
      scaffolded.includes(CONFIG_BLOCK),
      'the config.yaml a fresh install gets must carry the routing-policy block verbatim'
    );
  });
});