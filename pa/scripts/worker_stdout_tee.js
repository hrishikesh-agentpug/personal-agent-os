#!/usr/bin/env node

/**
 * worker_stdout_tee.js — stdout tee helper for agy worker recovery
 *
 * Usage: node worker_stdout_tee.js <outPath> -- <cmd> [args...]
 *
 * Streams child stdout to BOTH process.stdout (passthrough) AND appends to outPath.
 * Child stderr passes through unchanged (no capture).
 * Exit code propagates from child.
 *
 * Degradation modes:
 * - Empty string outPath ("") → plain passthrough, no file I/O
 * - Unwritable outPath (ENOENT parent, permission denied) → warning to stderr, then plain passthrough
 *
 * This script is invoked by the agy.cmd shim when AGY_TEE_OUT is set, enabling
 * the orphan reaper to recover sessionless workers' replies after a bot crash.
 * See the 2026-08-15 agy-tee-recovery spec §WP1.1
 */

const { spawn } = require('child_process');
const { createWriteStream, existsSync } = require('fs');
const { dirname } = require('path');

// Parse argv: node worker_stdout_tee.js <outPath> -- <cmd> [args...]
const args = process.argv.slice(2);
const separatorIndex = args.indexOf('--');

if (separatorIndex === -1 || separatorIndex === 0) {
  console.error('Usage: node worker_stdout_tee.js <outPath> -- <cmd> [args...]');
  process.exit(1);
}

const outPath = args[0];
const cmdAndArgs = args.slice(separatorIndex + 1);

if (cmdAndArgs.length === 0) {
  console.error('Error: no command specified after --');
  process.exit(1);
}

const cmd = cmdAndArgs[0];
const childArgs = cmdAndArgs.slice(1);

// Determine if we should tee to file
const shouldTee = outPath !== '';
let writeStream = null;
let fileError = false;

if (shouldTee) {
  try {
    // Create parent directory if it doesn't exist
    const parentDir = dirname(outPath);
    if (!existsSync(parentDir)) {
      console.error(`warn: tee output directory does not exist: ${parentDir} — falling back to passthrough`);
      fileError = true;
    } else {
      // Open in append mode
      writeStream = createWriteStream(outPath, { flags: 'a' });
      writeStream.on('error', (err) => {
        console.error(`warn: failed to open tee output file ${outPath}: ${err.message} — falling back to passthrough`);
        fileError = true;
        writeStream = null;
      });
    }
  } catch (err) {
    console.error(`warn: error setting up tee output: ${err.message} — falling back to passthrough`);
    fileError = true;
  }
}

// Spawn the child process. The worker chain root (worker-exec.ts, WP-5
// 2026-10-19) is spawned NON-detached + windowsHide on win32, so this script
// inherited ONE hidden console and must PASS it down to agy — `detached: true`
// here severed inheritance AT agy, so every console-app descendant of agy
// (its MCP-server children, tool-call children) allocated a FRESH console,
// which Windows 11 delegates to Windows Terminal, intermittently VISIBLE
// (2026-10-19 incident,
// plans/2026-10-19-worker-console-flash-FIX.md §WP-5 verifier E2E: 7 and 11
// windowed pids per run as shipped; ZERO with detached:false).
// windowsHide stays as defense in depth: if no console is ever inherited
// (a detached root reappears upstream), agy gets a hidden fresh one, never a
// window. The tee still drains the pipe below and waits on the child's close.
const child = spawn(cmd, childArgs, {
  detached: false,
  stdio: ['inherit', 'pipe', 'inherit'],
  windowsHide: true,
});

// Pipe child stdout to both process.stdout and the tee file
child.stdout.on('data', (chunk) => {
  // Always passthrough to parent
  process.stdout.write(chunk);

  // Also write to file if tee is active and no error
  if (shouldTee && writeStream && !fileError) {
    writeStream.write(chunk);
  }
});

// Propagate exit code from child
child.on('close', (code) => {
  // Flush and close the write stream before exiting
  if (writeStream && !fileError) {
    writeStream.end(() => {
      process.exit(code ?? 0);
    });
  } else {
    process.exit(code ?? 0);
  }
});

// Handle child spawn errors (e.g., command not found)
child.on('error', (err) => {
  console.error(`Error: failed to spawn child command: ${err.message}`);
  if (writeStream && !fileError) {
    writeStream.end(() => {
      process.exit(1);
    });
  } else {
    process.exit(1);
  }
});
