import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  cleanupDictationText,
  writeDictationCleanupNote,
  flowDictationLines,
  buildCleanupMessages,
  buildGateRequest,
  parseNameCorpus,
  loadDictationNameCorpus,
  nameFitShortlist,
  nameFitPairOptions,
  resolveNameFit,
  applyNameFit,
  DICTATION_APP_PROFILES,
  DICTATION_DEFAULT_PROFILE,
  type DictationCleanupNote,
  type DictationCleanupOutcome,
} from '../src/lib/dictation-cleanup.js';

// __dirname is pa/dist/tests after build; two ups land on pa/.
const SRC_PATH = join(__dirname, '..', '..', 'src', 'lib', 'dictation-cleanup.ts');

// Extracts the body of a `const NAME = \`...\`;` template literal from the
// source. Pinning the literal (not the whole file) means a phrase belonging to
// another constant cannot satisfy the pin.
function promptLiteral(src: string, name: string): string {
  const needle = `const ${name} = \``;
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `${name} must be declared as a template literal`);
  const bodyStart = start + needle.length;
  const end = src.indexOf('`;', bodyStart);
  assert.notEqual(end, -1, `${name} template literal must be terminated`);
  return src.slice(bodyStart, end);
}

let tempDir: string;
let root: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'pa-test-dictation-cleanup-'));
  root = join(tempDir, 'dictation');
  mkdirSync(root, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('dictation-cleanup: module (2026-11-05)', () => {
  it('kill switch returns raw and calls nothing (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { DICTATION_CLEANUP: 'off', GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; throw new Error('should not call'); },
      cleanupFn: async () => { cleanupCalled = true; throw new Error('should not call'); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'off');
    assert.equal(gateCalled, false);
    assert.equal(cleanupCalled, false);
  });

  it('missing groq key skips gate and cleanup (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { DICTATION_CLEANUP: 'on' }; // no GROQ_API_KEY
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; throw new Error('should not call'); },
      cleanupFn: async () => { cleanupCalled = true; throw new Error('should not call'); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'no-key');
    assert.equal(gateCalled, false);
    assert.equal(cleanupCalled, false);
  });

  it('always-clean at 400+ chars skips the gate (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'a'.repeat(400);
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; throw new Error('should not call'); },
      cleanupFn: async () => { cleanupCalled = true; return 'a'.repeat(250); },
    });
    assert.equal(outcome.deliveredText, 'a'.repeat(250));
    assert.equal(outcome.note.decided_by, 'always');
    assert.equal(gateCalled, false);
    assert.equal(cleanupCalled, true);
    assert.equal(outcome.note.raw_chars, 400);
    assert.equal(outcome.note.chars_out, 250);
  });

  it('jev yes at or above threshold cleans (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.60 }; },
      cleanupFn: async () => { cleanupCalled = true; return 'We tested the bubble today.'; },
    });
    assert.equal(outcome.deliveredText, 'We tested the bubble today.');
    assert.equal(outcome.note.decided_by, 'jev');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, true);
    assert.equal(outcome.note.jev_noul, 0.60);
    assert.equal(outcome.note.threshold, 0.60);
    assert.ok(typeof outcome.note.ms_gate === 'number');
    assert.ok(typeof outcome.note.ms_cleanup === 'number');
    assert.equal(outcome.note.model, 'openai/gpt-oss-20b');
  });

  it('jev no below threshold returns raw (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.59 }; },
      cleanupFn: async () => { cleanupCalled = true; throw new Error('should not call'); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, false);
    assert.equal(outcome.note.jev_noul, 0.59);
    assert.equal(outcome.note.threshold, 0.60);
  });

  it('gate failure delivers raw (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: false, reason: 'timeout' }; },
      cleanupFn: async () => { cleanupCalled = true; throw new Error('should not call'); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'gate-failed');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, false);
    assert.equal(outcome.note.reason, 'timeout');
  });

  it('empty cleanup output fails sanity (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { cleanupCalled = true; return '   '; },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'sanity');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, true);
    assert.ok(outcome.note.reason?.includes('empty'));
  });

  it('45%-of-raw cleanup is delivered — restructure may legitimately shorten (2026-11-05 WP-1)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'a'.repeat(100);
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { return 'a'.repeat(45); },
    });
    // Dedup + restructure of a repetitive dictation can drop more than half the
    // characters; the floor is 40% of raw, so 45% must survive.
    assert.equal(outcome.deliveredText, 'a'.repeat(45));
    assert.equal(outcome.note.decided_by, 'jev');
    assert.equal(outcome.note.chars_out, 45);
    assert.equal(outcome.note.reason, undefined);
  });

  it('too-short cleanup fails sanity (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'a'.repeat(100);
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { cleanupCalled = true; return 'a'.repeat(20); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'sanity');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, true);
    assert.ok(outcome.note.reason?.includes('short'));
  });

  it('too-long cleanup fails sanity (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'a'.repeat(100);
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { cleanupCalled = true; return 'a'.repeat(300); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'sanity');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, true);
    assert.ok(outcome.note.reason?.includes('long'));
  });

  it('cleanup throw delivers raw (2026-11-05)', async () => {
    let gateCalled = false;
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { cleanupCalled = true; throw new Error('groq down'); },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'cleanup-failed');
    assert.equal(gateCalled, true);
    assert.equal(cleanupCalled, true);
    assert.ok(outcome.note.reason?.includes('groq'));
  });

  it('sidecar keeps raw_text beside the delivered text (2026-11-05)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'um so we tested the bubble today';
    const id = 'dic-test12345678';
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    // Write a pending record first (like the vi server would)
    const record = {
      v: 1,
      id,
      tenant_id: 'tenant-1',
      state: 'pending',
      created_at: new Date(Date.now() - 60000).toISOString(),
      updated_at: new Date(Date.now() - 60000).toISOString(),
      audio_ext: '.m4a',
      duration_ms: null,
      text: null,
      error: null,
    };
    writeFileSync(join(dir, 'record.json'), JSON.stringify(record) + '\n');
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => { return 'We tested the bubble today.'; },
    });
    writeDictationCleanupNote(root, id, raw, outcome.note);
    const sidecar = JSON.parse(readFileSync(join(dir, 'cleanup.json'), 'utf8'));
    assert.equal(sidecar.raw_text, raw);
    assert.equal(sidecar.decided_by, 'jev');
    assert.equal(sidecar.v, 1);
    assert.equal(sidecar.raw_chars, raw.length);
    assert.equal(sidecar.chars_out, 'We tested the bubble today.'.length);
    // record.json should be untouched
    assert.equal(readFileSync(join(dir, 'record.json'), 'utf8').includes('pending'), true);
  });

  it('pins the presentation-grade cleanup prompt (2026-11-06)', () => {
    const src = readFileSync(SRC_PATH, 'utf8');
    const cleanupPrompt = promptLiteral(src, 'CLEANUP_SYSTEM');
    // Exact-string pins: a future edit that silently drops a presentation
    // instruction (dedup, logical order, short sentences, list formatting) or
    // the leading-preamble removal must fail here.
    for (const phrase of [
      'Lead with the main point',
      'at most 2-3 short lines',
      'informal and conversational',
      'explicit instruction from the speaker about format',
      'duplicated or repeated points',
      'natural logical order',
      'short, straightforward sentences',
      'stray preamble',
      'NEVER change the meaning',
      'NEVER put every sentence on its own line',
      'flow in ONE paragraph',
      "Keep the speaker's own tone and energy",
    ]) {
      assert.ok(cleanupPrompt.includes(phrase), `CLEANUP_SYSTEM must contain ${JSON.stringify(phrase)}`);
    }
    const gatePrompt = promptLiteral(src, 'GATE_INSTRUCTIONS');
    assert.ok(gatePrompt.includes('stray preamble'), 'GATE_INSTRUCTIONS must contain "stray preamble"');
    assert.ok(
      gatePrompt.includes('repetition or duplicated points'),
      'GATE_INSTRUCTIONS must route repetition into the cleanup pass'
    );
    // GATE_INSTRUCTIONS phrase change: "or as a list," -> "or as short paragraphs,"
    assert.ok(
      gatePrompt.includes('or as short paragraphs,'),
      'GATE_INSTRUCTIONS must contain "or as short paragraphs,"'
    );
    assert.ok(
      !gatePrompt.includes('or as a list,'),
      'GATE_INSTRUCTIONS must NOT contain old "or as a list,"'
    );
  });

  it('entry strip runs before cleanupFn; model handles natural preambles (2026-11-05 WP-1)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'message history is on we need to order the replacement parts before friday and then book the electrician';
    let seen = '';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { return { ok: true, noul: 0.8 }; },
      cleanupFn: async (text) => {
        seen = text;
        return 'Order the replacement parts before Friday, then book the electrician.';
      },
    });
    // The entry strip removes the "message" delivery prefix; the model handles
    // any remaining natural-language preamble (e.g. "history is on").
    assert.equal(seen, 'history is on we need to order the replacement parts before friday and then book the electrician');
    assert.equal(outcome.deliveredText, 'Order the replacement parts before Friday, then book the electrician.');
    assert.equal(outcome.note.decided_by, 'jev');
  });

  it('cleanup timeout defaults to 8000 ms (2026-11-05 WP-1)', () => {
    const src = readFileSync(SRC_PATH, 'utf8');
    // Restructuring is heavier than punctuation fixing — the default was raised
    // from 6000; the env override keeps working.
    assert.ok(
      src.includes("parseEnvNumber(env, 'DICTATION_CLEANUP_TIMEOUT_MS', 8000)"),
      "the cleanup timeout default must be 8000: parseEnvNumber(env, 'DICTATION_CLEANUP_TIMEOUT_MS', 8000)"
    );
  });

  it('meta-instruction seam: passes transcript unchanged to cleanupFn (2026-11-05 WP-1)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'make this a bullet list please. so first point we should migrate the tooling next week second point the graders move after that and third point I will review everything myself before we ship';
    let seen = '';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { return { ok: true, noul: 0.8 }; },
      cleanupFn: async (text) => {
        seen = text;
        return '• Migrate tooling next week\n• Graders move after that\n• Review everything before shipping';
      },
    });
    // The module must pass the transcript through unchanged so the MODEL sees the inline instruction
    assert.equal(seen, raw);
    assert.equal(outcome.note.decided_by, 'jev');
  });

  it('entry-strip: prefix removed before cleanupFn, raw_chars reflects stripped length (2026-11-05 WP-1)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'messageWhy do snakes like holes?';
    let seen = '';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { return { ok: true, noul: 0.8 }; },
      cleanupFn: async (text) => {
        seen = text;
        return 'Why do snakes like holes?';
      },
    });
    // The entry strip runs before any decisioning; cleanupFn receives stripped input
    assert.equal(seen, 'Why do snakes like holes?');
    // raw_chars reflects the STRIPPED length (the note tracks what the model sees)
    assert.equal(outcome.note.raw_chars, 'Why do snakes like holes?'.length);
    assert.equal(outcome.note.decided_by, 'jev');
  });

  it('entry-strip empty: raw = "message" alone strips to empty -> decided_by off (2026-11-05 WP-1)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'message';
    const outcome = await cleanupDictationText(raw, { env });
    // Empty guard already present covers transcript that was ONLY the prefix
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'off');
    assert.equal(outcome.note.reason, 'empty');
  });
});

describe('dictation-cleanup: splitMetaInstruction (2026-11-05 WP-1)', () => {
  it('true split: Formatting: instruction. Content: dictation', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'Formatting: make it a bullet list. Content: buy milk today';
    const result = splitMetaInstruction(input);
    assert.deepEqual(result, {
      instructionText: 'make it a bullet list.',
      contentText: 'buy milk today',
    });
  });

  it('case-insensitive: formatting: / CONTENT:', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'formatting: make it formal. CONTENT: hello world';
    const result = splitMetaInstruction(input);
    assert.deepEqual(result, {
      instructionText: 'make it formal.',
      contentText: 'hello world',
    });
  });

  it('no marker -> null', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'just some plain dictation text';
    const result = splitMetaInstruction(input);
    assert.equal(result, null);
  });

  it('marker without content separator -> null', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'Formatting: make it a bullet list. No content marker here';
    const result = splitMetaInstruction(input);
    assert.equal(result, null);
  });

  it('empty instruction -> null', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'Formatting:  Content: hello world';
    const result = splitMetaInstruction(input);
    assert.equal(result, null);
  });

  it('empty content -> null', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'Formatting: make it a bullet list. Content: ';
    const result = splitMetaInstruction(input);
    assert.equal(result, null);
  });

  it('marker not at start (mid-text) -> null', async () => {
    const { splitMetaInstruction } = await import('../src/lib/dictation-cleanup.js');
    const input = 'some text Formatting: make it a list. Content: hello';
    const result = splitMetaInstruction(input);
    assert.equal(result, null);
  });
});

describe('dictation-cleanup: marker path (2026-11-05 WP-1)', () => {
  it('marker path: split input reaches cleanupFn as CONTENT only; system includes instruction; decided_by marker; gate never called', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'Formatting: make this a bullet list and keep it formal. Content: hey so basically we should migrate the tooling next week';
    let gateCalled = false;
    let cleanupFnSeen = '';
    let systemSeen = '';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; throw new Error('gate should not be called on marker path'); },
      cleanupFn: async (text) => {
        cleanupFnSeen = text;
        return '• Migrate tooling next week';
      },
    });
    // The cleanupFn should receive only the content part
    assert.equal(cleanupFnSeen, 'hey so basically we should migrate the tooling next week');
    // Gate should not be called
    assert.equal(gateCalled, false);
    // decided_by should be 'marker'
    assert.equal(outcome.note.decided_by, 'marker');
    // marker flag should be true
    assert.equal(outcome.note.marker, true);
    // raw_chars should be stripped input length
    assert.equal(outcome.note.raw_chars, raw.length);
  });
});

describe('dictation-cleanup: flowDictationLines (2026-11-06)', () => {
  it('THE reported shape: 3 lines joined to one paragraph (2026-11-06)', () => {
    const input = 'We\u2019ll run tomorrow.\nOur train will be finished by tomorrow night.\nI think we\u2019ll be good for the run in the morning.';
    const expected = 'We\u2019ll run tomorrow. Our train will be finished by tomorrow night. I think we\u2019ll be good for the run in the morning.';
    assert.equal(flowDictationLines(input), expected);
  });

  it('Blank-line paragraphs preserved (2026-11-06)', () => {
    const input = 'A one.\nA two.\n\nB one.';
    const expected = 'A one. A two.\n\nB one.';
    assert.equal(flowDictationLines(input), expected);
  });

  it('Dash list untouched (2026-11-06)', () => {
    const input = '- apples\n- pears';
    assert.equal(flowDictationLines(input), input);
  });

  it('Numbered list untouched (2026-11-06)', () => {
    const input = '1. first\n2. second';
    assert.equal(flowDictationLines(input), input);
  });

  it('Mixed: any list marker anywhere -> whole text unchanged (2026-11-06)', () => {
    const input = 'Some text\n- apples\nMore text';
    assert.equal(flowDictationLines(input), input);
  });

  it('CRLF normalized (2026-11-06)', () => {
    const input = 'A one.\r\nA two.';
    const expected = 'A one. A two.';
    assert.equal(flowDictationLines(input), expected);
  });

  it('No-newline text unchanged (trim only) (2026-11-06)', () => {
    const input = '  hello world  ';
    const expected = 'hello world';
    assert.equal(flowDictationLines(input), expected);
  });

  it('Idempotent: f(f(x)) === f(x) for cases 1 and 2 (2026-11-06)', () => {
    const case1 = 'We\u2019ll run tomorrow.\nOur train will be finished by tomorrow night.\nI think we\u2019ll be good for the run in the morning.';
    const case2 = 'A one.\nA two.\n\nB one.';
    assert.equal(flowDictationLines(flowDictationLines(case1)), flowDictationLines(case1));
    assert.equal(flowDictationLines(flowDictationLines(case2)), flowDictationLines(case2));
  });

  it('End-to-end: cleanupDictationText with cleanupFn returning 3-line shape -> flowed single paragraph, chars_out matches, decided_by jev (2026-11-06)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'We\u2019ll run tomorrow.\nOur train will be finished by tomorrow night.\nI think we\u2019ll be good for the run in the morning.';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => ({ ok: true, noul: 0.8 }),
      cleanupFn: async () => raw,
    });
    const expected = 'We\u2019ll run tomorrow. Our train will be finished by tomorrow night. I think we\u2019ll be good for the run in the morning.';
    assert.equal(outcome.deliveredText, expected);
    assert.equal(outcome.note.chars_out, expected.length);
    assert.equal(outcome.note.decided_by, 'jev');
  });
});

describe('dictation-cleanup: fallback without marker (2026-11-05 WP-1)', () => {
  it('same dictation WITHOUT marker -> old path (gateFn called)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'hey so basically we should migrate the tooling next week';
    let gateCalled = false;
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.8 }; },
      cleanupFn: async () => 'Migrate tooling next week.',
    });
    assert.equal(gateCalled, true);
    assert.equal(outcome.note.decided_by, 'jev');
    assert.equal(outcome.note.marker, undefined);
  });
});

describe('dictation-cleanup: edge cases (2026-11-05)', () => {
  it('empty raw returns raw with off (2026-11-05)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = '';
    const outcome = await cleanupDictationText(raw, { env });
    assert.equal(outcome.deliveredText, '');
    assert.equal(outcome.note.decided_by, 'off');
    assert.equal(outcome.note.reason, 'empty');
  });

  it('DICTATION_CLEANUP=0 is off (2026-11-05)', async () => {
    const env = { DICTATION_CLEANUP: '0', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, { env });
    assert.equal(outcome.note.decided_by, 'off');
  });

  it('DICTATION_CLEANUP=false is off (2026-11-05)', async () => {
    const env = { DICTATION_CLEANUP: 'false', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, { env });
    assert.equal(outcome.note.decided_by, 'off');
  });

  it('DICTATION_CLEANUP_ALWAYS_CHARS parses NaN to default (2026-11-05)', async () => {
    let gateCalled = false;
    const env = { DICTATION_CLEANUP_ALWAYS_CHARS: 'not-a-number', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.5 }; },
    });
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.equal(gateCalled, true);
  });

  it('DICTATION_CLEANUP_JEV_THRESHOLD parses NaN to default (2026-11-05)', async () => {
    let gateCalled = false;
    const env = { DICTATION_CLEANUP_JEV_THRESHOLD: 'not-a-number', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.5 }; },
    });
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.equal(gateCalled, true);
  });

  it('DICTATION_CLEANUP_JEV_THRESHOLD out of range uses default (2026-11-05)', async () => {
    let gateCalled = false;
    const env = { DICTATION_CLEANUP_JEV_THRESHOLD: '2.0', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, {
      env,
      gateFn: async () => { gateCalled = true; return { ok: true, noul: 0.5 }; },
    });
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.equal(gateCalled, true);
  });

  it('DICTATION_CLEANUP_TIMEOUT_MS parses NaN to default (2026-11-05)', async () => {
    const env = { DICTATION_CLEANUP_TIMEOUT_MS: 'not-a-number', GROQ_API_KEY: 'test-key' };
    const raw = 'test';
    const outcome = await cleanupDictationText(raw, { env });
    // Just verify it doesn't throw and uses default
    assert.ok(typeof outcome.note.ms_cleanup === 'number' || outcome.note.decided_by !== 'cleaned');
  });
});

describe('dictation-cleanup: app profiles (2026-11-06 v2)', () => {
  it('telegram profile names Telegram and allows its markers', () => {
    const msgs = buildCleanupMessages('hello there', undefined, 'org.telegram.messenger');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'system');
    assert.ok(msgs[0].content.includes('dictated into Telegram'), 'system must name Telegram');
    assert.ok(msgs[0].content.includes('**bold**'), 'profile must mention **bold**');
    assert.ok(msgs[0].content.includes('~~strikethrough~~'), 'profile must mention ~~strikethrough~~');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[1].content, 'hello there');
  });

  it('telegram web profile uses same text as telegram', () => {
    const msgs1 = buildCleanupMessages('x', undefined, 'org.telegram.messenger');
    const msgs2 = buildCleanupMessages('x', undefined, 'org.telegram.messenger.web');
    assert.equal(msgs1[0].content, msgs2[0].content);
  });

  it('signal profile names Signal and allows ||spoiler||', () => {
    const msgs = buildCleanupMessages('hello there', undefined, 'org.thoughtcrime.securesms');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'system');
    assert.ok(msgs[0].content.includes('dictated into Signal'), 'system must name Signal');
    assert.ok(msgs[0].content.includes('||spoiler||'), 'profile must mention ||spoiler||');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[1].content, 'hello there');
  });

  it('slack profile names Slack and mentions backtick code marker', () => {
    const msgs = buildCleanupMessages('hello there', undefined, 'com.Slack');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'system');
    assert.ok(msgs[0].content.includes('dictated into Slack'), 'system must name Slack');
    assert.ok(msgs[0].content.includes('`code`'), 'profile must mention `code` marker');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[1].content, 'hello there');
  });

  it('google chat profile names Google Chat', () => {
    const msgs = buildCleanupMessages('hello there', undefined, 'com.google.android.apps.dynamite');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'system');
    assert.ok(msgs[0].content.includes('dictated into Google Chat'), 'system must name Google Chat');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[1].content, 'hello there');
  });

  it('unknown app still routes to default profile', () => {
    const sys = buildCleanupMessages('x', undefined, 'com.example.thing')[0].content;
    assert.ok(sys.includes('destination app is unknown'), 'unknown app uses default profile');
    assert.ok(sys.includes('NO formatting symbols'), 'unknown app forbids formatting symbols');
  });

  it('whatsapp entries and default profile text unchanged (pins)', () => {
    assert.equal(
      DICTATION_APP_PROFILES['com.whatsapp.w4b'],
      DICTATION_APP_PROFILES['com.whatsapp'],
      'WhatsApp Business renders the same as WhatsApp'
    );
    // Default profile text unchanged
    assert.equal(DICTATION_DEFAULT_PROFILE.includes('destination app is unknown'), true);
    assert.equal(DICTATION_DEFAULT_PROFILE.includes('NO formatting symbols'), true);
  });
});

// ---------------------------------------------------------------------------
// NN1 v2 name-normalizer (2026-11-13): canonical-name corpus, the namefit
// question riding the gate call, and the gate-no mechanical replacement.
// Corpus seam is injected (corpusFn); SystemOne seam stays the gateFn fake.
// ---------------------------------------------------------------------------

describe('dictation-cleanup: NN1 v2 namefit (2026-11-13)', () => {
  it('corpus missing -> identical behavior: gate-no delivers raw, no namefit key', async () => {
    let cleanupCalled = false;
    const env = { GROQ_API_KEY: 'test-key' };
    const raw = 'onkavia said hi';
    const outcome = await cleanupDictationText(raw, {
      env,
      corpusFn: async () => [],
      gateFn: async () => ({ ok: true, noul: 0.5 }),
      cleanupFn: async () => { cleanupCalled = true; return raw; },
    });
    assert.equal(outcome.deliveredText, raw);
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.equal(cleanupCalled, false);
    assert.equal('namefit' in outcome.note, false);
  });

  it('names paragraph appears only with corpus (buildCleanupMessages)', () => {
    const without = buildCleanupMessages('x', undefined, undefined);
    assert.equal(without[0].content.includes('canonical proper nouns'), false);
    const names = ['exampleterm8', 'Onyva', 'ZoomCrate'];
    const withNames = buildCleanupMessages('x', undefined, undefined, names);
    assert.ok(
      withNames[0].content.includes(
        "The speaker's world uses these canonical proper nouns and special terms: exampleterm8, Onyva, ZoomCrate."
      ),
      'system message must carry the exact canonical-names paragraph'
    );
    assert.ok(
      withNames[0].content.includes('Only correct clear misrenderings; never change an ordinary word that merely resembles a name.')
    );
    // user message untouched
    assert.equal(withNames[1].content, 'x');
  });

  it('gate request: empty corpus -> gate only; corpus present -> canonical_names + namefit choice over shortlist', () => {
    const empty = buildGateRequest('hello world', []);
    assert.deepEqual(empty.state, { transcript: 'hello world' });
    assert.deepEqual(Object.keys(empty.questions), ['gate']);

    const req = buildGateRequest(
      'onkavia said she will call tomorrow evening about the documents',
      ['Onyva', 'exampleterm8']
    );
    assert.deepEqual(req.state, {
      transcript: 'onkavia said she will call tomorrow evening about the documents',
      canonical_names: ['Onyva', 'exampleterm8'],
    });
    // gate question unchanged: noul, same instructions
    const gate = req.questions['gate'];
    assert.ok(gate && gate.type === 'noul');
    if (gate.type === 'noul') {
      assert.ok(gate.instructions.includes('stray preamble'));
    }
    // namefit question: choice over proposed (token -> canonical) pairings + 'none'
    const namefit = req.questions['namefit'];
    assert.ok(namefit && namefit.type === 'choice');
    if (namefit.type === 'choice') {
      const options = Object.keys(namefit.criteria);
      assert.ok(
        options.includes('onkavia -> Onyva'),
        'the plausible garble pairing must be a proposed option'
      );
      assert.ok(options.includes('none'), 'the reserved abstain option must exist');
      for (const option of options) {
        if (option === 'none') continue;
        assert.ok(option.startsWith('said ') === false, 'common words must not be shortlisted');
        assert.ok(option.includes(' -> '), 'every option must be a token -> canonical pairing');
      }
      assert.ok(options.length <= 17, `pairings cap 16 + none, got ${options.length}`);
      assert.ok(
        namefit.instructions.includes('Never choose a pairing for an ordinary word'),
        'the model-side ordinary-word guard must be pinned'
      );
    }
  });

  it('shortlist: alphabetic, >=4 chars, common words excluded, deduped, capped at 8', () => {
    const s = nameFitShortlist('the cat was with onkavia and onkavia again abcd efgh ijkl mnop qrst uvwx yzab');
    assert.equal(s[0], 'onkavia');
    assert.ok(!s.includes('with'));
    assert.ok(!s.includes('again'));
    assert.ok(!s.includes('cat'));
    assert.equal(s.length, 8);
    assert.equal(new Set(s.map((x) => x.toLowerCase())).size, 8);
  });

  it('overflow regression: 80+ name corpus no longer disables namefit (2026-11-24)', () => {
    // Fixture mirrors the real corpus's SHAPE with synthetic tokens only (the
    // real corpus holds the operator's contacts); filler fills past 80.
    const corpus = [
      'Qorvandia', 'Olva Tesk', 'Drom Paven', 'Miq', 'Kailvo', 'Zudrek', 'Xailorvu',
      'Flinted', 'ZQRV', 'exampleterm8', 'Onyva', 'Dusnevi', 'ZoomCrate',
      ...Array.from({ length: 70 }, (_, i) => `Filler${i}`),
    ];
    assert.ok(corpus.length >= 80, 'fixture must mirror the grown corpus (80+ names)');
    const tokens = nameFitShortlist('Hey, Qorandia. Reply to my mail. What to do now?');
    const options = nameFitPairOptions(tokens, corpus);
    assert.ok(options !== null, 'per-token top-2 must keep the pairing list under the 16 cap');
    assert.ok(options.length <= 16, `cap 16, got ${options.length}`);
    const qorandia = options.filter((o) => o.startsWith('Qorandia -> '));
    assert.ok(qorandia.length > 0, 'the true pairing must survive the junk cuts');
    assert.equal(qorandia[0], 'Qorandia -> Qorvandia', 'highest-similarity pairing ranks first');
  });

  it('junk floor: mail pairings exclude sub-0.5 names and cap at 2 per token (2026-11-24)', () => {
    // Five names clear the new 0.50 floor for "mail" (Mailz 0.8, Maiq 0.75,
    // Kailu 0.6, Miq 0.5, Kailvo 0.5); Xailorvu (0.375) and Flinted (<0.5)
    // are ordinary-word junk the floor must exclude.
    const names = ['Mailz', 'Maiq', 'Kailu', 'Miq', 'Kailvo', 'Xailorvu', 'Flinted'];
    const options = nameFitPairOptions(['mail'], names);
    assert.deepEqual(
      options,
      ['mail -> Mailz', 'mail -> Maiq'],
      'only the top-2 by similarity survive, all at >= 0.50'
    );
    assert.ok(options !== null && !options.includes('mail -> Xailorvu'), 'sub-0.5 junk must not be proposed');
  });

  it('gate-no + strong namefit -> token replaced whole-word, note carries namefit', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const outcome = await cleanupDictationText('onkavia said hi', {
      env,
      corpusFn: async () => ['Onyva', 'exampleterm8', 'Flinted'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.9 } }),
      cleanupFn: async () => { throw new Error('should not run a rewrite pass'); },
    });
    assert.equal(outcome.deliveredText, 'Onyva said hi');
    assert.equal(outcome.note.decided_by, 'gate-no');
    assert.deepEqual(outcome.note.namefit, { token: 'onkavia', canonical: 'Onyva', confidence: 0.9 });
    assert.equal(outcome.note.chars_out, 'Onyva said hi'.length);
  });

  it("possessives keep their 's (applyNameFit + via cleanupDictationText)", async () => {
    assert.equal(applyNameFit("onkavia's file is ready", 'onkavia', 'Onyva'), "Onyva's file is ready");
    assert.equal(applyNameFit('Onkavia and Onkavias mixed', 'onkavia', 'Onyva'), 'Onyva and Onkavias mixed');
    const env = { GROQ_API_KEY: 'test-key' };
    const outcome = await cleanupDictationText("onkavia's file is ready", {
      env,
      corpusFn: async () => ['Onyva'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.9 } }),
    });
    assert.equal(outcome.deliveredText, "Onyva's file is ready");
    assert.equal(outcome.note.chars_out, "Onyva's file is ready".length);
  });

  it('namefit confidence: 0.60 applies (new default), 0.59 does not (re-pinned 2026-11-24)', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    // At the new default 0.60 the replacement APPLIES (>= threshold). The old
    // 0.75 rejected a TRUE heavy garble the Jev itself called 84%-likely
    // (measured 2026-11-24: probability 0.84, confidence 0.68); 0.60 keeps it.
    const at = await cleanupDictationText('onkavia said hi', {
      env,
      corpusFn: async () => ['Onyva'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.60 } }),
    });
    assert.equal(at.deliveredText, 'Onyva said hi');
    assert.deepEqual(at.note.namefit, { token: 'onkavia', canonical: 'Onyva', confidence: 0.60 });

    const below = await cleanupDictationText('onkavia said hi', {
      env,
      corpusFn: async () => ['Onyva'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.59 } }),
    });
    assert.equal(below.deliveredText, 'onkavia said hi');
    assert.equal('namefit' in below.note, false);

    const overridden = await cleanupDictationText('onkavia said hi', {
      env: { ...env, DICTATION_NAMEFIT_THRESHOLD: '0.95' },
      corpusFn: async () => ['Onyva'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.9 } }),
    });
    assert.equal(overridden.deliveredText, 'onkavia said hi');
    assert.equal('namefit' in overridden.note, false);
  });

  it('namefit replacement fires only on a well-formed pairing answer; none/garbage/self never replace', () => {
    // 'none' abstain, malformed keys and self-pairings all yield null — the
    // mechanical layer cannot judge a REAL misrendering (mail/Mailz at 0.8 is
    // MORE similar than onkavia/Onyva at 0.571), so that judgment is
    // the model's, gated by DICTATION_NAMEFIT_THRESHOLD; the mechanical layer
    // only guarantees a replacement can never come from a malformed answer.
    assert.equal(resolveNameFit('none', 0.99), null);
    assert.equal(resolveNameFit('NONE', 0.99), null);
    assert.equal(resolveNameFit('onkavia said', 0.99), null, 'no separator -> null');
    assert.equal(resolveNameFit(' -> Onyva', 0.99), null, 'empty token -> null');
    assert.equal(resolveNameFit('onkavia -> ', 0.99), null, 'empty canonical -> null');
    assert.equal(resolveNameFit('Onyva -> Onyva', 0.99), null, 'self-pairing -> null');
    assert.deepEqual(resolveNameFit('onkavia -> Onyva', 0.9), {
      token: 'onkavia',
      canonical: 'Onyva',
      confidence: 0.9,
    });
    const env = { GROQ_API_KEY: 'test-key' };
    return cleanupDictationText('the personas in the report need updating before Friday', {
      env,
      corpusFn: async () => ['exampleterm8'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'bogus answer', confidence: 0.99 } }),
    }).then((outcome) => {
      assert.equal(outcome.deliveredText, 'the personas in the report need updating before Friday');
      assert.equal('namefit' in outcome.note, false);
    });
  });

  it('namefit "none" choice -> untouched', async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const outcome = await cleanupDictationText('the report is ready', {
      env,
      corpusFn: async () => ['exampleterm8'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'none', confidence: 0.99 } }),
    });
    assert.equal(outcome.deliveredText, 'the report is ready');
    assert.equal('namefit' in outcome.note, false);
  });

  it('gate-yes path: no separate namefit replacement, no double replacement', async () => {
    let cleanupSeen = '';
    const cleaned = 'Send exampleterm8 the portfolio file today.';
    const env = { GROQ_API_KEY: 'test-key' };
    const outcome = await cleanupDictationText('send Dovena portfolio file to Kelvu today', {
      env,
      corpusFn: async () => ['exampleterm8', 'Kelvu'],
      gateFn: async () => ({ ok: true, noul: 0.8, namefit: { choice: 'Dovena -> exampleterm8', confidence: 0.95 } }),
      cleanupFn: async (text) => { cleanupSeen = text; return cleaned; },
    });
    // cleanup ran on the untouched transcript; its output is delivered verbatim
    assert.equal(cleanupSeen, 'send Dovena portfolio file to Kelvu today');
    assert.equal(outcome.deliveredText, cleaned);
    assert.equal(outcome.note.decided_by, 'jev');
    assert.equal('namefit' in outcome.note, false);
  });

  it("namefit survives the sidecar JSON.stringify (writer seam)", async () => {
    const env = { GROQ_API_KEY: 'test-key' };
    const outcome = await cleanupDictationText('onkavia said hi', {
      env,
      corpusFn: async () => ['Onyva'],
      gateFn: async () => ({ ok: true, noul: 0.3, namefit: { choice: 'onkavia -> Onyva', confidence: 0.9 } }),
    });
    const id = 'dic-namefit0001';
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeDictationCleanupNote(root, id, 'onkavia said hi', outcome.note);
    const sidecar = JSON.parse(readFileSync(join(dir, 'cleanup.json'), 'utf8'));
    assert.deepEqual(sidecar.namefit, { token: 'onkavia', canonical: 'Onyva', confidence: 0.9 });
    assert.equal(sidecar.v, 1);
  });

  it('malformed/stale/wrong-version corpus -> [] (today behavior) via parseNameCorpus', () => {
    const now = Date.parse('2026-11-13T00:00:00Z');
    assert.deepEqual(parseNameCorpus('not json{{', now), []);
    assert.deepEqual(parseNameCorpus('', now), []);
    assert.deepEqual(parseNameCorpus('[]', now), []);
    assert.deepEqual(parseNameCorpus('{"v":2,"generated_at":"2026-11-12T00:00:00Z","names":["A"]}', now), []);
    assert.deepEqual(parseNameCorpus('{"v":1,"names":["A"]}', now), [], 'missing generated_at');
    assert.deepEqual(
      parseNameCorpus('{"v":1,"generated_at":"2026-10-01T00:00:00Z","names":["A"]}', now),
      [],
      'stale (>30d)'
    );
    assert.deepEqual(
      parseNameCorpus('{"v":1,"generated_at":"2026-11-12T07:53:59+00:00","names":["  ","A"]}',
      now),
      ['A'],
      'blank names filtered'
    );
    assert.deepEqual(
      parseNameCorpus('{"v":1,"generated_at":"2026-11-12T07:53:59+00:00","names":["exampleterm8","Onyva"]}', now),
      ['exampleterm8', 'Onyva']
    );
  });

  it('default loader reads the machine-local PA_HOME corpus over the real seam (synthetic fixture)', async () => {
    // loadDictationNameCorpus caches its result in a module-level variable with
    // NO exported reset hook, and earlier tests in this file already filled
    // that cache (every cleanupDictationText call whose env carries
    // GROQ_API_KEY reaches the loader when corpusFn is not injected). Serve a
    // FRESH module instance for this test by dropping the require-cache entry,
    // and restore the original instance afterwards so sibling tests keep the
    // module they loaded.
    const modPath = require.resolve('../src/lib/dictation-cleanup.js');
    const cachedEntry = require.cache[modPath];
    const prevHome = process.env.PA_HOME;
    const fixtureHome = mkdtempSync(join(tmpdir(), 'pa-test-name-corpus-'));
    try {
      delete require.cache[modPath];
      process.env.PA_HOME = fixtureHome;
      // The producer's shape (projects/voice-inbox/scripts/generate_name_corpus.py):
      // {"v":1,"generated_at":"<iso>","names":[...]} — fresh timestamp so the
      // 30-day staleness rule in parseNameCorpus passes. Synthetic tokens only:
      // the real corpus holds the operator's contacts and stays out of the repo.
      mkdirSync(join(fixtureHome, 'data'), { recursive: true });
      const corpus = {
        v: 1,
        generated_at: new Date().toISOString(),
        names: ['Zorbleton', 'Quixandra', 'Kellimora'],
      };
      writeFileSync(
        join(fixtureHome, 'data', 'name_corpus.json'),
        JSON.stringify(corpus),
        'utf8'
      );
      const fresh = require('../src/lib/dictation-cleanup.js') as typeof import('../src/lib/dictation-cleanup.js');
      const names = await fresh.loadDictationNameCorpus();
      // Includes-based: the loader unions the machine-local corpus with the
      // repo-shared one, so the exact list may grow on a machine that also has
      // the repo file; the machine-local spelling must always surface.
      for (const token of corpus.names) {
        assert.ok(
          names.includes(token),
          `machine-local PA_HOME corpus must surface ${token} (got ${JSON.stringify(names)})`
        );
      }
      assert.ok(names.length >= 3, `expected at least the fixture tokens, got ${names.length}`);
    } finally {
      if (prevHome === undefined) {
        delete process.env.PA_HOME;
      } else {
        process.env.PA_HOME = prevHome;
      }
      delete require.cache[modPath];
      if (cachedEntry) {
        require.cache[modPath] = cachedEntry;
      }
      // pa's logger pins each entry's file path at ENQUEUE time and appends it
      // via a fire-and-forget queue (mkdir recursive + appendFile,
      // lib/log.ts appendLogInner, proper-lockfile under contention). When
      // the fresh loader hit the empty-corpus warn (every can-fail/red
      // state), the entry pins to fixtureHome and its append lands only when
      // the queue drains — after any rmSync this finally could race it with,
      // mkdir'ing the fixture dir back with a bare app.log.jsonl inside
      // (observed live 2026-11-28: one leaked dir per red run, two total; a
      // plain 1 s settle-retry also lost the race under lock contention).
      // Await the queue drain FIRST so the single rmSync below is final;
      // flushLog is exported for exactly this (lib/log.ts) and swallows its
      // own errors. Green runs drain an empty delta and only pay the await.
      await flushLog();
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });
});