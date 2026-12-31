/**
 * The subjects mentioned in `text`: the `id` of each `[@id="…" label="…"]`,
 * in order, each once. Mirrors `mentions` in lib/src/host/comments.rs.
 */
export function mentions(text: string): string[] {
  const ids = [...text.matchAll(/\[@[^\]]*?id="([^"]+)"[^\]]*\]/g)];

  return [...new Set(ids.map(m => m[1]))];
}
