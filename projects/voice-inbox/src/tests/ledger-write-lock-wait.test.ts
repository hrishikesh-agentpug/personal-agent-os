/**
 * Ledger writes wait for another process's write lock instead of failing.
 *
 * The python worker scripts write ledger.sqlite while the app does. A deferred
 * transaction that reads first and then writes fails AT ONCE with SQLITE_BUSY
 * when another process holds the write lock (SQLite skips the busy handler for
 * that upgrade), so busy_timeout never applies. Read-then-write transactions
 * therefore start IMMEDIATE: they take the write lock first and wait for it.
 * Public CI hit the deferred form as intermittent "database is locked" e2e reds.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, openLedger, setConversationPinned, upsertTenant } from '../ledger.js';
import { resolvePythonCommand } from '../python-command.js';

const HOLD_LOCK_PY = [
  'import sqlite3, sys, time',
  'c = sqlite3.connect(sys.argv[1], isolation_level=None)',
  "c.execute('BEGIN IMMEDIATE')",
  "open(sys.argv[2], 'w').close()",
  'time.sleep(0.6)',
  "c.execute('COMMIT')",
].join('\n');

describe('ledger write lock held by another process', () => {
  it('a read-then-write ledger update waits for the lock and lands, instead of failing with SQLITE_BUSY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-lockwait-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const db = openLedger(dbPath);
    try {
      const tenantId = upsertTenant(db, { telegramUserId: 7, telegramChatId: 0 }).tenant_id;
      const task = createTask(db, tenantId, { source: 'text', requestText: 'lock wait probe' });
      const marker = join(dir, 'locked');
      const holder = spawn(resolvePythonCommand(), ['-c', HOLD_LOCK_PY, dbPath, marker], { stdio: 'ignore' });
      const exited = new Promise<number | null>((res) => holder.on('exit', (code) => res(code)));
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker)) {
        if (Date.now() > deadline) throw new Error('lock holder never took the write lock');
        await new Promise((r) => setTimeout(r, 20));
      }
      const result = setConversationPinned(db, tenantId, task.conversation_id, true, new Date());
      assert.equal(result.changed, true);
      assert.equal(await exited, 0, 'the lock holder committed cleanly');
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
