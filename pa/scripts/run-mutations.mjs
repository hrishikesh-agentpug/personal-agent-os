#!/usr/bin/env node
/**
 * Mutation testing for watch-expiry-escalate - verifies tests fail when logic is broken
 * Run with: PA_HOME='<repo>\scratch\pa-home-wexp' node scripts/run-mutations.mjs
 */

import { readFile, writeFile, copyFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const DIST_FILE = join('dist', 'src', 'lib', 'watch-jobs.js');
const TEST_FILE = join('dist', 'tests', 'watch-expiry-escalate.test.js');
const BACKUP_FILE = DIST_FILE + '.bak';
const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // repo root, from this file's own location

async function runTest() {
  return new Promise((resolve) => {
    const child = spawn('node', ['--test', TEST_FILE], {
      cwd: process.cwd(),
      env: { ...process.env, PA_HOME: join(REPO_ROOT, 'scratch', 'pa-home-wexp') },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (d) => output += d.toString());
    child.stderr.on('data', (d) => output += d.toString());
    child.on('close', (code) => {
      const passed = output.includes('# pass 5') && code === 0;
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
  
  // Mutant 1: Remove originTaskId check - expired+origin should NOT escalate
  allPassed &= await applyMutation(
    'Mutant 1: Remove originTaskId check',
    (c) => c.replace(
      'if (w.source.originTaskId && w.escalatedAt === undefined) {',
      'if (false && w.escalatedAt === undefined) {'
    )
  );
  
  // Mutant 2: Remove originTaskId check entirely - escalates without origin
  allPassed &= await applyMutation(
    'Mutant 2: Escalate without originTaskId',
    (c) => c.replace(
      'if (w.source.originTaskId && w.escalatedAt === undefined) {',
      'if (w.escalatedAt === undefined) {'
    )
  );
  
  // Mutant 3: Move escalation before ev.met check - fired watches also escalate
  // This is trickier - we need to duplicate the escalation logic in the ev.met branch
  allPassed &= await applyMutation(
    'Mutant 3: Escalate on fired watches',
    (c) => c.replace(
      'if (ev.met) {',
      `if (ev.met) {
            // MUTANT: escalate even when met
            if (w.source.originTaskId && w.escalatedAt === undefined) {
                await queueExpiryEscalation(w.source.originTaskId, exports.EXPIRY_ESCALATION_PROMPT);
                await updateWatch(w.id, { escalatedAt: nowIso });
            }`
    )
  );
  
  // Mutant 4: Remove escalatedAt check - double expiry escalates twice
  allPassed &= await applyMutation(
    'Mutant 4: Remove escalatedAt dedup',
    (c) => c.replace(
      'if (w.source.originTaskId && w.escalatedAt === undefined) {',
      'if (w.source.originTaskId) {'
    )
  );
  
  // Restore original
  await copyFile(BACKUP_FILE, DIST_FILE);
  
  console.log('\n=== SUMMARY ===');
  if (allPassed) {
    console.log('✅ All 4 can-fail proofs PASSED - mutations correctly detected');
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