import type { ConsoleEntry } from '../types';

type ServerStatus = 'checking' | 'online' | 'offline' | 'web' | 'token';

interface StatusBarProps {
  consoleOpen: boolean;
  onToggleConsole: () => void;
  logCount: number;
  lastEntry: ConsoleEntry | null;
  serverStatus: ServerStatus;
  updateAvailable?: boolean;
  latestVersion?: string | null;
  terminalSessionActive?: boolean;
  onSwitchToTerminal?: () => void;
  /** Set in the desktop app only: opens the agent activity in the bottom panel. */
  onSwitchToAgent?: () => void;
  agentActive?: boolean;
  onShowWhatsNew?: () => void;
}

function statusColor(status: number): string {
  // MongoDB synthetic status codes
  if (status === 2200) return 'text-green-400';  // MONGO_SUCCESS
  if (status === 2400) return 'text-yellow-400'; // MONGO_PARTIAL
  // HTTP status codes
  if (status >= 500) return 'text-red-400';
  if (status >= 400) return 'text-yellow-400';
  if (status >= 300) return 'text-sky-400';
  if (status >= 200) return 'text-green-400';
  return 'text-red-400';
}

export default function StatusBar({
  consoleOpen,
  onToggleConsole,
  logCount,
  lastEntry,
  serverStatus,
  updateAvailable,
  latestVersion,
  terminalSessionActive,
  onSwitchToTerminal,
  onSwitchToAgent,
  agentActive,
  onShowWhatsNew,
}: StatusBarProps) {
  const serverDot =
    serverStatus === 'online'
      ? 'bg-green-500'
      : serverStatus === 'offline'
      ? 'bg-red-500'
      : serverStatus === 'web'
      ? 'bg-sky-500'
      : serverStatus === 'token'
      ? 'bg-red-500'
      : 'bg-yellow-500 animate-pulse';
  const serverLabel =
    serverStatus === 'online' ? 'Server online' : serverStatus === 'offline' ? 'Server offline' : serverStatus === 'web' ? 'Web version' : serverStatus === 'token' ? 'Agent: token rejected' : 'Checking…';
  const serverTextColor =
    serverStatus === 'online' ? 'text-green-400' : (serverStatus === 'offline' || serverStatus === 'token') ? 'text-red-400' : serverStatus === 'web' ? 'text-sky-400' : 'text-yellow-400';
  return (
    <div className="flex items-center h-6 px-1 bg-slate-950 border-t border-slate-800 shrink-0 select-none text-xs">
      {/* Console toggle */}
      <button
        onClick={onToggleConsole}
        title={consoleOpen ? 'Hide console' : 'Show console'}
        className={`flex items-center gap-1.5 h-full px-2.5 rounded transition-colors ${
          consoleOpen
            ? 'text-orange-400 bg-orange-900/20 hover:bg-orange-900/30'
            : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
        }`}
      >
        {/* Terminal / console icon */}
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
        <span>Console</span>
        {logCount > 0 && (
          <span
            className={`px-1 rounded text-[10px] font-mono ${
              consoleOpen
                ? 'bg-orange-900/50 text-orange-300'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            {logCount}
          </span>
        )}
      </button>

      {/* Separator */}
      <span className="w-px h-3.5 bg-slate-700 mx-1" />

      {onSwitchToAgent && (
        <>
          <button
            onClick={onSwitchToAgent}
            title="What agents did through MCP"
            className={`flex items-center gap-1.5 h-full px-2.5 rounded transition-colors ${agentActive ? 'text-orange-400 bg-orange-900/20 hover:bg-orange-900/30' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <rect x="5" y="8" width="14" height="11" rx="2" />
              <path strokeLinecap="round" d="M12 4v4M9 13h.01M15 13h.01" />
            </svg>
            <span>Agent</span>
          </button>
          <span className="w-px h-3.5 bg-slate-700 mx-1" />
        </>
      )}

      {/* Terminal session active indicator */}
      {terminalSessionActive && (
        <>
          <button
            onClick={onSwitchToTerminal}
            title="Terminal session running — click to open"
            className="flex items-center gap-1 h-full px-2 text-green-400 hover:text-green-300 hover:bg-slate-800 rounded transition-colors"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse shrink-0" />
            <span>Terminal</span>
          </button>
          <span className="w-px h-3.5 bg-slate-700 mx-1" />
        </>
      )}

      {/* App version */}
      <button
        onClick={onShowWhatsNew}
        title="What's new in this version"
        className="h-full font-mono text-slate-500 hover:text-slate-200 hover:bg-slate-800 rounded px-1.5 transition-colors"
      >
        v{__APP_VERSION__}
      </button>

      {/* Update available badge */}
      {updateAvailable && latestVersion && (
        <>
          <span className="w-px h-3.5 bg-slate-700 mx-1" />
          <a
            href="https://github.com/cmik/apilix/releases/latest"
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-orange-400 hover:text-orange-300 px-1.5 flex items-center gap-1 transition-colors"
            title={`v${latestVersion} is available — click to download`}
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 13.5 12 21m0 0-7.5-7.5M12 21V3" />
            </svg>
            v{latestVersion} available
          </a>
        </>
      )}

      <div className="flex-1" />

      {/* Server status */}
      <span className="flex items-center px-2" title={serverLabel}>
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${serverDot}`} />
      </span>

      {/* Last response pill */}
      {lastEntry?.response && (
        <span className={`font-mono px-2 ${statusColor(lastEntry.response.status)}`}>
          {lastEntry.method}&nbsp;
          <span className="font-semibold">{lastEntry.response.status}</span>
          &nbsp;&mdash;&nbsp;{lastEntry.response.responseTime} ms
        </span>
      )}
    </div>
  );
}
