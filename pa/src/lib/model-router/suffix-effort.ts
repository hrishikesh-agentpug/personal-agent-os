export const SUFFIX_EFFORT_WORKERS: ReadonlySet<string> = new Set(['agy', 'devin']);
export const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_WORDS = new Set<string>(EFFORT_RANK);
const EFFORT_MODIFIERS = new Set(['fast', 'priority', 'lightning', '1m']);

export function splitSuffixEffort(id: string): { base: string; effort: string; variant: string } {
  const parts = id.split('-');
  if (parts.length < 2) return { base: id, effort: '', variant: '' };
  const last = parts[parts.length - 1].toLowerCase();
  const secondLast = parts[parts.length - 2].toLowerCase();
  if (EFFORT_MODIFIERS.has(last) && EFFORT_WORDS.has(secondLast) && parts.length >= 3) {
    return {
      base: parts.slice(0, -2).join('-'),
      effort: secondLast,
      variant: last,
    };
  }
  if (EFFORT_WORDS.has(last) && parts.length >= 2) {
    return {
      base: parts.slice(0, -1).join('-'),
      effort: last,
      variant: '',
    };
  }
  return { base: id, effort: '', variant: '' };
}

function effortRank(effort: string): number {
  const idx = EFFORT_RANK.indexOf(effort as typeof EFFORT_RANK[number]);
  return idx >= 0 ? idx : -1;
}

export function pickSuffixEffort(chosen: string, candidates: readonly string[], target: string): string {
  const c = splitSuffixEffort(chosen);
  const base = c.effort ? c.base : chosen;
  const variant = c.variant;
  const siblings = candidates
    .map((id) => ({ id, s: splitSuffixEffort(id) }))
    .filter((x) => x.s.base === base && x.s.variant === variant && x.s.effort !== '');
  if (siblings.length === 0) return chosen;
  const targetRank = effortRank(target);
  if (targetRank < 0) return chosen;
  let best = siblings[0];
  let bestDist = Math.abs(effortRank(best.s.effort) - targetRank);
  for (const s of siblings.slice(1)) {
    const dist = Math.abs(effortRank(s.s.effort) - targetRank);
    if (dist < bestDist || (dist === bestDist && effortRank(s.s.effort) > effortRank(best.s.effort))) {
      best = s;
      bestDist = dist;
    }
  }
  return best.id;
}