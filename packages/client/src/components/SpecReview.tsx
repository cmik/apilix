import { useMemo, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection } from '../types';
import { baseOf, markSpecSynced, type SpecSlot } from '../utils/specMemory';
import { applySpecUpdate, planSpecUpdate, type UpdatePlan } from '../utils/specPlan';
import { newOperations, withNewOperations, type NewOperation } from '../utils/specSync';
import type { CollectionItem } from '../types';
import { useToast } from './Toast';

interface Props {
  collection: AppCollection;
  workspaceId: string;
  slot: SpecSlot & { pending: NonNullable<SpecSlot['pending']> };
}

function Row({ checked, onChange, children }: { checked: boolean; onChange: () => void; children: React.ReactNode }) {
  return (
    <li>
      <label className="flex items-start gap-2 text-xs text-slate-300">
        <input type="checkbox" className="mt-0.5" checked={checked} onChange={onChange} />
        <span className="min-w-0 break-words">{children}</span>
      </label>
    </li>
  );
}

/** The fields of every request the plan looks at. */
function flatten(items: CollectionItem[]): unknown[] {
  return items.flatMap(i => (i.item ? flatten(i.item) : [[i.id, i.name, i.request?.method, i.request?.url, i.request?.header, i.request?.body, i.request?.description, i.description]]));
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Brings the collection up to date with the newer version found at the source. Three kinds of change, each with its own
 * default: what the user never touched is updated (ticked), what both the user and the specification changed keeps the
 * user's value unless picked (unticked), and requests whose operation is gone stay unless picked (unticked).
 * Scripts, tests, assertions and schemas are never touched.
 */
export default function SpecReview({ collection, workspaceId, slot }: Props) {
  const { dispatch } = useApp();
  const toast = useToast();
  const source = slot.source;
  const base = baseOf(slot);

  // What the plan reads from the collection: an edit elsewhere (a script, a response) does not need a new plan.
  const planKey = useMemo(() => JSON.stringify(flatten(collection.item)), [collection.item]);
  const model = useMemo(() => {
    let plan: UpdatePlan = { requests: [], removed: [] };
    let news: NewOperation[] = [];
    const errors: string[] = [];
    try { plan = planSpecUpdate(collection, base.text, slot.pending.text, source); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    try { news = newOperations(base.text, slot.pending.text, collection); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    return { plan, news, error: errors.length ? errors.join(' ') : null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey, base.text, slot.pending.text, source]);
  const { plan, news } = model;

  // Defaults: new operations and untouched fields ticked; conflicts and removals unticked.
  const [off, setOff] = useState<Set<string>>(new Set()); // ids ticked by default that the user switched off
  const [on, setOn] = useState<Set<string>>(new Set());   // ids unticked by default that the user switched on
  const flip = (set: Set<string>, id: string) => { const n = new Set(set); if (n.has(id)) n.delete(id); else n.add(id); return n; };

  const autoChanges = plan.requests.flatMap(r => r.changes.filter(c => c.kind === 'auto').map(c => ({ ...c, request: r.name })));
  const conflicts = plan.requests.flatMap(r => r.changes.filter(c => c.kind === 'conflict').map(c => ({ ...c, request: r.name })));
  const acceptedIds = new Set([...autoChanges.filter(c => !off.has(c.id)).map(c => c.id), ...conflicts.filter(c => on.has(c.id)).map(c => c.id)]);
  const removeIds = new Set(plan.removed.filter(r => on.has(`rm::${r.requestId}`)).map(r => r.requestId));
  const newIds = news.map(o => o.id).filter(id => !off.has(id));
  const nothing = acceptedIds.size === 0 && removeIds.size === 0 && newIds.length === 0;

  /** Makes the pending version the reference. Returns false (and says so) when it could not be kept. */
  function finish(message: string, applied: boolean): boolean {
    if (!markSpecSynced(workspaceId, collection._id)) {
      toast.warning(`${applied ? 'The collection was updated, but ' : ''}this version could not be saved as the reference (browser storage full or disabled), so the review stays open. Do not apply it again: ${applied ? 'the changes are already in' : 'check'} the collection.`, 12000);
      return false;
    }
    toast.success(message);
    return true;
  }

  function applyAll() {
    try {
      const merged = applySpecUpdate(collection, plan, acceptedIds, removeIds);
      const added = withNewOperations(merged.collection, slot.pending.text, newIds, source);
      dispatch({ type: 'UPDATE_COLLECTION', payload: added.collection });
      const parts = [
        merged.changed ? plural(merged.changed, 'change') + ' applied' : '',
        added.added ? plural(added.added, 'request') + ' added' : '',
        merged.removed ? plural(merged.removed, 'request') + ' removed' : '',
      ].filter(Boolean);
      finish(`"${collection.info.name}" updated${parts.length ? `: ${parts.join(', ')}` : ''}. This version is now the reference.`, true);
      if (added.literalAddress > 0) toast.warning(`${plural(added.literalAddress, 'new request')} ${added.literalAddress === 1 ? 'has' : 'have'} a fixed server address (no variable could be applied): check before sending.`, 10000);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  function addOnlyNew() {
    try {
      const { collection: next, added, literalAddress } = withNewOperations(collection, slot.pending.text, newIds, source);
      if (added === 0) { toast.warning('No request could be built for the selected operations.'); return; }
      dispatch({ type: 'UPDATE_COLLECTION', payload: next });
      toast.success(`${plural(added, 'request')} added to "${collection.info.name}". Nothing else was changed.`);
      if (literalAddress > 0) toast.warning(`${plural(literalAddress, 'new request')} ${literalAddress === 1 ? 'has' : 'have'} a fixed server address (no variable could be applied): check before sending.`, 10000);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="space-y-3" aria-label="Update review">
      {model.error && <p role="alert" className="text-xs text-red-400">The update could not be prepared: {model.error}</p>}

      {news.length > 0 && (
        <div role="group" aria-label="New operations" className="space-y-1">
          <p className="text-xs text-slate-300">New in the specification, without a request in this collection:</p>
          <ul className="space-y-0.5">
            {news.map(o => (
              <Row key={o.id} checked={!off.has(o.id)} onChange={() => setOff(flip(off, o.id))}>
                <span className="font-mono text-slate-400 inline-block w-14">{o.method}</span><span className="font-mono">{o.path}</span>{o.tag && <span className="text-slate-500"> · {o.tag}</span>}
              </Row>
            ))}
          </ul>
        </div>
      )}

      {autoChanges.length > 0 && (
        <div role="group" aria-label="Changes to apply" className="space-y-1">
          <p className="text-xs text-slate-300">Changed in the specification, not changed by you:</p>
          <ul className="space-y-0.5">
            {autoChanges.map(c => (
              <Row key={c.id} checked={!off.has(c.id)} onChange={() => setOff(flip(off, c.id))}>
                <span className="text-slate-100">{c.request}</span> · {c.label} → <span className="font-mono text-slate-400">{c.theirs}</span>
              </Row>
            ))}
          </ul>
        </div>
      )}

      {conflicts.length > 0 && (
        <div role="group" aria-label="Conflicts" className="space-y-1">
          <p className="text-xs text-amber-300">Changed both by you and in the specification (yours is kept unless you tick):</p>
          <ul className="space-y-0.5">
            {conflicts.map(c => (
              <Row key={c.id} checked={on.has(c.id)} onChange={() => setOn(flip(on, c.id))}>
                <span className="text-slate-100">{c.request}</span> · {c.label}: yours <span className="font-mono text-slate-400">{c.mine}</span>, the specification <span className="font-mono text-slate-400">{c.theirs}</span>
              </Row>
            ))}
          </ul>
        </div>
      )}

      {plan.removed.length > 0 && (
        <div role="group" aria-label="Operations removed" className="space-y-1">
          <p className="text-xs text-slate-300">No longer in the specification (the request stays unless you tick it):</p>
          <ul className="space-y-0.5">
            {plan.removed.map(r => (
              <Row key={r.requestId} checked={on.has(`rm::${r.requestId}`)} onChange={() => setOn(flip(on, `rm::${r.requestId}`))}>
                Remove <span className="text-slate-100">{r.name}</span> <span className="font-mono text-slate-500">{r.operation}</span>
              </Row>
            ))}
          </ul>
        </div>
      )}

      {!model.error && news.length === 0 && autoChanges.length === 0 && conflicts.length === 0 && plan.removed.length === 0 && (
        <p className="text-xs text-slate-400">Nothing in this collection depends on what changed.</p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button onClick={applyAll} disabled={!!model.error || nothing} className="px-3 py-1 rounded bg-orange-600 hover:bg-orange-500 text-xs text-white disabled:opacity-40">
          Apply the selected changes
        </button>
        {news.length > 0 && (
          <button onClick={addOnlyNew} disabled={newIds.length === 0} className="px-3 py-1 rounded bg-slate-700 border border-slate-600 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-40">
            Add only the new requests
          </button>
        )}
        <button onClick={() => finish('This version is now the reference; nothing was changed in the collection.', false)} className="px-3 py-1 rounded text-xs text-slate-300 underline hover:text-slate-100">
          Ignore this version
        </button>
      </div>
      <p className="text-[11px] text-slate-500">
        Applying makes this version the reference: what you leave unticked is not offered again. “Add only the new requests” changes nothing else and keeps the review open. Scripts, tests, assertions and schemas are never touched.
      </p>
    </div>
  );
}
