import { useEffect, useState } from 'react';

/** Below this width (px) the app uses the phone layout: bottom navigation, side panel as a drawer. */
export const MOBILE_MAX_WIDTH = 767;
const QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

function read(): boolean {
  try { return typeof window !== 'undefined' && !!window.matchMedia?.(QUERY).matches; } catch { return false; }
}

/** True on a narrow screen (phone); follows rotation and window resizes. */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState<boolean>(read);
  useEffect(() => {
    const mq = window.matchMedia?.(QUERY);
    if (!mq) return;
    const onChange = () => setMobile(mq.matches);
    onChange();
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return mobile;
}
