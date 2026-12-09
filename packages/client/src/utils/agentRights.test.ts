import { describe, it, expect } from 'vitest';
import { startingDoc, setRight, setHosts, setOverride, validateRights, rightsOf, hostsOf, blockOf } from './agentRights';

describe('agent rights managed in the app', () => {
  it('starts from what the server runs with, so switching the setting on changes nothing', () => {
    const server = { version: 1, global: { requests: ['read', 'write'], environments: ['read'], runner: { rights: ['read', 'execute'], allowHosts: ['api.test'] } }, workspaces: { w1: { requests: ['read'] } } };
    const doc = startingDoc(server);
    expect(rightsOf(doc.global, 'requests')).toEqual(['read', 'write']);
    expect(rightsOf(doc.global, 'databases')).toEqual([]);
    expect(hostsOf(doc)).toEqual({ hosts: ['api.test'], any: false });
    expect(doc.workspaces).toEqual({ w1: { requests: ['read'] } });
    expect(rightsOf(startingDoc().global, 'docs')).toEqual(['read']);
  });

  it('removing read removes what needs it; a workspace gets its own complete block', () => {
    let doc = startingDoc({ version: 1, global: { requests: ['read', 'write', 'delete'] } });
    doc = setRight(doc, 'global', 'requests', 'read', false);
    expect(rightsOf(doc.global, 'requests')).toEqual([]);
    doc = setRight(doc, 'global', 'requests', 'read', true);
    doc = setOverride(doc, 'w9', true);
    doc = setRight(doc, 'w9', 'environments', 'read', true);
    expect(rightsOf(blockOf(doc, 'w9'), 'environments')).toEqual(['read']);
    expect(rightsOf(blockOf(doc, 'global'), 'environments')).toEqual([]); // the other scope is untouched
    expect(rightsOf(blockOf(setOverride(doc, 'w9', false), 'w9'), 'requests')).toEqual(rightsOf(doc.global, 'requests'));
  });

  it('refuses what the server would refuse', () => {
    const base = startingDoc({ version: 1, global: { requests: ['read'] } });
    expect(validateRights(base)).toBeNull();
    let d = setRight(base, 'global', 'runner', 'execute', true);
    expect(validateRights(d)).toMatch(/hosts/);
    d = setHosts(d, ['api.test', '*.example.com', 'localhost:3000'], false);
    expect(validateRights(d)).toBeNull();
    expect(validateRights(setHosts(d, ['bad host!'], false))).toMatch(/not a host name/);
    expect(validateRights(setHosts(d, ['a.test'], true))).toMatch(/either/);
    expect(validateRights(setRight(d, 'global', 'requests', 'write', true))).toMatch(/writing requests together with running/);
    expect(validateRights(setRight(setHosts(base, ['a.test'], false), 'global', 'docs', 'read', true))).toMatch(/nothing grants running/);
    const noRead = JSON.parse(JSON.stringify(base)); noRead.global.mocks = ['write'];
    expect(validateRights(noRead)).toMatch(/write without read/);
  });
});
