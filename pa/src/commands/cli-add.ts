import { dirname, join } from 'path';
import { paHome } from '../paths.js';
import { repoRootFromModule } from '../lib/git-root.js';
import {
  answersPath, answersTemplateYaml, appendParityTarget, debuggingRow,
  docsRowPresent, hookEntries, manifestPath, notesHeadingFor, probeBinary, readFleetManifests,
  readParityTargets, removeWorkersBlock, spliceRouterRows, spliceWorkersBlock,
  syncWrapperContent, validateManifest, workersGuideRow, fleetBinDir, fleetDocsDir,
  writeManifest, cliFleetDir,
  hooksSettingsPath, type CliFleetManifest, type ProbeFindings,
} from '../lib/cli-fleet.js';
import { writeFileAtomic } from '../lib/atomic-write.js';
import {
  applyAdditive, list, restore, KeyCollisionError, type CoexistenceCli,
} from '../lib/coexistence.js';

/**
 * `pa cli add <name> [--answers <file>] [--probe-only]` + `pa cli remove <name>`
 * (WP-E1, spec plans/2026-10-30-cli-fleet-SPEC.md; D2: config + hook + MCP
 * edits auto-apply, reversible via `pa cli remove` + `pa coexistence restore`).
 *
 * THE one prompt: without --answers the command writes an answers template and
 * exits 2; with --answers it validates, writes the manifest, and generates
 * every fleet artifact (config splices, sync wrapper, parity target, hooks,
 * MCP, doc rows) plus the paste-lines and the one manual step (live-session bus
 * proof) it cannot do itself. All IO rides CliAddDeps so tests inject.
 */

export interface CliAddDeps {
  exit: (code: number) => void;
  print: (line: string) => void;
  error: (line: string) => void;
  home: () => string;
  readText: (path: string) => Promise<string | null>;
  writeText: (path: string, text: string) => Promise<void>;
  appendText: (path: string, text: string) => Promise<void>;
  ensureDir: (path: string) => Promise<void>;
  unlinkQuiet: (path: string) => Promise<void>;
  execCapture: (cmd: string, timeoutMs: number) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  probe: typeof probeBinary;
  applyHooks: (name: string, entries: Array<{ key: string; value: unknown }>) => Promise<{ added: string[]; error: Error | null }>;
  restoreHooks: (name: string) => Promise<number>;
  paCli: (subcommand: string[]) => Promise<{ ok: boolean; stdout: string }>;
}

function defaultReadText(path: string): Promise<string | null> {
  return import('fs').then((fs) => fs.promises.readFile(path, 'utf8')).catch(() => null);
}

async function defaultApplyHooks(name: string, entries: Array<{ key: string; value: unknown }>): Promise<{ added: string[]; error: Error | null }> {
  try {
    const surface = hooksSettingsPath(name);
    // A fresh CLI's config dir may not exist yet — coexistence's atomic write
    // does not create parents.
    const { mkdir } = await import('fs').then((fs) => fs.promises);
    await mkdir(dirname(surface), { recursive: true }).catch(() => {});
    const result = await applyAdditive(name as CoexistenceCli, surface, entries);
    return { added: result.added, error: null };
  } catch (err) {
    return { added: [], error: err instanceof Error ? err : new Error(String(err)) };
  }
}

async function defaultRestoreHooks(name: string): Promise<number> {
  const surface = hooksSettingsPath(name);
  const rows = await list();
  const mine = rows.filter((r) => r.surface === surface || r.cli === (name as CoexistenceCli));
  let restored = 0;
  for (const row of mine) {
    try {
      const result = await restore(row.id);
      if (result.byteIdentical) restored++;
    } catch {
      // a failed restore is reported in the summary, never thrown
    }
  }
  return restored;
}

async function defaultPaCli(subcommand: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const dist = join(__dirname, '..', 'bin', 'pa.js');
    const { execFile } = await import('child_process');
    return await new Promise((resolve) => {
      execFile(process.execPath, [dist, ...subcommand], { timeout: 30_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve({ ok: !err, stdout: typeof stdout === 'string' ? stdout : '' });
      });
    });
  } catch {
    return { ok: false, stdout: '' };
  }
}

const defaultDeps: CliAddDeps = {
  exit: (code) => process.exit(code),
  print: (line) => console.log(line),
  error: (line) => console.error(line),
  home: () => paHome(),
  readText: defaultReadText,
  writeText: writeFileAtomic,
  appendText: async (path, text) => {
    const fs = await import('fs');
    await fs.promises.appendFile(path, text, 'utf8');
  },
  ensureDir: async (path) => {
    const fs = await import('fs');
    await fs.promises.mkdir(path, { recursive: true });
  },
  unlinkQuiet: async (path) => {
    const fs = await import('fs');
    await fs.promises.unlink(path).catch(() => {});
  },
  execCapture: (cmd, timeoutMs) => runCaptureShell(cmd, timeoutMs),
  probe: probeBinary,
  applyHooks: defaultApplyHooks,
  restoreHooks: defaultRestoreHooks,
  paCli: defaultPaCli,
};

function runCaptureShell(cmd: string, timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return import('child_process').then(({ exec }) => new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' });
    });
  }));
}

let deps: CliAddDeps = defaultDeps;

export function _setDepsForCliAddTest(newDeps: Partial<CliAddDeps>): void {
  deps = { ...defaultDeps, ...newDeps };
}

export function _resetCliAddForTest(): void {
  deps = defaultDeps;
}

function kebabValid(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(name);
}

async function claimRepoPath(relPath: string, note: string): Promise<void> {
  await deps.paCli(['claim', relPath, '--session', 'cli-add', '--note', note]);
}

/** `pa cli add <name> [--answers <file>] [--probe-only]`. */
export async function runCliAddCommand(argv: string[], injected?: Partial<CliAddDeps>): Promise<void> {
  if (injected) _setDepsForCliAddTest(injected);
  try {
    const name = argv.find((a) => !a.startsWith('--'));
    if (!name || !kebabValid(name)) {
      deps.error('usage: pa cli add <name> [--answers <file>] [--probe-only]  (<name>: lowercase kebab)');
      deps.exit(name ? 1 : 2);
      return;
    }
    const home = deps.home();
    const answersIdx = argv.indexOf('--answers');
    const answersFile = answersIdx !== -1 ? argv[answersIdx + 1] : undefined;
    const probeOnly = argv.includes('--probe-only');

    // --probe-only: locate the binary + run version_probe, print findings.
    if (probeOnly) {
      const findings = await deps.probe({ binary: name, version_probe: `${name} --version` });
      printFindings(findings);
      deps.exit(0);
      return;
    }

    // THE one prompt: no --answers => write the template, print its path, exit 2.
    if (!answersFile) {
      const path = answersPath(name, home);
      await deps.ensureDir(cliFleetDir(home));
      await deps.writeText(path, answersTemplateYaml(name));
      deps.print(`answers template written: ${path}`);
      deps.print('fill every value, then re-run:');
      deps.print(`  pa cli add ${name} --answers "${path}"`);
      deps.exit(2);
      return;
    }

    const rawText = await deps.readText(answersFile);
    if (rawText === null) {
      deps.error(`answers file not found: ${answersFile}`);
      deps.exit(1);
      return;
    }
    let raw: unknown;
    try {
      const { parse } = await import('yaml');
      raw = parse(rawText);
    } catch (err) {
      deps.error(`answers file does not parse: ${err instanceof Error ? err.message : String(err)}`);
      deps.exit(1);
      return;
    }
    let manifest: CliFleetManifest;
    try {
      manifest = validateManifest(raw);
    } catch (err) {
      deps.error(err instanceof Error ? err.message : String(err));
      deps.exit(1);
      return;
    }
    if (manifest.name !== name) {
      deps.error(`manifest name '${manifest.name}' does not match the command's '${name}'`);
      deps.exit(1);
      return;
    }

    // Persist the manifest, then generate every fleet artifact from it.
    await writeManifest(manifest, home);

    const ok = await generate(manifest, home);
    deps.exit(ok ? 0 : 1);
  } finally {
    if (injected) _resetCliAddForTest();
  }
}

function printFindings(f: ProbeFindings): void {
  deps.print(`binary    ${f.binary}`);
  deps.print(`found     ${f.found ? 'yes' : 'no'}${f.path ? ` (${f.path})` : ''}`);
  deps.print(`version   ${f.versionOk ? f.version : '(no version output)'}`);
}

/** The generation pipeline (spec WP-E1 step 2 b–g), in order. False = a fatal
 *  step (config read/splice) refused the run. */
async function generate(m: CliFleetManifest, home: string): Promise<boolean> {
  // (a) config.yaml splices — workers block, then router rows when router:true.
  const configPath = join(home, 'config.yaml');
  const configText = await deps.readText(configPath);
  if (configText === null) {
    deps.error(`config not found: ${configPath}`);
    return false;
  }
  let spliced: string;
  try {
    spliced = spliceWorkersBlock(configText, m);
    spliced = spliceRouterRows(spliced, m);
  } catch (err) {
    deps.error(`config splice refused: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  await deps.writeText(configPath, spliced);
  deps.print(`config    workers block + router rows spliced into ${configPath}`);

  // (b) sync wrapper (devin-sync convention).
  let scriptPath = '';
  try {
    const repoRoot = await repoRootFromModule(__filename);
    scriptPath = join(repoRoot, 'pa', 'scripts', 'sync_cli_parity.py');
  } catch {
    scriptPath = 'sync_cli_parity.py';
  }
  const wrapperPath = join(fleetBinDir(), `${m.name}-sync.cmd`);
  await deps.writeText(wrapperPath, syncWrapperContent(m.name, 'python', scriptPath));
  deps.print(`wrapper   ${wrapperPath} (calls sync_cli_parity.py --apply ${m.name})`);

  // (c) parity data-target for the WP-E2 reader.
  await appendParityTarget({ name: m.name, agents_md: m.agents_md, notes_heading: notesHeadingFor(m.name) }, home);
  deps.print(`parity    data-target appended to cli-parity-targets.json`);

  // (d) hooks (claude payload shape only) — additive, never overwrite.
  if (m.hook_events.payload_shape === 'claude') {
    const entries = hookEntries(m);
    const result = await deps.applyHooks(m.name, entries);
    if (result.error !== null) {
      if (result.error instanceof KeyCollisionError) {
        deps.print(`hooks     SKIPPED — existing keys in ${hooksSettingsPath(m.name)}; add by hand or pa coexistence restore first`);
      } else {
        deps.print(`hooks     FAILED — ${result.error.message}`);
      }
    } else {
      deps.print(`hooks     added: ${result.added.join(', ')}`);
    }
  } else {
    deps.print(`hooks     skipped (payload_shape ${m.hook_events.payload_shape} is not claude)`);
  }

  // (e) MCP — best-effort (D7: attempt, report, never gate).
  if (m.mcp !== null && m.mcp.command.length > 0) {
    const r = await deps.execCapture(m.mcp.command, 60_000);
    deps.print(`mcp       ${r.ok ? 'registered' : `FAILED (non-fatal): ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] ?? ''}`}`);
  } else {
    deps.print('mcp       skipped (no command in the manifest)');
  }

  // (f) doc rows — repo files, claimed before the write, idempotent.
  const docsDir = fleetDocsDir();
  for (const [file, row] of [['WORKERS_GUIDE.md', workersGuideRow(m)], ['DEBUGGING.md', debuggingRow(m)]] as const) {
    const path = join(docsDir, file);
    const text = await deps.readText(path);
    if (text === null) {
      deps.print(`docs      ${file} not found — row not appended`);
      continue;
    }
    if (docsRowPresent(text, m.name)) {
      deps.print(`docs      ${file} already carries a ${m.name} row — skipped`);
      continue;
    }
    const isRepoDocs = docsDir === join(__dirname, '..', '..', '..', 'docs');
    if (isRepoDocs) await claimRepoPath(`docs/${file}`, `pa cli add ${m.name}`);
    await deps.appendText(path, `\n${row}\n`);
    deps.print(`docs      ${file} row appended`);
  }

  // (g) smoke — the new worker row must probe via `pa workers`, and the doctor
  // must render it. Best-effort: a failure is reported, never fatal.
  const workers = await deps.paCli(['workers']);
  deps.print(`smoke     pa workers ${workers.ok ? 'ran' : 'FAILED (non-fatal)'} — verify the ${m.name} row probes available`);
  const doctor = await deps.paCli(['doctor', '--json']);
  if (doctor.ok) {
    try {
      const parsed = JSON.parse(doctor.stdout) as { workers?: Array<{ name: string; available: boolean }> };
      const row = (parsed.workers ?? []).find((w) => w.name === m.name);
      deps.print(`smoke     pa doctor workers row: ${row ? (row.available ? 'available' : 'unavailable') : 'MISSING'}`);
    } catch {
      deps.print('smoke     pa doctor output did not parse (non-fatal)');
    }
  }

  // Paste-lines + the one manual step (bus event vocabulary cannot be
  // invented — agy 1.2.4 lesson, cli-onboarding §B).
  deps.print('');
  deps.print('Paste by hand (brain files are single-writer):');
  deps.print(`  AGENTS.md bullet — ${m.name}: worker via \`${m.binary}\` shim; rate-limit source: config patterns${m.reset_parser ? ` + ${m.reset_parser} parser` : ''}.`);
  deps.print(`  pa/docs/bus.md row — ${m.name}: delivery arm ${m.delivery.arm}${m.delivery.listener_flag ? ` (listener \`${m.delivery.listener_flag}\`)` : ''}.`);
  deps.print('');
  deps.print('One manual step remains: launch a live session and prove the bus registry entry —');
  deps.print(`  \`pa bus registry\` must show ${m.name}@<repo>#<n> with a live pid, and \`pa bus whoami\` inside the session must return it.`);
  deps.print(`Manifest: ${manifestPath(m.name, home)} — remove everything with \`pa cli remove ${m.name}\`.`);
  return true;
}

/** `pa cli remove <name>` — reverse the config splice, restore hook edits,
 *  delete the manifest + sync wrapper. */
export async function runCliRemoveCommand(argv: string[], injected?: Partial<CliAddDeps>): Promise<void> {
  if (injected) _setDepsForCliAddTest(injected);
  try {
    const name = argv.find((a) => !a.startsWith('--'));
    if (!name || !kebabValid(name)) {
      deps.error('usage: pa cli remove <name>');
      deps.exit(2);
      return;
    }
    const home = deps.home();
    const manifests = await readFleetManifests(home);
    const manifest = manifests.find((m) => m.name === name);
    if (!manifest) {
      deps.error(`no cli-fleet manifest for '${name}' (${manifestPath(name, home)})`);
      deps.exit(1);
      return;
    }

    // (a) reverse the config splice.
    const configPath = join(home, 'config.yaml');
    const configText = await deps.readText(configPath);
    if (configText !== null) {
      try {
        await deps.writeText(configPath, removeWorkersBlock(configText, name));
        deps.print(`config    ${name} worker row removed from ${configPath} (router rows stay — edit by hand if unwanted)`);
      } catch (err) {
        deps.print(`config    NOT removed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // hooks: coexistence restore for every row this add wrote.
    const restored = await deps.restoreHooks(name);
    deps.print(`hooks     ${restored} coexistence row(s) restored`);

    // manifest + wrapper.
    await deps.unlinkQuiet(manifestPath(name, home));
    await deps.unlinkQuiet(join(fleetBinDir(), `${name}-sync.cmd`));
    deps.print(`removed   manifest + ${name}-sync.cmd wrapper`);
    deps.print(`parity target for '${name}' left in place; remove it from cli-parity-targets.json if unwanted.`);
    deps.exit(0);
  } finally {
    if (injected) _resetCliAddForTest();
  }
}

/** Entry used by bin/pa.ts: `pa cli add|remove ...`. */
export async function runCliCommand(argv: string[], injected?: Partial<CliAddDeps>): Promise<void> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === 'add') return runCliAddCommand(rest, injected);
  if (sub === 'remove') return runCliRemoveCommand(rest, injected);
  deps.print('usage: pa cli add <name> [--answers <file>] [--probe-only] | pa cli remove <name>');
  deps.exit(sub === undefined ? 2 : 1);
}
