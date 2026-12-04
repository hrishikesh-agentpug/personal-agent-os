import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { isAuthRefusal } from '../src/workers.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('loadConfig', () => {
  it('loads valid config with 2 workers', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['hello'], check: 'echo ok', priority: 1 },
      { name: 'w2', command: 'echo', args: ['world'], check: 'echo ok', priority: 2 },
    ]);
    const config = await loadConfig();
    assert.equal(config.workers.length, 2);
    assert.equal(config.workers[0].name, 'w1');
    assert.equal(config.workers[1].name, 'w2');
  });

  it('sorts workers by priority', async () => {
    await createTempConfig(tempDir, [
      { name: 'low', command: 'echo', args: ['x'], check: 'echo ok', priority: 10 },
      { name: 'high', command: 'echo', args: ['x'], check: 'echo ok', priority: 1 },
    ]);
    const config = await loadConfig();
    assert.equal(config.workers[0].name, 'high');
    assert.equal(config.workers[1].name, 'low');
  });

  it('applies default values for optional fields', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
    ]);
    const config = await loadConfig();
    const w = config.workers[0];
    assert.equal(w.priority, 1); // defaults to index + 1
    assert.equal(w.input_mode, 'arg');
    assert.equal(w.check_timeout, 30);
    assert.deepEqual(w.rate_limit_patterns, []);
    assert.equal(w.output_format, undefined);
    assert.equal(w.state_dir, undefined);
  });

  it('rejects missing config file', async () => {
    // tempDir has no config.yaml
    await assert.rejects(loadConfig(), /Config not found/);
  });

  it('rejects empty YAML file', async () => {
    const { writeFile } = await import('fs/promises');
    const { join } = await import('path');
    await writeFile(join(tempDir, 'config.yaml'), '', 'utf8');
    await assert.rejects(loadConfig(), /workers.*must be an array/);
  });

  it('rejects YAML with no workers key', async () => {
    const { writeFile } = await import('fs/promises');
    const { join } = await import('path');
    await writeFile(join(tempDir, 'config.yaml'), 'foo: bar\n', 'utf8');
    await assert.rejects(loadConfig(), /workers.*must be an array/);
  });

  it('rejects worker missing required fields', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1' }, // missing command, args, check
    ]);
    await assert.rejects(loadConfig(), /Worker #1 missing required fields/);
  });

  it('coerces non-array args to array', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: 'single', check: 'echo ok' },
    ]);
    const config = await loadConfig();
    assert.deepEqual(config.workers[0].args, ['single']);
  });

  it('validates rate_limit_patterns is array — string becomes empty', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok', rate_limit_patterns: 'not-an-array' },
    ]);
    const config = await loadConfig();
    assert.deepEqual(config.workers[0].rate_limit_patterns, []);
  });

  it('parses evaluator config when present', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
    ], { evaluator: { worker: 'codex', timeout: 30 } });
    const config = await loadConfig();
    assert.deepEqual(config.evaluator, { worker: 'codex', timeout: 30 });
  });

  it('evaluator is undefined when not in config', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
    ]);
    const config = await loadConfig();
    assert.equal(config.evaluator, undefined);
  });

  it('evaluator applies defaults for missing fields', async () => {
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
    ], { evaluator: {} });
    const config = await loadConfig();
    assert.deepEqual(config.evaluator, { worker: 'claude', timeout: 60 });
  });

  it('wires a well-formed tunables block from real YAML into the returned WorkerConfig', async () => {
    // Exercises the actual YAML-parse -> loadConfig() path, not parseTunables()
    // in isolation (that isolated coverage lives in tunables.test.ts). Nothing
    // proved loadConfig() itself hands the parsed block through correctly.
    await createTempConfig(tempDir, [
      {
        name: 'agy',
        command: 'agy',
        args: ['-p', '{prompt}'],
        check: 'agy --version',
        tunables: {
          model: {
            args: ['--model', '{value}'],
            supersedes: ['effort'],
            values: ['gemini-3.6-flash-high', 'claude-sonnet-4-6'],
            description: 'Model for this CLI session.',
          },
          effort: {
            args: ['--effort', '{value}'],
            values: ['low', 'medium', 'high'],
          },
        },
      },
    ]);
    const config = await loadConfig();
    assert.deepEqual(config.workers[0].tunables, {
      model: {
        args: ['--model', '{value}'],
        supersedes: ['effort'],
        values: ['gemini-3.6-flash-high', 'claude-sonnet-4-6'],
        description: 'Model for this CLI session.',
      },
      effort: {
        args: ['--effort', '{value}'],
        values: ['low', 'medium', 'high'],
      },
    });
  });

  it('resolves normally when tunables is malformed, dropping only the bad entries', async () => {
    const cap = { warnings: [] as string[], original: console.warn };
    console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
    try {
      await createTempConfig(tempDir, [
        {
          name: 'w1',
          command: 'echo',
          args: ['x'],
          check: 'echo ok',
          tunables: 'not-a-mapping', // bare string instead of a mapping
        },
        {
          name: 'w2',
          command: 'echo',
          args: ['x'],
          check: 'echo ok',
          priority: 2,
          tunables: {
            model: { description: 'missing args entirely' }, // no `args`
            effort: { args: ['--effort', '{value}'] },        // well-formed sibling
          },
        },
      ]);
      const config = await loadConfig(); // must not throw/reject
      assert.equal(config.workers[0].tunables, undefined);
      assert.deepEqual(config.workers[1].tunables, {
        effort: { args: ['--effort', '{value}'] },
      });
    } finally {
      console.warn = cap.original;
    }
  });

  describe('pattern-list coercion (2026-11-05 toLowerCase incident)', () => {
    it('coerces numeric auth_patterns entries to strings', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          {
            name: 'codex',
            command: 'codex',
            args: ['x'],
            check: 'codex --version',
            // Unquoted YAML scalars: the incident's exact shape.
            auth_patterns: [401, 'Unauthorized'],
          },
        ]);
        const config = await loadConfig();
        assert.deepEqual(config.workers[0].auth_patterns, ['401', 'Unauthorized']);
        for (const entry of config.workers[0].auth_patterns ?? []) {
          assert.equal(typeof entry, 'string');
        }
        const warnings = cap.warnings.filter(w => w.includes("'codex'") && w.includes('auth_patterns'));
        assert.equal(warnings.length, 1);
        assert(warnings[0].includes('401'));
      } finally {
        console.warn = cap.original;
      }
    });

    it('coerces numeric rate_limit_patterns entries to strings', async () => {
      await createTempConfig(tempDir, [
        {
          name: 'codex',
          command: 'codex',
          args: ['x'],
          check: 'codex --version',
          rate_limit_patterns: [429, 'rate limit'],
        },
      ]);
      const config = await loadConfig();
      assert.deepEqual(config.workers[0].rate_limit_patterns, ['429', 'rate limit']);
      for (const entry of config.workers[0].rate_limit_patterns) {
        assert.equal(typeof entry, 'string');
      }
    });

    it('drops null entries from auth_patterns, keeping order', async () => {
      await createTempConfig(tempDir, [
        {
          name: 'w1',
          command: 'echo',
          args: ['x'],
          check: 'echo ok',
          auth_patterns: ['ok', null, 403],
        },
      ]);
      const config = await loadConfig();
      assert.deepEqual(config.workers[0].auth_patterns, ['ok', '403']);
    });

    it('keeps absent auth_patterns undefined', async () => {
      await createTempConfig(tempDir, [
        { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
      ]);
      const config = await loadConfig();
      assert.equal(config.workers[0].auth_patterns, undefined);
    });

    it('end-to-end: a numeric auth pattern no longer crashes isAuthRefusal', async () => {
      await createTempConfig(tempDir, [
        {
          name: 'codex',
          command: 'codex',
          args: ['x'],
          check: 'codex --version',
          auth_patterns: [401],
        },
      ]);
      const config = await loadConfig();
      let check: { hit: boolean } | undefined;
      assert.doesNotThrow(() => {
        check = isAuthRefusal(config.workers[0], {
          output: '',
          error: '401 Unauthorized: Missing bearer',
        } as any);
      });
      assert.equal(check?.hit, true);
    });

    it('warns circular-safely on a recursive YAML anchor instead of failing the load', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        const { writeFile } = await import('fs/promises');
        const { join } = await import('path');
        // Literal recursive-anchor syntax (`&a [*a]`) — a JS object graph
        // cannot express it, so this test writes the config text directly.
        const yamlText = [
          'workers:',
          '  - name: codex',
          '    command: codex',
          "    args: ['x']",
          '    check: codex --version',
          '    auth_patterns: &a [*a]',
          '',
        ].join('\n');
        await writeFile(join(tempDir, 'config.yaml'), yamlText, 'utf8');
        const config = await loadConfig(); // must not throw: the warning render is circular-safe
        // The alias entry coerces via String() (cyclic members render empty).
        assert.deepEqual(config.workers[0].auth_patterns, ['']);
        for (const entry of config.workers[0].auth_patterns ?? []) {
          assert.equal(typeof entry, 'string');
        }
        const warnings = cap.warnings.filter(w => w.includes("'codex'") && w.includes('auth_patterns'));
        assert.equal(warnings.length, 1);
      } finally {
        console.warn = cap.original;
      }
    });
  });

  describe('pattern scalar coercion (state_pattern, same toLowerCase class)', () => {
    it('coerces a numeric state_pattern to a string with one warning', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok', state_pattern: 401 },
        ]);
        const config = await loadConfig();
        assert.equal(config.workers[0].state_pattern, '401');
        const warnings = cap.warnings.filter(w => w.includes("'w1'") && w.includes('state_pattern'));
        assert.equal(warnings.length, 1);
        assert(warnings[0].includes('401'));
      } finally {
        console.warn = cap.original;
      }
    });

    it('keeps absent and null state_pattern undefined, without warning', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          { name: 'w-absent', command: 'echo', args: ['x'], check: 'echo ok' },
          { name: 'w-null', command: 'echo', args: ['x'], check: 'echo ok', state_pattern: null, priority: 2 },
        ]);
        const config = await loadConfig();
        assert.equal(config.workers[0].state_pattern, undefined);
        assert.equal(config.workers[1].state_pattern, undefined);
        assert.equal(cap.warnings.filter(w => w.includes('state_pattern')).length, 0);
      } finally {
        console.warn = cap.original;
      }
    });
  });

  describe('secret_allowlist', () => {
    it('passes through when secret_allowlist is absent (backward compatible)', async () => {
      await createTempConfig(tempDir, [
        { name: 'w1', command: 'echo', args: ['x'], check: 'echo ok' },
      ]);
      const config = await loadConfig();
      assert.equal(config.workers[0].secret_allowlist, undefined);
    });

    it('accepts a valid secret_allowlist with uppercase names', async () => {
      await createTempConfig(tempDir, [
        {
          name: 'w1',
          command: 'echo',
          args: ['x'],
          check: 'echo ok',
          secret_allowlist: ['TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_KEY'],
        },
      ]);
      const config = await loadConfig();
      assert.deepEqual(config.workers[0].secret_allowlist, [
        'TELEGRAM_BOT_TOKEN',
        'OPENAI_API_KEY',
        'AWS_SECRET_KEY',
      ]);
    });

    it('rejects secret names that do not match [A-Z0-9_]+ pattern', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          {
            name: 'w1',
            command: 'echo',
            args: ['x'],
            check: 'echo ok',
            secret_allowlist: ['VALID_NAME', 'invalid-name', 'ANOTHER_VALID', 'lowercase'],
          },
        ]);
        const config = await loadConfig();
        // Should keep only the valid names
        assert.deepEqual(config.workers[0].secret_allowlist, ['VALID_NAME', 'ANOTHER_VALID']);
        // Should have warned about the invalid entries
        assert(cap.warnings.some(w => w.includes('invalid-name') && w.includes('does not match pattern')));
        assert(cap.warnings.some(w => w.includes('lowercase') && w.includes('does not match pattern')));
      } finally {
        console.warn = cap.original;
      }
    });

    it('treats empty secret_allowlist as absent', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          {
            name: 'w1',
            command: 'echo',
            args: ['x'],
            check: 'echo ok',
            secret_allowlist: [],
          },
        ]);
        const config = await loadConfig();
        assert.equal(config.workers[0].secret_allowlist, undefined);
        assert(cap.warnings.some(w => w.includes('has no valid entries') && w.includes('treating as absent')));
      } finally {
        console.warn = cap.original;
      }
    });

    it('rejects non-array secret_allowlist', async () => {
      const cap = { warnings: [] as string[], original: console.warn };
      console.warn = (...args: unknown[]) => { cap.warnings.push(args.map(String).join(' ')); };
      try {
        await createTempConfig(tempDir, [
          {
            name: 'w1',
            command: 'echo',
            args: ['x'],
            check: 'echo ok',
            secret_allowlist: 'NOT_AN_ARRAY' as any,
          },
        ]);
        const config = await loadConfig();
        assert.equal(config.workers[0].secret_allowlist, undefined);
        assert(cap.warnings.some(w => w.includes('must be an array')));
      } finally {
        console.warn = cap.original;
      }
    });

    it('filters out null/undefined/empty entries from secret_allowlist', async () => {
      await createTempConfig(tempDir, [
        {
          name: 'w1',
          command: 'echo',
          args: ['x'],
          check: 'echo ok',
          secret_allowlist: ['VALID', null, undefined, '', '  ', 'ANOTHER'] as any,
        },
      ]);
      const config = await loadConfig();
      assert.deepEqual(config.workers[0].secret_allowlist, ['VALID', 'ANOTHER']);
    });
  });
});
