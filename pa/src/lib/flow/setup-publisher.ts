/** `pa flow setup-publisher` (build-spec 2.5): idempotent bare clone of the public repo at
 *  `flow.publisher_clone`, remotes per section 1 and the publisher pre-push hook. */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { gitOut, runGit, scriptsDir, type FlowContext } from './run-git.js';

export interface SetupResult { line: string; code: number }

export function setupPublisher(ctx: FlowContext): SetupResult {
  const { refs, flow } = ctx;
  const fail = (why: string): SetupResult => ({ line: `FLOW SETUP-PUBLISHER FAILED reason=${why}`, code: 1 });
  const gd = flow.publisher_clone;
  if (!gd) return fail('no-publisher-clone-configured');
  if (!flow.publisher_push_url) return fail('no-publisher-push-url');
  const pubUrl = runGit(['remote', 'get-url', refs.public_remote], { cwd: ctx.trunk });
  const privUrl = runGit(['remote', 'get-url', refs.private_remote], { cwd: ctx.trunk });
  if (pubUrl.code !== 0 || privUrl.code !== 0) return fail('trunk-remotes-missing');
  const hookSrc = join(scriptsDir(), 'git-hooks', 'publisher-pre-push');
  if (!existsSync(hookSrc)) return fail('hook-source-missing');

  if (!existsSync(join(gd, 'HEAD'))) {
    mkdirSync(dirname(gd), { recursive: true });
    const c = runGit(['clone', '--quiet', '--bare', pubUrl.stdout.trim(), gd], { cwd: dirname(gd) });
    if (c.code !== 0) return fail('clone-failed');
    if (refs.public_remote !== 'origin') {
      const r = runGit(['remote', 'rename', 'origin', refs.public_remote], { gitDir: gd });
      if (r.code !== 0) return fail('remote-rename-failed');
    }
  }
  const setRemote = (name: string, url: string): boolean => {
    const has = runGit(['remote', 'get-url', name], { gitDir: gd }).code === 0;
    return runGit(has ? ['remote', 'set-url', name, url] : ['remote', 'add', name, url], { gitDir: gd }).code === 0;
  };
  if (!setRemote(refs.public_remote, pubUrl.stdout.trim())) return fail('remote-public-failed');
  if (!setRemote(refs.private_remote, privUrl.stdout.trim())) return fail('remote-private-failed');
  if (runGit(['remote', 'set-url', '--push', refs.public_remote, flow.publisher_push_url], { gitDir: gd }).code !== 0) return fail('push-url-failed');
  if (flow.public_identity) {
    gitOut(['config', 'user.name', flow.public_identity.name], { gitDir: gd });
    gitOut(['config', 'user.email', flow.public_identity.email], { gitDir: gd });
  }
  mkdirSync(join(gd, 'hooks'), { recursive: true });
  const hook = join(gd, 'hooks', 'pre-push');
  copyFileSync(hookSrc, hook);
  chmodSync(hook, 0o755);
  // The hook must run even when a global or system `core.hooksPath` points elsewhere.
  if (runGit(['config', 'core.hooksPath', join(gd, 'hooks')], { gitDir: gd }).code !== 0) return fail('hooks-path-failed');
  return { line: `FLOW SETUP-PUBLISHER OK path=${gd}`, code: 0 };
}
