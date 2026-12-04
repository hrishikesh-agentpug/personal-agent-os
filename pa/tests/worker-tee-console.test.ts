import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Source-reading pin: worker_stdout_tee.js is a standalone CommonJS script that
// runs side effects at require time (it spawns and exits), so it is never
// imported — its spawn contract is pinned against the script source instead
// (the sanctioned pin for non-compiled files). The live E2E can-fail/can-pass
// proof for the underlying console-delegation behavior lives in
// plans/2026-10-19-worker-console-flash-FIX.md §Verification gates; this pin
// guards regression of the flags.
// Anchored to THIS compiled module (pa/dist/tests/) → pa/scripts/, same as
// worker-stdout-tee.test.ts.
const TEE_PATH = join(__dirname, '..', '..', 'scripts', 'worker_stdout_tee.js');

describe('worker_stdout_tee.js console-passdown spawn (2026-10-19 WT flash incident, WP-5 amendment)', () => {
  it('child spawn carries detached:false (inherit the chain hidden console), windowsHide:true and the untouched stdio array', () => {
    const src = readFileSync(TEE_PATH, 'utf8');
    // Anchor on the child spawn call itself — comments elsewhere in the file
    // may legitimately name these flags, so a bare text search would not prove
    // the spawn options changed.
    const anchor = src.indexOf('spawn(cmd, childArgs, {');
    assert.ok(anchor !== -1, 'child spawn call `spawn(cmd, childArgs, {` not found — anchor moved, update this pin');
    // The options object must follow the spawn call within a bounded window.
    const optsWindow = src.slice(anchor, anchor + 400);
    assert.match(optsWindow, /detached:\s*false/,
      'tee child spawn must stay NON-detached (detached:true = DETACHED_PROCESS severs console inheritance AT agy — its MCP/tool children then allocate fresh consoles, the 2026-10-19 WT flash incident, one layer down)');
    assert.match(optsWindow, /windowsHide:\s*true/,
      'tee child spawn must keep windowsHide:true (defense in depth: with nothing to inherit, agy gets a HIDDEN fresh console, never a window)');
    assert.match(optsWindow, /stdio:\s*\[\s*'inherit',\s*'pipe',\s*'inherit'\s*\]/,
      'stdio array must stay [inherit, pipe, inherit] — telemetry invariant (spec §Telemetry/logging invariants)');
  });
});
