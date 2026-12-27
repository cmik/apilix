/** Local changes are merged with the remote, never replaced by it. A read-only workspace merges too, but sends nothing. */
export type QuickSyncInitialPhase = 'pull-only' | 'merge-before-push';

export function getQuickSyncInitialPhase(input: { hasLocalUnpushed: boolean }): QuickSyncInitialPhase {
  return input.hasLocalUnpushed ? 'merge-before-push' : 'pull-only';
}

/**
 * Pull in a read-only workspace keeps what was changed on this computer: it can never be sent, so replacing it would
 * lose it for good. The first pull into an empty workspace has nothing to keep.
 */
export function pullKeepsLocalChanges(input: { readOnly: boolean; hasLocalUnpushed: boolean; everSynced: boolean; collectionCount: number }): boolean {
  return input.readOnly && input.hasLocalUnpushed && (input.everSynced || input.collectionCount > 0);
}

export type QuickSyncMergeAction = 'open-merge-review' | 'apply-merged-locally' | 'apply-merged-and-push';

export interface QuickSyncMergeActionInput {
  conflictCount: number;
  readOnly: boolean;
}

export function getQuickSyncMergeAction(input: QuickSyncMergeActionInput): QuickSyncMergeAction {
  if (input.conflictCount > 0) return 'open-merge-review';
  return input.readOnly ? 'apply-merged-locally' : 'apply-merged-and-push';
}

export interface QuickSyncSuccessMessageInput {
  readOnly: boolean;
  pulledData: boolean;
  pushed: boolean;
  remoteEmpty: boolean;
  usedMergePath: boolean;
}

export function getQuickSyncSuccessMessage(input: QuickSyncSuccessMessageInput): string {
  if (input.usedMergePath) {
    if (input.readOnly) return 'Synced (auto-merged locally)';
    return 'Synced (pulled + pushed)';
  }

  if (input.pulledData) {
    return input.pushed ? 'Synced (pulled + pushed)' : 'Synced (pulled)';
  }

  if (input.remoteEmpty) {
    return input.pushed ? 'Synced (remote empty, then pushed)' : 'Remote is empty — nothing to pull';
  }

  return 'Synced successfully';
}
