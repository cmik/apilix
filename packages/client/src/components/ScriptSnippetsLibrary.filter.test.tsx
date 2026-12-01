// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

import ScriptSnippetsLibrary from './ScriptSnippetsLibrary';

afterEach(() => cleanup());

async function openLibrary(target: 'prerequest' | 'test') {
  const user = userEvent.setup();
  render(<ScriptSnippetsLibrary target={target} onInsert={vi.fn()} />);
  await user.click(screen.getByRole('button', { name: /snippets/i }));
  return user;
}

describe('ScriptSnippetsLibrary filter', () => {
  it.each(['prerequest', 'test'] as const)('has a focused filter field for %s snippets', async target => {
    await openLibrary(target);
    const input = screen.getByRole('searchbox', { name: 'Filter snippets' });
    expect(input).toHaveFocus();
  });

  it('shows only matching snippets, with their categories expanded', async () => {
    const user = await openLibrary('prerequest');
    await user.type(screen.getByRole('searchbox', { name: 'Filter snippets' }), 'jwt');

    expect(screen.getByText('Decode JWT Payload')).toBeInTheDocument();
    expect(screen.queryByText('Random String')).not.toBeInTheDocument();
  });

  it('reports when nothing matches', async () => {
    const user = await openLibrary('test');
    await user.type(screen.getByRole('searchbox', { name: 'Filter snippets' }), 'zzzzqqqq');
    expect(screen.getByText(/No snippet matches/)).toBeInTheDocument();
  });

  it('Escape clears the filter first, then closes the library', async () => {
    const user = await openLibrary('prerequest');
    const input = screen.getByRole('searchbox', { name: 'Filter snippets' });
    await user.type(input, 'jwt');
    await user.keyboard('{Escape}');
    expect(input).toHaveValue('');
    expect(screen.getByRole('searchbox', { name: 'Filter snippets' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('searchbox', { name: 'Filter snippets' })).not.toBeInTheDocument();
  });
});
