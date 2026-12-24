// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import BlockedDomainsNotice from './BlockedDomainsNotice';

const dispatch = vi.fn();
let settings: Record<string, unknown> = {};
vi.mock('../store', () => ({ useApp: () => ({ state: { settings }, dispatch }) }));
afterEach(() => { cleanup(); dispatch.mockClear(); settings = {}; });

describe('BlockedDomainsNotice', () => {
  it('offers to allow each refused domain for the collection', () => {
    settings = { allowedDomains: { c: ['a.test'] } };
    render(<BlockedDomainsNotice hosts={['b.test']} collectionId="c" />);
    fireEvent.click(screen.getByText('Allow'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'UPDATE_SETTINGS', payload: { allowedDomains: { c: ['a.test', 'b.test'] } } });
  });

  it('still offers a domain that is allowed on the other default port only', () => {
    settings = { allowedDomains: { c: ['b.test:80'] } };
    render(<BlockedDomainsNotice hosts={['b.test']} collectionId="c" />);
    expect(screen.getByText('Allow')).toBeTruthy();
  });

  it('says to send again once allowed, and nothing when the check is off', () => {
    settings = { allowedDomains: { c: ['b.test'] } };
    const { container, rerender } = render(<BlockedDomainsNotice hosts={['b.test']} collectionId="c" />);
    expect(screen.getByText(/send or run again/)).toBeTruthy();
    settings = { checkDomains: false };
    rerender(<BlockedDomainsNotice hosts={['b.test']} collectionId="c" />);
    expect(container.textContent).toBe('');
  });
});
