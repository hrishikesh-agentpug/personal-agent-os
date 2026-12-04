import { loadDraft } from '../drafts.js';
import { decideItem } from '../lib/self-improver-decisions.js';

export async function rejectCommand(name: string): Promise<void> {
  if (!name) {
    throw new Error('Usage: pa reject <name>');
  }

  await loadDraft(name); // validates the draft exists and is readable before deciding

  // The discard effect + audit record are written by the decision module (2026-09-28
  // approval wave). A non-applied outcome (e.g. a non-pending draft, OD-S5) throws the
  // outcome text.
  const result = await decideItem({ kind: 'draft', key: name, choice: 'discard', via: 'cli' });
  if (result.status !== 'applied') {
    throw new Error(result.text);
  }
  console.log(`Draft '${name}' rejected. It will be excluded from future proposals.`);
}
