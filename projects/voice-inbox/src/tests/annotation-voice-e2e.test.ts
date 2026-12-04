/**
 * WP-A4 (annotation-comments SPEC §5 "WP-A4 — E2E: a recorded comment's
 * transcript lands under its quote", with the §12 OD-2 override: no bare
 * highlight — two voice annotations and one typed comment).
 *
 * The whole chain, real at every seam, hermetic around it:
 *
 *   annotations -> buildAnnotationReplyText (REAL annotate-core.js, evaluated in
 *   a `new Function` sandbox) -> caption converted to CRLF (the browser's
 *   multipart form, F5) -> stitchAnnotationsToWav (REAL, injected decoder, two
 *   16 kHz mono buffers) -> files/<task>/audio.wav -> createTask on a REAL
 *   ledger (openLedger, temp PA_HOME) -> REAL pa transcribeVoiceInboxTask from
 *   pa/dist (real splitWavCueSegments, real defaultRunScript) -> REAL python
 *   scripts/task_transcribe.py -> the ledger row.
 *
 * Only the cloud provider is injected: `transcribeFn` reads the first sample of
 * the slice it is handed and answers with a canned text per slice, so a wrong
 * slice (or the whole file) is visible in the text that lands under a quote.
 *
 * CAN-FAIL (recorded in plans/annotation-comments-briefs/wp-a4-REPORT.md):
 * `ANN_E2E_NO_CUES=1` strips the RIFF cue chunk after the stitch. pa then sees
 * a plain WAV, makes ONE whole-file transcription call, and the line after
 * `On "<q1>":` stays the placeholder / the legacy merge — the assert goes red.
 *
 * Hermeticity: `process.env.PA_HOME` is pinned to a temp dir and restored. The
 * live ledger, the live server and every real provider are never touched.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PKG_ROOT = join(REPO_ROOT, 'projects', 'voice-inbox');

const TEXT_FIRST = 'the CTC figure is wrong';
const TEXT_SECOND = 'use API versioning instead';

const TYPED_COMMENT = 'please add a source for this';

const NO_CUES = process.env.ANN_E2E_NO_CUES === '1';

// --- the real client (evaluated, not re-implemented) --------------------------

interface Annotation {
  quote: string;
  comment?: string;
  voiceSecs?: number;
  createdAt: number;
}

interface Core {
  buildAnnotationReplyText: (anns: Annotation[], label: string) => string;
  stitchAnnotationsToWav: (
    blobs: unknown[],
    decoder: (b: unknown) => Promise<unknown>
  ) => Promise<{ blob: Blob; secs: number; cues: number[] } | null>;
  header: string;
}

function loadCore(): Core {
  const src = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');
  const factory = new Function(
    'document', 'window', 'localStorage',
    src + '\n; return { buildAnnotationReplyText: buildAnnotationReplyText, ' +
      'stitchAnnotationsToWav: stitchAnnotationsToWav, header: ANN_REPLY_HEADER_ONE };'
  );
  return factory(undefined, undefined, undefined) as Core;
}

/** 16 kHz mono AudioBuffer-like — the shape stitchAnnotationsToWav consumes. */
function mono16k(value: number, count: number) {
  const data = new Float32Array(count).fill(value);
  return { numberOfChannels: 1, sampleRate: 16000, length: count, getChannelData: () => data };
}

/** Drop the trailing `cue ` chunk (it sits after `data`) and fix the RIFF size. */
function stripCueChunk(wav: Buffer): Buffer {
  const dataBytes = wav.readUInt32LE(40);
  const out = Buffer.from(wav.subarray(0, 44 + dataBytes));
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

describe('annotation voice comments: the recorded transcript lands under its quote', () => {
  let dir: string;
  let prevPaHome: string | undefined;
  let prevNotify: string | undefined;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'vi-ann-voice-e2e-'));
    prevPaHome = process.env.PA_HOME;
    prevNotify = process.env.PA_NOTIFY_DISABLED;
    process.env.PA_HOME = dir;
    process.env.PA_NOTIFY_DISABLED = '1';
  });

  after(() => {
    if (prevPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prevPaHome;
    if (prevNotify === undefined) delete process.env.PA_NOTIFY_DISABLED;
    else process.env.PA_NOTIFY_DISABLED = prevNotify;
    rmSync(dir, { recursive: true, force: true });
  });

  it('two voice annotations and a typed comment: each transcript under its own quote', async () => {
    const core = loadCore();

    // 1. The composed reply text, exactly as the client builds it.
    const q1 = 'the CTC figure in paragraph two';
    const q2 = 'the rollout takes three weeks';
    const q3 = 'versioning of the public API';
    const annotations: Annotation[] = [
      { quote: q1, voiceSecs: 0.5, createdAt: 1 },
      { quote: q2, comment: TYPED_COMMENT, createdAt: 2 },
      { quote: q3, voiceSecs: 0.5, createdAt: 3 },
    ];
    const composed = core.buildAnnotationReplyText(annotations, '');
    assert.equal(composed.split('\n')[0], core.header, 'the composed text opens with the single header');
    assert.equal(composed.split('\n').filter((l) => l.startsWith('\u{1F399} your ')).length, 2,
      'the client writes one slot line per voice annotation');
    const caption = composed.replace(/\n/g, '\r\n'); // the browser multipart form (F5)

    // 2. The stitched WAV, with one cue point per voice slot.
    const bufA = mono16k(0.25, 8000);
    const bufB = mono16k(-0.5, 8000);
    const blobA = new Blob(['a']);
    const blobB = new Blob(['b']);
    const stitched = await core.stitchAnnotationsToWav(
      [blobA, blobB],
      async (b) => (b === blobA ? bufA : bufB)
    );
    assert.ok(stitched, 'the stitch must produce a WAV');
    assert.deepEqual(stitched.cues, [0, 8000]);
    let wav: Buffer = Buffer.from(await stitched.blob.arrayBuffer());
    if (NO_CUES) wav = stripCueChunk(wav);

    // 3. A real ledger task, in the state a multipart voice POST leaves it in.
    const viDir = join(dir, 'voice-inbox');
    mkdirSync(viDir, { recursive: true });
    const ledgerPath = join(viDir, 'ledger.sqlite');
    const setup = openLedger(ledgerPath);
    let taskId: string;
    let tenantId: string;
    try {
      upsertTenant(setup, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' });
      tenantId = tenantIdForTelegramUser(42);
      const task = createTask(setup, tenantId, {
        source: 'voice',
        requestText: caption,
        initialState: 'transcribing',
      });
      taskId = task.task_id;
    } finally {
      setup.close();
    }
    const filesDir = join(viDir, 'files', taskId);
    mkdirSync(filesDir, { recursive: true });
    writeFileSync(join(filesDir, 'audio.wav'), wav);

    // 4. The REAL pa transcription, real python write-back, injected provider.
    const transcribeMod = await import('../../../../pa/dist/src/lib/voice-inbox-transcribe.js');
    const calls: string[] = [];
    const outcome = await transcribeMod.transcribeVoiceInboxTask(
      { task_id: taskId, tenant_id: tenantId, created_at: new Date().toISOString() },
      {
        caller: 'voice-inbox-transcribe-drain',
        now: Date.now(),
        repoRoot: REPO_ROOT,
        ledgerPath,
        infraMaxAttempts: 4,
        infraWindowMs: 45 * 60_000,
      },
      {
        runScript: transcribeMod.defaultRunScript,
        transcribeFn: async (audioPath: string) => {
          calls.push(audioPath);
          const first = readFileSync(audioPath).readInt16LE(44);
          return { ok: true, text: first > 0 ? TEXT_FIRST : TEXT_SECOND, engine: 'groq' };
        },
        loadSecretsFn: async () => ({}),
        findAudioFileFn: transcribeMod.findAudioFile,
        fileSizeFn: transcribeMod.fileSize,
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called on the success path');
        },
        notifyFn: async () => ({ sent: true, suppressed: false }),
        claimFn: async () => ({ release: async () => {} }),
      }
    );
    assert.equal(outcome.kind, 'transcribed');

    // 5. The ledger row.
    const db = new Database(ledgerPath, { readonly: true });
    let row: { request_text: string; transcript: string; state: string };
    try {
      row = db
        .prepare('SELECT request_text, transcript, state FROM tasks WHERE task_id = ?')
        .get(taskId) as typeof row;
    } finally {
      db.close();
    }
    assert.equal(row.state, 'received');
    const lines = row.request_text.split(/\r?\n/); // CR is asserted separately, last
    assert.equal(lines.filter((l) => l === core.header).length, 1, 'ONE header');
    assert.equal(lines[0], core.header);

    const at = (head: string): number => {
      const i = lines.indexOf(head);
      assert.ok(i >= 0, `missing line ${head}\n--- request_text ---\n${row.request_text}`);
      return i;
    };
    const i1 = at(`On "${q1}":`);
    assert.equal(lines[i1 + 1], `\u{1F399} ${TEXT_FIRST}`, 'the first transcript sits directly under the first quote');

    const i2 = at(`On "${q2}": ${TYPED_COMMENT}`);
    assert.equal(lines[i2 + 1], '', 'the typed-comment block is unchanged (no slot line under it)');

    const i3 = at(`On "${q3}":`);
    assert.equal(lines[i3 + 1], `\u{1F399} ${TEXT_SECOND}`, 'the second transcript sits directly under the third quote');

    assert.ok(!row.request_text.includes('\r'), 'the stored request text carries no CR');
    assert.ok(!/your (first|second) recording/.test(row.request_text), 'no placeholder slot line survives');
    assert.equal(row.transcript, `${TEXT_FIRST}\n\n${TEXT_SECOND}`, 'transcript column = both texts joined');
    assert.equal(calls.length, 2, 'one provider call per slot, never the whole file');
  });
});
