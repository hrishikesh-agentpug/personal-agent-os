/**
 * Settings → Passwords: the read model behind `GET /api/v1/settings/passwords`
 * and `POST /api/v1/settings/passwords/<service>/reveal` (2026-11-09,
 * voice task vi-23f40422fb8b).
 *
 * The operator's rule: passwords are never shown in chat; the ONLY place they
 * can be seen is this page. The vault is PA's local encrypted store and is read
 * exclusively through its own CLI (`pa/scripts/credential_vault.py list` and
 * `get --service <name>`) — this module never decrypts anything itself.
 *
 * Contracts held here:
 *  - `list` entries are re-built key by key (service, username, note,
 *    updated_at, fields[]) so a stray `password` key can never ride through.
 *  - The process is spawned with `execFile` and an argv array (no shell), 15 s
 *    timeout. Test seam: env `VOICE_INBOX_VAULT_CMD` (JSON array argv prefix)
 *    replaces interpreter + script.
 *  - Nothing is cached in memory, and nothing here logs a value. The one audit
 *    line a reveal writes carries only `{ at, kind, service }`.
 */

import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { repoRootFromModule } from './repo-root.js';
import { resolvePythonCommand } from './python-command.js';

export const VAULT_TIMEOUT_MS = 15_000;
const SERVICE_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface PasswordListEntry {
  service: string;
  username: string;
  note: string;
  updated_at: string;
  fields: string[];
}

export interface PasswordReveal {
  service: string;
  password: string | null;
  fields: Record<string, string>;
}

export function isValidPasswordService(service: string): boolean {
  return SERVICE_RE.test(service);
}

/** argv prefix (command + leading args) that runs the vault CLI. */
function vaultArgv(): string[] {
  const override = process.env.VOICE_INBOX_VAULT_CMD;
  if (override !== undefined && override.trim() !== '') {
    const parsed: unknown = JSON.parse(override);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((p) => typeof p === 'string')) {
      throw new Error('bad VOICE_INBOX_VAULT_CMD');
    }
    return parsed as string[];
  }
  const python = resolvePythonCommand();
  const script = join(repoRootFromModule(import.meta.url), 'pa', 'scripts', 'credential_vault.py');
  return [python, script];
}

interface VaultRun {
  code: number;
  stdout: string;
}

/** Run the vault CLI; resolves with exit code + stdout, rejects on spawn failure/timeout. */
function runVault(args: string[]): Promise<VaultRun> {
  return new Promise((resolve, reject) => {
    let argv: string[];
    try {
      argv = vaultArgv();
    } catch (e) {
      reject(e);
      return;
    }
    const [cmd, ...prefix] = argv;
    execFile(
      cmd,
      [...prefix, ...args],
      { timeout: VAULT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout) });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        // A non-zero exit that still produced stdout is a normal CLI answer
        // (get prints {"error":"not_found"} and exits 1). Spawn failures
        // (numeric-less code like ENOENT) and timeouts are real failures.
        if (typeof e.code === 'number' && !e.killed) {
          resolve({ code: e.code, stdout: String(stdout) });
          return;
        }
        reject(err);
      }
    );
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export type ListResult = { ok: true; entries: PasswordListEntry[] } | { ok: false };

export async function listPasswords(): Promise<ListResult> {
  try {
    const run = await runVault(['list']);
    if (run.code !== 0) return { ok: false };
    const parsed: unknown = JSON.parse(run.stdout);
    if (!Array.isArray(parsed)) return { ok: false };
    const entries: PasswordListEntry[] = [];
    for (const raw of parsed) {
      const r = asRecord(raw);
      if (!r || typeof r['service'] !== 'string') continue;
      entries.push({
        service: r['service'],
        username: typeof r['username'] === 'string' ? r['username'] : '',
        note: typeof r['note'] === 'string' ? r['note'] : '',
        updated_at: typeof r['updated_at'] === 'string' ? r['updated_at'] : '',
        fields: Array.isArray(r['fields']) ? r['fields'].filter((f): f is string => typeof f === 'string') : [],
      });
    }
    return { ok: true, entries };
  } catch {
    return { ok: false };
  }
}

export type RevealResult =
  | { ok: true; reveal: PasswordReveal }
  | { ok: false; status: 404 | 500 };

/** Caller must have validated `service` with isValidPasswordService. */
export async function revealPassword(service: string): Promise<RevealResult> {
  try {
    const run = await runVault(['get', '--service', service]);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(run.stdout));
    } catch {
      parsed = null;
    }
    if (run.code !== 0) {
      return parsed && parsed['error'] === 'not_found' ? { ok: false, status: 404 } : { ok: false, status: 500 };
    }
    if (!parsed || parsed['ok'] === false) {
      return parsed && parsed['error'] === 'not_found' ? { ok: false, status: 404 } : { ok: false, status: 500 };
    }
    const fields: Record<string, string> = {};
    const rawFields = asRecord(parsed['fields']);
    if (rawFields) {
      for (const [k, v] of Object.entries(rawFields)) {
        if (typeof v === 'string') fields[k] = v;
      }
    }
    const password = typeof parsed['password'] === 'string' ? parsed['password'] : null;
    return { ok: true, reveal: { service, password, fields } };
  } catch {
    return { ok: false, status: 500 };
  }
}

/** One audit line per reveal — the service name only, NEVER the value. Never throws. */
export function auditReveal(auditPath: string, service: string, now: Date = new Date()): void {
  try {
    mkdirSync(dirname(auditPath), { recursive: true });
    appendFileSync(
      auditPath,
      JSON.stringify({ at: now.toISOString(), kind: 'password.reveal', service }) + '\n',
      'utf8'
    );
  } catch {
    /* audit is best-effort; the reveal itself already succeeded */
  }
}
