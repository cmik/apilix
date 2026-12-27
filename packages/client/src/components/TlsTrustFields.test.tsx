// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import type { DatabaseConnection, SQLConnectionConfig } from '../types';
import DatabaseConnectionForm from './DatabaseConnectionForm';
import SQLConnectionForm from './SQLConnectionForm';

afterEach(() => cleanup());

const sql = (over: Partial<SQLConnectionConfig> = {}): SQLConnectionConfig => ({
  _id: 'p1', name: 'PG', type: 'postgres', ssl: true, createdAt: '2026-01-01T00:00:00.000Z',
  host: 'h', port: 5432, username: 'u', password: 'p', database: 'd', ...over,
});

describe('trust settings of a SQL connection', () => {
  it('are shown only when TLS is on', () => {
    const { rerender } = render(<SQLConnectionForm value={sql({ ssl: false })} onChange={() => {}} />);
    expect(screen.queryByLabelText(/Accept invalid certificates/)).not.toBeInTheDocument();
    rerender(<SQLConnectionForm value={sql({ ssl: true })} onChange={() => {}} />);
    expect(screen.getByLabelText(/Accept invalid certificates/)).toBeInTheDocument();
    expect(screen.getByText(/CA File Path/)).toBeInTheDocument();
  });

  it('store sslRejectUnauthorized: false when the box is ticked', async () => {
    const onChange = vi.fn();
    render(<SQLConnectionForm value={sql()} onChange={onChange} />);
    await userEvent.click(screen.getByLabelText(/Accept invalid certificates/));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sslRejectUnauthorized: false, host: 'h' }));
  });
});

describe('public key retrieval', () => {
  it('is offered for MySQL without TLS only', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<SQLConnectionForm value={sql({ ssl: false })} onChange={onChange} />);
    expect(screen.queryByLabelText(/public key retrieval/)).not.toBeInTheDocument();
    rerender(<SQLConnectionForm value={sql({ type: 'mysql', ssl: true })} onChange={onChange} />);
    expect(screen.queryByLabelText(/public key retrieval/)).not.toBeInTheDocument();
    rerender(<SQLConnectionForm value={sql({ type: 'mysql', ssl: false })} onChange={onChange} />);
    await userEvent.click(screen.getByLabelText(/public key retrieval/));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ allowPublicKeyRetrieval: true }));
  });
});

describe('trust settings of a Redis connection', () => {
  it('has a Use TLS switch and the trust fields', async () => {
    const onChange = vi.fn();
    const redis = { _id: 'r1', name: 'R', type: 'redis', ssl: false, createdAt: '2026-01-01T00:00:00.000Z' } as unknown as DatabaseConnection;
    render(<DatabaseConnectionForm value={redis} onChange={onChange} onTestConnection={() => {}} testing={false} testResult={null} validationErrors={[]} />);
    await userEvent.click(screen.getByLabelText(/Use TLS/));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ ssl: true, type: 'redis' }));
    await userEvent.click(screen.getByLabelText(/Accept invalid certificates/));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ sslRejectUnauthorized: false }));
  });
});
