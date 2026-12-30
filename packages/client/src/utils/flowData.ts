import { isSecretInput } from './flowInputs';
import { encodedForms, maskSecrets, SECRET_MASK } from './secretMask';

// The data file a flow runs with, once per row. Kept in memory only: it is not in the workspace, so it is neither synced
// nor exported, and has to be chosen again once the app is restarted.

export interface DataFile { name: string; columns: string[]; rows: Array<Array<string | null>> }

/** What the last run with a data file was asked with, to offer it again and to run some rows again. */
export interface DataLaunch { file: DataFile; bail: boolean; values: Record<string, string> }

const launches = new Map<string, DataLaunch>();
/** `key`: of the run, see `flowRunKey`. */
export const getLaunch = (key: string): DataLaunch | undefined => launches.get(key);
export function setLaunch(key: string, launch: DataLaunch | undefined): void { if (launch) launches.set(key, launch); else launches.delete(key); }

/** The values of a row that are not shown nor written, in each form a request can send them. */
export function rowSecrets(columns: readonly string[], values: ReadonlyArray<string | null>): string[] {
  return [...new Set(columns.flatMap((name, i) => { const value = values[i] ?? ''; return isSecretInput(name) && value.trim().length >= 4 ? encodedForms(value) : []; }))];
}

const CELL_SHOWN = 200;
/** The values of a row as a table shows them: a secret one is hidden, in the other columns too. */
export function rowTexts(columns: readonly string[], values: ReadonlyArray<string | null>, masked = true, mask: (text: string) => string = t => t): string[] {
  const own = new Set(masked ? rowSecrets(columns, values) : []);
  return values.map((value, i) => {
    if (!value) return '';
    if (masked && isSecretInput(columns[i])) return SECRET_MASK;
    // hidden before it is cut: the end of what is shown can be in the middle of a secret
    return (masked ? mask(maskSecrets(value.slice(0, 20_000), own)) : value).slice(0, CELL_SHOWN);
  });
}
