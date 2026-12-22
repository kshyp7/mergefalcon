/** "3 minutes ago", "yesterday", or a date. */
export function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  return new Date(iso).toLocaleDateString();
}

const WORDS = 'No One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve'.split(' ');
/** "Three" up to twelve, then digits. */
export const countWord = (n: number) => WORDS[n] ?? String(n);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a, b and c" */
export function sentenceList(items: string[], last = 'and'): string {
  return items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${last} ${items[items.length - 1]}`;
}

/** Short enough for a paper tag. */
export function tagText(text: string): string {
  const pr = text.match(/(?:#|\/pull\/)(\d+)$/);
  if (pr) return `#${pr[1]}`;
  const name = text.split('/').pop() ?? text;
  return name.length > 12 ? `${name.slice(0, 11)}…` : name;
}
