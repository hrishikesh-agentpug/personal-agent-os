#!/usr/bin/env node
// NN1 WP-C hermetic CLI stub: visibly transforms (UPPERCASES) the transcript
// per stdin, but PRESERVES an empty text (returns {"text": ""}), so tests can
// pin the empty-slot contract — emptiness is judged AFTER the cleanup call,
// and the real CLI's best-effort contract returns raw for an empty clean.
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

let data = '';
rl.on('line', (line) => { data += line; });
rl.on('close', () => {
  try {
    const input = JSON.parse(data);
    const t = typeof input.text === 'string' ? input.text : '';
    const out = { text: t.toUpperCase(), note: { decided_by: 'nn_stub' } };
    console.log(JSON.stringify(out));
    process.exit(0);
  } catch {
    console.error('nn_stub: invalid input');
    process.exit(3);
  }
});
