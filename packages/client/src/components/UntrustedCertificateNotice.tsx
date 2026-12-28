import { useApp } from '../store';
import { isTlsException } from '../utils/certificates';
import type { UntrustedHost } from '../types';

/** The servers whose certificate was refused, each with the offer to accept it as it is. */
export default function UntrustedCertificateNotice({ hosts }: { hosts: UntrustedHost[] }) {
  const { state, dispatch } = useApp();
  if (hosts.length === 0) return null;
  const unique = [...new Map(hosts.map(h => [h.host, h])).values()];
  const pending = unique.filter(h => !isTlsException(`https://${h.host}`, state.settings));
  const trust = (host: string) => dispatch({ type: 'UPDATE_SETTINGS', payload: { tlsExceptions: [...(state.settings.tlsExceptions ?? []), host] } });
  return (
    <div role="alert" className="shrink-0 border-b border-amber-800 bg-amber-900/20 px-3 py-2 text-xs text-amber-200">
      {pending.length === 0 ? <span>The certificate of this server is no longer checked: send or run again.</span> : (
        <>
          <p>A call to {pending.length === 1 ? 'this server' : 'these servers'} was not sent: the certificate cannot be trusted. Usual for a server of your own with a self-signed certificate; on another network or site, someone may be intercepting the connection.</p>
          <ul className="mt-1 space-y-1">
            {pending.map(h => (
              <li key={h.host} className="flex flex-wrap items-center gap-2">
                <code className="break-all">{h.host}</code>
                <span className="text-amber-200/70">{h.reason}</span>
                <button type="button" onClick={() => trust(h.host)} className="shrink-0 rounded bg-amber-700 px-2 py-0.5 text-white hover:bg-amber-600">Trust this server</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
