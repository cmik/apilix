import { describe, expect, it } from 'vitest';
import { summarizeScripts } from './scriptSummary';

const script = (code: string) => ({ where: 'c', kind: 'test', code });

describe('summarizeScripts', () => {
  it('counts the scripts showing each behaviour', () => {
    const found = summarizeScripts([
      script('apx.sendRequest("https://example.com")'),
      script('const t = pm.environment.get("t"); pm["executeRequest"]("x")'),
    ]);
    expect(found.map((s) => [s.id, s.scripts])).toEqual([['send', 2], ['variables', 1]]);
  });

  it('reports database access, always for a MongoDB script', () => {
    const found = summarizeScripts([script('apx.db.query("c", "select 1")'), { where: 'c', kind: 'MongoDB', code: 'x.deleteMany({})' }]);
    expect(found).toEqual([expect.objectContaining({ id: 'database', scripts: 2 })]);
  });

  it('sees collection variables under their short name, and remote imports', () => {
    expect(summarizeScripts([script('apx.collection.set("a", 1); await import("https://example.com/p.js")')]).map((s) => s.id)).toEqual(['variables', 'hidden']);
  });

  it('does not call an ordinary helper name hidden code', () => {
    expect(summarizeScripts([script('function isFunction(f) {} isFunction(1)')])).toEqual([]);
  });

  it('flags code built while running', () => {
    expect(summarizeScripts([script('eval(atob("eA=="))')]).map((s) => s.id)).toEqual(['hidden']);
  });

  it('says nothing about a script it recognises nothing in', () => {
    expect(summarizeScripts([script('console.log(1)')])).toEqual([]);
  });
});
