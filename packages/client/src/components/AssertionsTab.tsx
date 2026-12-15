import { useMemo, useState } from 'react';
import { useApp } from '../store';
import type { CollectionItem, DeclarativeAssertion, RequestResponse } from '../types';
import AssertionsAiSuggest from './AssertionsAiSuggest';
import {
  OPS,
  describeAssertion,
  itemAssertions,
  parsePath,
  sanitizeAssertion,
  suggestAssertions,
  type AssertionType,
} from '../utils/itemAssertions';

interface Props {
  collectionId: string;
  item: CollectionItem;
  response: RequestResponse | null;
}

/** A row being edited: it can be incomplete (an empty header name, half a path) and is only saved when valid. */
type Row = Omit<DeclarativeAssertion, 'value'> & { key: number; value?: string };

const TYPE_LABELS: Record<AssertionType, string> = {
  status: 'Status', time: 'Response time', header: 'Header', body: 'Body', json: 'JSON field',
};

const OP_LABELS: Record<string, string> = {
  equals: 'equals', 'not-equals': 'does not equal', in: 'is one of', class: 'is in class',
  lt: 'is less than', lte: 'is at most', exists: 'exists', 'not-exists': 'does not exist',
  contains: 'contains', 'not-contains': 'does not contain', 'starts-with': 'starts with',
  'is-json': 'is valid JSON', 'is-empty': 'is empty', 'not-empty': 'is not empty',
  gt: 'is greater than', gte: 'is at least', type: 'has type', 'length-equals': 'has length',
  'length-gt': 'has length greater than', 'length-lt': 'has length less than', format: 'has format',
};

const VALUELESS = new Set(['exists', 'not-exists', 'is-json', 'is-empty', 'not-empty']);
const JSON_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'null'];
const FORMATS = ['uuid', 'iso-date', 'email', 'url'];
const CLASSES = ['1xx', '2xx', '3xx', '4xx', '5xx'];

const NEW_ROW: Record<string, Omit<DeclarativeAssertion, 'id'>> = {
  status: { type: 'status', op: 'class', value: '2xx' },
  time: { type: 'time', op: 'lt', value: '1000' },
  header: { type: 'header', op: 'exists', name: '' },
  body: { type: 'body', op: 'is-json' },
  json: { type: 'json', op: 'exists', path: '' },
};

let rowKey = 0;
const toRow = (a: DeclarativeAssertion): Row => ({
  ...a,
  key: ++rowKey,
  value: a.value === undefined ? undefined : Array.isArray(a.value) ? a.value.join(', ') : String(a.value),
});
const toAssertion = ({ key: _key, ...a }: Row): DeclarativeAssertion => a as DeclarativeAssertion;

/** What a row needs before it can be saved, in words; null when it is fine. An empty expected value is not saved. */
function problemOf(row: Row): string | null {
  const emptyValue = !VALUELESS.has(row.op) && !(row.value ?? '').trim();
  if (sanitizeAssertion(toAssertion(row)) && !emptyValue) return null;
  if (row.type === 'header' && !row.name?.trim()) return 'Give the header name';
  if (row.type === 'json' && !row.path?.trim()) return 'Give the path, such as data.items[0].id';
  if (row.type === 'json' && parsePath(row.path ?? '') === null) return 'The path is not valid (use data.items[0].id)';
  if (row.type === 'status' && row.op === 'in') return 'Give status codes such as 200, 201';
  if (!VALUELESS.has(row.op) && !(row.value ?? '').trim()) return 'Give the expected value';
  return 'Incomplete';
}

const field = 'bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500';

/**
 * Request tab: checks on the response built from a form (no script). They are saved on the request as soon as they
 * are complete, run with the request (Send and Runner) and show up next to the script tests.
 */
export default function AssertionsTab({ collectionId, item, response }: Props) {
  const { dispatch } = useApp();
  const itemId = item.id ?? '';
  const [rows, setRows] = useState<Row[]>(() => itemAssertions(item).map(toRow));
  const [note, setNote] = useState<string | null>(null);

  function commit(next: Row[]) {
    setRows(next);
    const valid = next.filter(r => problemOf(r) === null).map(toAssertion);
    dispatch({ type: 'SET_ITEM_ASSERTIONS', payload: { collectionId, itemId, assertions: valid } });
  }

  const patch = (key: number, change: Partial<Row>) => commit(rows.map(r => (r.key === key ? { ...r, ...change } : r)));

  function changeType(key: number, type: AssertionType) {
    commit(rows.map(r => (r.key === key ? { ...toRow({ ...NEW_ROW[type] } as DeclarativeAssertion), key, ...(r.id ? { id: r.id } : {}) } : r)));
  }

  function changeOp(row: Row, op: string) {
    const change: Partial<Row> = { op };
    if (row.type === 'json' && op === 'type') change.value = 'string';
    else if (row.type === 'json' && op === 'format') change.value = 'uuid';
    else if (row.type === 'status' && op === 'class') change.value = '2xx';
    else if (VALUELESS.has(op)) change.value = undefined;
    else if (row.value === undefined || ['type', 'format', 'class'].includes(row.op)) change.value = '';
    patch(row.key, change);
  }

  const results = useMemo(() => {
    const map = new Map<string, { passed: boolean; error: string | null }>();
    for (const t of response?.testResults ?? []) {
      if ((t as { assertion?: boolean }).assertion) map.set(t.name, { passed: t.passed === true, error: (t as { error?: string | null }).error ?? null });
    }
    return map;
  }, [response]);

  function suggest() {
    if (!response || response.error) return;
    const have = new Set(rows.filter(r => !problemOf(r)).map(r => describeAssertion(sanitizeAssertion(toAssertion(r)) as DeclarativeAssertion)));
    const fresh = suggestAssertions(response).filter(a => {
      const clean = sanitizeAssertion(a);
      return clean && !have.has(describeAssertion(clean));
    });
    if (fresh.length === 0) { setNote('Nothing new to suggest from this response.'); return; }
    setNote(`${fresh.length} assertion${fresh.length > 1 ? 's' : ''} added from the last response. Values that change from one call to the next are not pinned.`);
    commit([...rows, ...fresh.map(toRow)]);
  }

  const valid = rows.filter(r => problemOf(r) === null).map(r => sanitizeAssertion(toAssertion(r))).filter((a): a is DeclarativeAssertion => !!a);

  function addSuggested(list: DeclarativeAssertion[]) {
    const have = new Set(valid.map(a => describeAssertion(a)));
    const fresh = list.filter(a => !have.has(describeAssertion(a)));
    if (fresh.length === 0) { setNote('Those assertions are already in the list.'); return; }
    setNote(`${fresh.length} assertion${fresh.length > 1 ? 's' : ''} added from the AI suggestions.`);
    commit([...rows, ...fresh.map(a => toRow(a))]);
  }

  return (
    <div className="flex flex-col gap-3 text-xs" data-testid="assertions-tab">
      <p className="text-slate-500">
        Checks on the response, without a script. They run with the request (Send and Runner) and are listed with the tests.
        A database result counts as status 200, a gRPC call has its HTTP-like status, and an XML response is read as the object it converts to (<code className="text-orange-400">user.name</code>).
      </p>

      {rows.length === 0 && <p className="text-slate-500">No assertion yet.</p>}

      <ul className="flex flex-col gap-2">
        {rows.map(row => {
          const problem = problemOf(row);
          const clean = problem ? null : sanitizeAssertion(toAssertion(row));
          const result = clean ? results.get(describeAssertion(clean)) : undefined;
          const ops = (OPS as Record<string, string[]>)[row.type];
          return (
            <li key={row.key} className="rounded border border-slate-700 bg-slate-900/40 p-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="checkbox"
                  aria-label="Enabled"
                  checked={row.enabled !== false}
                  onChange={e => patch(row.key, { enabled: e.target.checked ? undefined : false })}
                  className="accent-orange-500"
                />
                <select aria-label="Check" value={row.type} onChange={e => changeType(row.key, e.target.value as AssertionType)} className={field}>
                  {(Object.keys(TYPE_LABELS) as AssertionType[]).map(t => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
                </select>
                {row.type === 'header' && (
                  <input aria-label="Header name" placeholder="content-type" value={row.name ?? ''} onChange={e => patch(row.key, { name: e.target.value })} className={`${field} w-40`} />
                )}
                {row.type === 'json' && (
                  <input aria-label="JSON path" placeholder="data.items[0].id" value={row.path ?? ''} onChange={e => patch(row.key, { path: e.target.value })} className={`${field} w-52 font-mono`} />
                )}
                <select aria-label="Condition" value={row.op} onChange={e => changeOp(row, e.target.value)} className={field}>
                  {ops.map(o => <option key={o} value={o}>{OP_LABELS[o] ?? o}</option>)}
                </select>
                {!VALUELESS.has(row.op) && (
                  row.type === 'json' && row.op === 'type' ? (
                    <select aria-label="Value" value={row.value ?? 'string'} onChange={e => patch(row.key, { value: e.target.value })} className={field}>
                      {JSON_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  ) : row.type === 'json' && row.op === 'format' ? (
                    <select aria-label="Value" value={row.value ?? 'uuid'} onChange={e => patch(row.key, { value: e.target.value })} className={field}>
                      {FORMATS.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  ) : row.type === 'status' && row.op === 'class' ? (
                    <select aria-label="Value" value={row.value ?? '2xx'} onChange={e => patch(row.key, { value: e.target.value })} className={field}>
                      {CLASSES.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  ) : (
                    <input
                      aria-label="Value"
                      placeholder={row.type === 'status' && row.op === 'in' ? '200, 201' : row.type === 'time' ? 'milliseconds' : 'value or {{variable}}'}
                      value={row.value ?? ''}
                      onChange={e => patch(row.key, { value: e.target.value })}
                      className={`${field} flex-1 min-w-[8rem]`}
                    />
                  )
                )}
                <button
                  type="button"
                  aria-label="Remove assertion"
                  onClick={() => commit(rows.filter(r => r.key !== row.key))}
                  className="ml-auto text-slate-500 hover:text-red-400 px-1 text-base leading-none"
                >×</button>
              </div>
              {problem && <p role="alert" className="mt-1 text-[11px] text-amber-400">Not saved yet: {problem}.</p>}
              {result && (
                <p className={`mt-1 text-[11px] ${result.passed ? 'text-green-400' : 'text-red-400'}`}>
                  {result.passed ? 'Passed on the last response' : `Failed on the last response${result.error ? `: ${result.error}` : ''}`}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Add an assertion"
          value=""
          onChange={e => { if (e.target.value) commit([...rows, toRow({ ...NEW_ROW[e.target.value] } as DeclarativeAssertion)]); }}
          className={field}
        >
          <option value="">+ Add an assertion…</option>
          {(Object.keys(TYPE_LABELS) as AssertionType[]).map(t => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
        </select>
        <button
          type="button"
          onClick={suggest}
          disabled={!response || !!response.error}
          title={response && !response.error ? 'Describe the last response' : 'Send the request first'}
          className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Suggest from the last response
        </button>
      </div>
      {note && <p className="text-slate-400">{note}</p>}
      <AssertionsAiSuggest item={item} response={response} existing={valid} onAdd={addSuggested} />
    </div>
  );
}
