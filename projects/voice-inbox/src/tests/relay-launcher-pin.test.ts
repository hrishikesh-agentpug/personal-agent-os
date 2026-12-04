// Profiles phase 1, WP-02 — the relay poller launcher pins this install's
// sync-time PA_HOME into the launched child (audit #14 sweep, forced — no
// If-guard). The generated VBS is asserted directly off the REAL generator in
// scripts/relay_setup.mjs (imported dynamically: a static .mjs import breaks
// this package's TS compile), and the source pins hold the caller contract:
// relay_setup.mjs passes its own paHome() as the 4th argument and gains NO pa
// import (the script must stay standalone).
//
// Can-fail: pre-fix the generator takes 3 params and emits no pin line, so
// every generated-VBS assert here goes red against the unedited script.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

// From dist/tests/<file>.js the script sits at ../../scripts/relay_setup.mjs
// relative to the vi package root (tsconfig rootDir: ./src, dist is flat).
const SCRIPT_PATH = fileURLToPath(
  new URL('../../scripts/relay_setup.mjs', import.meta.url)
);

async function loadSetup(): Promise<{
  buildRelayPollerLauncherVbs: (
    pkgDir: string,
    ps1Path: string,
    lockPath: string,
    paHomePath: string
  ) => string;
}> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as unknown as {
    buildRelayPollerLauncherVbs: (
      pkgDir: string,
      ps1Path: string,
      lockPath: string,
      paHomePath: string
    ) => string;
  };
}

describe('relay poller launcher PA_HOME pin (profiles phase 1 WP-02)', () => {
  it('generated VBS carries the FORCED pin, before the powershell Run line', async () => {
    const { buildRelayPollerLauncherVbs } = await loadSetup();
    const vbs = buildRelayPollerLauncherVbs(
      'D:/x/pkg',
      'D:/x/pkg/scripts/relay_start.ps1',
      'C:/wt/tmp/pahome-wp02/voice-inbox/relay-poller.lock',
      'C:/wt/tmp/pahome-wp02'
    );
    assert.ok(
      vbs.includes('env("PA_HOME") = "C:/wt/tmp/pahome-wp02"'),
      'forced pin line missing from the generated VBS'
    );
    assert.doesNotMatch(
      vbs,
      /If\s+env\("PA_HOME"\)/,
      'the pin must be FORCED — an If-guard would let a foreign/empty ambient PA_HOME through'
    );
    const pinIdx = vbs.indexOf('env("PA_HOME") = "C:/wt/tmp/pahome-wp02"');
    const runIdx = vbs.indexOf('shell.Run "powershell.exe');
    assert.ok(runIdx !== -1, 'expected a powershell Run line');
    assert.ok(
      pinIdx !== -1 && pinIdx < runIdx,
      'the pin must be set BEFORE the poller is launched'
    );
  });

  it('quote-doubles a quote-carrying home', async () => {
    const { buildRelayPollerLauncherVbs } = await loadSetup();
    const vbs = buildRelayPollerLauncherVbs(
      'D:/x/pkg',
      'D:/x/pkg/scripts/relay_start.ps1',
      'C:/wt/tmp/pa"home/relay-poller.lock',
      'C:/wt/tmp/pa"home'
    );
    assert.ok(
      vbs.includes('env("PA_HOME") = "C:/wt/tmp/pa""home"'),
      'embedded double quotes must be doubled (VBScript string-escape discipline)'
    );
    assert.doesNotMatch(vbs, /env\("PA_HOME"\) = "[^"]*"home"/);
  });

  it('source pins: pin comment present, caller passes paHome() 4th, no pa import', () => {
    const src = readFileSync(SCRIPT_PATH, 'utf8');
    assert.ok(
      src.includes("Pins this install's PA_HOME"),
      'the generator source must carry the pin comment'
    );
    assert.match(
      src,
      /buildRelayPollerLauncherVbs\(PKG_DIR, ps1Path, lockPath, paHome\(\)\)/,
      'the live caller must pass its own paHome() as the 4th argument'
    );
    const importLines = src
      .split(/\r?\n/)
      .filter((l) => /^\s*import[\s{]/.test(l) || /import\(/.test(l));
    assert.ok(importLines.length > 0, 'expected to find the import block');
    for (const line of importLines) {
      assert.ok(
        !/pa\/dist|['"]pa['"]|\.\.\/\.\.\/pa/.test(line),
        `relay_setup.mjs must stay standalone — no pa import: ${line.trim()}`
      );
    }
  });
});
