/**
 * Tenant-scoped personal to-do store (schema v27, 2026-11-25).
 *
 * Sole TS reader and writer of the `todos` table; receives the ledger
 * database handle from routes (never opens SQLite directly). Every query
 * scopes by `tenant_id` so cross-tenant reads or mutations never leak rows.
 */

import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';

export const TODO_TEXT_MAX = 500;
export const TODO_MAX = 200;

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: string;
  updatedAt: string;
}

export class TodoError extends Error {
  constructor(
    public readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'TodoError';
  }
}

interface TodoRow {
  id: string;
  text: string;
  done: number;
  created_at: string;
  updated_at: string;
}

function toTodoItem(row: TodoRow): TodoItem {
  return {
    id: row.id,
    text: row.text,
    done: Boolean(row.done),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateTodoText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TodoError(400, 'text must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new TodoError(400, 'text must not be empty');
  }
  if (trimmed.length > TODO_TEXT_MAX) {
    throw new TodoError(400, `text must be at most ${TODO_TEXT_MAX} characters`);
  }
  return trimmed;
}

/** Lists all to-dos belonging to `tenantId`, oldest first. */
export function listTodos(db: Database.Database, tenantId: string): TodoItem[] {
  const rows = db
    .prepare(
      'SELECT id, text, done, created_at, updated_at FROM todos WHERE tenant_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all(tenantId) as TodoRow[];
  return rows.map(toTodoItem);
}

/** Creates one to-do item for `tenantId` and enforces the per-tenant cap. */
export function createTodo(db: Database.Database, tenantId: string, text: unknown): TodoItem {
  const validText = validateTodoText(text);
  const id = `td-${randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare(
      'INSERT INTO todos (id, tenant_id, text, done, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(id, tenantId, validText, now, now);
    db.prepare(
      'DELETE FROM todos WHERE tenant_id = ? AND id NOT IN (SELECT id FROM todos WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)',
    ).run(tenantId, tenantId, TODO_MAX);
  });
  tx.immediate();
  return {
    id,
    text: validText,
    done: false,
    createdAt: now,
    updatedAt: now,
  };
}

/** Updates `done` and/or `text` on a tenant-owned to-do; throws 404 if missing. */
export function setTodo(
  db: Database.Database,
  tenantId: string,
  id: string,
  patch: { done?: unknown; text?: unknown },
): TodoItem {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.done !== undefined) {
    if (typeof patch.done !== 'boolean') {
      throw new TodoError(400, 'done must be a boolean');
    }
    sets.push('done = ?');
    params.push(patch.done ? 1 : 0);
  }
  if (patch.text !== undefined) {
    const validText = validateTodoText(patch.text);
    sets.push('text = ?');
    params.push(validText);
  }
  if (sets.length === 0) {
    throw new TodoError(400, 'nothing to update');
  }

  const now = new Date().toISOString();
  sets.push('updated_at = ?');
  params.push(now, tenantId, id);

  const info = db
    .prepare(`UPDATE todos SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`)
    .run(...params);
  if (info.changes === 0) {
    throw new TodoError(404, 'not found');
  }
  const row = db
    .prepare('SELECT id, text, done, created_at, updated_at FROM todos WHERE tenant_id = ? AND id = ?')
    .get(tenantId, id) as TodoRow | undefined;
  if (!row) {
    throw new TodoError(404, 'not found');
  }
  return toTodoItem(row);
}

/** Deletes a single to-do owned by `tenantId`; returns true if a row went. */
export function deleteTodo(db: Database.Database, tenantId: string, id: string): boolean {
  const info = db
    .prepare('DELETE FROM todos WHERE tenant_id = ? AND id = ?')
    .run(tenantId, id);
  return info.changes > 0;
}

/** Removes all completed to-dos owned by `tenantId`; returns the removed count. */
export function clearDoneTodos(db: Database.Database, tenantId: string): number {
  const info = db
    .prepare('DELETE FROM todos WHERE tenant_id = ? AND done = 1')
    .run(tenantId);
  return info.changes;
}
