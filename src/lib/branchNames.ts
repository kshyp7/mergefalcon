/** Branch names: what a valid one looks like, and reading a pasted list of them. */

/** Letters of any language and the punctuation git allows, except what is special to a shell. */
export function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (branch.startsWith('-') || branch.endsWith('.') || branch.includes('..') || branch === '@') return false;
  if (branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) return false;
  return /^[\p{L}\p{M}\p{N}._/#+@=%-]+$/u.test(branch);
}

/**
 * The branches in a pasted text: one per line, or separated by commas, semicolons or tabs.
 * Bullets, numbers, quotes and a leading `origin/` are ignored, so lists from a chat, a sheet or
 * `git branch -a` work. In a piece with spaces only known branches and names with a slash count,
 * so a sentence does not turn into branches. What is not a branch name comes back in `skipped`.
 */
export function parseBranchList(text: string, known: string[]): { names: string[]; skipped: string[] } {
  const all = new Set(known);
  const names = new Set<string>();
  const skipped: string[] = [];
  const clean = (word: string) => {
    const bare = word.replace(/^["'`(<[]+|["'`)>\]]+$/g, '');
    if (all.has(bare)) return bare;
    return bare.replace(/^refs\/heads\//, '').replace(/^(?:(?:refs\/)?remotes\/)?origin\//, '');
  };
  for (const raw of text.split(/[\r\n,;\t]+/)) {
    if (/\borigin\/HEAD\b/.test(raw)) continue; // `git branch -a` lists it, but it is no branch
    const piece = raw.trim().replace(/^(?:[-*+•–]|\[[ xX]?\]|\d+[.)])\s+/, '').replace(/^\[[ xX]?\]\s+/, '').trim();
    if (!piece) continue;
    const words = piece.split(/\s+/).map(clean);
    const found = words.length === 1 ? words.filter(isValidBranchName) : words.filter((w) => all.has(w) || (w.includes('/') && isValidBranchName(w)));
    if (found.length === 0) skipped.push(piece);
    found.forEach((n) => names.add(n));
  }
  return { names: [...names], skipped };
}
