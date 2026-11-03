/** Small text helpers shared by the renderers. */

/** One line, at most `n` characters (cut with an ellipsis). */
export function short(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, Math.max(0, n - 1)).trimEnd() + '…' : t;
}
