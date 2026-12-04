#!/usr/bin/env node
/**
 * Mutation testing for orchestration-turn-close - verifies tests fail when logic is broken
 * Run with: PA_HOME='<repo>\scratch\pa-home-tlc' node scripts/run-mutations-turnclose.mjs
 */

import { readFile, writeFile, copyFile, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const DIST_FILE = join('dist', 'src', 'lib', 'maintenance', 'jobs', 'orchestration-turn-close.js');
const TEST_FILE = join('dist', 'tests', 'orchestration-turn-close.test.js');
const BACKUP_FILE = DIST_FILE + '.bak';
const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // repo root, from this file's own location

async function runTest() {
  return new Promise((resolve) => {
    const child = spawn('node', ['--test', TEST_FILE], {
      cwd: process.cwd(),
      env: { ...process.env, PA_HOME: join(REPO_ROOT, 'scratch', 'pa-home-tlc') },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (d) => output += d.toString());
    child.stderr.on('data', (d) => output += d.toString());
    child.on('close', (code) => {
      const passed = output.includes('# pass 19') && code === 0;
      resolve({ passed, code, output });
    });
  });
}

async function applyMutation(name, mutator) {
  console.log(`\n=== ${name} ===`);
  
  // Restore original
  await copyFile(BACKUP_FILE, DIST_FILE);
  
  // Apply mutation
  const content = await readFile(DIST_FILE, 'utf8');
  const mutated = mutator(content);
  if (mutated === content) {
    // A silent no-op replace is worse than a crash: the unmutated dist passes
    // the run and reads as "tests survived the mutation". Refuse loudly.
    console.log('❌ FAIL: mutator matched NOTHING in the dist file (stale target text)');
    return false;
  }
  await writeFile(DIST_FILE, mutated, 'utf8');
  
  // Run test
  const { passed, code, output } = await runTest();
  
  if (passed) {
    console.log(`❌ FAIL: Mutation should have broken tests but they PASSED (exit=${code})`);
    console.log(output.slice(-500));
    return false;
  } else {
    console.log(`✅ PASS: Mutation correctly broke tests (exit=${code})`);
    return true;
  }
}

async function main() {
  // The backup must seed from the CURRENT build — a missing .bak (a rebuild
  // can sweep it) used to die on ENOENT; seed it from the live dist instead.
  if (await stat(BACKUP_FILE).catch(() => null) === null) {
    console.log('No dist backup found - seeding .bak from the current build...');
    await copyFile(DIST_FILE, BACKUP_FILE);
  }
  console.log('Restoring original dist file...');
  await copyFile(BACKUP_FILE, DIST_FILE);
  
  // Verify original passes
  console.log('\n=== Verifying original passes ===');
  const { passed: originalPassed } = await runTest();
  if (!originalPassed) {
    console.log('❌ Original tests FAIL - cannot run mutations');
    process.exit(1);
  }
  console.log('✅ Original tests pass');
  
  let allPassed = true;
  
  // M1: drop the dedup stamp write (writeCompletionDedup call removed) -> proof 3 fails
  // The compiled code uses: (0, orchestration_turn_complete_state_js_1.writeCompletionDedup)(completionStatePathResolved, completionEntries);
  allPassed &= await applyMutation(
    'M1: Drop dedup stamp write',
    (c) => c.replace(
      '(0, orchestration_turn_complete_state_js_1.writeCompletionDedup)(completionStatePathResolved, completionEntries);',
      '// MUTANT: (0, orchestration_turn_complete_state_js_1.writeCompletionDedup)(completionStatePathResolved, completionEntries);'
    )
  );
  
  // M2: invert the terminal-turn branch (skip queueing when the turn is already terminal) -> proof 2 fails
  // WP-B3 (2026-11-12) deleted the TURN_TERMINAL_STATES const; the compiled
  // terminal branch now reads the voice-inbox ledger set. Anchored on the
  // `else if (` prefix — the same `.has(turn.state)` text also appears in the
  // close-skip branch further down, and String.replace only touches the first
  // match, so the anchor is what keeps the mutation on the prompt branch.
  allPassed &= await applyMutation(
    'M2: Invert terminal-turn branch (skip queue on terminal turn)',
    (c) => c.replace(
      "else if (voice_inbox_ledger_js_1.VOICE_INBOX_TERMINAL_STATES.has(turn.state) && turn.state !== 'cancelled') {",
      "else if (false && voice_inbox_ledger_js_1.VOICE_INBOX_TERMINAL_STATES.has(turn.state) && turn.state !== 'cancelled') {"
    )
  );
  
  // M3: make the arm ignore row.state (queue for every row) -> proof 1's negative half fails
  // The compiled code uses: row.state === 'done' || row.state === 'failed'
  allPassed &= await applyMutation(
    'M3: Ignore row.state (queue for every row)',
    (c) => c.replace(
      'row.state === \'done\' || row.state === \'failed\'',
      'true // MUTANT: ignore row.state'
    )
  );
  
  // Restore original
  await copyFile(BACKUP_FILE, DIST_FILE);
  
  console.log('\n=== SUMMARY ===');
  if (allPassed) {
    console.log('✅ All 3 can-fail proofs PASSED - mutations correctly detected');
    process.exit(0);
  } else {
    console.log('❌ Some can-fail proofs FAILED');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});