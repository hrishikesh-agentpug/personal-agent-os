import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { readWavCuePoints, splitWavCueSegments, type WavCueInfo, type WavSegmentSplit } from '../src/lib/voice-inbox-wav-segments.js';

let tempDir: string;
const createdSplitDirs: string[] = [];

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  for (const dir of createdSplitDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  await cleanup(tempDir);
});

function splitTracked(audioPath: string): WavSegmentSplit | undefined {
  const split = splitWavCueSegments(audioPath);
  if (split) createdSplitDirs.push(split.dir);
  return split;
}

const SAMPLE_RATE = 16000;

function buildWav(samples: Int16Array, cueOffsets?: number[]): Buffer {
  const dataBytes = samples.length * 2;
  const hasCues = cueOffsets && cueOffsets.length > 0;
  const cueBytes = hasCues ? 12 + 24 * cueOffsets.length : 0;
  const fileSize = 44 + dataBytes + cueBytes;

  const buf = Buffer.alloc(fileSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(fileSize - 8, 4);
  buf.write('WAVE', 8, 'ascii');

  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);

  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }

  if (hasCues) {
    const cueStart = 44 + dataBytes;
    const n = cueOffsets.length;
    buf.write('cue ', cueStart, 'ascii');
    buf.writeUInt32LE(4 + 24 * n, cueStart + 4);
    buf.writeUInt32LE(n, cueStart + 8);
    for (let i = 0; i < n; i++) {
      const p = cueStart + 12 + i * 24;
      buf.writeUInt32LE(i + 1, p);
      buf.writeUInt32LE(cueOffsets[i], p + 4);
      buf.write('data', p + 8, 'ascii');
      buf.writeUInt32LE(0, p + 12);
      buf.writeUInt32LE(0, p + 16);
      buf.writeUInt32LE(cueOffsets[i], p + 20);
    }
  }

  return buf;
}

function buildStereoWav(samples: Int16Array): Buffer {
  const dataBytes = samples.length * 2;
  const fileSize = 44 + dataBytes;

  const buf = Buffer.alloc(fileSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(fileSize - 8, 4);
  buf.write('WAVE', 8, 'ascii');

  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);

  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

function build8BitWav(samples: Uint8Array): Buffer {
  const dataBytes = samples.length;
  const fileSize = 44 + dataBytes;

  const buf = Buffer.alloc(fileSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(fileSize - 8, 4);
  buf.write('WAVE', 8, 'ascii');

  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);

  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeUInt8(samples[i], 44 + i);
  }
  return buf;
}

describe('voice-inbox-wav-segments: readWavCuePoints (WS1)', () => {
  it('parses RIFF/WAVE fmt data cue correctly', () => {
    const samples = new Int16Array(20000).fill(0);
    const buf = buildWav(samples, [0, 5000, 10000, 15000]);

    const info = readWavCuePoints(buf);
    assert.ok(info, 'expected a valid WavCueInfo');
    assert.equal(info!.sampleRate, SAMPLE_RATE);
    assert.equal(info!.dataOffset, 44);
    assert.equal(info!.dataBytes, 40000);
    assert.deepEqual(info!.cues, [0, 5000, 10000, 15000]);
  });

  it('handles chunks in non-standard order (cue before data before fmt)', () => {
    const samples = new Int16Array(200).fill(0);
    const buf = buildWav(samples, [0, 100]);

    assert.ok(buf.toString('ascii', 12, 16) === 'fmt ');
    const info = readWavCuePoints(buf);
    assert.ok(info, 'should parse correctly regardless of standard order');
    assert.equal(info!.sampleRate, SAMPLE_RATE);
    assert.deepEqual(info!.cues, [0, 100]);
  });
});

describe('voice-inbox-wav-segments: splitWavCueSegments (WS2)', () => {
  it('slices carry exactly the source samples', () => {
    const totalSamples = 48000;
    const samples = new Int16Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      samples[i] = (i % 32000) - 16000;
    }
    const buf = buildWav(samples, [0, 16000, 32000]);

    const filePath = join(tempDir, 'audio.wav');
    writeFileSync(filePath, buf);

    const split = splitTracked(filePath);
    assert.ok(split, 'expected a valid split');
    assert.equal(split!.paths.length, 3);

    for (let k = 0; k < split!.paths.length; k++) {
      assert.ok(split!.paths[k], `segment ${k} should have a path (not null)`);
      const segBuf = readFileSync(split!.paths[k]!);
      const segSamples = readSegmentSamples(segBuf);
      const start = [0, 16000, 32000][k];
      const end = k < 2 ? [16000, 32000, 48000][k] : totalSamples;
      assert.equal(segSamples.length, end - start, `segment ${k} should have ${end - start} samples`);
      for (let i = 0; i < segSamples.length; i++) {
        assert.equal(segSamples[i], samples[start + i], `sample mismatch at seg ${k} idx ${i}`);
      }
    }
  });

  it('writes a valid 44-byte WAV header in each segment', () => {
    const samples = new Int16Array(40000).fill(42);
    const buf = buildWav(samples, [0, 16000]);

    const filePath = join(tempDir, 'audio.wav');
    writeFileSync(filePath, buf);

    const split = splitTracked(filePath);
    assert.ok(split);
    assert.equal(split!.paths.length, 2);

    for (const path of split!.paths) {
      assert.ok(path, 'path should not be null');
      const segBuf = readFileSync(path!);
      assert.equal(segBuf.toString('ascii', 0, 4), 'RIFF');
      assert.equal(segBuf.toString('ascii', 8, 12), 'WAVE');
      assert.equal(segBuf.toString('ascii', 12, 16), 'fmt ');
      assert.equal(segBuf.readUInt16LE(20), 1, 'audioFormat PCM');
      assert.equal(segBuf.readUInt16LE(22), 1, 'mono');
      assert.equal(segBuf.readUInt32LE(24), SAMPLE_RATE, 'sample rate');
      assert.equal(segBuf.readUInt16LE(34), 16, 'bits per sample');
      assert.equal(segBuf.toString('ascii', 36, 40), 'data');
    }
  });
});

function readSegmentSamples(buf: Buffer): Int16Array {
  const dataOffset = buf.toString('ascii', 36, 40) === 'data' ? 44 : 44;
  const dataBytes = buf.length - dataOffset;
  const numSamples = dataBytes / 2;
  const arr = new Int16Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    arr[i] = buf.readInt16LE(dataOffset + i * 2);
  }
  return arr;
}

describe('voice-inbox-wav-segments: rejection cases (WS3)', () => {
  it('returns undefined for a WAV without a cue chunk', () => {
    const samples = new Int16Array(16000).fill(0);
    const buf = buildWav(samples);

    const info = readWavCuePoints(buf);
    assert.equal(info, undefined);
  });

  it('returns undefined for a stereo WAV', () => {
    const samples = new Int16Array(16000).fill(0);
    const buf = buildWav(samples, [0, 8000]);
    const stereo = buildStereoWav(samples);

    const info = readWavCuePoints(stereo);
    assert.equal(info, undefined);

    const fp = join(tempDir, 'stereo.wav');
    writeFileSync(fp, stereo);
    assert.equal(splitTracked(fp), undefined);
  });

  it('returns undefined for an 8-bit WAV', () => {
    const samples = new Uint8Array(32000).fill(128);
    const buf = build8BitWav(samples);

    const info = readWavCuePoints(buf);
    assert.equal(info, undefined);
  });

  it('returns undefined for decreasing cue offsets', () => {
    const samples = new Int16Array(20000).fill(0);
    const buf = buildWav(samples, [0, 10000, 5000]);

    const info = readWavCuePoints(buf);
    assert.equal(info, undefined);
  });

  it('returns undefined for a non-WAV file (webm)', () => {
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x02, 0x00, 0x00, 0x00]);
    const fp = join(tempDir, 'audio.webm');
    writeFileSync(fp, webm);

    assert.equal(splitTracked(fp), undefined);
  });

  it('returns undefined when first cue offset is not 0', () => {
    const samples = new Int16Array(20000).fill(0);
    const buf = buildWav(samples, [100, 5000, 10000]);

    const info = readWavCuePoints(buf);
    assert.equal(info, undefined);
  });

  it('returns undefined when a cue offset exceeds total samples', () => {
    const samples = new Int16Array(16000).fill(0);
    const buf = buildWav(samples, [0, 99999]);

    const info = readWavCuePoints(buf);
    assert.equal(info, undefined);
  });
});

describe('voice-inbox-wav-segments: short segments and repeated offsets (WS4)', () => {
  it('a 1000-sample segment yields null (below 1600 threshold)', () => {
    const total = 20000;
    const samples = new Int16Array(total).fill(0);
    const buf = buildWav(samples, [0, 1000, 10000]);

    const fp = join(tempDir, 'audio.wav');
    writeFileSync(fp, buf);

    const split = splitTracked(fp);
    assert.ok(split);
    assert.equal(split!.paths.length, 3);
    assert.equal(split!.paths[0], null, '1000-sample segment should be null');
    assert.ok(split!.paths[1], '10000-sample segment should have a path');
    assert.ok(split!.paths[2], '10000-sample segment should have a path');
  });

  it('a repeated offset yields null (an empty segment, not a malformed file)', () => {
    // A blob that decoded to zero samples produces two equal consecutive cue
    // offsets: segment k spans [cue[k], cue[k+1]), so that slot is empty.
    const total = 16000;
    const samples = new Int16Array(total).fill(0);
    const buf = buildWav(samples, [0, 8000, 8000]);

    const info = readWavCuePoints(buf);
    assert.ok(info, 'repeated offset should not be malformed');
    assert.deepEqual(info!.cues, [0, 8000, 8000]);

    const fp = join(tempDir, 'audio.wav');
    writeFileSync(fp, buf);

    const split = splitTracked(fp);
    assert.ok(split);
    assert.equal(split!.paths.length, 3);
    assert.ok(split!.paths[0], '8000-sample segment should have a path');
    assert.equal(split!.paths[1], null, 'zero-sample segment should be null');
    assert.ok(split!.paths[2], '8000-sample segment should have a path');
  });

  it('zero-sample file with a single cue at 0 is valid (empty segment, not undefined)', () => {
    const samples = new Int16Array(0);
    const buf = buildWav(samples, [0]);

    const info = readWavCuePoints(buf);
    assert.ok(info, 'zero-sample file with cue 0 should be valid');
    assert.equal(info!.dataBytes, 0);
    assert.deepEqual(info!.cues, [0]);
  });
});
