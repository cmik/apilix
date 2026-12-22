import { useState, useEffect } from 'react';
import { Label, TextInput, Section } from './settingsFormParts';
import { getAgent, getSavedAgentUrl, setAgent, normalizeAgentUrl, onAgentChange } from '../light/agent';

type Check = { state: 'idle' } | { state: 'checking' } | { state: 'ok' } | { state: 'error'; message: string };

/** Web version only: the Apilix server on this machine that the site calls for databases, cookies, proxy, mock... */
export default function LocalAgentTab() {
  const [saved, setSaved] = useState(getAgent);
  const [remember, setRemember] = useState(getAgent()?.remember ?? false);
  const [done, setDone] = useState('');
  useEffect(() => onAgentChange(() => setSaved(getAgent())), []);
  const [url, setUrl] = useState(saved?.url ?? getSavedAgentUrl() ?? 'http://127.0.0.1:3001');
  const [token, setToken] = useState(saved?.token ?? '');
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const [error, setError] = useState('');

  async function test() {
    const base = normalizeAgentUrl(url);
    if (!base || !token.trim()) { setCheck({ state: 'error', message: 'Enter the address (http://127.0.0.1:3001) and the access token.' }); return; }
    setCheck({ state: 'checking' });
    try {
      const res = await fetch(`${base}/api/schedules`, { headers: { 'X-Apilix-Token': token.trim() }, signal: AbortSignal.timeout(5000) });
      if (res.status === 401) setCheck({ state: 'error', message: 'The agent answered, but this access token is not the one it was started with.' });
      else if (!res.ok) setCheck({ state: 'error', message: `The agent answered ${res.status}.` });
      else setCheck({ state: 'ok' });
    } catch {
      setCheck({ state: 'error', message: `No answer from ${base}. Is the agent running, and is this site's address (${window.location.origin}) the one it was started with?` });
    }
  }

  function save() {
    setError(''); setDone('');
    try { setAgent({ url, token, remember }); setDone('Saved: calls now go to this agent.'); } catch (e) { setError((e as Error).message); }
  }
  function remove() { setAgent(null); setToken(''); setCheck({ state: 'idle' }); setDone('The agent is no longer used.'); }

  return (
    <div className="space-y-5">
      <Section title="Local agent">
        <p className="text-xs text-slate-400 leading-relaxed">
          The web version sends requests from your browser. Databases, the cookie jar, proxies, TLS options, the mock server and
          schedules need the Apilix server on your machine: start it as an agent, then enter the address and token it prints.
          With an agent, every call goes through it and the web version behaves like the local web app. The token stays in this browser.
        </p>
        <pre className="text-[11px] text-slate-300 bg-slate-800 border border-slate-700 rounded p-2 overflow-x-auto">{`npm run agent -- ${window.location.origin}`}</pre>
        <div>
          <Label>Agent address</Label>
          <TextInput value={url} onChange={setUrl} placeholder="http://127.0.0.1:3001" />
        </div>
        <div>
          <Label>Access token</Label>
          <TextInput value={token} onChange={setToken} placeholder="printed by the agent at start" type="password" />
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
          Remember the token in this browser (otherwise it is forgotten when the tab closes)
        </label>
        <p className="text-xs text-slate-500">The agent runs scripts and reaches your files and databases with your rights: only enter its token on a site you trust, and give the agent that site's address only.</p>
        <div className="flex items-center gap-2">
          <button onClick={test} className="px-3 py-1.5 text-xs rounded bg-slate-700 hover:bg-slate-600 text-slate-100">Test connection</button>
          <button onClick={save} className="px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white">{saved ? 'Update' : 'Use this agent'}</button>
          {saved && <button onClick={remove} className="px-3 py-1.5 text-xs rounded bg-slate-800 hover:bg-slate-700 text-slate-300">Stop using it</button>}
        </div>
        {check.state === 'checking' && <p className="text-xs text-slate-400">Checking…</p>}
        {check.state === 'ok' && <p className="text-xs text-green-400">Connected: the agent accepts this site and this token.</p>}
        {check.state === 'error' && <p className="text-xs text-red-400">{check.message}</p>}
        {error && <p className="text-xs text-red-400">{error}</p>}
        {done && !error && <p className="text-xs text-green-400">{done}</p>}
        {!saved && getSavedAgentUrl() && <p className="text-xs text-amber-300">The address was kept, but not the access token (it stays in the tab that entered it unless "Remember" is ticked). Enter it again.</p>}
        {saved && <p className="text-xs text-slate-500">In use: {saved.url}. The status bar shows whether it answers.</p>}
      </Section>
    </div>
  );
}
