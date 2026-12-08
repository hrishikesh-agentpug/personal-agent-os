#!/usr/bin/env node
// Stand-in for the release-fix skill (WP-10): `node fake-fixer.mjs --world <W> --worktree <wt> --failure <f> --base R --head M`.
// Mode comes from <W>/fixer-mode.txt: repair (default) | protected | ineffective.
// Edits only inside the worktree, never runs git, writes <wt>/.release-fix/REPORT.md ending FIX DONE.
// Every call is logged to <W>/fixer-calls.log (the file stays absent when the fixer never runs).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const world = opt('--world');
const wt = opt('--worktree');
if (!world || !wt) { process.stdout.write('FIX GAVE-UP missing --world or --worktree\n'); process.exit(0); }
appendFileSync(join(world, 'fixer-calls.log'), `${new Date().toISOString()} ${wt}\n`);
const modeFile = join(world, 'fixer-mode.txt');
const mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8').trim() : 'repair';
const sumPath = join(wt, 'lib', 'sum.mjs');
if (mode === 'repair') {
  writeFileSync(sumPath, readFileSync(sumPath, 'utf8').replace('return a - b;', 'return a + b;'));
} else if (mode === 'protected') {
  const p = join(wt, 'pa', 'src', 'lib', 'auth', 'token.ts');
  writeFileSync(p, `${readFileSync(p, 'utf8')}// touched by the fixer\n`);
} else {
  writeFileSync(sumPath, `${readFileSync(sumPath, 'utf8')}// ineffective fix attempt\n`);
}
mkdirSync(join(wt, '.release-fix'), { recursive: true });
writeFileSync(join(wt, '.release-fix', 'REPORT.md'), `fake fixer mode=${mode}\nFIX DONE\n`);
process.stdout.write('FIX DONE\n');
