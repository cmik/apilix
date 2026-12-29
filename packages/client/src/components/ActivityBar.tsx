import { useState, useEffect, lazy, Suspense, startTransition } from 'react';
import { canCapture } from '../utils/desktopFeatures';
import { useApp } from '../store';
import apilixLogo from '../assets/apilix.svg';
import {
  IconRequests,
  IconEnvironments,
  IconHistory,
  IconRunner,
  IconMock,
  IconCapture,
  IconCookies,
  IconSettings,
  IconSun,
  IconMoon,
  IconMonitor,
  IconDatabase,
  IconSchema,
  IconSchedule,
  IconFlow,
} from './Icons';

import { showFlowsUsing } from '../utils/flowUse';

const WorkspaceManagerModal = lazy(() => import('./WorkspaceManagerModal'));

type View = 'request' | 'runner' | 'environments' | 'mock' | 'capture' | 'history' | 'database' | 'schemas' | 'schedules' | 'flows';

interface NavItem {
  key: View;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'request',      label: 'Requests', icon: IconRequests },
  { key: 'environments', label: 'Envs',     icon: IconEnvironments },
  { key: 'history',      label: 'History',  icon: IconHistory },
  { key: 'runner',       label: 'Runner',   icon: IconRunner },
  { key: 'flows',        label: 'Flows',    icon: IconFlow },
  { key: 'mock',         label: 'Mock',     icon: IconMock },
  { key: 'capture',      label: 'Capture',  icon: IconCapture },
  { key: 'database',     label: 'Database', icon: IconDatabase },
  { key: 'schemas',      label: 'Schemas',  icon: IconSchema },
  { key: 'schedules',    label: 'Schedules', icon: IconSchedule },
];

interface Props {
  settingsTheme: 'dark' | 'light' | 'system';
  cookieManagerOpen: boolean;
  onToggleCookieManager: () => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  /** The user picked a view in the menu (the side panel opens again if it was folded away). */
  onNavigate?: () => void;
  /** Phone: a bar along the bottom edge, scrolling sideways, instead of the vertical column. */
  mobile?: boolean;
  /** Phone: the active view was tapped again (the app uses it to open the side panel). */
  onActiveTap?: () => void;
}

export default function ActivityBar({
  settingsTheme,
  cookieManagerOpen,
  onToggleCookieManager,
  onToggleTheme,
  onOpenSettings,
  onNavigate,
  mobile = false,
  onActiveTap,
}: Props) {
  const { state, dispatch } = useApp();
  const [manageOpen, setManageOpen] = useState(false);
  const BOTTOM_BTN = mobile ? 'flex items-center justify-center min-w-[3rem] px-2 shrink-0' : 'w-full flex items-center justify-center py-2.5';

  useEffect(() => {
    function onOpen() { setManageOpen(true); }
    document.addEventListener('apilix:openWorkspaceManager', onOpen);
    return () => document.removeEventListener('apilix:openWorkspaceManager', onOpen);
  }, []);

  return (
    <div
      className={mobile
        ? 'shrink-0 w-full bg-slate-950 border-t border-slate-800 flex flex-row items-stretch overflow-x-auto overflow-y-hidden z-10'
        : 'w-[72px] shrink-0 h-full bg-slate-950 border-r border-slate-800 flex flex-col items-center py-2 overflow-hidden z-10'}
      style={mobile ? { height: 'calc(3.5rem + env(safe-area-inset-bottom))', paddingBottom: 'env(safe-area-inset-bottom)', scrollbarWidth: 'none' } : undefined}
      data-testid="activity-bar"
    >
      {/* Brand logo */}
      {!mobile && (
        <div className="mb-2 mt-1 select-none px-2">
          <img src={apilixLogo} alt="Apilix" title="APILIX" className="w-16 h-16 object-contain" />
        </div>
      )}

      {manageOpen && (
        <Suspense fallback={null}>
          <WorkspaceManagerModal onClose={() => setManageOpen(false)} />
        </Suspense>
      )}

      {/* Nav icons */}
      <nav className={mobile ? 'flex flex-row items-stretch gap-0.5 px-1' : 'flex flex-col items-center gap-0.5 flex-1 min-h-0 overflow-y-auto [scrollbar-width:none] w-full px-1'}>
        {NAV_ITEMS.filter(item => item.key !== 'capture' || canCapture()).map(({ key, label, icon: IconComponent }) => {
          const active =
            state.view === key ||
            (key === 'environments' && (state.view === 'globals' || state.view === 'variables'));
          return (
            <button
              key={key}
              onClick={() => { if (key === 'flows') showFlowsUsing(null); /* the page itself, not what a request asked for */ if (key !== state.view) onNavigate?.(); else if (mobile) onActiveTap?.(); startTransition(() => dispatch({ type: 'SET_VIEW', payload: key })); }}
              title={label}
              className={`relative flex flex-col items-center justify-center gap-0.5 rounded transition-colors ${mobile ? 'min-w-[4.25rem] px-2 py-1.5 shrink-0' : 'w-full py-2.5'} ${
                active
                  ? 'text-orange-400 bg-slate-800'
                  : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              {active && (
                <span className={mobile ? 'absolute top-0 left-2 right-2 h-0.5 bg-orange-400 rounded-b' : 'absolute left-0 top-2 bottom-2 w-0.5 bg-orange-400 rounded-r'} />
              )}
              <IconComponent className="w-5 h-5 leading-none" />
              <span className="text-[10px] font-medium leading-none mt-0.5">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Bottom: settings + cookie manager + theme toggle */}
      <div className={mobile ? 'flex flex-row items-stretch gap-0.5 px-1 shrink-0' : 'flex flex-col items-center gap-0.5 w-full px-1'}>
        <button
          onClick={onOpenSettings}
          title="Settings"
          className={`${BOTTOM_BTN} rounded text-slate-500 hover:text-slate-200 hover:bg-slate-800/60 transition-colors`}
        >
          <IconSettings />
        </button>
        <button
          onClick={onToggleCookieManager}
          title="Cookie Manager"
          className={`${BOTTOM_BTN} rounded transition-colors ${
            cookieManagerOpen
              ? 'text-orange-400 bg-slate-800'
              : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800/60'
          }`}
        >
          <IconCookies />
        </button>
        <button
          onClick={onToggleTheme}
          title={
            settingsTheme === 'light' ? 'Switch to dark theme' :
            settingsTheme === 'dark'  ? 'Switch to system theme' :
                                        'Switch to light theme'
          }
          className={`${BOTTOM_BTN} rounded text-slate-500 hover:text-slate-200 hover:bg-slate-800/60 transition-colors`}
        >
          {settingsTheme === 'light' ? (
            <IconMoon />
          ) : settingsTheme === 'dark' ? (
            <IconMonitor />
          ) : (
            <IconSun />
          )}
        </button>
      </div>
    </div>
  );
}
