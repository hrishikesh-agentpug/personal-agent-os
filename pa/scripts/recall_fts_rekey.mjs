#!/usr/bin/env node
/**
 * recall_fts_rekey.mjs — one-time FTS re-key migration for ~/.pa/recall.sqlite
 * (AI-364, BUGWAVE WP8, 2026-10-10). Spec: plans/open-bugs-fix-wave/SPEC.md
 * § WP8 — the SQL shape in that section is BINDING; this script implements it
 * with the exact identifiers of the pinned live schema.
 *
 * Why: docs_fts rowids drift away from docs rowids (every upsert deletes and
 * reinserts the FTS row, pushing its rowid past docs'), which keeps
 * `DELETE FROM docs_fts WHERE doc_id = ?` — a delete over an UNINDEXED FTS5
 * column — a full FTS scan forever (measured 6.8 ms/op vs 0.0075 ms by rowid
 * at 22k rows). This migration rebuilds docs_fts with rowid == docs.rowid;
 * recall-store.ts then switches to rowid-keyed deletes, gated on the meta row
 * this script sets at the very end (`fts_rowid_rekey` = '1'), so a failed or
 * un-migrated store keeps today's statements byte-for-byte.
 *
 * SAFETY CLASS D — run ONCE, supervised, in the landing window:
 *   node pa/scripts/recall_fts_rekey.mjs --store ~/.pa/recall.sqlite --yes
 * Backup-first: copies the db + -wal + -shm to recall.sqlite.bak-<date>* before
 * touching anything. If any verification fails after the rebuild commits, the
 * backup is restored automatically and the script exits non-zero. The meta
 * flag makes a second run refuse, so the migration can never double-run.
 */

import { copyFileSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

function parseArgs(argv) {
  const args = { store: null, yes: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--store') args.store = argv[++i] ?? null;
    else if (argv[i] === '--yes') args.yes = true;
    else {
      console.log(`VERDICT: FAILED: unrecognized argument ${argv[i]}`);
      process.exit(1);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (!args.store) {
  console.log('Usage: node recall_fts_rekey.mjs --store <path-to-recall.sqlite> --yes');
  console.log('VERDICT: FAILED: --store is required');
  process.exit(1);
}
if (!args.yes) {
  console.log('Refusing to run: this is a one-time class-D data migration; pass --yes to confirm.');
  console.log('VERDICT: FAILED: --yes is required');
  process.exit(1);
}
if (!existsSync(args.store)) {
  console.log(`VERDICT: FAILED: store not found at ${args.store}`);
  process.exit(1);
}

const walPath = `${args.store}-wal`;
const shmPath = `${args.store}-shm`;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const bakBase = `${args.store}.bak-${stamp}`;

function backupFiles() {
  copyFileSync(args.store, bakBase);
  if (existsSync(walPath)) copyFileSync(walPath, `${bakBase}-wal`);
  if (existsSync(shmPath)) copyFileSync(shmPath, `${bakBase}-shm`);
  console.log(`BACKUP: ${bakBase} (+wal/shm copies where present)`);
}

/** Restore-on-failure: remove the live -wal/-shm (they may hold post-backup
 *  frames) and copy the backup set back. No-op when the failure happened
 *  before any backup was taken (nothing to restore, and copying a missing
 *  file would mask the original error). */
function restoreBackup() {
  if (!existsSync(bakBase)) {
    console.log('RESTORE: skipped — no backup exists (failure happened before backup)');
    return;
  }
  for (const p of [walPath, shmPath]) {
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch {
        /* best effort — the db copy below is the authoritative restore */
      }
    }
  }
  copyFileSync(bakBase, args.store);
  if (existsSync(`${bakBase}-wal`)) copyFileSync(`${bakBase}-wal`, walPath);
  if (existsSync(`${bakBase}-shm`)) copyFileSync(`${bakBase}-shm`, shmPath);
  console.log(`RESTORED: store reverted from ${bakBase}`);
}

const db = new Database(args.store);
db.pragma('busy_timeout = 5000');

try {
  // ---- Step 1: pin the live schema (report evidence) ---------------------
  const schemaRows = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE name LIKE 'docs_fts%'`)
    .all();
  for (const r of schemaRows) console.log(`SCHEMA: ${r.name}: ${r.sql ?? '<auto>'}`);

  // ---- Gates: schema version + never-double-run --------------------------
  const verRow = db.prepare(`SELECT v FROM meta WHERE k = 'schema_version'`).get();
  if (!verRow || verRow.v !== '1') {
    console.log(
      `VERDICT: FAILED: schema gate — meta schema_version is '${verRow?.v ?? 'missing'}', expected '1' ` +
        `(a foreign or future schema must not be migrated by this script)`
    );
    process.exit(1);
  }
  const rekeyRow = db.prepare(`SELECT v FROM meta WHERE k = 'fts_rowid_rekey'`).get();
  if (rekeyRow && rekeyRow.v === '1') {
    console.log('VERDICT: FAILED: already migrated — meta fts_rowid_rekey is already 1; this migration never double-runs');
    process.exit(1);
  }
  const hasTables = db
    .prepare(
      `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('docs','docs_fts')`
    )
    .get();
  if (hasTables.c !== 2) {
    console.log(`VERDICT: FAILED: expected docs and docs_fts tables, found ${hasTables.c}/2`);
    process.exit(1);
  }

  // ---- Step 2: backup (files, before anything mutates) --------------------
  backupFiles();

  // ---- Step 3: the binding rebuild shape ----------------------------------
  db.pragma('wal_checkpoint(TRUNCATE)');
  const docsBefore = db.prepare('SELECT COUNT(*) AS c FROM docs').get().c;
  const ftsBefore = db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c;
  console.log(`PRE: docs=${docsBefore} docs_fts=${ftsBefore}`);

  const t0 = Date.now();
  db.transaction(() => {
    // Same shape as the pinned schema: fts5(doc_id UNINDEXED, title, text) —
    // a VIRTUAL table, like the docs_fts it replaces.
    db.exec('CREATE VIRTUAL TABLE docs_fts_new USING fts5(doc_id UNINDEXED, title, text)');
    // Re-key: the new table's rowid is the owning docs row's rowid, joined on
    // the doc_id column (the live schema's join key).
    db.exec(`
      INSERT INTO docs_fts_new (rowid, doc_id, title, text)
      SELECT d.rowid, f.doc_id, f.title, f.text
        FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
    `);
    db.exec('DROP TABLE docs_fts');
    db.exec('ALTER TABLE docs_fts_new RENAME TO docs_fts');
  })();
  console.log(`REBUILD: committed in ${Date.now() - t0} ms`);

  // ---- Step 4: verification (bounded by a 120s watchdog) ------------------
  const verifyStart = Date.now();
  const VERIFY_BUDGET_MS = 120_000;
  const v = {};
  v.docs = db.prepare('SELECT COUNT(*) AS c FROM docs').get().c;
  v.fts = db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c;
  v.joined = db
    .prepare('SELECT COUNT(*) AS c FROM docs d JOIN docs_fts f ON f.doc_id = d.doc_id')
    .get().c;
  v.aligned = db
    .prepare('SELECT COUNT(*) AS c FROM docs d JOIN docs_fts f ON f.doc_id = d.doc_id AND f.rowid = d.rowid')
    .get().c;
  v.orphans = db
    .prepare('SELECT COUNT(*) AS c FROM docs_fts f LEFT JOIN docs d ON d.doc_id = f.doc_id WHERE d.doc_id IS NULL')
    .get().c;
  // Spot checks on the previously misaligned tail: the last 5 docs by rowid
  // must each be FTS-queryable at exactly their own rowid.
  const tail = db.prepare('SELECT rowid AS rid, doc_id FROM docs ORDER BY rowid DESC LIMIT 5').all();
  v.tailChecked = 0;
  for (const t of tail) {
    const hit = db
      .prepare('SELECT COUNT(*) AS c FROM docs_fts WHERE rowid = ? AND doc_id = ?')
      .get(t.rid, t.doc_id).c;
    if (hit !== 1) {
      console.log(`VERDICT: FAILED: tail spot check — doc_id ${t.doc_id} at rowid ${t.rid} matched ${hit} FTS rows`);
      db.close();
      restoreBackup();
      process.exit(1);
    }
    v.tailChecked++;
  }
  if (Date.now() - verifyStart > VERIFY_BUDGET_MS) {
    console.log(`VERDICT: FAILED: verification exceeded the ${VERIFY_BUDGET_MS} ms watchdog`);
    db.close();
    restoreBackup();
    process.exit(1);
  }
  console.log(`VERIFY: ${JSON.stringify(v)}`);

  const problems = [];
  if (v.docs !== docsBefore) problems.push(`docs count changed ${docsBefore} -> ${v.docs}`);
  if (v.fts !== v.docs) problems.push(`fts (${v.fts}) != docs (${v.docs})`);
  if (v.joined !== v.docs) problems.push(`docs JOIN docs_fts (${v.joined}) != docs (${v.docs})`);
  if (v.aligned !== v.docs) problems.push(`rowid-aligned rows (${v.aligned}) != docs (${v.docs})`);
  if (v.orphans !== 0) problems.push(`${v.orphans} orphan FTS rows`);
  if (problems.length > 0) {
    console.log(`VERDICT: FAILED: ${problems.join('; ')}`);
    db.close();
    restoreBackup();
    process.exit(1);
  }

  // ---- Step 5: the meta flag (LAST — only after verified success) ---------
  db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES ('fts_rowid_rekey', '1')`).run();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  console.log(`DONE: docs=${v.docs} aligned=${v.aligned} flag=fts_rowid_rekey=1 wallMs=${Date.now() - t0}`);
  console.log('VERDICT: OK');
  process.exit(0);
} catch (err) {
  console.log(`VERDICT: FAILED: ${String(err)}`);
  try {
    db.close();
  } catch {
    /* already closed */
  }
  restoreBackup();
  process.exit(1);
}
