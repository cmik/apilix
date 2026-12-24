import { describe, expect, it } from 'vitest';
import { summarizeScripts } from './scriptSummary';

const script = (code: string) => ({ where: 'c', kind: 'test', code });

describe('summarizeScripts', () => {
  it('counts the scripts showing each behaviour', () => {
    const found = summarizeScripts([
      script('apx.sendRequest("https://example.com")'),
      script('const t = pm.environment.get("t"); pm["executeRequest"]("x")'),
    ]);
    expect(found.map((s) => [s.id, s.scripts])).toEqual([['send', 2], ['read', 1]]);
  });

  it('flags code built while running', () => {
    expect(summarizeScripts([script('eval(atob("eA=="))')]).map((s) => s.id)).toEqual(['hidden']);
  });

  it('says nothing about a script it recognises nothing in', () => {
    expect(summarizeScripts([script('console.log(1)')])).toEqual([]);
  });
});
