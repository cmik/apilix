export interface FilterableSnippet {
  name: string;
  description: string;
  code?: string;
}

export interface FilterableCategory<S extends FilterableSnippet> {
  label: string;
  snippets: S[];
}

/** Splits a filter into lowercase words; a snippet must match every word. */
function toTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Filters snippet categories by a free-text query (case-insensitive, all words must match).
 * A word matches a snippet when it appears in its name, description or category label.
 * Categories without any matching snippet are dropped. An empty query returns the input unchanged.
 */
export function filterSnippetCategories<S extends FilterableSnippet>(
  categories: FilterableCategory<S>[],
  query: string,
): FilterableCategory<S>[] {
  const terms = toTerms(query);
  if (terms.length === 0) return categories;
  return categories
    .map(cat => {
      const label = cat.label.toLowerCase();
      const snippets = cat.snippets.filter(s => {
        const haystack = `${s.name} ${s.description} ${label}`.toLowerCase();
        return terms.every(t => haystack.includes(t));
      });
      return { ...cat, snippets };
    })
    .filter(cat => cat.snippets.length > 0);
}
