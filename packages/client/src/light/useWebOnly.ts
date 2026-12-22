import { useEffect, useState } from 'react';
import { isWebOnly } from './mode';
import { onAgentChange } from './agent';

/** True in the web version while no local agent is chosen; follows the agent being set or removed. */
export function useWebOnly(): boolean {
  const [, bump] = useState(0);
  useEffect(() => onAgentChange(() => bump(v => v + 1)), []);
  return isWebOnly();
}
