/**
 * rate-limit-replay — investigate a ledger miss against the CURRENT classifier.
 *
 * Each ledger entry (a refusal the classifier once failed to read) is replayed
 * through `classifyRateLimit` with its original session id, at its own
 * timestamp (Date.now frozen), and sorted into three verdicts:
 *   handled — the classifier now returns a cooldown classification;
 *   noise   — the classifier returns null without ledgering (a banner, a plain exit);
 *   gap     — the replay ledgers a miss again: a real classifier defect.
 * Every classifier side effect (ledger rows, drift catalog, logs, cooldown
 * state) lands in a throwaway PA_HOME that is removed afterwards, so a replay
 * never touches the operator's ledger. rate_limit_digest.py runs this module
 * through `runReplayCli`.
 */
import { mkdtemp, open, readFile, rm, stat } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { loadConfig } from '../config.js';
import { classifyRateLimit, workerRateLimitFamily } from '../rate-limits.js';
import { findStateFileById } from '../rate-limits-claude.js';
import { claudeConfigRoot } from './session-discovery.js';
import { flushLog } from './log.js';
import { redactSecrets } from './redact.js';

export interface ReplayEntry { timestamp: string; worker: string; raw: string; session_id?: string | null; reason?: string; }
export type ReplayVerdictKind = 'handled' | 'noise' | 'gap';
export interface ReplayVerdict {
  index: number;                 // position in the input array
  verdict: ReplayVerdictKind;
  classification?: string;       // handled only
  minutes?: number;              // handled only
  missReason?: string;           // gap only: reason of the first ledger row the replay wrote
  missRaw?: string;              // gap only: that row's raw, at most 100 chars
  evidenceFound?: boolean;       // gap only: a session file with this id exists
  excerpt?: string;              // gap only, when evidenceFound: redacted session excerpt
}
export const EXCERPT_MAX_LINES = 12;
export const EXCERPT_MAX_LINE_CHARS = 600;
export const EXCERPT_MAX_CHARS = 4000;

const EXCERPT_READ_BYTES = 1_048_576;
const PROMPT_TYPES = new Set(['user', 'last-prompt', 'api-request', 'api-request-blob', 'summary']);
const EXCERPT_KEEP_RE = /429|rate.?limit|quota|api_error|isApiErrorMessage|\bresets?\b/i;

/** Transcript envelope keys: identifiers and paths, never evidence. */
const ENVELOPE_KEYS = new Set([
  'parentUuid', 'uuid', 'isSidechain', 'userType', 'entrypoint', 'cwd', 'sessionId', 'version',
  'gitBranch', 'dataFlowOn', 'requestId', 'madeBy', 'perTurnEffort', 'slug', 'message',
]);
/** Evidence keys, written first so the per-line cap never cuts them. */
const EVIDENCE_KEYS = ['type', 'subtype', 'timestamp', 'isApiErrorMessage', 'apiErrorStatus', 'apiErrorType', 'retryAttempt', 'maxRetries'];

/** One kept event as compact JSON (verify 2026-12-09): evidence keys first, then the
 *  message text of a synthetic error, then every other non-envelope key. A raw line opens
 *  with ~200 chars of envelope, so cutting the raw line at EXCERPT_MAX_LINE_CHARS dropped
 *  the synthetic event's text and the api_error's retryAttempt. */
function compactEvidence(ev: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const k of EVIDENCE_KEYS) if (ev[k] !== undefined) out[k] = ev[k];
  const msg = ev.message as { model?: unknown; content?: unknown } | undefined;
  if (msg && typeof msg === 'object') {
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((c) => (c && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).filter(Boolean).join(' ')
        : '';
    if (text) out.text = text;
    if (typeof msg.model === 'string') out.model = msg.model;
  }
  for (const [k, v] of Object.entries(ev)) if (!(k in out) && !ENVELOPE_KEYS.has(k)) out[k] = v;
  return JSON.stringify(out);
}

async function buildExcerpt(path: string): Promise<string> {
  try {
    const st = await stat(path);
    const start = Math.max(0, st.size - EXCERPT_READ_BYTES);
    const fh = await open(path, 'r');
    let text: string;
    try {
      const buf = Buffer.alloc(st.size - start);
      await fh.read(buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      await fh.close();
    }
    let lines = text.split('\n');
    if (start > 0) lines = lines.slice(1);
    const home = homedir();
    const kept: string[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        ev = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof ev.type === 'string' && PROMPT_TYPES.has(ev.type)) continue;
      // Allowlist, not only the prompt-type denylist (verify 2026-12-09): live sessions also
      // carry `attachment` lines (the instructions/environment text) and `api-request-shape`
      // lines that match the keep pattern. Only error-carrying events are evidence, and only
      // they may reach the autonomous fixer's brief.
      if (ev.isApiErrorMessage !== true && (ev.error === undefined || ev.error === null)) continue;
      if (!EXCERPT_KEEP_RE.test(line)) continue;
      const compact = compactEvidence(ev);
      // The compact line is JSON, where a Windows home is backslash-escaped: scrub both
      // spellings (verify 2026-12-09).
      const cleaned = home ? compact.split(JSON.stringify(home).slice(1, -1)).join('~').split(home).join('~') : compact;
      kept.push(cleaned.slice(0, EXCERPT_MAX_LINE_CHARS));
    }
    // Newest evidence wins the char budget (verify 2026-12-09): the classifier reads the LAST
    // event, so the budget drops the oldest lines, never the final retry-exhausted one.
    const tail = kept.slice(-EXCERPT_MAX_LINES);
    while (tail.length > 1 && tail.join('\n').length > EXCERPT_MAX_CHARS) tail.shift();
    const joined = tail.join('\n').slice(-EXCERPT_MAX_CHARS);
    return String(redactSecrets(joined));
  } catch {
    return '';
  }
}

async function ledgerLineCount(sandbox: string): Promise<number> {
  try {
    const text = await readFile(join(sandbox, 'rate-limit-unparseable.jsonl'), 'utf8');
    return text.split('\n').filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

async function firstLedgerRowAfter(sandbox: string, skip: number): Promise<{ reason?: string; raw?: string } | null> {
  try {
    const text = await readFile(join(sandbox, 'rate-limit-unparseable.jsonl'), 'utf8');
    const rows = text.split('\n').filter((l) => l.trim());
    const row = rows[skip];
    return row ? (JSON.parse(row) as { reason?: string; raw?: string }) : null;
  } catch {
    return null;
  }
}

export async function replayEntries(entries: ReplayEntry[]): Promise<ReplayVerdict[]> {
  // Real-home phase: the config and the profile's cli_env are the operator's.
  const config = await loadConfig();
  const workerDirs = new Map<string, { stateDir: string; pattern: string }>();
  for (const w of config.workers ?? []) {
    if (w.state_dir) workerDirs.set(w.name, { stateDir: w.state_dir, pattern: w.state_pattern || '*.jsonl' });
  }
  const configRoot = claudeConfigRoot();

  const saved = {
    PA_HOME: process.env.PA_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    PA_NOTIFY_DISABLED: process.env.PA_NOTIFY_DISABLED,
  };
  const sandbox = await mkdtemp(join(tmpdir(), 'pa-rl-replay-'));
  const realNow = Date.now;
  const verdicts: ReplayVerdict[] = [];
  try {
    process.env.PA_HOME = sandbox;
    process.env.CLAUDE_CONFIG_DIR = configRoot;
    process.env.PA_NOTIFY_DISABLED = '1';

    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const sid = typeof entry.session_id === 'string' && entry.session_id ? entry.session_id : undefined;
      const wd = workerDirs.get(entry.worker);
      const parsedAt = Date.parse(entry.timestamp);
      const at = Number.isNaN(parsedAt) ? realNow() : parsedAt;
      Date.now = () => at;
      try {
        const before = await ledgerLineCount(sandbox);
        const result = await classifyRateLimit(
          entry.worker,
          '',
          entry.raw ?? '',
          sid,
          sid ? wd?.stateDir : undefined,
          sid ? wd?.pattern : undefined,
        );
        await flushLog();
        const after = await ledgerLineCount(sandbox);
        if (after > before) {
          const row = await firstLedgerRowAfter(sandbox, before);
          const verdict: ReplayVerdict = {
            index,
            verdict: 'gap',
            missReason: String(row?.reason ?? 'unknown'),
            missRaw: String(row?.raw ?? '').slice(0, 100),
            evidenceFound: false,
          };
          if (sid && wd) {
            let found = await findStateFileById(wd.stateDir, sid, wd.pattern);
            if (!found && workerRateLimitFamily(entry.worker) === 'claude') {
              found = await findStateFileById(join(configRoot, 'projects'), sid, wd.pattern);
            }
            if (found) {
              verdict.evidenceFound = true;
              verdict.excerpt = await buildExcerpt(found.path);
            }
          }
          verdicts.push(verdict);
        } else if (result === null) {
          verdicts.push({ index, verdict: 'noise' });
        } else {
          verdicts.push({ index, verdict: 'handled', classification: result.classification, minutes: result.minutes });
        }
      } finally {
        Date.now = realNow;
      }
    }
  } finally {
    Date.now = realNow;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await flushLog();
    await rm(sandbox, { recursive: true, force: true });
  }
  return verdicts;
}

export async function runReplayCli(inputPath: string): Promise<void> {
  let parsed: { entries?: unknown } = {};
  try {
    parsed = JSON.parse(await readFile(inputPath, 'utf8')) as { entries?: unknown };
  } catch (e) {
    throw e;
  }
  const entries = Array.isArray(parsed.entries) ? (parsed.entries as ReplayEntry[]) : [];
  const verdicts = await replayEntries(entries);
  process.stdout.write(JSON.stringify({ verdicts }) + '\n');
}
