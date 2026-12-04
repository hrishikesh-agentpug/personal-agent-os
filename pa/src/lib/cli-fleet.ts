/**
 * cli-fleet — the `pa cli add` manifest schema + config generators (WP-E1,
 * spec plans/2026-10-30-cli-fleet-SPEC.md).
 *
 * A CLI onboards as a MANIFEST (frozen schema below) stored at
 * `<PA_HOME>/cli-fleet/<name>.json`; `commands/cli-add.ts` turns it into every
 * fleet artifact (workers block, router rows, sync wrapper, parity target,
 * hooks, MCP, doc rows). The manifest `delivery` block (§S6) is validated HERE
 * so WP-G's manifest-driven delivery arms can never see an off-schema row.
 *
 * Byte preservation: the workers/table seq appends are TEXT insertions located
 * through yaml parse ranges and proven byte-preserving with the routing-policy
 * splice editor's own collateral checker (`firstCollateralOffset`). The seq
 * resolver in yaml-splice.ts can only address EXISTING seq items by their
 * `name:` scalar (`unknown-worker` otherwise), so a NEW row cannot be a
 * DeltaOp; the effort_projection map row can, and rides `spliceConfigText`
 * directly. Every write re-validates that the document still parses.
 */

import { spawn } from 'child_process';
import { readdir, readFile, mkdir } from 'fs/promises';
import { readdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { paHome } from '../paths.js';
import { writeFileAtomic } from './atomic-write.js';
import { busHookCommand } from './provision.js';
import { spliceConfigText, firstCollateralOffset } from './model-router/policy/yaml-splice.js';
import { parseDocument, isMap, isSeq, isScalar, type YAMLMap } from 'yaml';

// ---------------------------------------------------------------------------
// The frozen manifest schema (spec WP-E1 step 1 + §S6)
// ---------------------------------------------------------------------------

export const DELIVERY_ARMS = ['http-post', 'claude-pipe', 'hook-event', 'drain-only'] as const;
export type DeliveryArm = (typeof DELIVERY_ARMS)[number];

export const DELIVERY_WAKES = ['hook-rewake', 'inject', 'none'] as const;
export type DeliveryWake = (typeof DELIVERY_WAKES)[number];

export interface CliFleetDelivery {
  arm: DeliveryArm;
  /** How an idle session of this CLI is woken for new bus mail (SPEC P3).
   *  Optional; validated only when present. */
  wake?: DeliveryWake;
  listener_flag: string | null;
  pipe_family: boolean;
}

export interface CliFleetManifest {
  name: string;
  binary: string;
  version_probe: string;
  input_mode: 'arg' | 'stdin-text' | 'stdin-json';
  output_format: 'plain-text' | 'stream-json';
  stream_dialect: 'agy' | 'kilo' | null;
  env_marker: string;
  host_images: string[];
  hook_events: {
    tool: string;
    stop: string;
    payload_shape: string;
    /** OPTIONAL: the CLI's own edit-tool names for _observations.py EDIT_TOOLS
     *  (WP-E2 merge; absent on every shipped manifest today). */
    edit_tools?: string[];
  };
  mcp: { mechanism: string; command: string } | null;
  rate_limit_patterns: string[];
  auth_patterns: string[];
  reset_parser: string | null;
  state_dir: string;
  state_pattern: string;
  tunables: {
    model: { args: string[] } | null;
    effort: { map: Record<string, string> } | null;
  };
  agents_md: string;
  router: boolean;
  priority: number;
  manual_only: boolean;
  quota: unknown;
  delivery: CliFleetDelivery;
}

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'name', 'binary', 'version_probe', 'input_mode', 'output_format', 'stream_dialect',
  'env_marker', 'host_images', 'hook_events', 'mcp', 'rate_limit_patterns',
  'auth_patterns', 'reset_parser', 'state_dir', 'state_pattern', 'tunables',
  'agents_md', 'router', 'priority', 'manual_only', 'quota', 'delivery',
]);

const INPUT_MODES = ['arg', 'stdin-text', 'stdin-json'] as const;
const OUTPUT_FORMATS = ['plain-text', 'stream-json'] as const;
const STREAM_DIALECTS = ['agy', 'kilo'] as const;

function isStr(v: unknown): v is string {
  return typeof v === 'string';
}

function strList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr);
}

/**
 * Validate an unknown parsed manifest against the frozen schema. Throws with
 * EVERY problem found (not the first) — the answers-file author fixes them in
 * one pass. `delivery.arm` enum + `pipe_family` boolean are checked HERE (§S6)
 * so downstream manifest readers can trust the shape.
 */
export function validateManifest(raw: unknown): CliFleetManifest {
  const problems: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest must be a YAML/JSON mapping');
  }
  const m = raw as Record<string, unknown>;
  for (const key of Object.keys(m)) {
    if (!TOP_LEVEL_KEYS.has(key)) problems.push(`unknown top-level key: ${key}`);
  }
  const need = (ok: boolean, msg: string): void => {
    if (!ok) problems.push(msg);
  };
  need(isStr(m['name']) && /^[a-z][a-z0-9-]{0,31}$/.test(m['name'] as string),
    'name: lowercase kebab string (letter first, <=32 chars)');
  need(isStr(m['binary']) && (m['binary'] as string).length > 0, 'binary: non-empty string');
  need(isStr(m['version_probe']) && (m['version_probe'] as string).length > 0, 'version_probe: non-empty string');
  need(INPUT_MODES.includes(m['input_mode'] as never), `input_mode: one of ${INPUT_MODES.join('|')}`);
  need(OUTPUT_FORMATS.includes(m['output_format'] as never), `output_format: one of ${OUTPUT_FORMATS.join('|')}`);
  need(m['stream_dialect'] === null || STREAM_DIALECTS.includes(m['stream_dialect'] as never),
    `stream_dialect: null or one of ${STREAM_DIALECTS.join('|')}`);
  need(isStr(m['env_marker']), 'env_marker: string ("" when the CLI has no ambient marker)');
  need(strList(m['host_images']), 'host_images: list of strings');
  const he = m['hook_events'];
  need(he !== null && typeof he === 'object' && !Array.isArray(he), 'hook_events: mapping');
  if (he !== null && typeof he === 'object' && !Array.isArray(he)) {
    const h = he as Record<string, unknown>;
    need(isStr(h['tool']) && h['tool'].length > 0, 'hook_events.tool: non-empty string');
    need(isStr(h['stop']) && h['stop'].length > 0, 'hook_events.stop: non-empty string');
    need(isStr(h['payload_shape']) && h['payload_shape'].length > 0, 'hook_events.payload_shape: non-empty string');
    need(h['edit_tools'] === undefined || strList(h['edit_tools']), 'hook_events.edit_tools: list of strings');
  }
  need(m['mcp'] === null || (m['mcp'] !== null && typeof m['mcp'] === 'object' && !Array.isArray(m['mcp'])
    && isStr((m['mcp'] as Record<string, unknown>)['mechanism'])
    && isStr((m['mcp'] as Record<string, unknown>)['command'])),
  'mcp: null or {mechanism, command}');
  need(strList(m['rate_limit_patterns']), 'rate_limit_patterns: list of strings');
  need(strList(m['auth_patterns']), 'auth_patterns: list of strings');
  need(m['reset_parser'] === null || isStr(m['reset_parser']), 'reset_parser: null or string');
  need(isStr(m['state_dir']) && m['state_dir'].length > 0, 'state_dir: non-empty string');
  need(isStr(m['state_pattern']), 'state_pattern: string');
  const tun = m['tunables'];
  need(tun !== null && typeof tun === 'object' && !Array.isArray(tun), 'tunables: mapping');
  if (tun !== null && typeof tun === 'object' && !Array.isArray(tun)) {
    const t = tun as Record<string, unknown>;
    const model = t['model'];
    need(model === null || (model !== null && typeof model === 'object' && !Array.isArray(model)
      && strList((model as Record<string, unknown>)['args'])),
    'tunables.model: null or {args: string[]}');
    const effort = t['effort'];
    need(effort === null || (effort !== null && typeof effort === 'object' && !Array.isArray(effort)
      && effort !== null && typeof (effort as Record<string, unknown>)['map'] === 'object'),
    'tunables.effort: null or {map: {...}}');
  }
  need(isStr(m['agents_md']) && m['agents_md'].length > 0, 'agents_md: non-empty string');
  need(typeof m['router'] === 'boolean', 'router: boolean');
  need(typeof m['priority'] === 'number' && Number.isFinite(m['priority']), 'priority: number');
  need(typeof m['manual_only'] === 'boolean', 'manual_only: boolean');
  const del = m['delivery'];
  need(del !== null && typeof del === 'object' && !Array.isArray(del), 'delivery: mapping (§S6)');
  if (del !== null && typeof del === 'object' && !Array.isArray(del)) {
    const d = del as Record<string, unknown>;
    need(DELIVERY_ARMS.includes(d['arm'] as never), `delivery.arm: one of ${DELIVERY_ARMS.join('|')}`);
    need(d['listener_flag'] === null || isStr(d['listener_flag']), 'delivery.listener_flag: null or string');
    need(typeof d['pipe_family'] === 'boolean', 'delivery.pipe_family: boolean');
    need(d['wake'] === undefined || DELIVERY_WAKES.includes(d['wake'] as never), `delivery.wake: one of ${DELIVERY_WAKES.join('|')} when present`);
  }
  if (problems.length > 0) throw new Error(`invalid manifest:\n  - ${problems.join('\n  - ')}`);
  return m as unknown as CliFleetManifest;
}

// ---------------------------------------------------------------------------
// Manifest store (`<PA_HOME>/cli-fleet/`)
// ---------------------------------------------------------------------------

export function cliFleetDir(home: string = paHome()): string {
  return join(home, 'cli-fleet');
}

export function manifestPath(name: string, home: string = paHome()): string {
  return join(cliFleetDir(home), `${name}.json`);
}

export function answersPath(name: string, home: string = paHome()): string {
  return join(cliFleetDir(home), `${name}.answers.yaml`);
}

/** Tolerant reader over `<PA_HOME>/cli-fleet/*.json`: missing dir, corrupt
 *  JSON or an off-schema row is skipped silently — manifest readers fail open
 *  to "no fleet rows" (WP-E2 contract). */
export async function readFleetManifests(home: string = paHome()): Promise<CliFleetManifest[]> {
  const dir = cliFleetDir(home);
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const out: CliFleetManifest[] = [];
  for (const n of names) {
    try {
      const raw = await readFile(join(dir, n), 'utf8');
      out.push(validateManifest(JSON.parse(raw)));
    } catch {
      // corrupt / off-schema manifest — skip silently
    }
  }
  return out;
}

/** Tolerant SYNC read of every manifest's `delivery` block (WP-G, §S6):
 *  `{provider → {arm, listener_flag, pipe_family}}`. Missing dir, corrupt JSON
 *  or an off-schema delivery block is skipped silently ⇒ `{}` (fail-open).
 *  Only `delivery` is validated — bus-session-start.py reads the same files
 *  with the same rule, so the two sides agree on membership. */
export function readDeliveryArms(home: string = paHome()): Record<string, CliFleetDelivery> {
  const out: Record<string, CliFleetDelivery> = {};
  try {
    const dir = cliFleetDir(home);
    for (const n of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, n), 'utf8')) as Record<string, unknown>;
        const name = raw?.['name'];
        const d = raw?.['delivery'] as Record<string, unknown> | undefined;
        if (!isStr(name) || name.length === 0 || d === null || typeof d !== 'object') continue;
        if (!DELIVERY_ARMS.includes(d['arm'] as never) || typeof d['pipe_family'] !== 'boolean') continue;
        if (d['listener_flag'] !== null && d['listener_flag'] !== undefined && !isStr(d['listener_flag'])) continue;
        out[name] = {
          arm: d['arm'] as DeliveryArm,
          listener_flag: (d['listener_flag'] as string | null | undefined) ?? null,
          pipe_family: d['pipe_family'] as boolean,
        };
      } catch {
        // corrupt manifest — skip silently
      }
    }
  } catch {
    return {};
  }
  return out;
}

export async function writeManifest(m: CliFleetManifest, home: string = paHome()): Promise<string> {
  const dir = cliFleetDir(home);
  await mkdir(dir, { recursive: true });
  const path = manifestPath(m.name, home);
  await writeFileAtomic(path, `${JSON.stringify(m, null, 2)}\n`);
  return path;
}

// ---------------------------------------------------------------------------
// Answers template — THE one prompt (spec WP-E1 step 2)
// ---------------------------------------------------------------------------

/** Render `<name>.answers.yaml`: every manifest key with an inline comment
 *  naming its options. The operator fills it, then re-runs with --answers. */
export function answersTemplateYaml(name: string): string {
  return `# pa cli add answers — fill every value, then re-run:
#   pa cli add ${name} --answers "<this file>"
name: ${name}
binary: ${name}                # executable found on PATH
version_probe: "${name} --version"
input_mode: arg                # arg | stdin-text | stdin-json
output_format: plain-text      # plain-text | stream-json
stream_dialect: null           # null | agy | kilo  (set-based worker parsing)
env_marker: ""                 # ambient env var naming the CLI (e.g. FOO_MARKER); "" = none
host_images: ["${name}", "${name}.exe"]   # host process image basenames (bus identity)
hook_events:
  tool: PreToolUse             # tool-event name ("" when the CLI has no hooks)
  stop: Stop                   # turn-end event name
  payload_shape: claude        # claude = hookSpecificOutput contract
  edit_tools: []               # optional: the CLI's edit-tool names for awareness
mcp:
  mechanism: command           # command = spawn the command below
  command: ""                  # e.g. "${name} mcp add --scope user pa-mcp -- node <path> mcp serve"; "" = skip
rate_limit_patterns: ["429", "rate limit"]
auth_patterns: []
reset_parser: null             # reuse an existing pa/src/rate-limits-*.ts parser name, else null
state_dir: "~/.${name}"        # transcript/state root (rate-limit + history scans)
state_pattern: "*"
tunables:
  model:
    args: ["--model", "{value}"]
  effort: null                 # null, or {map: {1: minimal, 2: low, 3: medium, 4: medium, 5: high}}
agents_md: "~/.${name}/AGENTS.md"
router: true                   # generate model_router table + effort_projection rows
priority: 10
manual_only: false
quota: null
delivery:
  arm: drain-only              # http-post | claude-pipe | hook-event | drain-only
  listener_flag: null          # e.g. "--port 0" for an HTTP-listener CLI
  pipe_family: false           # true = joins the claude messaging-pipe family
`;
}

// ---------------------------------------------------------------------------
// probeBinary — `where <binary>` + spawn version_probe
// ---------------------------------------------------------------------------

export interface ProbeFindings {
  binary: string;
  found: boolean;
  /** Resolved path from `where` (first hit), when found. */
  path: string | null;
  version: string;
  versionOk: boolean;
}

function runCapture(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { shell: true, windowsHide: true, timeout: timeoutMs });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      child.on('error', () => resolve({ ok: false, stdout, stderr }));
      child.on('close', (code) => resolve({ ok: code === 0, stdout, stderr }));
    } catch {
      resolve({ ok: false, stdout: '', stderr: '' });
    }
  });
}

/** Probe a manifest's binary: PATH lookup (`where` on Windows, `which`
 *  elsewhere) then spawn `version_probe` (windowsHide, 15 s cap). Resolves,
 *  never throws — findings are the product, not an error. */
export async function probeBinary(m: Pick<CliFleetManifest, 'binary' | 'version_probe'>): Promise<ProbeFindings> {
  const whereCmd = process.platform === 'win32' ? 'where' : 'which';
  const where = await runCapture(whereCmd, [m.binary], 10_000);
  const firstLine = where.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? null;
  const found = where.ok && firstLine !== null;
  // version_probe is a shell string ("foo --version") — split on whitespace,
  // spawn argv-style through the shell layer.
  const parts = m.version_probe.trim().split(/\s+/);
  const probe = await runCapture(parts[0] ?? m.binary, parts.slice(1), 15_000);
  const versionText = (probe.stdout.trim() || probe.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? '';
  return {
    binary: m.binary,
    found,
    path: found ? firstLine : null,
    version: versionText,
    versionOk: probe.ok && versionText.length > 0,
  };
}

// ---------------------------------------------------------------------------
// YAML text surgery — workers block + router rows
// ---------------------------------------------------------------------------

function parseOrThrow(text: string): ReturnType<typeof parseDocument> {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(`config does not parse: ${doc.errors.map((e) => e.message).join('; ')}`);
  }
  return doc;
}

/** Existing worker names in a config text ([] when the block is absent). */
export function existingWorkerNames(text: string): string[] {
  const doc = parseDocument(text);
  const contents = doc.contents as YAMLMap | null;
  if (!contents || !isMap(contents)) return [];
  const pair = contents.items.find((p) => isScalar(p.key) && String(p.key.value) === 'workers');
  if (!pair || !isSeq(pair.value)) return [];
  const names: string[] = [];
  for (const item of (pair.value as { items: unknown[] }).items) {
    if (isMap(item)) {
      const np = (item as YAMLMap).items.find((p) => isScalar(p.key) && String(p.key.value) === 'name');
      if (np && isScalar(np.value)) names.push(String(np.value.value));
    }
  }
  return names;
}

interface SeqAnchor {
  /** Insertion offset in `text` (bytes before this stay untouched). */
  at: number;
}

/**
 * Locate the END of a block seq (the workers list / the router table): the
 * first line at/after the seq's range end that is code (not blank, not a
 * comment) whose indent is <= the seq items' own indent — a sibling key of the
 * seq's parent or an ancestor key. Everything below that line belongs to a
 * DEEPER node (e.g. `effort_projection` following `table` inside
 * model_router) and must not be jumped over. Blank lines between the block and
 * that line are trimmed back so the new rows land directly after the seq's
 * last content line.
 */
function seqAppendAnchor(text: string, seqStart: number, seqEnd: number): SeqAnchor {
  const itemIndent = seqStart - (text.lastIndexOf('\n', seqStart - 1) + 1);
  // Normalize the scan start to a line start: the seq's range end can sit ON
  // the newline after its last line, exactly AT the next line's first char, or
  // mid-line (EOF without a trailing newline). Starting the scan at a position
  // that is already a line start must not skip that line.
  let at: number;
  if (seqEnd >= text.length) at = text.length;
  else if (seqEnd === 0 || text[seqEnd - 1] === '\n') at = seqEnd;
  else {
    const nl = text.indexOf('\n', seqEnd);
    at = nl === -1 ? text.length : nl + 1;
  }
  while (at < text.length) {
    const lineEnd = text.indexOf('\n', at);
    const line = text.slice(at, lineEnd === -1 ? text.length : lineEnd);
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      at = lineEnd === -1 ? text.length : lineEnd + 1;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= itemIndent) break;
    at = lineEnd === -1 ? text.length : lineEnd + 1;
  }
  // Trim back over the blank lines the block keeps before the next key.
  let end = at;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
    // do not consume the newline that terminates the seq's own last content line
    const prevLineStart = text.lastIndexOf('\n', end - 2) + 1;
    const prevLine = text.slice(prevLineStart, end).trim();
    if (prevLine.length === 0) end = prevLineStart;
    else break;
  }
  return { at: end };
}

function findTopSeqRange(text: string, key: string): { start: number; end: number } | null {
  const doc = parseDocument(text);
  const contents = doc.contents as YAMLMap | null;
  if (!contents || !isMap(contents)) return null;
  const pair = contents.items.find((p) => isScalar(p.key) && String(p.key.value) === key);
  if (!pair || !isSeq(pair.value)) return null;
  const r = (pair.value as { range?: number[] }).range;
  if (!Array.isArray(r)) return null;
  return { start: r[0], end: r[1] };
}

/** Find the `table` seq range nested under a top-level `model_router` map. */
function findRouterTableRange(text: string): { start: number; end: number } | null {
  return findRouterChildRange(text, 'table', isSeq);
}

/** Find a named child collection's range under the top-level `model_router` map. */
function findRouterChildRange(
  text: string,
  key: string,
  kind: (v: unknown) => boolean,
): { start: number; end: number } | null {
  const doc = parseDocument(text);
  const contents = doc.contents as YAMLMap | null;
  if (!contents || !isMap(contents)) return null;
  const mrPair = contents.items.find((p) => isScalar(p.key) && String(p.key.value) === 'model_router');
  if (!mrPair) return null;
  const mr = mrPair.value;
  if (!isMap(mr)) return null;
  const pair = (mr as YAMLMap).items.find((p) => isScalar(p.key) && String(p.key.value) === key);
  if (!pair || !kind(pair.value)) return null;
  const r = (pair.value as { range?: number[] }).range;
  if (!Array.isArray(r)) return null;
  return { start: r[0], end: r[1] };
}

/**
 * Insert `block` (rendered YAML text, no trailing newline) at `at`, proving
 * byte preservation with the splice editor's own collateral checker and that
 * the result still parses. Returns the new text.
 */
function insertBlockVerified(text: string, at: number, block: string): string {
  // A file that ends without a trailing newline gets one as the separator.
  const lead = at > 0 && text[at - 1] !== '\n' ? '\n' : '';
  const inserted = `${lead}${block}\n`;
  const out = `${text.slice(0, at)}${inserted}${text.slice(at)}`;
  parseOrThrow(out);
  const collateral = firstCollateralOffset(text, { text: out, ranges: [[at, at + inserted.length]] });
  if (collateral !== null) {
    throw new Error(`splice collateral: a byte outside the inserted range moved (offset ${collateral})`);
  }
  return out;
}

/**
 * Render the worker row block in the config.example.yaml shape (verbatim
 * structure: `# ===` banner, name/command/args/input_mode/output_format/
 * check/rate_limit_patterns/priority/state_dir/state_pattern/tunables).
 * The frozen manifest schema carries no dispatch `args` field, so the row
 * ships `args: []` with a fill-me comment.
 */
export function workersBlockYaml(m: CliFleetManifest): string {
  const lines: string[] = [];
  lines.push(`  # === ${m.name} (added by \`pa cli add\`) ===`);
  lines.push(`  - name: ${m.name}`);
  lines.push(`    command: ${m.binary}`);
  lines.push(`    args: []                       # add dispatch flags here (e.g. -p --output-format stream-json)`);
  lines.push(`    input_mode: ${m.input_mode}`);
  lines.push(`    output_format: ${m.output_format}`);
  if (m.stream_dialect !== null) lines.push(`    stream_dialect: ${m.stream_dialect}`);
  lines.push(`    check: ${m.version_probe}`);
  if (m.rate_limit_patterns.length > 0) {
    lines.push(`    rate_limit_patterns:`);
    for (const p of m.rate_limit_patterns) lines.push(`      - "${p}"`);
  }
  lines.push(`    priority: ${m.priority}`);
  if (m.manual_only) lines.push(`    manual_only: true`);
  lines.push(`    state_dir: "${m.state_dir}"`);
  lines.push(`    state_pattern: "${m.state_pattern}"`);
  lines.push(`    tunables:`);
  if (m.tunables.model !== null) {
    const args = m.tunables.model.args.map((a) => JSON.stringify(a)).join(', ');
    lines.push(`      model:`);
    lines.push(`        args: [${args}]`);
  }
  if (m.tunables.effort !== null) {
    const map = Object.entries(m.tunables.effort.map)
      .map(([k, v]) => `${k}: ${v}`).join(', ');
    lines.push(`      effort: {map: {${map}}}`);
  }
  return lines.join('\n');
}

/**
 * ADDITIVE append of the worker row into the config text: inserted at the end
 * of the `workers:` block (before the next top-level key). REFUSES a duplicate
 * `name:` row — an existing worker is never merged or rewritten. When the
 * config has no `workers:` block at all, the block is created via the splice
 * editor's DeltaOp path. Byte preservation is proven mechanically (see
 * insertBlockVerified).
 */
export function spliceWorkersBlock(text: string, m: CliFleetManifest): string {
  const names = existingWorkerNames(text);
  if (names.includes(m.name)) {
    throw new Error(`worker '${m.name}' already exists in the config — pa cli add never merges or rewrites a row`);
  }
  const block = workersBlockYaml(m);
  const workersRange = findTopSeqRange(text, 'workers');
  if (workersRange === null) {
    // No workers block: create it from the row object via the DeltaOp writer
    // (top-level append; there are no existing bytes inside the block to keep).
    const row = parseDocument(workersBlockYaml(m)).toJS() as unknown;
    const rows = Array.isArray(row) ? row : [row];
    const { text: out } = spliceConfigText(text, [{ op: 'set', path: 'workers', value: rows }]);
    return out;
  }
  const anchor = seqAppendAnchor(text, workersRange.start, workersRange.end);
  return insertBlockVerified(text, anchor.at, block);
}

/**
 * Render the model_router rows for a router:true manifest: two `table` rows
 * (quick_lookup/2 + standard/3 — the agyc precedent shape) and one
 * `effort_projection` row (`tunable: none` unless the manifest carries an
 * effort map). The tier/score caps are the conservative seed an operator edits
 * in config; the manifest schema carries no tier fields.
 */
export function routerRowsYaml(m: CliFleetManifest): { tableRows: string; effortRow: Record<string, unknown> } {
  const tableRows = [
    `    - worker: ${m.name}`,
    `      max_tier: quick_lookup`,
    `      max_score: 2`,
    `    - worker: ${m.name}`,
    `      max_tier: standard`,
    `      max_score: 3`,
  ].join('\n');
  const effortRow = m.tunables.effort !== null
    ? { tunable: 'effort', map: m.tunables.effort.map }
    : { tunable: 'none' };
  return { tableRows, effortRow };
}

/** The `    <name>:` effort_projection row text (indent 4 under
 *  `  effort_projection:`). */
function effortRowText(m: CliFleetManifest): string {
  const lines = [`    ${m.name}:`];
  if (m.tunables.effort !== null) {
    lines.push('      tunable: effort');
    const map = Object.entries(m.tunables.effort.map).map(([k, v]) => `${k}: ${v}`).join(', ');
    lines.push(`      map: {${map}}`);
  } else {
    lines.push('      tunable: none');
  }
  return lines.join('\n');
}

/**
 * Append the router rows for a router:true manifest. BOTH rows are text
 * insertions proven byte-preserving: the table is a SEQ keyed by `worker:` and
 * effort_projection inserts after a block collection — yaml-splice's
 * `insertMissing` glues an inserted row to the following line in the latter
 * case (the block value's range includes the trailing newline, the inserted
 * body gets none), so the DeltaOp path is not used here. See the report:
 * `plans/2026-10-30-cli-fleet-briefs/WAVE-REST-REPORT.md`.
 */
export function spliceRouterRows(text: string, m: CliFleetManifest): string {
  if (!m.router) return text;
  const { tableRows } = routerRowsYaml(m);
  const rowText = effortRowText(m);
  if (findTopLevelMapRange(text, 'model_router') === null) {
    // No model_router at all: append the whole block at EOF.
    const block = [
      'model_router:',
      '  table:',
      tableRows,
      '  effort_projection:',
      rowText,
    ].join('\n');
    return insertBlockVerified(text, text.length, block);
  }
  let out = text;
  // table: append rows at the seq's end; create it as model_router's first
  // child when absent.
  const tRange = findRouterTableRange(out);
  if (tRange !== null) {
    const anchor = seqAppendAnchor(out, tRange.start, tRange.end);
    out = insertBlockVerified(out, anchor.at, tableRows);
  } else {
    const mr = findTopLevelMapRange(out, 'model_router')!;
    const at = mr.start > 0 && out[mr.start - 1] === '\n' ? mr.start : (out.indexOf('\n', mr.start) + 1 || out.length);
    out = insertBlockVerified(out, at, `  table:\n${tableRows}`);
  }
  // effort_projection: append the row inside the map; create it as the LAST
  // child of the model_router block when absent.
  const eRange = findRouterChildRange(out, 'effort_projection', isMap);
  if (eRange !== null) {
    const anchor = seqAppendAnchor(out, eRange.start, eRange.end);
    out = insertBlockVerified(out, anchor.at, rowText);
  } else {
    const mr = findTopLevelMapRange(out, 'model_router')!;
    const anchor = seqAppendAnchor(out, mr.start, mr.end);
    out = insertBlockVerified(out, anchor.at, `  effort_projection:\n${rowText}`);
  }
  return out;
}

/** Byte range of a top-level mapping value (`model_router:`'s block). */
function findTopLevelMapRange(text: string, key: string): { start: number; end: number } | null {
  const doc = parseDocument(text);
  const contents = doc.contents as YAMLMap | null;
  if (!contents || !isMap(contents)) return null;
  const pair = contents.items.find((p) => isScalar(p.key) && String(p.key.value) === key);
  if (!pair || !isMap(pair.value)) return null;
  const r = (pair.value as { range?: number[] }).range;
  if (!Array.isArray(r)) return null;
  return { start: r[0], end: r[1] };
}

/**
 * Remove a worker's seq item by name (pa cli remove). The item's byte range
 * (plus a directly-attached `# ===` banner line naming it) is cut; the result
 * is proven parsing + byte-preserving. Throws when the worker is absent.
 */
export function removeWorkersBlock(text: string, name: string): string {
  const doc = parseOrThrow(text);
  const contents = doc.contents as YAMLMap | null;
  if (!contents || !isMap(contents)) throw new Error(`no workers block — '${name}' not found`);
  const pair = contents.items.find((p) => isScalar(p.key) && String(p.key.value) === 'workers');
  if (!pair || !isSeq(pair.value)) throw new Error(`no workers block — '${name}' not found`);
  const seq = pair.value as { items: unknown[]; range?: number[] };
  const idx = seq.items.findIndex((item) => {
    if (!isMap(item)) return false;
    const np = (item as YAMLMap).items.find((p) => isScalar(p.key) && String(p.key.value) === 'name');
    return np !== undefined && isScalar(np.value) && String(np.value.value) === name;
  });
  if (idx === -1) throw new Error(`worker '${name}' not found in the config`);
  const item = seq.items[idx] as { range?: number[] };
  const r = item.range;
  if (!Array.isArray(r)) throw new Error(`worker '${name}' has no byte range`);
  let start = r[0];
  // A block seq item's range starts at its first key — extend back over the
  // `  - ` dash prefix on the same line (flow seqs keep the mid-line start).
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (/^\s*-\s*$/.test(text.slice(lineStart, start))) start = lineStart;
  // Cut the generated banner comment directly above the item when it names it.
  const prevLineStart = lineStart > 0 ? text.lastIndexOf('\n', lineStart - 2) + 1 : 0;
  const prevLine = text.slice(prevLineStart, Math.max(prevLineStart, lineStart - 1));
  if (prevLine.trim().startsWith('#') && prevLine.includes(name)) start = prevLineStart;
  let end = r[1];
  // The item's range end can include its trailing newline (ending at the NEXT
  // line's first char) — cut exactly there; only a mid-line end extends to the
  // line break. Extending blindly would swallow the following key's line.
  if (!(end < text.length && text[end - 1] === '\n')) {
    const lineEnd = text.indexOf('\n', end);
    end = lineEnd === -1 ? text.length : lineEnd + 1;
  }
  const out = `${text.slice(0, start)}${text.slice(end)}`;
  parseOrThrow(out);
  const collateral = firstCollateralOffset(text, { text: out, ranges: [[start, start]] });
  if (collateral !== null) {
    throw new Error(`remove collateral: a byte outside the removed range moved (offset ${collateral})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parity targets (`<PA_HOME>/cli-parity-targets.json`, consumed by WP-E2's
// sync_cli_parity.py reader)
// ---------------------------------------------------------------------------

export interface CliParityTarget {
  name: string;
  agents_md: string;
  notes_heading: string;
}

export function parityTargetsPath(home: string = paHome()): string {
  return join(home, 'cli-parity-targets.json');
}

/** Tolerant reader: missing/corrupt = []. */
export async function readParityTargets(home: string = paHome()): Promise<CliParityTarget[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(parityTargetsPath(home), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return (parsed as unknown[]).filter((r): r is CliParityTarget =>
      r !== null && typeof r === 'object' && !Array.isArray(r)
      && isStr((r as Record<string, unknown>)['name'])
      && isStr((r as Record<string, unknown>)['agents_md'])
      && isStr((r as Record<string, unknown>)['notes_heading']));
  } catch {
    return [];
  }
}

/** Append (deduped by name) one parity data-target row. */
export async function appendParityTarget(target: CliParityTarget, home: string = paHome()): Promise<void> {
  const rows = await readParityTargets(home);
  if (rows.some((r) => r.name === target.name)) return;
  rows.push(target);
  await writeFileAtomic(parityTargetsPath(home), `${JSON.stringify(rows, null, 2)}\n`);
}

/** Default notes heading for a data target (kilo precedent: `## Kilo Notes`). */
export function notesHeadingFor(name: string): string {
  const title = name.charAt(0).toUpperCase() + name.slice(1);
  return `## ${title} Notes`;
}

// ---------------------------------------------------------------------------
// Sync wrapper + hooks registration
// ---------------------------------------------------------------------------

/** Render the `<name>-sync` wrapper (devin-sync convention): a .cmd that calls
 *  sync_cli_parity.py --apply <name>. `<py>`/`<script>` are pre-resolved so
 *  tests can inject; production resolves the repo's own scripts path. */
export function syncWrapperContent(name: string, pythonCmd: string, scriptPath: string): string {
  return `@echo off\r\nrem Generated by \`pa cli add ${name}\` — CLI-parity sync for ${name}.\r\n${pythonCmd} "${scriptPath}" --apply ${name} %*\r\n`;
}

/** The hooks settings surface for a claude-family CLI (`~/.<name>/settings.json`
 *  — the ~/.claude/settings.json convention). */
export function hooksSettingsPath(name: string): string {
  return join(homedir(), `.${name}`, 'settings.json');
}

/** The three additive hook entries for a claude-payload CLI (cli-onboarding
 *  §A-B): SessionStart registration, tool-event count inject, turn-end envelope
 *  inject — each stamped `PA_WORKER=<name>` (+ PA_HOOK_EVENT for the injects). */
export function hookEntries(m: CliFleetManifest): Array<{ key: string; value: unknown }> {
  // Every command goes through the bus launcher (SPEC 3.9), which resolves the
  // interpreter itself: no generated command names a bare `python`.
  const runner = (stamp: string, script: string, event: string): string =>
    `sh -c '${stamp} exec ${busHookCommand(script, event)}'`;
  const tool = m.hook_events.tool;
  const stop = m.hook_events.stop;
  return [
    {
      key: 'hooks.SessionStart',
      value: [{ hooks: [{ type: 'command', command: runner(`PA_WORKER=${m.name}`, 'bus-session-start.py', 'SessionStart'), once: true }] }],
    },
    {
      key: `hooks.${tool}`,
      value: [{
        matcher: 'Bash|Write|Edit|NotebookEdit',
        hooks: [{ type: 'command', command: runner(`PA_WORKER=${m.name} PA_HOOK_EVENT=${tool}`, 'bus-inject-claude.py', tool) }],
      }],
    },
    {
      key: `hooks.${stop}`,
      value: [{ hooks: [{ type: 'command', command: runner(`PA_WORKER=${m.name} PA_HOOK_EVENT=${stop}`, 'bus-inject-claude.py', stop) }] }],
    },
  ];
}

// ---------------------------------------------------------------------------
// Doc rows (WORKERS_GUIDE + DEBUGGING) — idempotent appends
// ---------------------------------------------------------------------------

/** One WORKERS_GUIDE row for the new worker (F.2 shape: worker + MCP note). */
export function workersGuideRow(m: CliFleetManifest): string {
  const mcpNote = m.mcp !== null ? `MCP via: \`${m.mcp.command}\`` : 'MCP: none registered';
  return `- **${m.name}** — onboarded by \`pa cli add\` (binary \`${m.binary}\`, ${m.output_format}); ${mcpNote}. Delivery arm: \`${m.delivery.arm}\`.`;
}

/** One DEBUGGING row (F.4 shape: transcript locations). */
export function debuggingRow(m: CliFleetManifest): string {
  return `- **${m.name}** — transcripts under \`${m.state_dir}\` matching \`${m.state_pattern}\`; version probe \`${m.version_probe}\`.`;
}

/** True when the docs file already carries a row for `<name>` (idempotent guard). */
export function docsRowPresent(text: string, name: string): boolean {
  return text.split(/\r?\n/).some((l) => l.trim().startsWith('-') && l.includes(`**${name}**`));
}

// ---------------------------------------------------------------------------
// default IO locations (env-overridable for tests / the fixture E2E run)
// ---------------------------------------------------------------------------

/** The sync-wrapper target dir (default `~/.local/bin`). */
export function fleetBinDir(): string {
  return process.env['PA_CLI_FLEET_BIN_DIR'] ?? join(homedir(), '.local', 'bin');
}

/** The docs dir the (f) rows append to (default the repo's own `docs/`). */
export function fleetDocsDir(): string {
  return process.env['PA_CLI_FLEET_DOCS_DIR'] ?? join(__dirname, '..', '..', '..', 'docs');
}
