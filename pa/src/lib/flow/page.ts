/** The only page function of the flow (build-spec 2.12): `pa notify --subject <S> --body-file <f> --severity
 *  <v> --dedup-key <k>`. `PA_FLOW_NOTIFY_CMD` (a shell command string; tests) replaces `pa notify`; the same
 *  arguments are appended. The body names the check, the night, the reason key, locations only (never matched
 *  text) and the log path: callers must not pass anything else. */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export interface PageArgs {
  subject: string;
  body: string;
  severity?: 'error' | 'info' | 'warn';
  dedupKey: string;
}

const shq = (s: string): string => (process.platform === 'win32' ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`);

/** Sends one page; true when the command exited 0. Never throws. */
export function page(a: PageArgs): boolean {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'flow-page-'));
    const bodyFile = join(dir, 'body.txt');
    writeFileSync(bodyFile, a.body);
    const severity = a.severity ?? 'error';
    const tail = ['--subject', a.subject, '--body-file', bodyFile, '--severity', severity, '--dedup-key', a.dedupKey];
    // An error page is minted as a failed card: the only kind of new card the phone rings for.
    if (severity === 'error') tail.push('--failed');
    const custom = process.env.PA_FLOW_NOTIFY_CMD;
    let r;
    if (custom && custom.trim() !== '') {
      r = spawnSync(`${custom} ${tail.map(shq).join(' ')}`, { shell: true, stdio: 'ignore', windowsHide: true, timeout: 120_000 });
    } else {
      const cli = process.argv[1] && /pa\.js$/.test(process.argv[1]) ? [process.execPath, [process.argv[1], 'notify', ...tail]] as const : (['pa', ['notify', ...tail]] as const);
      r = spawnSync(cli[0], [...cli[1]], { stdio: 'ignore', windowsHide: true, timeout: 120_000, shell: cli[0] === 'pa' && process.platform === 'win32' });
    }
    return r.status === 0;
  } catch {
    return false;
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
  }
}
