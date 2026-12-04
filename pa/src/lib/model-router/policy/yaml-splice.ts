// WP-RP12 — the splice editor (plans/2026-09-30-routing-policy-as-prose-SPEC.md
// §2.7, §4.15 Edit 2).
//
// The contract is byte preservation, not YAML semantics: a policy change must
// touch the value it names and NOTHING else — every comment, every blank line,
// every other worker's block, the key order, the line endings. `pa`'s live
// config.yaml is hand-edited and heavily commented, so "re-serialize the
// document" is never an option.
//
// How the bytes are kept straight: the text is held as a list of PIECES — an
// untouched slice of the original, or freshly written text. Every edit splits
// the pieces it crosses and drops exactly the span it replaces, so the untouched
// bytes are preserved BY CONSTRUCTION and the reported `ranges` are the written
// spans of the FINAL text. `firstCollateralOffset` re-derives the same fact from
// `ranges` alone (offset mapping), which is the check the apply path refuses on;
// `spliceConfigText` runs it against itself on every call, so a splice that
// disturbed a byte outside its ranges can never be returned.

import { Document, isMap, isScalar, isSeq, parseDocument, stringify, type Pair, type YAMLMap } from 'yaml';
import type { DeltaOp } from './artifact.js';

export type SpliceErrorCode = 'parse' | 'unknown-worker' | 'unresolvable' | 'collateral';

export class SpliceError extends Error {
  readonly code: SpliceErrorCode;
  constructor(code: SpliceErrorCode, message: string) {
    super(`splice ${code}: ${message}`);
    this.name = 'SpliceError';
    this.code = code;
  }
}

type Piece = { kind: 'orig'; start: number; end: number } | { kind: 'new'; text: string };

const STRINGIFY_OPTS = { lineWidth: 0, flowCollectionPadding: false } as const;

function pieceLength(original: string, p: Piece): number {
  return p.kind === 'orig' ? p.end - p.start : p.text.length;
}

function pieceText(original: string, p: Piece): string {
  return p.kind === 'orig' ? original.slice(p.start, p.end) : p.text;
}

/** The evolving text, as original slices plus written text. */
class PieceText {
  private readonly original: string;
  private pieces: Piece[];

  constructor(original: string) {
    this.original = original;
    this.pieces = [{ kind: 'orig', start: 0, end: original.length }];
  }

  toString(): string {
    let out = '';
    for (const p of this.pieces) out += pieceText(this.original, p);
    return out;
  }

/** Make `offset` a piece boundary — splitting the piece it falls inside — and
   *  return the index the inserted piece belongs at. */
  private splitAt(offset: number): number {
    let cursor = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      const len = pieceLength(this.original, p);
      if (cursor === offset) return i;
      if (cursor < offset && offset < cursor + len) {
        if (p.kind !== 'orig') {
          // Unreachable in practice: every op re-parses the evolved text, so a
          // fresh node range can never land inside a span this call wrote.
          throw new SpliceError('collateral', 'an edit landed inside an already-written span');
        }
        this.pieces.splice(
          i,
          1,
          { kind: 'orig', start: p.start, end: p.start + (offset - cursor) },
          { kind: 'orig', start: p.start + (offset - cursor), end: p.end },
        );
        return i + 1;
      }
      cursor += len;
    }
    return this.pieces.length;
  }

  /** Replace `[start, end)` with `text`. A zero-width span is an insertion. */
  replace(start: number, end: number, text: string): void {
    if (start === end) {
      this.pieces.splice(this.splitAt(start), 0, { kind: 'new', text });
      return;
    }
    const kept: Piece[] = [];
    let cursor = 0;
    let inserted = false;
    for (const p of this.pieces) {
      const len = pieceLength(this.original, p);
      const pStart = cursor;
      const pEnd = cursor + len;
      cursor = pEnd;
      if (pEnd <= start || pStart >= end) {
        kept.push(p);
        continue;
      }
      if (p.kind === 'orig' && pStart < start) {
        kept.push({ kind: 'orig', start: p.start, end: p.start + (start - pStart) });
      }
      if (!inserted) {
        kept.push({ kind: 'new', text });
        inserted = true;
      }
      if (p.kind === 'orig' && pEnd > end) {
        kept.push({ kind: 'orig', start: p.start + (end - pStart), end: p.end });
      }
    }
    if (!inserted) kept.push({ kind: 'new', text });
    this.pieces = kept;
  }

  /** The half-open ranges of the FINAL text this call wrote, merged so two
   *  adjacent edits read as one span. */
  writtenRanges(): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    let cursor = 0;
    for (const p of this.pieces) {
      const len = pieceLength(this.original, p);
      // A pure DELETION is a zero-width written range: it wrote no bytes, but it
      // is exactly the point where the original text stops matching, so the
      // offset mapping needs it.
      if (p.kind === 'new') {
        const last = out[out.length - 1];
        if (last !== undefined && last[1] === cursor) last[1] = cursor + len;
        else out.push([cursor, cursor + len]);
      }
      cursor += len;
    }
    return out;
  }
}

/**
 * The byte-preservation check of §2.7 rule 4, derived from `ranges` alone: walk
 * the original and the final text together, and require that every byte OUTSIDE
 * a written range equals the corresponding original byte. Returns the offset of
 * the first byte that fails, or null when the untouched bytes all survived.
 *
 * The mapping is exact by construction: the gaps between written ranges must have
 * EQUAL length on both sides, and the span a written range consumed is recovered
 * by aligning the following gap (the LAST gap needs no search — length
 * accounting pins it).
 */
export function firstCollateralOffset(
  raw: string,
  spliced: { text: string; ranges: Array<[number, number]> },
): number | null {
  const out = spliced.text;
  const ranges = [...spliced.ranges].sort((a, b) => a[0] - b[0]);
  if (ranges.length === 0) return raw === out ? null : 0;
  let i = 0;
  let j = 0;
  for (let k = 0; k < ranges.length; k++) {
    const [s, e] = ranges[k];
    if (s < j || e < s || e > out.length) return j;
    const gap = out.slice(j, s);
    const last = k === ranges.length - 1;
    // The LAST written range leaves an untouched tail; length accounting pins
    // where that tail begins in the original, which bounds the gap search.
    const limit = last ? raw.length - (out.length - e) : raw.length;
    if (limit < i) return j;
    let at = -1;
    for (let cand = i; cand + gap.length <= limit; cand++) {
      if (raw.startsWith(gap, cand)) {
        at = cand;
        break;
      }
    }
    if (at < 0) return j;
    i = at + gap.length;
    j = e;
    if (last) return raw.slice(limit) === out.slice(j) ? null : j;
  }
  return i === raw.length ? null : j;
}

// ---------------------------------------------------------------------------
// offsets
// ---------------------------------------------------------------------------

/** Column (0-based offset from the start of its line) of `offset`. */
function columnOf(text: string, offset: number): number {
  return offset - (text.lastIndexOf('\n', offset - 1) + 1);
}

/** Index of the first `\r` or `\n` at/after `from`, else `text.length`. */
function firstLineBreak(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return text.length;
}

/** Start of the line holding `offset`. */
function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/** Index AFTER the line break that ends the line holding `offset` (the newline
 *  itself is consumed, `\r\n` as a unit). */
function endOfLine(text: string, offset: number): number {
  const at = firstLineBreak(text, offset);
  if (at >= text.length) return text.length;
  return text[at] === '\r' && text[at + 1] === '\n' ? at + 2 : at + 1;
}

/** §2.7 rule 3: a CRLF document keeps CRLF on every written line. */
function withEol(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\n/g, '\r\n') : text;
}

function nodeRange(node: unknown): [number, number, number] | null {
  const r = (node as { range?: unknown } | null | undefined)?.range;
  if (!Array.isArray(r) || typeof r[0] !== 'number' || typeof r[1] !== 'number') return null;
  return [r[0], r[1], typeof r[2] === 'number' ? r[2] : r[1]];
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((p) => isScalar(p.key) && String(p.key.value) === key) as Pair | undefined;
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function createNode(value: unknown, flow: boolean): unknown {
  return new Document().createNode(value, flow ? { flow: true } : {});
}

/**
 * Render `value` for a node starting at `column`. `flow` keeps it on one line
 * (an existing flow collection or a scalar); `block` renders the multi-line form,
 * with every line after the first indented by `column` so the block hangs exactly
 * where the old value hung (§2.7).
 */
function renderValue(value: unknown, flow: boolean, column: number): string {
  const text = stringify(flow ? createNode(value, true) : value, STRINGIFY_OPTS).replace(/\n$/, '');
  if (flow || column === 0) return text;
  const lines = text.split('\n');
  return lines.map((line, i) => (i === 0 ? line : ' '.repeat(column) + line)).join('\n');
}

function wantsBlock(value: unknown, existingFlow: boolean | undefined): boolean {
  if (existingFlow !== undefined) return !existingFlow && (Array.isArray(value) || isPlainRecord(value));
  return Array.isArray(value) || isPlainRecord(value);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// resolution
// ---------------------------------------------------------------------------

interface Resolved {
  /** the pair holding the target key, or null when the target IS a seq item */
  pair: Pair | null;
  node: unknown;
  /** the deepest existing map — the insert parent when the key is absent */
  parentMap: YAMLMap | null;
  /** the pair whose value is `parentMap` (the remove-a-lonely-parent anchor) */
  parentPair: Pair | null;
  /** path segments walked so far */
  parentSegments: string[];
  /** index of the first segment that is absent; `segments.length` when found */
  missingFrom: number;
  found: boolean;
}

/** Walk the dotted path. `workers.<name>.<field>` resolves `name` to the seq
 *  item whose `name` scalar equals it (absent → `unknown-worker`). */
function resolve(doc: Document.Parsed, segments: string[]): Resolved {
  let cur: unknown = doc.contents;
  let parentMap: YAMLMap | null = null;
  let parentPair: Pair | null = null;
  let parentSegments: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const last = i === segments.length - 1;
    if (isMap(cur)) {
      const pair = findPair(cur, seg);
      if (!pair) return { pair: null, node: null, parentMap: cur, parentPair, parentSegments, missingFrom: i, found: false };
      if (last) return { pair, node: pair.value, parentMap: cur, parentPair, parentSegments, missingFrom: segments.length, found: true };
      const value = pair.value;
      if (!isMap(value) && !isSeq(value)) {
        return { pair: null, node: null, parentMap: null, parentPair, parentSegments, missingFrom: i, found: false };
      }
      parentMap = isMap(value) ? value : null;
      parentPair = pair;
      parentSegments = [...parentSegments, seg];
      cur = value;
      continue;
    }
    if (isSeq(cur)) {
      const item = cur.items.find((it) => {
        if (!isMap(it)) return false;
        const namePair = findPair(it as YAMLMap, 'name');
        return namePair !== undefined && isScalar(namePair.value) && String(namePair.value.value) === seg;
      });
      if (!item) throw new SpliceError('unknown-worker', `'${seg}' is not a worker in this config`);
      if (last) return { pair: null, node: item, parentMap: null, parentPair, parentSegments, missingFrom: segments.length, found: true };
      if (!isMap(item)) return { pair: null, node: null, parentMap: null, parentPair, parentSegments, missingFrom: i, found: false };
      parentMap = item as YAMLMap;
      parentPair = null;
      parentSegments = [...parentSegments, seg];
      cur = item;
      continue;
    }
    return { pair: null, node: null, parentMap: null, parentPair, parentSegments, missingFrom: i, found: false };
  }
  return { pair: null, node: null, parentMap: null, parentPair, parentSegments, missingFrom: segments.length, found: false };
}

// ---------------------------------------------------------------------------
// the three edits
// ---------------------------------------------------------------------------

function setExisting(t: PieceText, text: string, res: Resolved, value: unknown, crlf: boolean): void {
  const range = nodeRange(res.node);
  if (range === null) {
    // `key:` with nothing after it — the value's own bytes do not exist yet.
    const keyEnd = nodeRange(res.pair?.key);
    if (keyEnd === null) throw new SpliceError('unresolvable', 'the target key has no byte range');
    const at = keyEnd[1] + 1;
    t.replace(at, at, withEol(` ${renderValue(value, !wantsBlock(value, undefined), 0)}`, crlf));
    return;
  }
  const [start, end] = range;
  const column = columnOf(text, start);
  const existing = res.node as { flow?: boolean };
  const flow = isScalar(res.node) || (Array.isArray(existing.flow) ? false : existing.flow === true);
  let rendered = renderValue(value, flow, column);
  // A block collection's span ENDS its last line; the replacement must end it too,
  // or the next key would be pulled onto the same line.
  if (/\r?\n$/.test(text.slice(start, end))) rendered += '\n';
  t.replace(start, end, withEol(rendered, crlf));
}

function insertMissing(
  t: PieceText,
  text: string,
  res: Resolved,
  segments: string[],
  value: unknown,
  crlf: boolean,
  isRoot: boolean,
): void {
  if (res.parentMap === null) {
    throw new SpliceError(
      'unresolvable',
      `cannot create ${segments.join('.')}: an intermediate value is not a mapping`,
    );
  }
  const first = res.missingFrom;
  const depth = segments.length - first;
  const topLevel = isRoot && first === 0;

  // Top-level append: ensure the file ends with exactly ONE newline, then append
  // the block (§2.7).
  if (topLevel) {
    let end = text.length;
    while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
    const block = renderMissingBlock(segments.slice(first), value, 0);
    t.replace(end, text.length, withEol(`\n${block}\n`, crlf));
    return;
  }

  const indent = columnOf(text, nodeRange(res.parentMap.items[0]?.key)?.[0] ?? 0);
  const pad = ' '.repeat(indent);
  let body: string;
  let lead: string;
  if (depth === 1) {
    const key = segments[first];
    if (wantsBlock(value, undefined)) {
      body = `${key}:\n${' '.repeat(indent + 2)}${renderValue(value, false, indent + 2)}`;
    } else {
      body = `${key}: ${renderValue(value, true, 0)}`;
    }
  } else {
    body = renderMissingBlock(segments.slice(first), value, indent);
  }

  const lastPair = res.parentMap.items[res.parentMap.items.length - 1] as Pair | undefined;
  const valueRange = nodeRange(lastPair?.value);
  let at: number;
  if (valueRange === null) {
    const keyRange = nodeRange(lastPair?.key);
    if (keyRange === null) throw new SpliceError('unresolvable', 'the parent mapping has no insertable pair');
    at = endOfLine(text, keyRange[1]);
    lead = '';
  } else if (/\r?\n$/.test(text.slice(valueRange[0], valueRange[1]))) {
    // The value's own span ends its line (a block collection): insert straight
    // after it, with no extra newline.
    if (valueRange[1] >= text.length) {
      // ...unless that span ran to the END of the file, final line break included.
      // Back up over it so the file keeps exactly one trailing newline.
      let keep = text.length;
      while (keep > 0 && (text[keep - 1] === '\n' || text[keep - 1] === '\r')) keep--;
      at = keep;
      lead = '\n';
    } else {
      at = valueRange[1];
      lead = '';
    }
  } else {
    // A scalar or flow collection: keep a same-line trailing comment on its own
    // line by inserting AFTER the comment when one is there (§2.7).
    const lineEnd = firstLineBreak(text, valueRange[1]);
    const sameLine = text.slice(valueRange[1], lineEnd);
    at = sameLine.includes('#') ? lineEnd : valueRange[1];
    lead = '\n';
  }
  t.replace(at, at, withEol(`${lead}${pad}${body}`, crlf));
}

/** Render the missing tail as a nested block (`scoring:` / `  min_headroom:` …)
 *  at `indent` columns. */
function renderMissingBlock(segments: string[], value: unknown, indent: number): string {
  let tail: unknown = value;
  for (let i = segments.length - 1; i > 0; i--) tail = { [segments[i]]: tail };
  const single = segments.length === 1 && !wantsBlock(value, undefined);
  // `renderValue` already hangs the nested lines at `indent`; indenting again
  // here would double every level.
  return single ? `${segments[0]}: ${renderValue(value, true, 0)}` : renderValue({ [segments[0]]: tail }, false, indent);
}

/** Never remove these: the policy only edits values INSIDE them. */
const PROTECTED_ROOTS = new Set(['model_router', 'workers']);

function removeExisting(t: PieceText, text: string, res: Resolved): void {
  const keyRange = nodeRange(res.pair?.key);
  if (keyRange === null || res.parentMap === null) {
    throw new SpliceError('unresolvable', 'the target key has no byte range');
  }
  const valueRange = nodeRange(res.node);
  const lonelyChild = res.parentMap.items.length === 1 && res.parentPair !== null &&
    !PROTECTED_ROOTS.has(res.parentSegments[0] ?? '');
  const lonelyRange = lonelyChild ? nodeRange(res.parentPair?.key) : null;
  const anchor = lonelyRange ?? keyRange;
  const end = lonelyRange ? nodeRange(res.parentPair?.value) : valueRange;
  t.replace(lineStart(text, anchor[0]), endOfLine(text, end ? end[2] : anchor[1]), '');
}

function assertParses(text: string): Document.Parsed {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new SpliceError('parse', doc.errors.map((e) => e.message).join('; '));
  }
  return doc;
}

function spliceOne(t: PieceText, op: DeltaOp, crlf: boolean): void {
  const text = t.toString();
  const doc = assertParses(text);
  const segments = op.path.split('.');
  const res = resolve(doc, segments);
  if (op.op === 'set') {
    if (res.found) setExisting(t, text, res, op.value, crlf);
    else insertMissing(t, text, res, segments, op.value, crlf, doc.contents === res.parentMap);
  } else if (!res.found) {
    throw new SpliceError('unresolvable', `cannot remove ${op.path}: the key is absent`);
  } else {
    removeExisting(t, text, res);
  }
}

/**
 * Apply `ops` to `raw`, one at a time against the EVOLVING text (`doc` is
 * re-parsed per op, so a later op sees an earlier op's insertion).
 *
 * `ranges` are the half-open spans of the returned text this call wrote; every
 * byte outside them is the corresponding original byte, and that claim is
 * re-verified here before the result is returned.
 */
export function spliceConfigText(raw: string, ops: DeltaOp[]): { text: string; ranges: Array<[number, number]> } {
  const crlf = raw.includes('\r\n');
  // §2.7 step 1: the DOCUMENT must parse, even for an empty op list.
  assertParses(raw);
  const t = new PieceText(raw);
  for (const op of ops) spliceOne(t, op, crlf);
  const text = t.toString();
  const ranges = t.writtenRanges();
  const collateral = firstCollateralOffset(raw, { text, ranges });
  if (collateral !== null) {
    throw new SpliceError('collateral', `a byte outside the written ranges moved (offset ${collateral})`);
  }
  return { text, ranges };
}
