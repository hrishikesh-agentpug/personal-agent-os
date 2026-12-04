import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  parsePaMeta,
  repairLoneBackslashes,
  repairInteriorQuotes,
  PA_META_PROTECTED_SKILLS,
} from '../src/lib/pa-meta.js';

// PA_HOME so the parser's logger.info/warn lines write under a temp dir.
let dir: string;
let savedPaHome: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-pa-meta-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
});

afterEach(async () => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('parsePaMeta — plain paths', () => {
  it('parses a trailing envelope and strips it from the reply', () => {
    const out = 'The answer is 42.\n[PA_META]: {"actions":[{"type":"watch_job","description":"d","check":{"type":"file_newer_than","path":"C:/x"}}]}';
    const r = parsePaMeta(out);
    assert.equal(r.cleaned, 'The answer is 42.');
    assert.equal(r.meta?.actions.length, 1);
    assert.equal(r.meta?.actions[0].type, 'watch_job');
    assert.equal(r.parseError, undefined);
  });

  it('no envelope returns the whole output cleaned, meta null', () => {
    const r = parsePaMeta('Just text, no meta here.');
    assert.equal(r.cleaned, 'Just text, no meta here.');
    assert.equal(r.meta, null);
  });

  it('a bare alt "PA_META:" marker line is stripped like the bracketed one', () => {
    const r = parsePaMeta('reply text\nPA_META:');
    assert.equal(r.cleaned, 'reply text');
    assert.equal(r.meta, null);
  });

  it('non-JSON after the marker strips the marker, meta null, no parseError', () => {
    const r = parsePaMeta('reply\n[PA_META]: not json at all');
    assert.equal(r.cleaned, 'reply');
    assert.equal(r.meta, null);
    assert.equal(r.parseError, undefined);
  });

  it('executionMode parses but returns meta null', () => {
    const out = 'reply\n[PA_META]: {"actions":[{"type":"question","text":"q","options":["a"]}]}';
    const r = parsePaMeta(out, true);
    assert.equal(r.meta, null);
    assert.equal(r.cleaned, 'reply');
  });
});

describe('parsePaMeta — the repair ladder', () => {
  it('lone backslashes (a verbatim Windows path) are escaped and the envelope parses, repaired=backslash', () => {
    const out = 'ok\n[PA_META]: {"actions":[{"type":"kb_note","domain":"d","note":"see C:\\example repo\\x"}]}';
    const r = parsePaMeta(out);
    assert.equal(r.meta?.actions[0].type, 'kb_note');
    assert.equal(r.repaired, true);
    assert.equal(r.repairedKind, 'backslash');
  });

  it('interior quotes are escaped and the envelope parses, repairedKind=quotes', () => {
    const out = 'ok\n[PA_META]: {"actions":[{"type":"question","text":"Say "hi" back","options":["a","b"]}]}';
    const r = parsePaMeta(out);
    assert.equal(r.meta?.actions[0].type, 'question');
    assert.equal(r.repaired, true);
    assert.equal(r.repairedKind, 'quotes');
  });

  it('a truncated/unparseable envelope gives up loudly: parseError + rawExcerpt, meta null', () => {
    const out = 'reply\n[PA_META]: {"actions":[{"type":"watch_job","description":"d';
    const r = parsePaMeta(out);
    assert.equal(r.meta, null);
    assert.equal(typeof r.parseError, 'string');
    assert.equal(typeof r.rawExcerpt, 'string');
  });

  it('control-char poison inside the JSON is salvaged (sanitize tier — no repaired flag)', () => {
    // A raw \x01 inside a string literal is unparseable JSON; the sanitize
    // pass strips C0 controls and re-parses — a quieter tier than `repaired`.
    const out = 'ok\n[PA_META]: {"actions":[{"type":"kb_note","domain":"d","note":"a\x01b"}]}';
    const r = parsePaMeta(out);
    assert.equal(r.meta?.actions[0].type, 'kb_note');
    assert.equal(r.repaired, undefined);
  });
});

describe('repair helpers', () => {
  it('repairLoneBackslashes escapes lone \\ but preserves valid escapes incl. \\uXXXX', () => {
    assert.equal(repairLoneBackslashes('a\\Pb'), 'a\\\\Pb');          // \P → \\P
    assert.equal(repairLoneBackslashes('a\\nb'), 'a\\nb');            // \n untouched
    assert.equal(repairLoneBackslashes('\\u0041'), '\\u0041');        // valid unicode escape
    assert.equal(repairLoneBackslashes('x\\u4Z'), 'x\\\\u4Z');        // short/invalid \u → escaped
  });

  it('repairInteriorQuotes fixes the quoted-verbatim defect and returns undefined on other errors', () => {
    const fixed = repairInteriorQuotes('{"a":"Say "hi" back"}');
    assert.ok(fixed !== undefined);
    assert.deepEqual(JSON.parse(fixed!), { a: 'Say "hi" back' });
    // 'Unterminated string' is a different class — never auto-closed.
    assert.equal(repairInteriorQuotes('{"a":"unterminated'), undefined);
  });
});

describe('PA_META_PROTECTED_SKILLS', () => {
  it('contains the protected set and nothing else', () => {
    for (const s of ['self-improver', 'commit', 'push', 'push-public', 'investigate-flagged', 'update-brain']) {
      assert.ok(PA_META_PROTECTED_SKILLS.has(s), `missing ${s}`);
    }
    assert.equal(PA_META_PROTECTED_SKILLS.size, 6);
    assert.equal(PA_META_PROTECTED_SKILLS.has('daily-mail-brief'), false);
  });
});
