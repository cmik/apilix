import { describe, it, expect } from 'vitest';
import {
  getQuickSyncInitialPhase,
  getQuickSyncMergeAction,
  getQuickSyncSuccessMessage,
} from './quickSyncFlow';

describe('getQuickSyncInitialPhase', () => {
  const input = { readOnly: false, hasLocalUnpushed: true, everSynced: true, hasContent: true };
  it('merges when local changes exist, in a read-only workspace too', () => {
    expect(getQuickSyncInitialPhase(input)).toBe('merge-before-push');
    expect(getQuickSyncInitialPhase({ ...input, readOnly: true })).toBe('merge-before-push');
    expect(getQuickSyncInitialPhase({ ...input, readOnly: true, everSynced: false })).toBe('merge-before-push');
    expect(getQuickSyncInitialPhase({ ...input, readOnly: true, hasContent: false })).toBe('merge-before-push'); // emptied here
  });

  it('chooses pull-only when there are no local changes', () => {
    expect(getQuickSyncInitialPhase({ ...input, hasLocalUnpushed: false })).toBe('pull-only');
  });

  it('chooses pull-only for the first pull into an empty read-only workspace', () => {
    expect(getQuickSyncInitialPhase({ readOnly: true, hasLocalUnpushed: true, everSynced: false, hasContent: false })).toBe('pull-only');
  });
});

describe('getQuickSyncMergeAction', () => {
  it('opens merge review when conflicts are present', () => {
    expect(getQuickSyncMergeAction({ conflictCount: 2, readOnly: false })).toBe('open-merge-review');
  });

  it('applies merged locally when read-only and conflict-free', () => {
    expect(getQuickSyncMergeAction({ conflictCount: 0, readOnly: true })).toBe('apply-merged-locally');
  });

  it('applies merged and pushes when writable and conflict-free', () => {
    expect(getQuickSyncMergeAction({ conflictCount: 0, readOnly: false })).toBe('apply-merged-and-push');
  });
});

describe('getQuickSyncSuccessMessage', () => {
  it('returns pulled + pushed for writable merge path', () => {
    expect(getQuickSyncSuccessMessage({
      readOnly: false,
      pulledData: true,
      pushed: true,
      remoteEmpty: false,
      usedMergePath: true,
    })).toBe('Synced (pulled + pushed)');
  });

  it('returns auto-merged locally for read-only merge path', () => {
    expect(getQuickSyncSuccessMessage({
      readOnly: true,
      pulledData: true,
      pushed: false,
      remoteEmpty: false,
      usedMergePath: true,
    })).toBe('Synced (auto-merged locally)');
  });

  it('returns remote-empty then pushed when pull found no remote data and push happened', () => {
    expect(getQuickSyncSuccessMessage({
      readOnly: false,
      pulledData: false,
      pushed: true,
      remoteEmpty: true,
      usedMergePath: false,
    })).toBe('Synced (remote empty, then pushed)');
  });
});
