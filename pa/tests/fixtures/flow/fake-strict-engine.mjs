#!/usr/bin/env node
// Stand-in strict engine for the flow E2E world (WP-10). Engine protocol of
// pa/scripts/git-hooks/pre-push-pii-guard (zclaude form): the guard appends
// `--dangerously-skip-permissions -p "Read the file at <prompt file> and follow ..."`.
// The prompt file holds the guard's instructions (including the tripwire list), then the
// chunk after the line starting `Lines to analyze`. Only the chunk is judged: VIOLATION when
// it holds the fixture token ZZPRIVATEZZ, else CLEAN. ZZWINONLYZZ is never judged here.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const last = args[args.length - 1] || '';
const m = /Read the file at (\S+) and follow/.exec(last) || /^@(.+)$/.exec(last);
if (!m) {
  process.stdout.write('fake-strict-engine: no prompt file in the arguments\n');
  process.exit(2);
}
const prompt = readFileSync(m[1], 'utf8');
const at = prompt.search(/^Lines to analyze/m);
const chunk = at < 0 ? prompt : prompt.slice(at);
process.stdout.write(chunk.includes('ZZPRIVATEZZ') ? 'VIOLATION: fixture private token\n' : 'CLEAN\n');
