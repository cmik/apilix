import { useEffect, useState } from 'react';
import { isLightMode } from '../light/mode';
import { fetchLatestGitHubVersion, isVersionGreater } from './versionUtils';
import { APP_VERSION } from './whatsNew';

/**
 * The published version when it is newer than this app, else null. GitHub is asked once at start, and not at all when
 * `enabled` is false. The public web version never asks: a visitor has nothing to install.
 */
export function useUpdateCheck(enabled: boolean, current = APP_VERSION): string | null {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || isLightMode()) return;
    const controller = new AbortController();
    fetchLatestGitHubVersion(controller.signal)
      .then(v => { if (!controller.signal.aborted && isVersionGreater(v, current)) setLatest(v); })
      .catch(() => {}); // offline or GitHub unreachable: nothing to say
    return () => { controller.abort(); setLatest(null); };
  }, [enabled, current]);
  return latest;
}
