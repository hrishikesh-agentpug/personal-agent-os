import { join } from 'path';
import { paHome } from '../paths.js';
import { loadConfig } from '../config.js';
import {
  ensureBrowserChrome,
  openMemberProfile,
  stopBrowserChrome,
  DEFAULT_BROWSER_CDP_PORT,
  type EnsureBrowserChromeOptions,
  type BrowserChromeHandle,
  type OpenMemberProfileOptions,
  type MemberProfileResult,
} from '../lib/browser-launcher.js';
import { isMemberRole, MEMBER_REFUSAL_TEXT } from '../lib/member-gate.js';
import { memberTenantId } from '../lib/member-scope.js';
import { log } from '../lib/log.js';

/** Test seams for the member branch (member capabilities wave, 2026-11-30). */
export interface BrowserEnsureDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  ensure?: (opts: EnsureBrowserChromeOptions) => Promise<BrowserChromeHandle>;
  openProfile?: (opts: OpenMemberProfileOptions) => Promise<MemberProfileResult>;
  loadConfigFn?: () => Promise<{ browser?: { cdp_port?: number } }>;
}

/**
 * `pa browser ensure [--headed|--headless] [--port N]` — launch or attach PA's
 * CDP Chrome and print the handle as JSON on stdout. This is the task-lane
 * entry point (AI-246 v4): workers call it before their first browser action,
 * no dispatch pre-injects a CDP endpoint any more (the bot that did is gone; workers' browser tool probes the port), and the
 * port probe makes the call idempotent — a second ensure reuses the first's
 * Chrome. Chrome persists after the command exits (detached + unref'd); the
 * credential profile accumulates across tasks.
 *
 * The command NEVER takes the `skill-exclusive:browser-session` blackboard
 * lock (spec S1: a CLI that exits stops heartbeating and the row goes stale
 * within ~13 min anyway). The lock stays owned by `pa run`; ensure only reads
 * it to refuse a mode-mismatch relaunch while a run is live.
 *
 * Exit codes: 0 success, 1 failure, 2 argument parse error.
 * On failure a {"ok":false,"error":...} line is printed so stdout stays
 * JSON-parseable either way.
 */
export async function browserEnsureCommand(args: string[] = [], deps: BrowserEnsureDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  if (isMemberRole(env)) { await memberBrowserEnsure(args, deps, env); return; }
  if (args.includes('--headed') && args.includes('--headless')) {
    console.error('Usage: pa browser ensure [--headed|--headless] [--port N]');
    process.exitCode = 2;
    return;
  }
  const mode: 'headed' | 'headless' = args.includes('--headless') ? 'headless' : 'headed';

  let portOverride: number | undefined;
  const portIdx = args.indexOf('--port');
  if (portIdx !== -1) {
    const n = parseInt(args[portIdx + 1] ?? '', 10);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      console.error('Error: --port requires a valid port number (1024-65535)');
      process.exitCode = 2;
      return;
    }
    portOverride = n;
  }

  // Config supplies the default port; a missing/broken config only fails the
  // command when no explicit --port was given.
  let configPort: number | undefined;
  try {
    configPort = (await loadConfig()).browser?.cdp_port;
  } catch (err) {
    if (portOverride === undefined) throw err;
  }
  const port = portOverride ?? configPort ?? DEFAULT_BROWSER_CDP_PORT;

  try {
    const handle = await ensureBrowserChrome({
      port,
      profileDir: join(paHome(), 'browser-profile'),
      mode,
    });
    console.log(JSON.stringify({
      ok: true,
      endpoint: handle.endpoint,
      port: handle.port,
      pid: handle.pid ?? null,
      mode: handle.mode,
      startedByUs: handle.startedByUs,
      modeOverride: handle.modeOverride === true,
    }));
  } catch (err: any) {
    console.log(JSON.stringify({ ok: false, error: err?.message ?? String(err) }));
    process.exitCode = 1;
  }
}

/** True for hosts a member must not open: localhost, loopback, unspecified,
 *  RFC1918 private and link-local addresses (URL.hostname keeps IPv6 in brackets). */
function isLocalOrPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '[::1]' || h === '[::]') return true;
  if (h.startsWith('[::ffff:')) return true; // IPv4-mapped IPv6
  if (h.startsWith('[fc') || h.startsWith('[fd')) return true; // fc00::/7
  if (/^\[fe[89ab]/.test(h)) return true; // fe80::/10
  if (h.endsWith('.local')) return true;
  if (!h.includes('.') && !h.startsWith('[')) return true; // single-label name
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 0 || a === 10 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

/** `pa browser ensure` for a member account: her own Chrome profile inside the
 *  shared PA Chrome, never a relaunch, never another port. Prints one JSON line
 *  {ok, profile, port, tabs:[{targetId,url,title}]} or {ok:false,error}. */
async function memberBrowserEnsure(
  args: string[],
  deps: BrowserEnsureDeps,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Promise<void> {
  const tenantId = memberTenantId(env);
  if (args.includes('--port') || tenantId === undefined) {
    console.error(MEMBER_REFUSAL_TEXT);
    process.exitCode = 2;
    return;
  }
  let openUrl: string | undefined;
  const openIdx = args.indexOf('--open');
  if (openIdx !== -1) {
    const raw = args[openIdx + 1] ?? '';
    let okUrl = false;
    try {
      const u = new URL(raw);
      okUrl = (u.protocol === 'https:' || u.protocol === 'http:') && !isLocalOrPrivateHost(u.hostname);
    } catch {
      okUrl = false;
    }
    if (!okUrl) {
      console.error('Error: --open takes a web address that starts with https:// or http://');
      process.exitCode = 2;
      return;
    }
    openUrl = raw;
  }
  let configPort: number | undefined;
  try {
    configPort = (await (deps.loadConfigFn ?? loadConfig)()).browser?.cdp_port;
  } catch {
    configPort = undefined;
  }
  const port = configPort ?? DEFAULT_BROWSER_CDP_PORT;
  const profileDir = join(paHome(), 'browser-profile');
  try {
    const handle = await (deps.ensure ?? ensureBrowserChrome)({ port, profileDir, mode: 'headed', noRelaunch: true });
    if (handle.mode !== 'headed') {
      console.log(JSON.stringify({ ok: false, error: 'The shared browser is running without a window right now; try again in a few minutes.' }));
      process.exitCode = 1;
      return;
    }
    const prof = await (deps.openProfile ?? openMemberProfile)({ port, profileDir, tenantId, ...(openUrl ? { openUrl } : {}) });
    console.log(JSON.stringify({ ok: true, profile: prof.profileDirectory, port, tabs: prof.tabs }));
  } catch (err: any) {
    log('warn', 'browser', 'member browser ensure failed', { error: err?.message ?? String(err) });
    console.log(JSON.stringify({ ok: false, error: "This account's browser could not be opened right now; try once more, then tell the person." }));
    process.exitCode = 1;
  }
}

/**
 * `pa browser stop` — kill the Chrome recorded in ~/.pa/browser-chrome.pid
 * (PID tree only, never by image name — D6) and print {"ok":true,"killed":[pids]}.
 * Chrome normally persists across tasks; this is the manual teardown for
 * freeing the port / resetting the profile session.
 */
export async function browserStopCommand(): Promise<void> {
  const killed = await stopBrowserChrome();
  console.log(JSON.stringify({ ok: true, killed }));
}
