#!/usr/bin/env node
// Stand-in for gate-push.mjs (WP-10): `node fake-gate.mjs --world <W> --worktree <wt>`.
// Runs the seed's own test file with node --test inside the worktree: green when it passes,
// red (GATE_EXIT=1) when it fails. Every call is logged to <W>/gate-calls.log. When
// <W>/gate-sleep-once-ms.txt exists, the first call writes <W>/gate-started and sleeps that long.
import { appendFileSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const world = opt('--world');
const wt = opt('--worktree') || process.cwd();
if (!world) { process.stdout.write('fake-gate: --world missing\nGATE_EXIT=2\n'); process.exit(0); }
appendFileSync(join(world, 'gate-calls.log'), `${new Date().toISOString()} ${wt} sha=${process.env.PA_GATE_SHA ?? ''}\n`);
const sleepFile = join(world, 'gate-sleep-once-ms.txt');
if (existsSync(sleepFile)) {
  const ms = Number.parseInt(readFileSync(sleepFile, 'utf8'), 10);
  try { rmSync(sleepFile); } catch { /* best effort */ }
  writeFileSync(join(world, 'gate-started'), `${process.pid}\n`);
  await new Promise((r) => setTimeout(r, Number.isFinite(ms) ? ms : 0));
}
const r = spawnSync(process.execPath, ['--test', 't/sum.test.mjs'], { cwd: wt, encoding: 'utf8' });
process.stdout.write(r.stdout ?? '');
if (r.status === 0) {
  process.stdout.write('gate: all green\nGATE_EXIT=0\n');
} else {
  process.stdout.write('gate: py-test FAILED\nGATE_EXIT=1\n');
}
process.exit(0);
