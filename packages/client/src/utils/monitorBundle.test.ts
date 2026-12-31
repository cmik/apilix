import { describe, it, expect } from 'vitest';
import { buildMonitorBundle, buildMonitorBundleTar, BUNDLE_DIR } from './monitorBundle';
import type { Schedule, ScheduleContext } from './schedules';
import type { AppCollection } from '../types';

const collection = (id: string, name: string, extra: Record<string, unknown> = {}): AppCollection => ({
  _id: id, info: { name, schema: 'x' },
  item: [{ id: `${id}-a`, name: 'A', request: { method: 'GET', url: { raw: 'http://x/a' } } }],
  ...extra,
} as unknown as AppCollection);

const ctx = (over: Partial<ScheduleContext> = {}): ScheduleContext => ({
  collections: [collection('c1', 'Shop API', { apilix: { presets: [{ id: 'p1', name: 'Smoke', requestIds: ['c1-a'] }] } }), collection('c2', 'Shop API')],
  environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'host', value: 'x', enabled: true }] }],
  globals: {}, collectionVariables: {}, databases: [], schemas: [], schemaMode: 'warn', ...over,
});

const sched = (over: Partial<Schedule> = {}): Schedule => ({
  id: 's1', name: 'Shop health', collectionId: 'c1', every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true, ...over,
});

const file = (b: ReturnType<typeof buildMonitorBundle>, path: string) => b.files.find(f => f.path === `${BUNDLE_DIR}/${path}`)?.content;
const config = (b: ReturnType<typeof buildMonitorBundle>) => JSON.parse(file(b, 'monitor.json') as string);

describe('buildMonitorBundle', () => {
  it('writes a target per schedule with its collection, environment, preset and alert rules', () => {
    const b = buildMonitorBundle([sched({ environmentId: 'e1', presetId: 'p1', alertAfter: 3, onRecovery: false, repeatEvery: '6h' })], ctx());
    const t = config(b).targets[0];
    expect(t).toMatchObject({ name: 'Shop-health', collection: 'collections/Shop-API.json', environment: 'environments/Prod.postman_environment.json', preset: 'p1', every: '15m' });
    expect(t.alerts).toEqual({ webhooks: [], alertAfter: 3, onRecovery: false, repeatEvery: '6h' });
    expect(JSON.parse(file(b, 'collections/Shop-API.json') as string).info.name).toBe('Shop API');
    expect(JSON.parse(file(b, 'environments/Prod.postman_environment.json') as string).values[0]).toMatchObject({ key: 'host', value: 'x' });
    expect(b.exported).toBe(1);
  });

  it('carries the certificate choices of the app: a schedule that passes there passes on the server', () => {
    const settings = { customCAs: 'PEM', tlsExceptions: ['localhost:8443'], sslVerification: false };
    const b = buildMonitorBundle([sched()], { ...ctx(), settings });
    expect(config(b).targets[0]).toMatchObject({ caCert: 'certificates/ca.pem', insecureHosts: ['localhost:8443'], sslVerification: false });
    expect(file(b, 'certificates/ca.pem')).toBe('PEM');
    expect(config(buildMonitorBundle([sched()], ctx())).targets[0]).not.toHaveProperty('caCert');
  });

  it('never writes a webhook URL: the file names the environment variable that holds it', () => {
    const url = 'https://hooks.slack.com/services/T000/B000/SECRETSECRET';
    const b = buildMonitorBundle([sched({ webhooks: [{ url, format: 'slack' }, { url: 'https://hooks.example.com/z', format: 'generic' }] })], ctx());
    expect(config(b).targets[0].alerts.webhooks).toEqual([{ urlEnv: 'APILIX_WEBHOOK_SHOP_HEALTH_1', format: 'slack' }, { urlEnv: 'APILIX_WEBHOOK_SHOP_HEALTH_2', format: 'generic' }]);
    expect(b.webhookVariables).toEqual(['APILIX_WEBHOOK_SHOP_HEALTH_1', 'APILIX_WEBHOOK_SHOP_HEALTH_2']);
    for (const f of b.files) { expect(f.content).not.toContain('SECRETSECRET'); expect(f.content).not.toContain('hooks.example.com'); }
    expect(file(b, '.env.example')).toContain('APILIX_WEBHOOK_SHOP_HEALTH_1=\n');
  });

  it('gives unique names to targets and files, and shares a collection between schedules', () => {
    const b = buildMonitorBundle([sched({ id: 'a' }), sched({ id: 'b' }), sched({ id: 'c', collectionId: 'c2', name: 'shop health' })], ctx());
    expect(config(b).targets.map((t: { name: string }) => t.name)).toEqual(['Shop-health', 'Shop-health-2', 'shop-health-3']);
    expect(config(b).targets.map((t: { collection: string }) => t.collection)).toEqual(['collections/Shop-API.json', 'collections/Shop-API.json', 'collections/Shop-API-2.json']);
    expect(b.files.filter(f => f.path.includes('/collections/'))).toHaveLength(2);
  });

  it('leaves out what cannot run and says why; paused schedules are not exported', () => {
    const b = buildMonitorBundle([
      sched({ id: 'paused', enabled: false }),
      sched({ id: 'gone', collectionId: 'zzz' }),
      sched({ id: 'nopreset', presetId: 'zzz' }),
      sched({ id: 'noenv', environmentId: 'zzz' }),
      sched({ id: 'ok' }),
    ], ctx());
    expect(b.skipped).toEqual({
      paused: 'The schedule is paused', gone: 'The collection no longer exists',
      nopreset: 'The run preset no longer exists', noenv: 'The environment no longer exists',
    });
    expect(b.exported).toBe(1);
  });

  it('carries the schema mode of the app and leaves out a schedule that would run nothing', () => {
    const b = buildMonitorBundle([sched({ id: 'ok' }), sched({ id: 'empty', collectionId: 'c3', name: 'Empty' })], ctx({
      schemaMode: 'strict',
      collections: [collection('c1', 'Shop API'), { _id: 'c3', info: { name: 'Empty', schema: 'x' }, item: [] } as unknown as AppCollection],
    }));
    expect(config(b).targets).toHaveLength(1);
    expect(config(b).targets[0].schemaMode).toBe('strict');
    expect(b.skipped).toEqual({ empty: 'There is no request to run' });
  });

  it('carries the globals and the collection variables', () => {
    const b = buildMonitorBundle([sched()], ctx({ globals: { g: '1' }, collectionVariables: { c1: { v: '2' } } }));
    const t = config(b).targets[0];
    expect(t.globals).toBe('globals.json');
    expect(t.collectionVars).toBe('variables/Shop-API.json');
    expect(JSON.parse(file(b, 'variables/Shop-API.json') as string)).toEqual({ v: '2' });
  });

  it('is a tar with every file under one folder', () => {
    const { tar, bundle } = buildMonitorBundleTar([sched()], ctx());
    expect(tar.length % 512).toBe(0);
    expect(bundle.files.every(f => f.path.startsWith(`${BUNDLE_DIR}/`))).toBe(true);
    expect(new TextDecoder().decode(tar.subarray(0, 100)).startsWith(`${BUNDLE_DIR}/`)).toBe(true);
  });
});

describe('a schedule that runs a flow', () => {
  it('goes with a workspace file: its collections, their domains, and the environment on its own', () => {
    const flow = { id: 'f', name: 'Check out', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'who', value: '' }], environmentId: 'e1' } }, { id: 'n', type: 'request', x: 0, y: 0, data: { collectionId: 'c1', requestId: 'c1-a', name: 'A' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'n' }] } as never;
    const b = buildMonitorBundle([sched({ collectionId: '', flowId: 'f', inputs: { who: 'bob' } })], ctx({ flows: [flow], settings: { allowedDomains: { c1: ['api.test'] }, scriptSecretsAllowed: ['c2'] } as never }));
    const [target] = config(b).targets;
    expect(target).toMatchObject({ flow: 'f', workspace: 'flows/Check-out.json', inputs: { who: 'bob' }, environment: 'environments/Prod.postman_environment.json' });
    expect(target.allowScriptSecrets).toBeUndefined();
    const doc = JSON.parse(file(b, 'flows/Check-out.json')!);
    expect(doc.collections.map((c: { _id: string }) => c._id)).toEqual(['c1']);
    expect(doc.flows).toHaveLength(1);
    expect(doc.databases).toBeUndefined();
    expect(doc.allowedDomains).toEqual({ c1: ['api.test'] });
    // a {{variable}} is read in the Start block: each schedule with its own has its file
    const refs = buildMonitorBundle(['{{a}}', '{{b}}', 'bob', 'eve'].map((who, i) => sched({ id: `s${i}`, collectionId: '', flowId: 'f', inputs: { who } })), ctx({ flows: [flow] }));
    const ts = config(refs).targets as Array<{ workspace: string; inputs?: object }>;
    expect(ts.map(t => t.inputs)).toEqual([undefined, undefined, { who: 'bob' }, { who: 'eve' }]);
    expect(ts.map(t => JSON.parse(file(refs, t.workspace)!).flows[0].nodes[0].data.inputs[0].value)).toEqual(['{{a}}', '{{b}}', '', '']);
    expect(ts[2].workspace).toBe(ts[3].workspace);
    // the flows it runs go with it, and their collections
    const caller = { id: 'g', name: 'Caller', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'x', type: 'flow', x: 0, y: 0, data: { flowId: 'f', name: 'Check out', inputs: [] } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'x' }] } as never;
    const nested = JSON.parse(file(buildMonitorBundle([sched({ collectionId: '', flowId: 'g' })], ctx({ flows: [flow, caller] })), 'flows/Caller.json')!);
    expect([nested.flows.map((f: { id: string }) => f.id), nested.collections.map((c: { _id: string }) => c._id)]).toEqual([['g', 'f'], ['c1']]);
    // only one of its two collections may read secrets in scripts: it is named
    const both = structuredClone(flow) as { nodes: unknown[] };
    both.nodes.push({ id: 'm', type: 'request', x: 0, y: 0, data: { collectionId: 'c2', requestId: 'c2-a', name: 'A' } });
    const two = buildMonitorBundle([sched({ collectionId: '', flowId: 'f', inputs: { who: 'bob' } })], ctx({ flows: [both as never], settings: { scriptSecretsAllowed: ['c2'] } as never }));
    expect(config(two).targets[0].allowScriptSecrets).toEqual(['c2']);
    // no protection at all in the app: none there either, also for a script that goes by no collection
    const loose = { id: 'l', name: 'Loose', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'x', type: 'script', x: 0, y: 0, data: { collectionId: '', script: '1' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'x' }] } as never;
    const secretsOf = (settings: object) => config(buildMonitorBundle([sched({ collectionId: '', flowId: 'l' })], ctx({ flows: [loose], settings } as never))).targets[0].allowScriptSecrets;
    expect([secretsOf({ protectScriptSecrets: false }), secretsOf({})]).toEqual([true, undefined]);
    // allowed to call the AI: said to the server, which is told what to fill in
    const asks = { id: 'a', name: 'Asks', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'x', type: 'ai', x: 0, y: 0, data: { name: 'k', prompt: 'x' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'x' }] } as never;
    const ai = buildMonitorBundle([sched({ collectionId: '', flowId: 'a', allowAi: true })], ctx({ flows: [asks], ai: { sendResponseBodies: false, maxContextTokens: 50000 } }));
    expect(config(ai).targets[0]).toMatchObject({ allowAi: true, aiShapeOnly: true });
    expect(file(ai, '.env.example')).toContain('APILIX_AI_MAX_CONTEXT_TOKENS=50000');
    expect(file(ai, '.env.example')).toContain('APILIX_AI_API_KEY=');
    expect(config(two).targets[0].allowAi).toBeUndefined();
    expect(file(two, '.env.example')).not.toContain('APILIX_AI');
  });
});
