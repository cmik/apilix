import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection } from '../types';
import { latestRunOf, MAX_SPEC_CHARS, parseSpecText } from '../utils/openApiCoverage';
import { forgetSpec, getSpecSlot, onSpecSlotsChanged, pruneSpecs, rememberSpec, type RememberOutcome, type SpecSlot } from '../utils/specMemory';
import CoverageView from './CoverageView';
import ConformanceView from './ConformanceView';
import SpecChangesView from './SpecChangesView';
import SpecSource from './SpecSource';
import SpecUpdates from './SpecUpdates';
import { useToast } from './Toast';

interface Props {
  collection: AppCollection;
  onClose: () => void;
}

type Tab = 'coverage' | 'conformance' | 'changes';
const TABS: { id: Tab; label: string }[] = [
  { id: 'coverage', label: 'Coverage' },
  { id: 'conformance', label: 'Conformance' },
  { id: 'changes', label: 'Changes' },
];

/** True for a text that parses as an OpenAPI / Swagger document: only those are worth remembering. */
function isSpec(text: string): boolean {
  try {
    const spec = parseSpecText(text);
    return !!(spec.openapi || spec.swagger);
  } catch {
    return false;
  }
}

/**
 * The OpenAPI specification of a collection: how much of it the requests cover, whether the responses of the last run
 * match its schemas, and what changed since an older version. The specification is remembered for the collection on
 * this device only (see utils/specMemory.ts).
 */
export default function CollectionCoverageModal({ collection, onClose }: Props) {
  const { state } = useApp();
  const toast = useToast();
  const workspaceId = state.activeWorkspaceId ?? '';
  const [tab, setTab] = useState<Tab>('coverage');
  const [slot, setSlot] = useState<SpecSlot | undefined>(() => getSpecSlot(workspaceId, collection._id));
  const [specText, setSpecText] = useState(() => slot?.current.text ?? '');
  const [specName, setSpecName] = useState(() => slot?.current.name ?? '');
  const [outcome, setOutcome] = useState<RememberOutcome | null>(null);
  const lastCommitted = useRef(slot?.current.text ?? '');

  const run = useMemo(
    () => latestRunOf(collection._id, [...state.recentRuns, ...state.savedRuns]),
    [collection._id, state.recentRuns, state.savedRuns],
  );

  // Keep the specification as soon as it is a real one and the user is done with it (file chosen or field left).
  function commit(text: string, name: string) {
    if (!text.trim() || text === lastCommitted.current || !isSpec(text)) return;
    lastCommitted.current = text;
    const result = rememberSpec(workspaceId, collection._id, { name, text });
    setOutcome(result === 'saved' || result === 'unchanged' ? null : result);
    setSlot(getSpecSlot(workspaceId, collection._id));
  }

  async function loadFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_SPEC_CHARS) {
      toast.error('The specification is too large (over 5 MB).');
      return;
    }
    const text = await file.text();
    setSpecText(text);
    setSpecName(file.name);
    commit(text, file.name);
  }

  function onText(text: string, doCommit: boolean) {
    setSpecText(text);
    if (text !== specText) setSpecName('');
    if (doCommit) commit(text, text === specText ? specName : '');
  }

  function forget() {
    forgetSpec(workspaceId, collection._id);
    lastCommitted.current = '';
    setSlot(undefined);
    setOutcome(null);
  }

  // The source, a newer version found at startup or by the button: follow what is in storage.
  useEffect(() => onSpecSlotsChanged(() => setSlot(getSpecSlot(workspaceId, collection._id))), [workspaceId, collection._id]);

  // Specifications of collections that were deleted are not worth keeping.
  useEffect(() => {
    if (Array.isArray(state.collections)) pruneSpecs(workspaceId, state.collections.map(c => c._id));
  }, [workspaceId, state.collections]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative z-10 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-4xl mx-4 flex flex-col max-h-[88vh]">
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700 shrink-0">
          <h2 className="text-sm font-semibold text-slate-200">
            OpenAPI coverage and contract
            <span className="ml-2 text-slate-500 font-normal">{collection.info.name}</span>
          </h2>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-200 text-xl leading-none" aria-label="Close">×</button>
        </div>

        <div className="px-5 py-4 overflow-y-auto space-y-4">
          <SpecSource specText={specText} specName={specName} onText={onText} onFile={f => { void loadFile(f); }} slot={slot} outcome={outcome} onForget={forget} />
          <SpecUpdates key={`${collection._id}:${slot ? 'slot' : 'none'}`} collection={collection} workspaceId={workspaceId} slot={slot} />

          <div role="tablist" aria-label="OpenAPI tools" className="flex gap-1 border-b border-slate-800">
            {TABS.map(t => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-1.5 text-xs -mb-px border-b-2 ${tab === t.id ? 'border-orange-500 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {tab === 'coverage' && <CoverageView collection={collection} specText={specText} run={run} />}
          {tab === 'conformance' && <ConformanceView collection={collection} specText={specText} run={run} onClose={onClose} />}
          {tab === 'changes' && <SpecChangesView collection={collection} specText={specText} slot={slot} />}
        </div>
      </div>
    </div>
  );
}
