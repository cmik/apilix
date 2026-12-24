import { useApp } from '../store';
import { mergeDomains } from '../utils/domains';
import { isDomainAllowed } from '@apilix/core/domain-allowlist';

/** The domains a run was refused, each with the offer to allow it for the collection. */
export default function BlockedDomainsNotice({ hosts, collectionId }: { hosts: string[]; collectionId: string | undefined }) {
  const { state, dispatch } = useApp();
  if (!collectionId || hosts.length === 0 || state.settings.checkDomains === false) return null;
  const current = state.settings.allowedDomains?.[collectionId] ?? [];
  const allow = (added: string[]) => dispatch({ type: 'UPDATE_SETTINGS', payload: { allowedDomains: { ...state.settings.allowedDomains, [collectionId]: mergeDomains(current, added) } } });
  // a name without a port came from port 80 or 443: it is settled only when both are allowed
  const pending = hosts.filter(h => !isDomainAllowed(`http://${h}`, current) || !isDomainAllowed(`https://${h}`, current));
  return (
    <div role="alert" className="shrink-0 border-b border-amber-800 bg-amber-900/20 px-3 py-2 text-xs text-amber-200">
      {pending.length === 0 ? <span>Added to the allowed domains of the collection: send or run again.</span> : (
        <>
          <p>Blocked: this collection is not allowed to call {pending.length === 1 ? 'this domain' : 'these domains'}. Allow only what you expect.</p>
          <ul className="mt-1 space-y-1">
            {pending.map(h => (
              <li key={h} className="flex items-center gap-2">
                <code className="break-all">{h}</code>
                <button type="button" onClick={() => allow([h])} className="shrink-0 rounded bg-amber-700 px-2 py-0.5 text-white hover:bg-amber-600">Allow</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
