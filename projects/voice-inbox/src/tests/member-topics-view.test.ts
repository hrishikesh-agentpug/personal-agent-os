/**
 * Topic views for the account-isolation wave (WP-11, SPEC §3.9.8).
 *
 * readTopics parses the registry row's optional `tenant` key with the
 * three-outcome rule (no key ⇒ absent / spread-omitted; a non-empty string ⇒
 * that string; present-but-invalid ⇒ '!invalid', owned by nobody) — the vi
 * twin of pa topic-registry's parse — and readTopicsFor projects the file
 * per viewer: the operator sees only operator-owned rows (no `tenant` key),
 * a member sees only her own rows with the ` (t-<id>)` label suffix stripped
 * and the tenant id dropped (she never sees another account's id), and a
 * member projection carries no kind/hidden (a client that hides ops/hidden
 * rows still shows her areas).
 *
 * Red-first: readTopicsFor does not exist on the pre-edit tree, so the
 * truth-table tests load it through a DYNAMIC (non-literal) import — the
 * file compiles pre-edit and every readTopicsFor assertion reds on the
 * missing export, then on real behavior once it lands. readTopics (which
 * exists pre-edit) is imported statically: the with-tenant parse pins red
 * pre-edit, the without-tenant shape pins stay green throughout.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTopics } from '../routes.js';
import type { TopicRef } from '../bridge-writer.js';

/** Non-literal dynamic import (red-first discipline): the export check is
 * the pre-edit red line for every readTopicsFor truth-table row. */
type ReadTopicsFor = (
  path: string,
  viewer: { role?: string | null; tenant_id: string }
) => TopicRef[];
async function loadReadTopicsFor(): Promise<ReadTopicsFor> {
  const mod = (await import('../routes.js')) as unknown as Record<string, unknown>;
  const fn = mod['readTopicsFor'];
  assert.equal(typeof fn, 'function', 'routes.js must export readTopicsFor');
  return fn as ReadTopicsFor;
}

const TENANT_A = 't-700100';
const TENANT_B = 't-700200';

/** One registry file carrying every truth-table row shape: operator rows
 * (no tenant key), A's row, B's row, and two invalid-tenant rows. */
function viewRegistry(): unknown {
  return {
    '-1001234567890': {
      0: { name: 'General', description: '', channel: 'telegram' },
      1040: { name: 'Inbox', description: '' },
    },
    0: {
      3001: { name: `Her area (${TENANT_A})`, description: 'her own notes', tenant: TENANT_A, channel: 'pwa', kind: 'ops', hidden: true },
      3002: { name: `Other area (${TENANT_B})`, tenant: TENANT_B },
      3003: { name: 'Broken row', tenant: 42 }, // present, wrong type  ⇒ '!invalid'
      3004: { name: 'Empty tenant row', tenant: '' }, // present, empty      ⇒ '!invalid'
    },
  };
}

async function withRegistry(fn: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-topics-view-'));
  try {
    const path = join(dir, 'telegram-topic-names.json');
    writeFileSync(path, JSON.stringify(viewRegistry()));
    await fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('readTopics tenant three-outcome parse (§3.9.2)', () => {
  it('a non-empty string tenant rides the row; no tenant key stays absent', async () => {
    await withRegistry(async (path) => {
      const topics = readTopics(path);
      const her = topics.find((t) => t.key === '0_3001');
      assert.ok(her, 'her row parsed');
      assert.deepEqual(her, {
        key: '0_3001',
        label: `Her area (${TENANT_A})`,
        description: 'her own notes',
        tenant: TENANT_A,
        channel: 'pwa',
        kind: 'ops',
        hidden: true,
      });
      // Without-tenant rows keep their exact pre-wave shapes — the
      // readtopics-channel.test.ts mirror pins (channel/description intact,
      // no materialized undefined own-keys).
      assert.deepEqual(topics.find((t) => t.key === '-1001234567890_0'), {
        key: '-1001234567890_0',
        label: 'General',
        description: '',
        channel: 'telegram',
      });
    });
  });

  it('a present-but-invalid tenant parses to "!invalid" (owned by nobody)', async () => {
    await withRegistry(async (path) => {
      const topics = readTopics(path);
      // Indexed read: pre-edit TopicRef carries no tenant key — the asserts
      // red on undefined, then greens once the three-outcome parse lands.
      const tenantOf = (t: TopicRef | undefined): unknown =>
        t === undefined ? undefined : (t as unknown as Record<string, unknown>)['tenant'];
      assert.equal(tenantOf(topics.find((t) => t.key === '0_3003')), '!invalid', 'wrong type ⇒ !invalid');
      assert.equal(tenantOf(topics.find((t) => t.key === '0_3004')), '!invalid', 'empty string ⇒ !invalid');
    });
  });
});

describe('readTopicsFor views (§3.9.8)', () => {
  it('operator sees rows without a tenant key only (invalid-tenant rows included out)', async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      const topics = readTopicsFor(path, { role: 'operator', tenant_id: 't-operator' });
      assert.deepEqual(
        topics.map((t) => t.key),
        ['-1001234567890_0', '-1001234567890_1040'],
        'operator rows only; 3001/3002 tenant-keyed and 3003/3004 !invalid all excluded'
      );
      // Operator rows pass through byte-identically (no projection).
      assert.deepEqual(topics[0], { key: '-1001234567890_0', label: 'General', description: '', channel: 'telegram' });
    });
  });

  it('a member sees only her own rows: suffix stripped, description kept, keys unchanged, no tenant leaked', async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      const topics = readTopicsFor(path, { role: 'member', tenant_id: TENANT_A });
      assert.deepEqual(topics, [{ key: '0_3001', label: 'Her area', description: 'her own notes' }]);
    });
  });

  it("another member's rows never appear, and B's projection is hers alone", async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      const topics = readTopicsFor(path, { role: 'member', tenant_id: TENANT_B });
      assert.deepEqual(topics, [{ key: '0_3002', label: 'Other area' }]);
    });
  });

  it("an '!invalid' tenant row belongs to nobody: neither viewer sees it", async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      const op = readTopicsFor(path, { role: 'operator', tenant_id: 't-operator' });
      assert.ok(!op.some((t) => t.key === '0_3003' || t.key === '0_3004'), 'operator never sees !invalid rows');
      const a = readTopicsFor(path, { role: 'member', tenant_id: TENANT_A });
      assert.ok(!a.some((t) => t.key === '0_3003' || t.key === '0_3004'), "member A never sees '!invalid' rows");
    });
  });

  it('an empty viewer.tenant_id answers [] (fail closed)', async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      assert.deepEqual(readTopicsFor(path, { role: 'member', tenant_id: '' }), []);
    });
  });

  it('an absent or unknown role falls through to the member arm (fail closed)', async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      assert.deepEqual(readTopicsFor(path, { tenant_id: TENANT_A }), [
        { key: '0_3001', label: 'Her area', description: 'her own notes' },
      ]);
      assert.deepEqual(readTopicsFor(path, { role: null, tenant_id: TENANT_A }), [
        { key: '0_3001', label: 'Her area', description: 'her own notes' },
      ]);
    });
  });

  it('the member projection carries no kind/hidden/channel and no tenant id', async () => {
    const readTopicsFor = await loadReadTopicsFor();
    await withRegistry(async (path) => {
      const [row] = readTopicsFor(path, { role: 'member', tenant_id: TENANT_A });
      const raw = JSON.stringify(row);
      for (const banned of ['tenant', 'kind', 'hidden', 'channel', 'pwa', 'ops', `(${TENANT_A})`]) {
        assert.ok(!raw.includes(banned), `member projection must not carry "${banned}": ${raw}`);
      }
    });
  });
});
