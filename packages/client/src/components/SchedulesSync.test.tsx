// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const calls: string[] = [];
const statuses = vi.hoisted(() => ({ list: [] as unknown[] }));
const node = (id: string, type: string, data = {}) => ({ id, type, x: 0, y: 0, data });
const state = {
  storageReady: true, activeWorkspaceId: 'w1', view: 'schedules', collections: [], environments: [], globalVariables: {}, collectionVariables: {}, databases: [], responseSchemas: [], schemaRunMode: 'warn',
  flows: [{ id: 'f', name: 'F', version: 1, nodes: [node('s', 'start'), node('i', 'ai', { name: 'k', prompt: 'x' })], edges: [{ id: 'e', from: 's', out: 'next', to: 'i' }] }],
};
vi.mock('../store', () => ({ useApp: () => ({ state, syncAiConfig: async () => { calls.push('ai'); } }) }));
vi.mock('../utils/oauthRenewals', () => ({ saveRenewedTokens: async () => {} }));
vi.mock('../api', () => ({ getScheduleStatuses: async () => statuses.list, putSchedules: async () => { calls.push('list'); statuses.list = [{ id: 'a' }]; return statuses.list; } }));

import SchedulesSync from './SchedulesSync';
import { resetScheduleStore } from '../utils/scheduleStore';

beforeEach(() => { vi.useFakeTimers(); calls.length = 0; statuses.list = []; resetScheduleStore(); });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('gives the AI settings again to a server that forgot a schedule that calls the AI', async () => {
  localStorage.setItem('apilix_schedules_w1', JSON.stringify([{ id: 'a', name: 'A', collectionId: '', flowId: 'f', allowAi: true, every: '1m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true }]));
  render(<SchedulesSync />);
  await later(2000);
  expect(calls).toEqual(['ai', 'list']);
  await later(20000);
  expect(calls).toHaveLength(2);
  statuses.list = []; // it started again
  await later(5000); // read
  await later(2000); // sent
  expect(calls).toEqual(['ai', 'list', 'ai', 'list']);
});
