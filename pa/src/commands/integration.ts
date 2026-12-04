/** `pa integration list|show|add|update|check|remove|sync` (phase 5a, spec §4.7):
 *  the CLI over the integration catalog and install engine. */
import { addIntegration, removeIntegration, updateAllIntegrations, updateIntegration, type IntegrationDeps } from '../lib/integrations/install.js';
import { readCatalog } from '../lib/integrations/catalog.js';
import { packageDir, checkAllIntegrations, checkIntegration, readInstalled } from '../lib/integrations/store.js';
import { summarizeSync, syncStubs } from '../lib/integrations/stubs.js';
import { toPosixPath } from '../lib/integrations/names.js';
import { loadSkill } from '../skills.js';

export interface IntegrationCommandDeps extends IntegrationDeps {
  out?: (line: string) => void;          // default console.log
  err?: (line: string) => void;          // default console.error
}

const USAGE = 'usage: pa integration <list|show|add|update|check|remove|sync> [args]';

type State = 'healthy' | 'unhealthy' | 'installable' | 'orphaned';

function stateOf(hasEntry: boolean, rec: { health: { status: string } } | undefined): State {
  if (!hasEntry) return 'orphaned';
  if (!rec) return 'installable';
  return rec.health.status === 'degraded' ? 'unhealthy' : 'healthy';
}

function cutWithEllipsis(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseFlags(rest: string[], allowed: string[]): { flags: Set<string>; name: string | null } | null {
  const flags = new Set<string>();
  let name: string | null = null;
  for (const arg of rest) {
    if (arg.startsWith('--')) {
      if (!allowed.includes(arg)) return null;
      flags.add(arg);
    } else if (name === null) {
      name = arg;
    } else {
      return null;
    }
  }
  return { flags, name };
}

async function listCommand(
  rest: string[], deps: IntegrationCommandDeps, out: (l: string) => void,
): Promise<number> {
  const parsed = parseFlags(rest, ['--json']);
  if (!parsed || parsed.name) return usageErr(deps);
  const asJson = parsed.flags.has('--json');

  const { entries, problems } = await readCatalog();
  const installed = await readInstalled();
  const orphans = Object.keys(installed.integrations).filter((n) => !entries.some((e) => e.name === n)).sort();

  if (asJson) {
    const jsonEntries = [
      ...entries.map((e) => {
        const rec = installed.integrations[e.name];
        return {
          name: e.name,
          origin: e.origin,
          visibility: e.visibility,
          when_to_use: e.when_to_use,
          state: stateOf(true, rec),
          ref: e.ref,
          installedRef: rec ? rec.ref : null,
          health: rec ? rec.health : null,
        };
      }),
      ...orphans.map((n) => {
        const rec = installed.integrations[n];
        return {
          name: n,
          origin: null,
          visibility: null,
          when_to_use: null,
          state: 'orphaned' as State,
          ref: null,
          installedRef: rec ? rec.ref : null,
          health: rec ? rec.health : null,
        };
      }),
    ];
    out(JSON.stringify({ entries: jsonEntries, problems }));
    return 0;
  }

  if (entries.length === 0 && orphans.length === 0) {
    out('No integrations in the catalog.');
  } else {
    out(`Integrations — ${entries.length} in the catalog, ${Object.keys(installed.integrations).length} installed`);
    for (const e of entries) {
      const rec = installed.integrations[e.name];
      out(`  ${e.name.padEnd(16)} ${stateOf(true, rec).padEnd(12)} ${cutWithEllipsis(e.when_to_use, 90)}`);
    }
    for (const n of orphans) {
      out(`  ${n.padEnd(16)} ${'orphaned'.padEnd(12)} (not in the catalog)`);
    }
    out('Details: pa integration show <name>   Install: pa integration add <name>');
  }
  for (const p of problems) {
    out(`Catalog problem in ${p.file.replace(/\\/g, '/').split('/').pop()}: ${p.errors.join('; ')}`);
  }
  return 0;
}

async function showCommand(
  rest: string[], deps: IntegrationCommandDeps, out: (l: string) => void,
): Promise<number> {
  const parsed = parseFlags(rest, ['--skill', '--json']);
  if (!parsed || !parsed.name) return usageErr(deps);
  const name = parsed.name;
  const wantSkill = parsed.flags.has('--skill');
  const asJson = parsed.flags.has('--json');

  const installed = await readInstalled();
  const rec = installed.integrations[name];

  if (wantSkill) {
    if (!rec) {
      out(`'${name}' is not installed. Install it: pa integration add ${name}`);
      return 1;
    }
    const skill = await loadSkill(rec.skill.name);
    out(skill.prompt);
    return 0;
  }

  const entry = (await readCatalog()).entries.find((e) => e.name === name);
  if (!entry && !rec) {
    out(`Unknown integration '${name}'. See: pa integration list`);
    return 1;
  }

  if (asJson) {
    out(JSON.stringify({ entry: entry ?? null, installed: rec ?? null }));
    return 0;
  }

  const state = stateOf(!!entry, rec);
  out(`${name} — ${entry ? entry.when_to_use : '(not in the catalog)'}`);
  out(`state: ${state}`);
  if (entry) {
    out(`visibility: ${entry.visibility} (tier ${entry.placement_tier})`);
    out(`repo: ${entry.repo}`);
    out(`ref: ${entry.ref}`);
    out(`requires: ${entry.requires.length > 0 ? entry.requires.join(', ') : 'none'}`);
    out(`secrets: ${entry.secrets.length > 0 ? entry.secrets.join(', ') : 'none'}`);
    out(`skill: ${entry.skill.name}`);
    out('');
    out(entry.body);
  }
  if (rec) {
    const pkgPosix = toPosixPath(packageDir(name));
    out('');
    out(`Package: ${pkgPosix}`);
    out(`Adaptation notes: ${pkgPosix}/INTEGRATION.md`);
    out(`Use it: pa integration show ${name} --skill`);
  }
  return 0;
}

async function checkCommand(
  rest: string[], deps: IntegrationCommandDeps, out: (l: string) => void,
): Promise<number> {
  const parsed = parseFlags(rest, []);
  if (!parsed) return usageErr(deps);
  const installed = await readInstalled();
  const names = Object.keys(installed.integrations);

  if (parsed.name) {
    if (!installed.integrations[parsed.name]) {
      out(`'${parsed.name}' is not installed.`);
      return 1;
    }
    const o = await checkIntegration(parsed.name, deps);
    out(`${o.name}: ${o.status === 'healthy' ? 'healthy' : 'unhealthy'} — ${o.detail}`);
    for (const w of o.warnings) out(`  warning: ${w}`);
    return o.status === 'healthy' ? 0 : 1;
  }

  if (names.length === 0) {
    out('No integrations are installed.');
    return 0;
  }
  const outcomes = await checkAllIntegrations(deps);
  let allHealthy = true;
  for (const o of outcomes) {
    if (o.status !== 'healthy') allHealthy = false;
    out(`${o.name}: ${o.status === 'healthy' ? 'healthy' : 'unhealthy'} — ${o.detail}`);
    for (const w of o.warnings) out(`  warning: ${w}`);
  }
  return allHealthy ? 0 : 1;
}

function usageErr(deps: IntegrationCommandDeps): number {
  deps.err?.(USAGE);
  return 2;
}

export async function integrationCommand(args: string[], deps?: IntegrationCommandDeps): Promise<number> {
  const out = deps?.out ?? ((l: string) => console.log(l));
  const err = deps?.err ?? ((l: string) => console.error(l));
  const d: IntegrationCommandDeps = { ...(deps ?? {}), out, err };
  const [verb, ...rest] = args;

  switch (verb) {
    case 'list':
      return listCommand(rest, d, out);

    case 'show':
      return showCommand(rest, d, out);

    case 'add': {
      const parsed = parseFlags(rest, ['--no-adapt']);
      if (!parsed || !parsed.name) return usageErr(d);
      const res = await addIntegration(parsed.name, { adapt: !parsed.flags.has('--no-adapt') }, d);
      for (const line of res.lines) out(line);
      return res.exitCode;
    }

    case 'update': {
      const parsed = parseFlags(rest, ['--all', '--adapt']);
      if (!parsed) return usageErr(d);
      const opts = { adapt: parsed.flags.has('--adapt') };
      const res = parsed.flags.has('--all')
        ? await updateAllIntegrations(opts, d)
        : parsed.name
          ? await updateIntegration(parsed.name, opts, d)
          : null;
      if (!res) return usageErr(d);
      for (const line of res.lines) out(line);
      return res.exitCode;
    }

    case 'check':
      return checkCommand(rest, d, out);

    case 'remove': {
      const parsed = parseFlags(rest, ['--force']);
      if (!parsed || !parsed.name) return usageErr(d);
      const res = await removeIntegration(parsed.name, { force: parsed.flags.has('--force') }, d);
      for (const line of res.lines) out(line);
      return res.exitCode;
    }

    case 'sync': {
      const parsed = parseFlags(rest, []);
      if (!parsed || parsed.name) return usageErr(d);
      const result = await syncStubs();
      out(summarizeSync(result));
      return 0;
    }

    default:
      return usageErr(d);
  }
}
