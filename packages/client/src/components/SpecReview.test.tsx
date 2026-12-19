// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection, CollectionItem } from '../types';

const dispatch = vi.fn();
const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.mock('../store', () => ({ useApp: () => ({ state: { activeWorkspaceId: 'ws', collections: [] }, dispatch }) }));
vi.mock('./Toast', () => ({ useToast: () => toast }));

import SpecReview from './SpecReview';
import { baseOf, getSpecSlot, rememberSpec, setPendingSpec, setSpecSource, type SpecSlot } from '../utils/specMemory';
import { applyOpenApiHostReplacements, assignFreshIds, parseOpenApiSpec } from '../utils/openApiUtils';

(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = 'test';

const RULES = [{ from: 'https://api.example.com', to: '{{baseUrl}}' }];
const spec = (v2: boolean) => JSON.stringify({
  openapi: '3.0.3', info: { title: 'Pets', version: '1' }, servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/pets': { get: { summary: 'List pets', tags: ['pets'], parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' }, example: v2 ? '20' : '10' }, ...(v2 ? [{ name: 'offset', in: 'query', schema: { type: 'integer' }, example: '0' }] : [])], responses: { '200': { description: 'ok' } } } },
    '/pets/{id}': { get: { summary: 'Get pet', tags: ['pets'], responses: { '200': { description: 'ok' } } } },
    ...(v2 ? { '/toys': { get: { summary: 'List toys', tags: ['toys'], responses: { '200': { description: 'ok' } } } } } : {}),
  },
});
// v2 drops nothing here: use a third version for the removal case
const specWithoutGetPet = () => JSON.stringify({ ...JSON.parse(spec(true)), paths: Object.fromEntries(Object.entries(JSON.parse(spec(true)).paths).filter(([p]) => p !== '/pets/{id}')) });

function collectionFromV1(): AppCollection {
  const items = assignFreshIds(applyOpenApiHostReplacements(parseOpenApiSpec(spec(false)).items, RULES));
  const list = items[0].item!.find(i => i.name === 'List pets')!;
  list.request!.url = { raw: '{{baseUrl}}/pets?limit={{limit}}' };
  list.event = [{ listen: 'test', script: { type: 'text/javascript', exec: ['x'] } }];
  return { _id: 'c1', info: { name: 'Pets', schema: '' }, item: items } as unknown as AppCollection;
}
const names = (items: CollectionItem[]): string[] => items.flatMap(i => (i.item ? names(i.item) : [i.name]));

beforeEach(() => { localStorage.clear(); dispatch.mockClear(); Object.values(toast).forEach(f => f.mockClear()); });
afterEach(cleanup);

function setup(newer: string) {
  rememberSpec('ws', 'c1', { name: 'api', text: spec(false) }, 1);
  setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json', hostReplacements: RULES, fromImport: true });
  setPendingSpec('ws', 'c1', { name: 'api', text: newer }, 2);
  const slot = getSpecSlot('ws', 'c1') as SpecSlot & { pending: NonNullable<SpecSlot['pending']> };
  const col = collectionFromV1();
  render(<SpecReview collection={col} workspaceId="ws" slot={slot} />);
  return col;
}
const lastCollection = () => dispatch.mock.calls.at(-1)![0].payload as AppCollection;

describe('SpecReview', () => {
  it('lists the three kinds of change with their defaults', () => {
    setup(spec(true));
    expect(within(screen.getByRole('group', { name: 'New operations' })).getByRole('checkbox')).toBeChecked();
    const conflicts = screen.getByRole('group', { name: 'Conflicts' });
    expect(conflicts).toHaveTextContent('limit={{limit}}');
    expect(conflicts).toHaveTextContent('limit=20');
    expect(within(conflicts).getByRole('checkbox')).not.toBeChecked();
    expect(within(screen.getByRole('group', { name: 'Changes to apply' })).getByRole('checkbox')).toBeChecked();
  });

  it('applies the selection in one update, keeps the user\'s limit and scripts, and makes the version the reference', () => {
    const col = setup(spec(true));
    fireEvent.click(screen.getByRole('button', { name: 'Apply the selected changes' }));
    expect(dispatch).toHaveBeenCalledTimes(1);
    const next = lastCollection();
    const list = next.item[0].item!.find(i => i.name === 'List pets')!;
    expect(typeof list.request!.url === 'string' ? list.request!.url : list.request!.url.raw).toBe('{{baseUrl}}/pets?limit={{limit}}&offset=0');
    expect(list.event).toEqual(col.item[0].item!.find(i => i.name === 'List pets')!.event);
    expect(names(next.item)).toContain('List toys');
    expect(names(next.item)).toContain('Get pet'); // not removed: unticked by default
    const slot = getSpecSlot('ws', 'c1')!;
    expect(slot.pending).toBeUndefined();
    expect(baseOf(slot).text).toBe(spec(true));
    expect(slot.previous?.text).toBe(spec(false));
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('now the reference'));
  });

  it('takes the specification\'s value for a conflict that is ticked, and removes a request that is ticked', () => {
    setup(specWithoutGetPet());
    fireEvent.click(within(screen.getByRole('group', { name: 'Conflicts' })).getByRole('checkbox'));
    fireEvent.click(within(screen.getByRole('group', { name: 'Operations removed' })).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply the selected changes' }));
    const next = lastCollection();
    const list = next.item[0].item!.find(i => i.name === 'List pets')!;
    expect(typeof list.request!.url === 'string' ? list.request!.url : list.request!.url.raw).toBe('{{baseUrl}}/pets?limit=20&offset=0');
    expect(names(next.item)).not.toContain('Get pet');
  });

  it('leaves out what is unticked, and does not offer it again once the version is the reference', () => {
    setup(spec(true));
    fireEvent.click(within(screen.getByRole('group', { name: 'New operations' })).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply the selected changes' }));
    expect(names(lastCollection().item)).not.toContain('List toys');
    expect(getSpecSlot('ws', 'c1')?.pending).toBeUndefined();
  });

  it('"Add only the new requests" adds them and keeps the review open', () => {
    setup(spec(true));
    fireEvent.click(screen.getByRole('button', { name: 'Add only the new requests' }));
    expect(names(lastCollection().item)).toContain('List toys');
    expect(getSpecSlot('ws', 'c1')?.pending).toBeDefined();
    expect(baseOf(getSpecSlot('ws', 'c1')!).text).toBe(spec(false));
  });

  it('"Ignore this version" changes nothing in the collection', () => {
    setup(spec(true));
    fireEvent.click(screen.getByRole('button', { name: 'Ignore this version' }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(getSpecSlot('ws', 'c1')?.pending).toBeUndefined();
    expect(baseOf(getSpecSlot('ws', 'c1')!).text).toBe(spec(true));
  });

  it('keeps Apply disabled when everything is unticked', () => {
    setup(spec(true));
    for (const cb of [...within(screen.getByRole('group', { name: 'New operations' })).getAllByRole('checkbox'), ...within(screen.getByRole('group', { name: 'Changes to apply' })).getAllByRole('checkbox')]) fireEvent.click(cb);
    expect(screen.getByRole('button', { name: 'Apply the selected changes' })).toBeDisabled();
  });

  it('does not claim success when the reference version could not be saved', () => {
    setup(spec(true));
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error('quota'); };
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Apply the selected changes' }));
    } finally {
      Storage.prototype.setItem = real;
    }
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('could not be saved as the reference'), expect.any(Number));
    expect(getSpecSlot('ws', 'c1')?.pending).toBeDefined();
  });
});
