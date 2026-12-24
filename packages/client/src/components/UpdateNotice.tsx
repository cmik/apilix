import { useState } from 'react';
import { useApp } from '../store';
import { isVersionGreater } from '../utils/versionUtils';
import { APP_VERSION } from '../utils/whatsNew';

/** Card shown at start when a newer version is published. It stays until answered and stays under every dialog.
 * `raised`: leaves the corner to the notices of the agent access (McpBridge). */
export default function UpdateNotice({ latest, raised = false }: { latest: string | null; raised?: boolean }) {
  const { state, dispatch } = useApp();
  const [closed, setClosed] = useState(false);
  const skipped = state.settings.skippedVersion;
  if (!latest || closed || (skipped && !isVersionGreater(latest, skipped))) return null;
  return (
    <div
      role="status"
      className={`fixed ${raised ? 'bottom-40' : 'bottom-8 max-md:bottom-[calc(6rem+env(safe-area-inset-bottom))]'} right-4 max-md:left-4 md:w-80 z-30 rounded-lg border border-slate-600 bg-slate-800 p-4 shadow-2xl`}
    >
      <button onClick={() => setClosed(true)} aria-label="Close" title="Close" className="absolute top-2 right-2 w-6 h-6 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-700">×</button>
      <p className="pr-6 text-sm font-medium text-slate-100">A new version is available</p>
      <p className="mt-1 text-xs text-slate-400">Apilix {latest} is available. You have {APP_VERSION}.</p>
      <div className="mt-3 flex items-center gap-2">
        <a
          href="https://github.com/cmik/apilix/releases/latest"
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => setClosed(true)}
          className="rounded bg-orange-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-orange-500"
        >Download</a>
        <button
          onClick={() => dispatch({ type: 'UPDATE_SETTINGS', payload: { skippedVersion: latest } })}
          className="rounded px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700"
        >Skip this version</button>
      </div>
    </div>
  );
}
