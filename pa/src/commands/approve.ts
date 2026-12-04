import { spawn } from 'child_process';
import { loadDraft } from '../drafts.js';
import { decideItem } from '../lib/self-improver-decisions.js';

/**
 * Quote a path destined for spawn(shell:true)'s argv (AI-294, 2026-10-10): a
 * spaced draft path (spaced PA_HOME / draft name) word-split at the shell and
 * the editor opened nothing. Quote only when the path carries whitespace and
 * is not ALREADY fully quoted — configs and callers legitimately pass
 * pre-quoted paths, and re-quoting breaks those. Paths without whitespace
 * pass through byte-identical (every path today).
 */
export function quoteSpawnPath(path: string): string {
  if (!/\s/.test(path)) return path;
  if (process.platform === 'win32') {
    if (/^".*"$/.test(path)) return path;
    return `"${path.replace(/"/g, '\\"')}"`;
  }
  if (/^'.*'$/.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Open the draft in the operator's editor. shell:true + stdio:'inherit' + a
 * VISIBLE window is the documented deliberate exception to windowsHide
 * (approve.ts's interactive editor-open spawn) — do not "fix" it.
 */
export async function openDraftInEditor(editor: string, draftPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(editor, [quoteSpawnPath(draftPath)], { stdio: 'inherit', shell: true });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Editor exited with code ${code}`))));
    child.on('error', reject);
  });
}

export async function approveCommand(name: string, edit: boolean = false): Promise<void> {
  if (!name) {
    throw new Error('Usage: pa approve <name> [--edit]');
  }

  const { skill, meta } = await loadDraft(name);

  if (edit) {
    const editor = process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
    await openDraftInEditor(editor, skill.path);
  }

  // The install effect + audit record are written by the decision module (2026-09-28
  // approval wave) — a fix draft is applied in place (applyFix), a new-skill draft is
  // installed via approveDraft. A non-applied outcome (e.g. a non-pending draft, OD-S5)
  // throws the outcome text.
  const result = await decideItem({ kind: 'draft', key: name, choice: 'install', via: 'cli' });
  if (result.status !== 'applied') {
    throw new Error(result.text);
  }
  if (meta.target_skill) {
    console.log(`Fix '${name}' applied to skill '${meta.target_skill}' (backup: ~/.pa/skill-drafts/${name}/target-backup.skill.md)`);
  } else {
    console.log(`Skill '${name}' approved and installed at ~/.pa/skills/${name}/skill.md`);
    console.log(`Run 'pa list' to see it in your skill roster.`);
  }
}
