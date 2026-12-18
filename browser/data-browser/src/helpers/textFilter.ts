/** Local filtering across the fields a row exposes. Preserve the source
 * order and reference on an empty query. Never serialize a whole resource. */
export function textFilter(query: string) {
  const term = query.trim().toLowerCase();
  const words = term.split(/\s+/);

  function matchesText(value: string) {
    const text = value.toLowerCase();

    return words.every(word => text.includes(word));
  }

  function filter<T>(items: T[], fields: (item: T) => readonly unknown[]) {
    if (!term) return items;

    return items.filter(item =>
      matchesText(
        fields(item)
          .filter(field => typeof field === 'string')
          .join(' '),
      ),
    );
  }

  return { term, matchesText, filter };
}
