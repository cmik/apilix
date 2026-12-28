// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import UntrustedCertificateNotice from './UntrustedCertificateNotice';

const dispatch = vi.fn();
let settings: Record<string, unknown> = {};
vi.mock('../store', () => ({ useApp: () => ({ state: { settings }, dispatch }) }));
afterEach(() => { cleanup(); dispatch.mockClear(); settings = {}; });

const host = { host: 'localhost:8443', reason: 'self-signed certificate' };

describe('UntrustedCertificateNotice', () => {
  it('names each server once with the reason, and trusts only the one chosen', () => {
    settings = { tlsExceptions: ['a.test:443'] };
    render(<UntrustedCertificateNotice hosts={[host, host]} />);
    expect(screen.getAllByText('self-signed certificate')).toHaveLength(1);
    fireEvent.click(screen.getByText('Trust this server'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'UPDATE_SETTINGS', payload: { tlsExceptions: ['a.test:443', 'localhost:8443'] } });
  });

  it('says to send again once trusted, and shows nothing without a refused server', () => {
    settings = { tlsExceptions: ['localhost:8443'] };
    const { container, rerender } = render(<UntrustedCertificateNotice hosts={[host]} />);
    expect(screen.getByText(/send or run again/)).toBeTruthy();
    rerender(<UntrustedCertificateNotice hosts={[]} />);
    expect(container.textContent).toBe('');
  });
});
