// ist-default (tz-neutral wave, 2026-11-29): the SHIPPED default timezone is
// UTC. PA_TZ_OFFSET_MINUTES (minutes east of UTC) shifts every ist.ts helper.
// Red-first: written and run against the PRE-flip trunk (default +05:30,
// literal " IST" label), where the unset/invalid-env assertions fail — this
// file proves the gates below can fail before they pass.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { nowIST, formatIST } from '../src/ist.js';

let prevTz: string | undefined;

afterEach(() => {
  if (prevTz === undefined) delete process.env.PA_TZ_OFFSET_MINUTES;
  else process.env.PA_TZ_OFFSET_MINUTES = prevTz;
  prevTz = undefined;
});

describe('ist.ts default timezone is UTC (PA_TZ_OFFSET_MINUTES override)', () => {
  it('var unset → nowIST()/formatIST() carry the +00:00 (UTC) offset', () => {
    prevTz = process.env.PA_TZ_OFFSET_MINUTES;
    delete process.env.PA_TZ_OFFSET_MINUTES;
    assert.ok(nowIST().endsWith('+00:00'), `nowIST() with the var unset must end +00:00, got ${nowIST()}`);
    assert.equal(
      formatIST(new Date('2026-11-26T09:40:00Z')),
      '2026-11-26 09:40 +00:00',
      'formatIST must render the numeric offset, not the historical " IST" label',
    );
  });

  it('var=330 → the configured +05:30 offset shapes', () => {
    prevTz = process.env.PA_TZ_OFFSET_MINUTES;
    process.env.PA_TZ_OFFSET_MINUTES = '330';
    assert.ok(nowIST().endsWith('+05:30'), `nowIST() at 330 must end +05:30, got ${nowIST()}`);
    assert.equal(formatIST(new Date('2026-11-26T09:40:00Z')), '2026-11-26 15:10 +05:30');
  });

  it('var invalid → the UTC fallback, never the historical IST constant', () => {
    prevTz = process.env.PA_TZ_OFFSET_MINUTES;
    process.env.PA_TZ_OFFSET_MINUTES = 'not-a-number';
    assert.ok(nowIST().endsWith('+00:00'), `nowIST() with an invalid var must fall back to +00:00, got ${nowIST()}`);
  });
});
