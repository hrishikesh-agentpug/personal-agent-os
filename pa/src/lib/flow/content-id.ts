/** The content id of a commit (build-spec 2.2): the strict guard's `blobs_sha256`, the sha256 of the sorted
 *  `path<TAB>blob-id` lines of `git ls-tree -r <commit>`, joined by `\n` with a trailing `\n`
 *  (`pre-push-pii-guard`, `strict_read_tree`). */
import { createHash } from 'crypto';
import { runGit, GitError, type GitResult } from './run-git.js';

export function contentIdOfLsTree(lsTreeZ: string): string {
  const rows: Buffer[] = [];
  for (const e of lsTreeZ.split('\0')) {
    if (e === '') continue;
    const tab = e.indexOf('\t');
    const blob = e.slice(0, tab).split(' ')[2];
    rows.push(Buffer.from(`${e.slice(tab + 1)}\t${blob}`, 'utf8'));
  }
  rows.sort(Buffer.compare); // UTF-8 byte order equals code-point order, as the guard's string sort
  const h = createHash('sha256');
  h.update(Buffer.concat(rows.flatMap((r, i) => (i === 0 ? [r] : [Buffer.from('\n'), r]))));
  h.update('\n');
  return h.digest('hex');
}

export function contentId(repo: { gitDir?: string; cwd?: string }, rev: string): string {
  const r: GitResult = runGit(['ls-tree', '-r', '-z', rev], repo);
  if (r.code !== 0) throw new GitError(['ls-tree'], r);
  return contentIdOfLsTree(r.stdout);
}
