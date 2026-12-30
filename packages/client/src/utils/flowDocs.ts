import type { ApilixFlow } from '../types';
import { drawable } from './flowEdit';

/** The beginning of a description on one line, without the marks of Markdown. */
export function firstWords(markdown: unknown, max = 160): string {
  if (typeof markdown !== 'string') return '';
  const lines = markdown.slice(0, 2000).split('\n').map(l => l.trim()).filter(l => l && !/^(?:[-=*_ ]{3,}|```.*|<.*|\|.*)$/.test(l));
  const text = lines.map(l => l.replace(/^(?:#{1,6}|>|[-*+]|\d{1,3}[.)])\s+/, '').replace(/!?\[([^\[\]]{0,300})\]\([^()\s]{0,300}\)/g, '$1').replace(/\*\*|__|`/g, '')).join(' ');
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/** What the outputs of a flow are, by name: the first description among its End blocks. */
export function outputDescriptions(flow: ApilixFlow | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of flow ? drawable(flow.nodes) : []) {
    if (n.type !== 'end' || !Array.isArray(n.data.values)) continue;
    for (const v of n.data.values as Array<{ name?: unknown; description?: unknown } | null>) if (typeof v?.name === 'string' && typeof v.description === 'string' && v.description.trim() && !out.has(v.name.trim())) out.set(v.name.trim(), v.description);
  }
  return out;
}
