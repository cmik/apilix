// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { FlowRun, RowRun } from '../../utils/flowRun';
import FlowRows from './FlowRows';
import InputsDialog from './InputsDialog';

vi.mock('../VarInput', () => ({ default: ({ variableSuggestions: _s, onChange, ...rest }: { variableSuggestions: unknown; onChange: (v: string) => void }) => <input {...rest} onChange={e => onChange(e.target.value)} /> }));
afterEach(cleanup);

const row = (n: number, status: RowRun['status'], values: string[]): RowRun => ({ row: n, status, values, message: '', durationMs: n, steps: [], count: 0, nodes: new Map(), taken: new Set() });
const run: FlowRun = { status: 'failed', message: '', runId: 'R', startedAt: 1, durationMs: 1, steps: [], nodes: new Map(), taken: new Set(), data: { file: 'u.csv', columns: ['user', 'password'], total: 3, rows: [row(1, 'passed', ['ada', 'pw1']), row(2, 'failed', ['bob', 'pw2']), row(3, 'failed', ['at sesame3', 'sesame3'])] } };

describe('the rows of a run', () => {
  it('failed ones only, a row to look at, and the failed ones again; a secret column is hidden', () => {
    const [onRow, onRerun] = [vi.fn(), vi.fn()];
    render(<FlowRows run={run} shown={2} phone={false} mask={t => t} onRow={onRow} onRerun={onRerun} />);
    expect(screen.queryByText('pw1')).toBeNull();
    expect(screen.queryByText(/sesame3/)).toBeNull(); // in another column, of a row that is not the one shown
    fireEvent.click(screen.getByText('ada'));
    expect(onRow).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.queryByText('ada')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run the 2 again' }));
    expect(onRerun).toHaveBeenCalledWith([2, 3]);
  });
});

describe('the data file of a run', () => {
  it('is read, shown with what each column is for, and given to the run', async () => {
    const onRun = vi.fn();
    const { container } = render(<InputsDialog name="F" inputs={[{ name: 'user', value: '' }, { name: 'age', value: '3' }]} last={{}} suggestions={[]} onRun={onRun} onCancel={() => {}} />);
    const choose = (name: string, text: string) => fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [Object.assign(new File([text], name), { arrayBuffer: async () => new TextEncoder().encode(text).buffer })] } });
    choose('bad.csv', 'a,a\n1,2');
    expect(await screen.findByRole('alert')).toHaveTextContent('two columns named "a"');
    choose('u.csv', 'user;token;plan\nada;sesame;free\nbob;open;paid');
    await waitFor(() => expect(screen.getByText('ada')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('sesame')).toBeNull();
    expect(screen.getAllByText('variable').length).toBe(2);
    expect(screen.queryByLabelText('user')).toBeNull(); // its column gives it
    fireEvent.change(screen.getByLabelText('age'), { target: { value: '9' } });
    fireEvent.click(screen.getByLabelText('Stop at the first row that fails'));
    fireEvent.click(screen.getByRole('button', { name: 'Run 2 rows' }));
    expect(onRun).toHaveBeenCalledWith({ user: '', age: '9' }, { bail: true, file: { name: 'u.csv', columns: ['user', 'token', 'plan'], rows: [['ada', 'sesame', 'free'], ['bob', 'open', 'paid']] } });
  });

  it('the run waits for the file; what was typed before is not used without being seen', async () => {
    const onRun = vi.fn();
    const { container } = render(<InputsDialog name="F" inputs={[{ name: 'user', value: 'guest' }]} last={{ user: 'admin' }} suggestions={[]} onRun={onRun} onCancel={() => {}} />);
    const choose = (name: string, text: string, wait?: Promise<void>) => fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [Object.assign(new File([text], name), { arrayBuffer: async () => { await wait; return new TextEncoder().encode(text).buffer; } })] } });
    let go!: () => void;
    choose('old.csv', 'user\nold', new Promise(done => { go = done; }));
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    choose('new.json', '[{"user":"ada"},{"age":3}]');
    await screen.findByText('new.json');
    go();
    await new Promise(done => setTimeout(done, 20));
    expect(screen.getByText('new.json')).toBeInTheDocument(); // not the one that took longer
    expect(screen.getByLabelText('user')).toHaveValue('admin'); // for the row without it
    choose('all.csv', 'user\nada');
    await screen.findByText('all.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 row' }));
    expect(onRun.mock.lastCall![0]).toEqual({ user: '' });
  });
});
