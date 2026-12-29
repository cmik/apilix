import { describe, expect, it } from 'vitest';
import type { ApilixFlow } from '../types';
import { webFlowNotes } from './flowLimits';

const request = (id: string, more: object = {}) => ({ id, name: id, request: { method: 'GET', url: { raw: 'https://a.test' }, header: [], ...more } });
const collections = [{
  _id: 'c', info: { name: 'C', schema: '' }, auth: { type: 'oauth2' }, item: [
    request('plain', { auth: { type: 'noauth' } }), request('basic', { auth: { type: 'basic' } }), request('inherits'), request('says', { auth: { type: 'inherit' } }),
    request('sql', { method: 'MYSQL', auth: { type: 'noauth' } }), request('rpc', { requestType: 'grpc' }),
    request('file', { method: 'POST', auth: { type: 'noauth' }, body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file' }] } }),
    request('off', { method: 'POST', auth: { type: 'noauth' }, body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file', disabled: true }] } }),
  ],
}] as never;
const flow = (id: string, nodes: Array<[string, string, object]>) => ({ id, name: id, version: 1, nodes: nodes.map(([n, type, data]) => ({ id: n, type, x: 0, y: 0, data })), edges: [] }) as unknown as ApilixFlow;
const sends = (id: string): [string, string, object] => [id, 'request', { collectionId: 'c', requestId: id, name: id }];

describe('what the browser cannot do of a flow', () => {
  it('names the blocks, those of the flows it runs too, and nothing for the others', () => {
    const inner = flow('Inner', [sends('sql')]);
    const outer = flow('Outer', [...['plain', 'basic', 'inherits', 'says', 'sql', 'rpc', 'file', 'off', 'gone'].map(sends), ['db', 'script', { script: 'await apx.db.query("c", "x")' }], ['js', 'script', { script: 'apx.flow.set("a", 1)' }], ['call', 'flow', { flowId: 'Inner', name: 'Inner' }]]);
    const notes = webFlowNotes(outer, { collections, flows: [inner, outer], cookieJar: {} });
    expect(notes.map(n => n.nodeId)).toEqual(['inherits', 'says', 'sql', 'rpc', 'file', 'db', 'call', undefined]);
    expect(notes[0].message).toBe('"inherits" needs the local agent: it is sent without its authentication (oauth2)');
    expect(notes[6].message).toBe('"sql" of the flow "Inner" needs the local agent: a browser cannot send this kind of request');
    expect(notes.every(n => n.level === 'warning')).toBe(true);
  });

  it('says that cookies are not kept, when a flow could need them', () => {
    const one = flow('One', [sends('plain')]);
    expect(webFlowNotes(one, { collections, flows: [one], cookieJar: { 'a.test': [] } })).toEqual([]);
    expect(webFlowNotes(one, { collections, flows: [one], cookieJar: { 'a.test': [{ name: 'a' }] } as never })).toHaveLength(1);
    const two = flow('Two', [sends('plain'), sends('basic')]);
    expect(webFlowNotes(two, { collections, flows: [two], cookieJar: {} }).map(n => n.message).join()).toMatch(/signs in with a cookie/);
  });
});
