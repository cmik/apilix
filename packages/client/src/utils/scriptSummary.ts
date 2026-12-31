/**
 * What an imported script appears to do, to help the user review it before enabling it. Read from the text with plain
 * substring checks (no parsing, no regex): a script can hide what it does, so this is a reading aid and never a verdict.
 */
import type { PendingScript } from './scriptQuarantine';

export interface ScriptSignal { id: string; label: string; scripts: number }

const SIGNALS: Array<{ id: string; label: string; words: string[] }> = [
  { id: 'send', label: 'sends requests of its own', words: ['sendRequest', 'executeRequest'] },
  { id: 'ai', label: 'sends a message to the AI of your settings, at your cost', words: [] },
  { id: 'variables', label: 'reads or changes variables', words: ['environment', 'globals', 'collectionVariables', 'apx.collection', 'pm.collection', 'variables', 'iterationData', 'apx.flow', 'pm.flow'] },
  { id: 'database', label: 'reads or changes a database', words: ['.db.', 'mongoQuery', 'redisCommand', 'dynamoOperation'] },
  { id: 'request', label: 'reads or changes the request being sent', words: ['apx.request', 'pm.request'] },
  { id: 'flow', label: 'changes which request runs next', words: ['setNextRequest', 'skipRequest'] },
  { id: 'hidden', label: 'builds or decodes code or text while running (harder to review)', words: ['eval(', 'new Function', ' Function(', '=Function(', '.constructor', "'constructor'", '"constructor"', 'import(', 'atob(', 'fromCharCode', 'Buffer.from'] },
];

export function summarizeScripts(scripts: PendingScript[]): ScriptSignal[] {
  return SIGNALS
    .map(({ id, label, words }) => ({ id, label, scripts: scripts.filter((s) => (s.kind === 'AI' ? id === 'ai' : (id === 'database' && s.kind === 'MongoDB') || words.some((w) => s.code.includes(w)))).length }))
    .filter((s) => s.scripts > 0);
}
