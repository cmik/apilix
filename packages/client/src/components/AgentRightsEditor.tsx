import { useState } from 'react';
import type { AppSettings, Workspace } from '../types';
import type { AgentHello } from '../utils/agentSupport';
import { RIGHTS_FEATURES, startingDoc, blockOf, rightsOf, hostsOf, setRight, setHosts, setOverride, validateRights, isOldServer } from '../utils/agentRights';
import type { RightsDoc } from '../utils/agentRights';

interface Props {
  s: AppSettings;
  u: (p: Partial<AppSettings>) => void;
  disabled: boolean;
  hello: AgentHello | null;
  workspaces: Workspace[];
}

/** Settings > Agent > Rights: the rights of the MCP server, set here instead of on its command line. */
export default function AgentRightsEditor({ s, u, disabled, hello, workspaces }: Props) {
  const managed = s.agentRightsManaged === true;
  const [scope, setScope] = useState('global');
  const [hostsText, setHostsText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // edits that go together (running requests + hosts) pass through states the server would refuse: kept here until consistent
  const [draft, setDraft] = useState<RightsDoc | null>(null);
  const doc = draft ?? ((s.agentRights ?? { version: 1, global: {} }) as RightsDoc);
  const hostInfo = hostsOf(doc);
  const own = scope !== 'global' && !!doc.workspaces?.[scope];

  const save = (next: RightsDoc) => {
    const problem = validateRights(next);
    setError(problem);
    if (problem) { setDraft(next); return false; }
    setDraft(null);
    u({ agentRights: next as Record<string, unknown> });
    return true;
  };

  const turnOn = (on: boolean) => {
    setDraft(null);
    setError(null);
    if (!on) { u({ agentRightsManaged: false }); return; }
    // start from the rights the server runs with, so that nothing changes until you edit the grid
    u({ agentRightsManaged: true, agentRights: (s.agentRights as RightsDoc | undefined) ?? (startingDoc(hello?.policy as RightsDoc | undefined) as Record<string, unknown>) });
  };

  const block = blockOf(doc, scope);
  const editable = managed && !disabled && (scope === 'global' || own);

  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-xs text-slate-200">
        <input type="checkbox" checked={managed} disabled={disabled} onChange={e => turnOn(e.target.checked)} />
        Manage the rights of the MCP server here
      </label>
      <p className="text-xs text-slate-500">
        {managed
          ? 'The rights below are the only ones that apply: the --allow options of the server are ignored. A change applies from the agent\'s next call. If the rights below are inconsistent, nothing is granted.'
          : 'Off by default: the rights are those given on the server\'s command line (listed above). Turning this on starts from those rights, so nothing changes until you edit them.'}
      </p>
      {isOldServer(hello) && <p className="text-xs text-amber-300">The connected MCP server is older than the app and does not apply the rights of the flows (it may show them to an agent that can read the requests): update the Apilix CLI that starts it.</p>}
      {managed && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="text-slate-400" htmlFor="agent-rights-scope">Applies to</label>
            <select id="agent-rights-scope" value={scope} onChange={e => setScope(e.target.value)} className="rounded border border-slate-600 bg-slate-800 px-2 py-1 text-slate-200">
              <option value="global">All workspaces</option>
              {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}{doc.workspaces?.[w.id] ? ' (own rights)' : ''}</option>)}
            </select>
            {scope !== 'global' && (
              <label className="flex items-center gap-1 text-slate-300">
                <input type="checkbox" checked={own} disabled={disabled} onChange={e => save(setOverride(doc, scope, e.target.checked))} />
                Own rights for this workspace
              </label>
            )}
          </div>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-slate-500"><th className="font-normal py-1">Feature</th>{['read', 'create', 'write', 'delete', 'execute'].map(r => <th key={r} className="font-normal w-16 text-center">{r}</th>)}</tr></thead>
            <tbody>
              {RIGHTS_FEATURES.map(({ feature, label, rights }) => (
                <tr key={feature} className="border-t border-slate-800">
                  <td className="py-1 text-slate-300">{label}</td>
                  {['read', 'create', 'write', 'delete', 'execute'].map(r => (
                    <td key={r} className="text-center">
                      {rights.includes(r) && (
                        <input type="checkbox" aria-label={`${label} ${r}`} checked={rightsOf(block, feature).includes(r)} disabled={!editable} onChange={e => save(setRight(doc, scope, feature, r, e.target.checked))} />
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="space-y-1">
            <div className="text-xs text-slate-300">Hosts requests may reach (all workspaces)</div>
            <textarea
              rows={3}
              aria-label="Allowed hosts"
              disabled={disabled || hostInfo.any}
              value={hostsText ?? hostInfo.hosts.join('\n')}
              onChange={e => { setHostsText(e.target.value); save(setHosts(doc, e.target.value.split('\n').map(h => h.trim()).filter(Boolean), false)); }}
              placeholder={'api.example.com\n*.example.com\nlocalhost:3000'}
              className="w-full rounded border border-slate-600 bg-slate-800 px-2 py-1 font-mono text-xs text-slate-200 focus:outline-none focus:border-orange-500"
            />
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={hostInfo.any} disabled={disabled} onChange={e => { setHostsText(null); save(setHosts(doc, [], e.target.checked)); }} />
              Any host
            </label>
            {hostInfo.any && <p className="text-xs text-amber-400">Requests, and the secrets they carry, can then be sent to any host this computer can reach.</p>}
            <p className="text-xs text-slate-500">Needed as soon as running requests is allowed. A run that reaches another host is blocked.</p>
          </div>
          {error && <p role="alert" className="text-xs text-red-400">Not applied yet: {error} The change is kept here and applied as soon as the grid is consistent.</p>}
        </>
      )}
    </div>
  );
}
