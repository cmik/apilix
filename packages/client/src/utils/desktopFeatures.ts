/**
 * What the page can do depending on where it runs. The desktop app (Electron) gives the page `window.electronAPI`;
 * in a plain browser (dev server, a phone on the local network) these features have nothing behind them.
 */
type DesktopApi = { cdpLaunchChrome?: unknown; terminalStart?: unknown; openFileDialog?: unknown };

function api(): DesktopApi | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { electronAPI?: DesktopApi }).electronAPI ?? null;
}

/** Launching Chrome with a debugging port to record traffic (Capture view). */
export const canCapture = (): boolean => typeof api()?.cdpLaunchChrome === 'function';
/** The integrated terminal (Console panel, Terminal settings). */
export const hasTerminal = (): boolean => typeof api()?.terminalStart === 'function';
/** A native "open file" dialog (path pickers). */
export const hasFileDialog = (): boolean => typeof api()?.openFileDialog === 'function';

/** True when the page was opened from another device than the one running the server (a phone on the LAN). */
export function isRemoteBrowser(): boolean {
  if (typeof window === 'undefined' || api()) return false;
  const h = window.location.hostname;
  const local = h === '' || h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || /^127\./.test(h) || h === '[::1]' || h === '::1';
  return !local;
}
