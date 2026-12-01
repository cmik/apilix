import { describe, it, expect } from 'vitest';
import { filterSnippetCategories } from './snippetFilter';

const cats = [
  { label: 'Auth', snippets: [
    { name: 'Bearer token', description: 'Set the Authorization header' },
    { name: 'HMAC signature', description: 'Sign the request body' },
  ] },
  { label: 'Dates', snippets: [{ name: 'ISO timestamp', description: 'Current date as ISO string' }] },
];

describe('filterSnippetCategories', () => {
  it('returns everything for an empty or blank query', () => {
    expect(filterSnippetCategories(cats, '')).toBe(cats);
    expect(filterSnippetCategories(cats, '   ')).toBe(cats);
  });

  it('matches name and description case-insensitively and drops empty categories', () => {
    const r = filterSnippetCategories(cats, 'BEARER');
    expect(r).toHaveLength(1);
    expect(r[0].snippets.map(s => s.name)).toEqual(['Bearer token']);
    expect(filterSnippetCategories(cats, 'iso string').map(c => c.label)).toEqual(['Dates']);
  });

  it('requires every word to match, in any order', () => {
    expect(filterSnippetCategories(cats, 'header authorization')[0].snippets).toHaveLength(1);
    expect(filterSnippetCategories(cats, 'header body')).toEqual([]);
  });

  it('matches the category label so a whole category can be found', () => {
    expect(filterSnippetCategories(cats, 'auth')[0].snippets).toHaveLength(2);
  });
});
