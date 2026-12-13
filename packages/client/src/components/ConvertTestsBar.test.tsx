// @vitest-environment jsdom

import { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { DeclarativeAssertion } from '../types';
import ConvertTestsBar from './ConvertTestsBar';

afterEach(() => cleanup());

const SCRIPT = [
  'const json = apx.response.json();',
  '',
  'apx.test("Status is 200", () => {',
  '  apx.response.to.have.status(200);',
  '});',
  '',
  'apx.test("Has a name", () => {',
  '  apx.expect(json.data.name).to.be.a("string");',
  '});',
  '',
  'apx.test("Saves the id", () => {',
  '  apx.environment.set("id", json.data.id);',
  '});',
  '',
].join('\n');

describe('ConvertTestsBar', () => {
  it('shows nothing when no test can be converted', () => {
    const { container } = render(<ConvertTestsBar script={'apx.test("a", () => { apx.environment.set("a", 1); });'} existing={[]} onApply={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    cleanup();
    const empty = render(<ConvertTestsBar script="" existing={[]} onApply={() => {}} />);
    expect(empty.container).toBeEmptyDOMElement();
  });

  it('says how many tests can be converted, and changes nothing until the preview is confirmed', () => {
    const onApply = vi.fn();
    render(<ConvertTestsBar script={SCRIPT} existing={[]} onApply={onApply} />);
    expect(screen.getByText(/2 tests can become assertions/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Convert to assertions…'));
    const dialog = screen.getByRole('dialog', { name: 'Convert tests to assertions' });
    expect(within(dialog).getByText('→ Status is 200')).toBeInTheDocument();
    expect(within(dialog).getByText('→ JSON data.name is a string')).toBeInTheDocument();
    expect(within(dialog).getByText(/Saves the id/)).toBeInTheDocument(); // stays a script, with the reason
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('converts the ticked tests only: the script loses them, the assertions are returned', () => {
    const onApply = vi.fn();
    render(<ConvertTestsBar script={SCRIPT} existing={[]} onApply={onApply} />);
    fireEvent.click(screen.getByText('Convert to assertions…'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Has a name' })); // untick
    fireEvent.click(screen.getByText('Convert 1 test'));
    const [remaining, added] = onApply.mock.calls[0] as [string, DeclarativeAssertion[]];
    expect(added).toEqual([{ type: 'status', op: 'equals', value: '200' }]);
    expect(remaining).toBe([
      'const json = apx.response.json();',
      '',
      'apx.test("Has a name", () => {',
      '  apx.expect(json.data.name).to.be.a("string");',
      '});',
      '',
      'apx.test("Saves the id", () => {',
      '  apx.environment.set("id", json.data.id);',
      '});',
      '',
    ].join('\n'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('never adds an assertion the request already has, and tells it', () => {
    const onApply = vi.fn();
    render(<ConvertTestsBar script={SCRIPT} existing={[{ type: 'status', op: 'equals', value: '200' }]} onApply={onApply} />);
    fireEvent.click(screen.getByText('Convert to assertions…'));
    expect(screen.getByText('(already in the list)')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Convert 2 tests'));
    const [remaining, added] = onApply.mock.calls[0] as [string, DeclarativeAssertion[]];
    expect(added).toEqual([{ type: 'status', op: 'equals', value: '200' }, { type: 'json', op: 'type', path: 'data.name', value: 'string' }]);
    expect(remaining).not.toContain('Status is 200');
  });

  it('switches on a matching assertion that is off, so the check still runs once the test is gone', () => {
    const onApply = vi.fn();
    render(<ConvertTestsBar script={SCRIPT} existing={[{ type: 'status', op: 'equals', value: '200', enabled: false }]} onApply={onApply} />);
    fireEvent.click(screen.getByText('Convert to assertions…'));
    expect(screen.getByText(/switched off: it will be switched on/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Convert 2 tests'));
    const [remaining, all] = onApply.mock.calls[0] as [string, DeclarativeAssertion[]];
    expect(remaining).not.toContain('Status is 200');
    expect(all).toEqual([
      { type: 'status', op: 'equals', value: '200' },
      { type: 'json', op: 'type', path: 'data.name', value: 'string' },
    ]);
    expect(all.every(a => a.enabled !== false)).toBe(true);
  });

  it('cannot convert with nothing ticked, and closes with Escape', () => {
    render(<ConvertTestsBar script={SCRIPT} existing={[]} onApply={() => {}} />);
    fireEvent.click(screen.getByText('Convert to assertions…'));
    fireEvent.click(screen.getByText('Select none'));
    expect(screen.getByText('Convert')).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('confirms what was done, and reminds that the request must be saved', () => {
    const Harness = () => {
      const [script, setScript] = useState(SCRIPT);
      return <ConvertTestsBar script={script} existing={[]} onApply={remaining => setScript(remaining)} />;
    };
    render(<Harness />);
    fireEvent.click(screen.getByText('Convert to assertions…'));
    fireEvent.click(screen.getByText('Convert 2 tests'));
    expect(screen.getByRole('status')).toHaveTextContent('2 tests converted into 2 assertions. Save the request to keep the change to the script.');
    expect(screen.queryByText('Convert to assertions…')).toBeNull();
  });
});
