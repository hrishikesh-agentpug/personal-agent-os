import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Member topic areas (account-isolation W1, WP-7 — SPEC §3.9.3/§3.9.4).
// Every registry write here lands on a per-test TEMP seam path passed as
// registryPath; the default (~/.pa registry under the guard's pinned PA_HOME)
// is never exercised.
// ---------------------------------------------------------------------------

/** SPEC S1: the WP-7 modules are reached through NON-LITERAL dynamic imports
 *  so this file compiles against the pre-WP-7 tree and every test below runs
 *  RED there (missing module/export fails its call) instead of failing the
 *  build. */
interface MemberAreaTemplate {
  templateId: string;
  name: string;
  description: string;
  rank: number;
}
interface TemplatesMod {
  memberAreaTemplatesPath: (repoRoot?: string) => string;
  loadMemberAreaTemplates: (path?: string) => MemberAreaTemplate[];
}
interface EnsureResult {
  status: 'present' | 'created';
  created: number;
  keys: Record<string, string>;
}
interface MintMod {
  ensureMemberAreas: (opts: {
    tenantId: string;
    templates: MemberAreaTemplate[];
    registryPath?: string;
  }) => Promise<EnsureResult>;
}

async function templatesMod(): Promise<TemplatesMod> {
  const spec = '../src/lib/member-area-templates.js';
  return await import(spec);
}

async function mintMod(): Promise<MintMod> {
  const spec = '../src/lib/conversation-mint.js';
  return await import(spec);
}

async function loadTemplates(): Promise<MemberAreaTemplate[]> {
  const { loadMemberAreaTemplates } = await templatesMod();
  return loadMemberAreaTemplates();
}

function tempRegistryPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pa-member-areas-'));
  return join(dir, 'telegram-topic-names.json');
}

function readBytes(path: string): string {
  return readFileSync(path, 'utf8');
}

function cleanup(path: string): void {
  rmSync(dirname(path), { recursive: true, force: true });
}

/** The operator base the real registry always has: the seeded `0_0` Inbox
 *  ops lane — so member mints allocate from max int key + 1. */
const BASE = {
  '0': {
    '0': { name: 'Inbox', channel: 'pwa', kind: 'ops', seed_id: 'pwa-inbox', tokens: [], hidden: false },
  },
};

const templateIdOf = (row: unknown): string | undefined =>
  (row as { template_id?: unknown } | null)?.template_id as string | undefined;

describe('loadMemberAreaTemplates (WP-7 §3.9.3)', () => {
  it('reads the real repo file: 16 templates in rank order, health first', async () => {
    const templates = await loadTemplates();
    assert.equal(templates.length, 16);
    assert.equal(templates[0].templateId, 'health');
    assert.equal(templates[0].name, 'Health');
    assert.equal(templates[15].templateId, 'assistant');
    const ranks = templates.map((t) => t.rank);
    assert.deepEqual([...ranks].sort((a, b) => a - b), ranks, 'ranks ascending');
    for (const t of templates) {
      assert.equal(typeof t.templateId, 'string');
      assert.equal(typeof t.name, 'string');
      assert.equal(typeof t.description, 'string');
      assert.equal(typeof t.rank, 'number');
    }
  });

  it('unreadable or malformed path ⇒ [] (never throws)', async () => {
    const { loadMemberAreaTemplates } = await templatesMod();
    const dir = mkdtempSync(join(tmpdir(), 'pa-member-areas-'));
    try {
      assert.deepEqual(loadMemberAreaTemplates(join(dir, 'missing.json')), []);
      const corrupt = join(dir, 'corrupt.json');
      writeFileSync(corrupt, '{not json', 'utf8');
      assert.deepEqual(loadMemberAreaTemplates(corrupt), []);
      const noTopics = join(dir, 'notopics.json');
      writeFileSync(noTopics, '{"unrelated": []}', 'utf8');
      assert.deepEqual(loadMemberAreaTemplates(noTopics), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ensureMemberAreas (WP-7 §3.9.4)', () => {
  it('mints 16 rows of exactly the §3.9.2 shape, keys = max+1 onward', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify(BASE, null, 2), 'utf8');
      const res = await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      assert.equal(res.status, 'created');
      assert.equal(res.created, 16);
      assert.equal(Object.keys(res.keys).length, 16);
      assert.equal(res.keys['health'], '0_1', 'first rank after the Inbox key');
      assert.equal(res.keys['fitness-sport'], '0_2');
      assert.equal(res.keys['assistant'], '0_16', 'last rank');
      const chat = JSON.parse(readBytes(path))['0'] as Record<string, unknown>;
      assert.equal(Object.keys(chat).length, 17, 'Inbox + 16 member rows');
      const byTemplateId: Record<string, unknown> = {};
      for (const [k, row] of Object.entries(chat)) {
        byTemplateId[templateIdOf(row) ?? `__operator_${k}`] = row;
      }
      for (const t of templates) {
        assert.deepEqual(byTemplateId[t.templateId], {
          name: `${t.name} (t-200)`,
          description: t.description,
          channel: 'pwa',
          kind: 'ops',
          hidden: true,
          tenant: 't-200',
          template_id: t.templateId,
        }, `exact §3.9.2 row for ${t.templateId}`);
      }
    } finally {
      cleanup(path);
    }
  });

  it('second call ⇒ present, file bytes unchanged', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify(BASE, null, 2), 'utf8');
      const first = await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      assert.equal(first.status, 'created');
      const before = readBytes(path);
      const second = await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      assert.equal(second.status, 'present');
      assert.equal(second.created, 0);
      assert.deepEqual(second.keys, first.keys);
      assert.equal(readBytes(path), before, 'no rewrite on present');
    } finally {
      cleanup(path);
    }
  });

  it('registry pre-seeded with ONLY her health row ⇒ created 15, no second health row (X15)', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify({
        '0': {
          '0': BASE['0']['0'],
          '41': {
            name: 'Health (t-200)',
            description: 'Medical.',
            channel: 'pwa',
            kind: 'ops',
            hidden: true,
            tenant: 't-200',
            template_id: 'health',
          },
        },
      }, null, 2), 'utf8');
      const res = await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      assert.equal(res.status, 'created');
      assert.equal(res.created, 15, 'health already present — only 15 mint');
      assert.equal(res.keys['health'], '0_41', 'pre-existing row keeps its key');
      const chat = JSON.parse(readBytes(path))['0'] as Record<string, unknown>;
      const healthRows = Object.entries(chat).filter(([, row]) => templateIdOf(row) === 'health');
      assert.equal(healthRows.length, 1, 'no second health row');
      assert.equal(Object.keys(chat).length, 17, 'Inbox + health + 15 new');
    } finally {
      cleanup(path);
    }
  });

  it('a second tenant mints 16 more rows on disjoint keys', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify(BASE, null, 2), 'utf8');
      const a = await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      const b = await ensureMemberAreas({ tenantId: 't-300', templates, registryPath: path });
      assert.equal(b.status, 'created');
      assert.equal(b.created, 16);
      const allKeys = new Set([...Object.values(a.keys), ...Object.values(b.keys)]);
      assert.equal(allKeys.size, 32, 'no key shared between tenants');
      const chat = JSON.parse(readBytes(path))['0'] as Record<string, unknown>;
      assert.equal(Object.keys(chat).length, 33, 'Inbox + 16 + 16');
      for (const [tid, key] of Object.entries(b.keys)) {
        const row = chat[key.replace(/^0_/, '')];
        assert.equal(templateIdOf(row), tid);
        assert.equal((row as { tenant?: string }).tenant, 't-300');
      }
    } finally {
      cleanup(path);
    }
  });

  it('a pre-existing foreign field on an operator row survives verbatim', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      const operatorRow = {
        name: 'Inbox',
        channel: 'pwa',
        kind: 'ops',
        foreign: { keep: [1, 'two', null, { deep: true }] },
      };
      writeFileSync(path, JSON.stringify({ '0': { '0': operatorRow } }, null, 2), 'utf8');
      await ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path });
      const chat = JSON.parse(readBytes(path))['0'] as Record<string, unknown>;
      assert.deepEqual(chat['0'], operatorRow, 'operator row byte-value intact');
    } finally {
      cleanup(path);
    }
  });

  it('malformed tenant / empty templates ⇒ throws, file untouched', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify(BASE, null, 2), 'utf8');
      const before = readBytes(path);
      await assert.rejects(
        () => ensureMemberAreas({ tenantId: 'user-2', templates, registryPath: path }),
      );
      await assert.rejects(() => ensureMemberAreas({ tenantId: '', templates, registryPath: path }));
      await assert.rejects(() => ensureMemberAreas({ tenantId: 't-2a', templates, registryPath: path }));
      await assert.rejects(() => ensureMemberAreas({ tenantId: 't-200', templates: [], registryPath: path }));
      assert.equal(readBytes(path), before, 'refusals never touch the file');
    } finally {
      cleanup(path);
    }
  });

  it('corrupt registry ⇒ throws (strict parse), file untouched', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, '{not json', 'utf8');
      const before = readBytes(path);
      await assert.rejects(() => ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path }));
      assert.equal(readBytes(path), before);
    } finally {
      cleanup(path);
    }
  });

  it('two parallel calls for the same tenant ⇒ exactly 16 rows', async () => {
    const { ensureMemberAreas } = await mintMod();
    const templates = await loadTemplates();
    const path = tempRegistryPath();
    try {
      writeFileSync(path, JSON.stringify(BASE, null, 2), 'utf8');
      const [r1, r2] = await Promise.all([
        ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path }),
        ensureMemberAreas({ tenantId: 't-200', templates, registryPath: path }),
      ]);
      const created = [r1.created, r2.created].sort((x, y) => x - y);
      assert.deepEqual(created, [0, 16], 'one creates, the other finds all present');
      const chat = JSON.parse(readBytes(path))['0'] as Record<string, unknown>;
      const memberRows = Object.values(chat).filter((row) => (row as { tenant?: string }).tenant === 't-200');
      assert.equal(memberRows.length, 16);
      assert.equal(Object.keys(chat).length, 17, 'no duplicates');
    } finally {
      cleanup(path);
    }
  });
});
