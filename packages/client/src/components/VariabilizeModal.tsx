import { useMemo } from 'react';
import CaptureImportModal, { type CaptureImportChoice } from './CaptureImportModal';
import { useApp, generateId } from '../store';
import { useToast } from './Toast';
import { sanitizeRules } from '../utils/captureRules';
import { httpRequests, requestsToEntries, variabilizeTree } from '../utils/collectionVariabilize';
import { findItemInTree, updateItemById } from '../utils/treeHelpers';
import type { AppCollection } from '../types';

interface Props {
  collection: AppCollection;
  /** A folder of the collection; absent = the whole collection. */
  folderId?: string;
  onClose: () => void;
}

/** Find the tokens, ids and hosts in saved requests and replace them by variables, with the same review as a capture import. */
export default function VariabilizeModal({ collection, folderId, onClose }: Props) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const folder = folderId ? findItemInTree(collection.item, folderId) : null;
  const scope = folder?.item ?? collection.item;
  const entries = useMemo(() => requestsToEntries(httpRequests(scope)), [scope]);

  function confirm(choice: CaptureImportChoice) {
    const { tree, envValues, changed } = variabilizeTree(scope, choice.candidates);
    if (changed.length === 0) { toast.info('No request contained the chosen values.'); onClose(); return; }

    if (envValues.length) {
      const rows = envValues.map(v => ({ key: v.key, value: v.value, enabled: true, ...(v.secret ? { secret: true } : {}) }));
      const existing = state.environments.find(e => e._id === choice.environmentId);
      if (existing) {
        const keys = new Set(rows.map(r => r.key));
        dispatch({ type: 'UPDATE_ENVIRONMENT', payload: { ...existing, values: [...existing.values.filter(v => !keys.has(v.key)), ...rows] } });
      } else {
        const id = generateId();
        dispatch({ type: 'ADD_ENVIRONMENT', payload: { _id: id, name: choice.newEnvName, values: rows } });
        if (!state.activeEnvironmentId) dispatch({ type: 'SET_ACTIVE_ENV', payload: id });
      }
    }

    const nextItems = folder && folderId ? updateItemById(collection.item, folderId, { ...folder, item: tree }) : tree;
    dispatch({ type: 'UPDATE_COLLECTION', payload: { ...collection, item: nextItems } });
    // Open tabs hold their own copy of a request: bring them up to date
    for (const tab of state.tabs) {
      const fresh = tab.collectionId === collection._id ? changed.find(c => c.id === tab.item.id) : undefined;
      if (fresh) dispatch({ type: 'UPDATE_TAB_ITEM', payload: { tabId: tab.id, item: fresh } });
    }
    toast.success(`${changed.length} request${changed.length === 1 ? '' : 's'} updated, ${envValues.length} variable${envValues.length === 1 ? '' : 's'} stored.`);
    onClose();
  }

  return (
    <CaptureImportModal
      mode="collection"
      title={`Replace values by variables in “${folder?.name ?? collection.info.name}”`}
      entries={entries}
      collections={[]}
      environments={state.environments}
      activeEnvironmentId={state.activeEnvironmentId}
      initialTarget=""
      rules={sanitizeRules(state.settings.captureRules)}
      onRulesChange={captureRules => dispatch({ type: 'UPDATE_SETTINGS', payload: { captureRules } })}
      onCancel={onClose}
      onConfirm={confirm}
    />
  );
}
