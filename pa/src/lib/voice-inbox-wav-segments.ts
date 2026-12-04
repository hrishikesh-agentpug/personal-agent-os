import { openSync, readSync, readFileSync, closeSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface WavCueInfo {
  sampleRate: number;
  dataOffset: number;
  dataBytes: number;
  cues: number[];
}

export interface WavSegmentSplit {
  dir: string;
  paths: Array<string | null>;
}

const CUES_PER_POINT_BYTES = 24;
const MIN_SEGMENT_SAMPLES = 1600;
const DWSAMPLEOFFSET_OFFSET = 20;

export function readWavCuePoints(buf: Buffer): WavCueInfo | undefined {
  try {
    if (buf.length < 12) return undefined;
    if (buf.toString('ascii', 0, 4) !== 'RIFF') return undefined;
    if (buf.toString('ascii', 8, 12) !== 'WAVE') return undefined;

    let sampleRate: number | undefined;
    let channels: number | undefined;
    let bitsPerSample: number | undefined;
    let dataOffset: number | undefined;
    let dataBytes: number | undefined;
    let cues: number[] | undefined;

    let offset = 12;
    while (offset + 8 <= buf.length) {
      if (offset % 2 !== 0) offset += 1;
      if (offset + 8 > buf.length) break;

      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const chunkDataStart = offset + 8;
      const chunkDataEnd = chunkDataStart + chunkSize;
      if (chunkDataEnd > buf.length) return undefined;

      if (chunkId === 'fmt ') {
        if (chunkSize < 16) return undefined;
        const audioFormat = buf.readUInt16LE(chunkDataStart);
        channels = buf.readUInt16LE(chunkDataStart + 2);
        sampleRate = buf.readUInt32LE(chunkDataStart + 4);
        bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
        if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16) return undefined;
      } else if (chunkId === 'data') {
        dataOffset = chunkDataStart;
        dataBytes = chunkSize;
      } else if (chunkId === 'cue ') {
        if (chunkSize < 4) return undefined;
        const numCues = buf.readUInt32LE(chunkDataStart);
        if (numCues < 1 || numCues > 64) return undefined;
        if (chunkDataStart + 4 + numCues * CUES_PER_POINT_BYTES > buf.length) return undefined;
        cues = [];
        for (let i = 0; i < numCues; i++) {
          const cueStart = chunkDataStart + 4 + i * CUES_PER_POINT_BYTES;
          const sampleOffset = buf.readUInt32LE(cueStart + DWSAMPLEOFFSET_OFFSET);
          cues.push(sampleOffset);
        }
      }

      offset = chunkDataEnd;
      if (chunkSize % 2 !== 0) offset += 1;
    }

    if (sampleRate === undefined || channels === undefined || bitsPerSample === undefined) return undefined;
    if (dataOffset === undefined || dataBytes === undefined) return undefined;
    if (cues === undefined) return undefined;

    const bytesPerFrame = (bitsPerSample / 8) * channels;
    const totalSamples = Math.floor(dataBytes / bytesPerFrame);

    if (cues.length > 0) {
      if (cues[0] !== 0) return undefined;
      for (let i = 1; i < cues.length; i++) {
        if (cues[i] < cues[i - 1]) return undefined;
      }
      for (const c of cues) {
        if (c > totalSamples) return undefined;
      }
    }

    return { sampleRate, dataOffset, dataBytes, cues };
  } catch {
    return undefined;
  }
}

function makeSegmentWavHeader(sampleRate: number, numSamples: number): Buffer {
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

export function splitWavCueSegments(audioPath: string): WavSegmentSplit | undefined {
  let dir: string | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(audioPath, 'r');
    const header = Buffer.alloc(12);
    readSync(fd, header, 0, 12, 0);
    closeSync(fd);
    fd = undefined;

    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      return undefined;
    }

    const buf = readFileSync(audioPath);
    const info = readWavCuePoints(buf);
    if (info === undefined) return undefined;

    dir = mkdtempSync(join(tmpdir(), 'vi-seg-'));
    const bytesPerFrame = 2;
    const totalSamples = Math.floor(info.dataBytes / bytesPerFrame);

    const paths: Array<string | null> = [];
    for (let k = 0; k < info.cues.length; k++) {
      const startSample = info.cues[k];
      const endSample = k + 1 < info.cues.length ? info.cues[k + 1] : totalSamples;
      const numSamples = endSample - startSample;

      if (numSamples < MIN_SEGMENT_SAMPLES) {
        paths.push(null);
      } else {
        const segPath = join(dir, `seg-${k + 1}.wav`);
        const wavHeader = makeSegmentWavHeader(info.sampleRate, numSamples);
        const startByte = info.dataOffset + startSample * bytesPerFrame;
        const segData = buf.subarray(startByte, startByte + numSamples * bytesPerFrame);
        writeFileSync(segPath, Buffer.concat([wavHeader, segData]));
        paths.push(segPath);
      }
    }

    return { dir, paths };
  } catch {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}
