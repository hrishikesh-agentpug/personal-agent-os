#!/usr/bin/env node
// Hermetic CLI stub for dictation-cleanup tests
// Reads stdin JSON, writes {"text": "K: "+t, "note": {"decided_by":"stub"}}

const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

let data = '';
rl.on('line', (line) => { data += line; });
rl.on('close', () => {
  try {
    const input = JSON.parse(data);
    const t = typeof input.text === 'string' ? input.text : '';
    const out = { text: 'K: ' + t, note: { decided_by: 'stub' } };
    console.log(JSON.stringify(out));
    process.exit(0);
  } catch {
    console.error('stub: invalid input');
    process.exit(3);
  }
});