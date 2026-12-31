import type { ReactNode } from 'react';
import { useWebOnly } from '../light/useWebOnly';

export { useWebOnly };

export const OPEN_LOCAL_AGENT_EVENT = 'apilix-open-local-agent';
export const OPEN_AI_SETTINGS_EVENT = 'apilix-open-ai-settings';

/** What a feature that needs the server shows in the web version without an agent, in place of its screen. */
export function NeedsAgent({ feature, why }: { feature: string; why: string }) {
  return (
    <div className="flex-1 flex items-center justify-center p-8" data-testid="needs-agent">
      <div className="max-w-md text-center space-y-3">
        <h2 className="text-sm font-semibold text-slate-200">{feature} needs the local agent</h2>
        <p className="text-xs text-slate-400 leading-relaxed">
          {why} The web version runs in your browser alone, which cannot do this. Start the Apilix agent on your machine and connect it,
          or use the desktop app.
        </p>
        <button
          onClick={() => window.dispatchEvent(new Event(OPEN_LOCAL_AGENT_EVENT))}
          className="px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white"
        >Set up the local agent</button>
      </div>
    </div>
  );
}

/** Wraps a screen: the screen when it can work, the explanation when it cannot. */
export function RequiresAgent({ feature, why, children }: { feature: string; why: string; children: ReactNode }) {
  return useWebOnly() ? <NeedsAgent feature={feature} why={why} /> : <>{children}</>;
}
