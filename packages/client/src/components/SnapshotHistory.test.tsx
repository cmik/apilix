// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import type { HistoryEntry } from '../types';

const dispatch = vi.fn();
vi.mock('../store', () => ({ useApp: () => ({ state: { activeWorkspaceId: 'ws' }, dispatch }) }));

vi.mock('../utils/snapshotEngine', () => ({
  listHistory: vi.fn(),
  loadSnapshot: vi.fn(),
  findOrphanSnapshots: vi.fn(),
  deleteSnapshots: vi.fn(),
  deleteAllSnapshots: vi.fn(),
  cleanupOrphanSnapshots: vi.fn(),
}));
vi.mock('../utils/storageDriver', () => ({
  readSyncConfig: vi.fn(),
  writeWorkspace: vi.fn(),
  countUndecryptableSecrets: vi.fn(() => 0),
}));

import * as SnapshotEngine from '../utils/snapshotEngine';
import * as StorageDriver from '../utils/storageDriver';
import SnapshotHistory from './SnapshotHistory';

const entry = (id: string, summary: string): HistoryEntry => ({
  snapshotId: id, timestamp: '2026-01-01T00:00:00Z', summary, collectionsCount: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(SnapshotEngine.listHistory).mockResolvedValue([entry('s1', 'first save'), entry('s2', 'second save')]);
  vi.mocked(SnapshotEngine.findOrphanSnapshots).mockResolvedValue([]);
  vi.mocked(StorageDriver.readSyncConfig).mockResolvedValue(null);
  vi.mocked(SnapshotEngine.deleteSnapshots).mockResolvedValue({ deleted: 1, failed: 0, kept: 0 });
  vi.mocked(SnapshotEngine.deleteAllSnapshots).mockResolvedValue({ deleted: 2, failed: 0, kept: 0 });
  vi.mocked(SnapshotEngine.cleanupOrphanSnapshots).mockResolvedValue({ deleted: 3, failed: 0, kept: 0 });
});
afterEach(() => cleanup());

async function openEntry(user: ReturnType<typeof userEvent.setup>, summary: string) {
  await user.click(await screen.findByText(summary));
}

describe('SnapshotHistory deletion', () => {
  it('asks for confirmation, then deletes one snapshot and reports it', async () => {
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await openEntry(user, 'first save');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText(/permanently deleted and can no longer be restored/)).toBeInTheDocument();
    expect(SnapshotEngine.deleteSnapshots).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(SnapshotEngine.deleteSnapshots).toHaveBeenCalledWith('ws', ['s1']));
    expect(await screen.findByText('Deleted 1 snapshot.')).toBeInTheDocument();
  });

  it('deletes nothing when the confirmation is cancelled', async () => {
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await openEntry(user, 'first save');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(SnapshotEngine.deleteSnapshots).not.toHaveBeenCalled();
    expect(screen.queryByText(/permanently deleted/)).not.toBeInTheDocument();
  });

  it('warns when the snapshot is the sync merge base', async () => {
    vi.mocked(StorageDriver.readSyncConfig).mockResolvedValue({ metadata: { lastMergeBaseSnapshotId: 's1' } } as never);
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await openEntry(user, 'first save');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText(/reference of the next sync merge/)).toBeInTheDocument();
  });

  it('deletes all snapshots after confirmation and mentions what was kept', async () => {
    vi.mocked(SnapshotEngine.deleteAllSnapshots).mockResolvedValue({ deleted: 2, failed: 1, kept: 1 });
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await user.click(await screen.findByRole('button', { name: 'Delete all' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(SnapshotEngine.deleteAllSnapshots).toHaveBeenCalledWith('ws'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Deleted 2 snapshot files, 1 kept (used as the sync base), 1 could not be deleted.');
  });

  it('offers the cleanup of orphaned files and runs it after confirmation', async () => {
    vi.mocked(SnapshotEngine.findOrphanSnapshots).mockResolvedValue(['a', 'b', 'c']);
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await user.click(await screen.findByRole('button', { name: 'Clean up 3 orphaned files' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(SnapshotEngine.cleanupOrphanSnapshots).toHaveBeenCalledWith('ws'));
    expect(await screen.findByText('Deleted 3 orphaned files.')).toBeInTheDocument();
  });

  it('keeps the cleanup reachable when the history itself is empty', async () => {
    vi.mocked(SnapshotEngine.listHistory).mockResolvedValue([]);
    vi.mocked(SnapshotEngine.findOrphanSnapshots).mockResolvedValue(['a']);
    render(<SnapshotHistory />);
    expect(await screen.findByRole('button', { name: 'Clean up 1 orphaned file' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete all' })).not.toBeInTheDocument();
  });

  it('shows the empty state when there is neither history nor orphaned files', async () => {
    vi.mocked(SnapshotEngine.listHistory).mockResolvedValue([]);
    render(<SnapshotHistory />);
    expect(await screen.findByText('No history yet')).toBeInTheDocument();
  });

  it('does not offer a cleanup when the orphans cannot be determined safely', async () => {
    vi.mocked(SnapshotEngine.findOrphanSnapshots).mockRejectedValue(new Error('index unreadable'));
    render(<SnapshotHistory />);
    await screen.findByText('first save');
    expect(screen.queryByRole('button', { name: /Clean up/ })).not.toBeInTheDocument();
  });

  it('reports an error instead of failing silently', async () => {
    vi.mocked(SnapshotEngine.deleteAllSnapshots).mockRejectedValue(new Error('The sync configuration could not be read.'));
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await user.click(await screen.findByRole('button', { name: 'Delete all' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was deleted: The sync configuration could not be read.');
  });
});

describe('SnapshotHistory restore', () => {
  it('says so when the snapshot file is missing', async () => {
    vi.mocked(SnapshotEngine.loadSnapshot).mockResolvedValue(null);
    const user = userEvent.setup();
    render(<SnapshotHistory />);
    await openEntry(user, 'first save');
    await user.click(screen.getByRole('button', { name: 'Restore this snapshot' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not available on this computer');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
