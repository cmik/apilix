import { API_BASE } from '../api';
import { apiFetch } from './serverAuth';

const RETRY_MS = 2000;
const CHECK_MS = 10000;

const instanceOf = async (res: Response): Promise<string> => ((await res.json().catch(() => ({}))) as { instance?: string }).instance ?? '';

/**
 * Gives the settings to the local server and makes sure it still has them: it keeps them in memory only, and without
 * them it knows neither the trusted servers nor the custom CA certificates. Sent again when the server was not up yet or
 * was restarted. Returns the function that stops it.
 */
export function keepSettingsSent(settings: unknown): () => void {
  const body = JSON.stringify(settings);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let receivedBy: string | null = null;
  let refused = false;

  async function tick() {
    try {
      if (receivedBy) {
        const res = await apiFetch(`${API_BASE}/settings/instance`);
        if (res.ok && (await instanceOf(res)) !== receivedBy) receivedBy = null;
      }
      if (receivedBy === null && !stopped) {
        const res = await apiFetch(`${API_BASE}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        refused = !res.ok; // for example a token that changed: no hurry
        if (res.ok) receivedBy = await instanceOf(res);
      }
    } catch { refused = false; /* not up: asked again below */ }
    if (!stopped) timer = setTimeout(tick, receivedBy === null && !refused ? RETRY_MS : CHECK_MS);
  }
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}
