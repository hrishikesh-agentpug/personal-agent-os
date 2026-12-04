import { readFile, readdir, stat } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import { parse as parseYaml } from 'yaml';
import { skillsDir, paHome, integrationsDir } from './paths.js';
import { REQUIRE_INTEGRATION_RE, toPosixPath } from './lib/integrations/names.js';
import { DEFAULT_TIMEOUT, DEFAULT_IDLE_TIMEOUT, MAX_IDLE_DEADLINE_HOURS } from './types.js';
import type { Skill, SkillFrontmatter } from './types.js';
import { frameworkRootSync, profileRootSync } from './lib/roots.js';

export function parseFrontmatter(content: string): { meta: Record<string, any>; body: string } {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('---')) {
    return { meta: {}, body: content };
  }

  const end = trimmed.indexOf('\n---', 3);
  if (end === -1) {
    return { meta: {}, body: content };
  }

  const yamlBlock = trimmed.slice(3, end).trim();
  const body = trimmed.slice(end + 4).trim();
  const meta = parseYaml(yamlBlock) || {};
  return { meta, body };
}

/**
 * Interpolate ${VAR_NAME} references against process.env. If a referenced env
 * var is unset, leaves the literal `${VAR_NAME}` in place so the error surfaces
 * (rather than silently mis-routing to an empty string).
 *
 * ${PA_HOME} is special-cased to paHome() rather than a raw process.env.PA_HOME
 * read: paHome() defaults to homedir()+'.pa' internally when the env var is
 * unset, but that default is never written back to process.env — so a user
 * relying on the implicit default (the common case) would see "${PA_HOME}"
 * left un-interpolated in any skill's cwd/cmd, not silently resolved to the
 * right directory (2026-07-10, fresh-install dry-run finding B).
 *
 * ${PA_INTEGRATIONS} is special-cased to integrationsDir() in forward-slash form.
 *
 * ${PA_FRAMEWORK_ROOT} uses the env value when set (back-compat), else the derived
 * frameworkRootSync(); ${PA_PROFILE_ROOT} is profileRootSync() (equals the framework
 * root in single mode). Neither is ever left as a literal.
 *
 * Applied to: cwd, cmd. NOT applied to: secrets[] array entries (those are
 * env-var NAMES, not values), body content, other fields — operator_output is
 * a bare boolean with no interpolated values (WP-04).
 */
export function interpolate(s: string | undefined): string | undefined {
  if (typeof s !== 'string') return s;
  return s.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, k) => {
    if (k === 'PA_INTEGRATIONS') return toPosixPath(integrationsDir());
    if (k === 'PA_HOME') return paHome();
    if (k === 'PA_FRAMEWORK_ROOT') return process.env.PA_FRAMEWORK_ROOT || frameworkRootSync();
    if (k === 'PA_PROFILE_ROOT') return profileRootSync();
    return process.env[k] ?? `\${${k}}`;
  });
}

/** The ONE body-interpolated variable (phase-5 integrations layer): ${PA_INTEGRATIONS} becomes
 *  the forward-slash integrations directory. No other ${VAR} in a body is touched — a body
 *  must never pull an environment value (or a secret) into a prompt. */
export function interpolateBody(body: string): string {
  return body.split('${PA_INTEGRATIONS}').join(toPosixPath(integrationsDir()));
}

export function normalizeRequires(raw: unknown, skillName: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of list) {
    const s = String(item).trim();
    if (REQUIRE_INTEGRATION_RE.test(s)) out.push(s);
    else console.warn(`[skills] ${skillName}: ignoring requires entry '${s}' — skill frontmatter accepts only integration:<name>`);
  }
  return out.length > 0 ? out : undefined;
}

function resolvePath(p: string): string {
  if (p.startsWith('~')) {
    return join(homedir(), p.slice(1));
  }
  return p;
}

function parseIdleDeadlineHours(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= MAX_IDLE_DEADLINE_HOURS ? n : undefined;
}
function parseHolds(v: unknown): string[] | undefined {
  const arr = typeof v === 'string' ? [v] : Array.isArray(v) ? v : undefined;
  if (!arr) return undefined;
  const out = arr.map((x) => String(x).trim()).filter((s) => s.length > 0);
  return out.length > 0 ? out : undefined;
}

/** Unified-routing-brain WP-A7 (S21/S22): `worker_pin` accepts exactly
 *  'hard' | 'hint'. Anything else warns and drops — the config-level
 *  `worker_pin: <name>` key makes `worker_pin: agy` a likely slip, and a
 *  silently-dropped pin is worse than a loud one. A hard pin with no
 *  `worker:` names nothing, so it warns and drops too. */
export function parseWorkerPin(raw: unknown, worker: unknown, skillName: string): 'hard' | 'hint' | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = String(raw).trim().toLowerCase();
  if (v !== 'hard' && v !== 'hint') {
    console.warn(`[skills] ${skillName}: ignoring worker_pin '${String(raw)}' — must be 'hard' or 'hint' (name the worker itself in worker:)`);
    return undefined;
  }
  if (v === 'hard' && !(typeof worker === 'string' && worker.trim() !== '')) {
    console.warn(`[skills] ${skillName}: ignoring worker_pin: hard — it needs a worker: to pin`);
    return undefined;
  }
  return v === 'hard' ? 'hard' : 'hint';
}

export async function loadSkill(name: string): Promise<Skill> {
  // Validate skill name — prevent path traversal
  if (!name || /[\/\\]|\.\./.test(name)) {
    throw new Error(`Invalid skill name: '${name}'`);
  }
  const skillPath = join(skillsDir(), name, 'skill.md');
  let raw: string;
  try {
    raw = await readFile(skillPath, 'utf8');
  } catch {
    throw new Error(`Skill '${name}' not found at ${skillPath}`);
  }

  const { meta, body } = parseFrontmatter(raw);

  // operator_output (WP-04, 2026-11-14): a bare boolean delivery declaration —
  // the destination is the deployment's default pwa conversation, decided at
  // delivery time by run.ts's card arm, never in frontmatter. Accept
  // `true`/`"true"`; anything else warns and is IGNORED — a garbage value is
  // never a delivery declaration. An old-style `telegram_output` object is
  // RETIRED: it parses NO declaration (warn + nothing delivered, never a
  // fallback to the old destination).
  let operatorOutput: boolean | undefined;
  if (meta.operator_output !== undefined && meta.operator_output !== null && meta.operator_output !== false) {
    const normalized = typeof meta.operator_output === 'string'
      ? meta.operator_output.trim().toLowerCase()
      : meta.operator_output;
    if (normalized === true || normalized === 'true') {
      operatorOutput = true;
    } else {
      console.warn(`[skills] ${name}: ignoring operator_output '${String(meta.operator_output)}' — must be true`);
    }
  }
  if (meta.telegram_output) {
    console.warn(`[skills] ${name}: telegram_output is retired (WP-04) — declare operator_output: true instead; this skill delivers NOTHING until it is re-declared`);
  }

  // operator_output_receipts (card-noise Fix A, 2026-11-17): a receipt-suppression
  // modifier on operator_output — 'never' means the skill's success output is NEVER
  // delivered as a card (run.ts's delivery arm skips the send); failure paging, the
  // run record and console output are unchanged. Accept only 'never' (string-form
  // tolerated); anything else warns and is IGNORED — a garbage value must not
  // silently change delivery semantics.
  let operatorOutputReceipts: 'never' | undefined;
  if (meta.operator_output_receipts !== undefined && meta.operator_output_receipts !== null) {
    const normalized = typeof meta.operator_output_receipts === 'string'
      ? meta.operator_output_receipts.trim().toLowerCase()
      : meta.operator_output_receipts;
    if (normalized === 'never') {
      operatorOutputReceipts = 'never';
    } else {
      console.warn(`[skills] ${name}: ignoring operator_output_receipts '${String(meta.operator_output_receipts)}' — must be 'never'`);
    }
  }

  // cwd and cmd support ${VAR} interpolation against process.env (Cat J).
  // Resolution order: interpolate first, then resolvePath() expands "~".
  const cwdInterp = interpolate(meta.cwd);
  const idleDeadlineHours = parseIdleDeadlineHours(meta.idle_deadline_hours);
  const holds = parseHolds(meta.holds);
  const requires = normalizeRequires(meta.requires, name);
  const workerPin = parseWorkerPin(meta.worker_pin, meta.worker, name);
  const frontmatter: SkillFrontmatter = {
    cron: meta.cron,
    on_missed: meta.on_missed || 'latest',
    cwd: cwdInterp ? resolvePath(cwdInterp) : undefined,
    secrets: meta.secrets,
    timeout: meta.timeout || DEFAULT_TIMEOUT,
    idle_timeout: meta.idle_timeout || DEFAULT_IDLE_TIMEOUT,
    trigger_description: meta.trigger_description,
    description: meta.description,
    inject_triggers: !!meta.inject_triggers,
    worker: meta.worker,
    ...(workerPin !== undefined ? { worker_pin: workerPin } : {}),
    cmd: interpolate(meta.cmd),
    topic: meta.topic || meta.queue || (meta.priority === 'high' ? 'reminders' : 'default'),
    ...(operatorOutput !== undefined ? { operator_output: operatorOutput } : {}),
    ...(operatorOutputReceipts !== undefined ? { operator_output_receipts: operatorOutputReceipts } : {}),
    no_fallback: typeof meta.no_fallback === 'string'
      ? String(meta.no_fallback).toLowerCase() === 'true'
      : !!meta.no_fallback,
    strict_output: typeof meta.strict_output === 'string'
      ? String(meta.strict_output).toLowerCase() === 'true'
      : !!meta.strict_output,
    worktree_cwd: typeof meta.worktree_cwd === 'string'
      ? String(meta.worktree_cwd).toLowerCase() === 'true'
      : !!meta.worktree_cwd,
    critical: !!meta.critical,
    worker_args: Array.isArray(meta.worker_args)
      ? meta.worker_args.map((a: unknown) => String(a))
      : undefined,
    exclusive_resource: meta.exclusive_resource,
    cost_tier: meta.cost_tier || 'anytime',
    ...(meta.run_when === 'idle' ? { run_when: 'idle' as const } : {}),
    ...(idleDeadlineHours !== undefined ? { idle_deadline_hours: idleDeadlineHours } : {}),
    ...(holds !== undefined ? { holds } : {}),
    ...(requires ? { requires } : {}),
    ...(meta.inbox_delivery !== undefined
      ? {
          inbox_delivery: typeof meta.inbox_delivery === 'string'
            ? String(meta.inbox_delivery).toLowerCase() === 'true'
            : !!meta.inbox_delivery,
        }
      : {}),
  };

  return { name, path: skillPath, frontmatter, prompt: interpolateBody(body) };
}

export async function listSkills(): Promise<Skill[]> {
  const dir = skillsDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const skills: Skill[] = [];
  for (const entry of entries) {
    const entryPath = join(dir, entry);
    try {
      const s = await stat(entryPath);
      if (!s.isDirectory()) continue;
      const skill = await loadSkill(entry);
      skills.push(skill);
    } catch {
      // Skip invalid skill directories
    }
  }

  return skills;
}
