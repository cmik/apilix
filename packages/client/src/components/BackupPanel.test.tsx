// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const svc = vi.hoisted(() => ({ createBackup: vi.fn(), restoreBackup: vi.fn(), repairSecretsFromBackup: vi.fn() }));
const dl = vi.hoisted(() => ({ downloadJsonFile: vi.fn() }));
vi.mock('../utils/backupService', () => svc);
vi.mock('../utils/syncExportUtils', () => dl);
vi.mock('../store', () => ({ generateId: () => 'gen' }));

import BackupPanel from './BackupPanel';

beforeEach(() => { svc.createBackup.mockReset(); svc.restoreBackup.mockReset(); svc.repairSecretsFromBackup.mockReset(); dl.downloadJsonFile.mockReset(); });
afterEach(cleanup);

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('BackupPanel export', () => {
  it('keeps the button disabled until the passphrase is long enough and confirmed', () => {
    render(<BackupPanel />);
    const btn = screen.getByRole('button', { name: 'Create backup' });
    expect(btn).toBeDisabled();
    fill('Backup passphrase', 'short');
    fill('Confirm backup passphrase', 'short');
    expect(btn).toBeDisabled();
    fill('Backup passphrase', 'long-enough-1');
    fill('Confirm backup passphrase', 'different-one');
    expect(btn).toBeDisabled();
    expect(screen.getByText('The passphrases do not match.')).toBeInTheDocument();
    fill('Confirm backup passphrase', 'long-enough-1');
    expect(btn).toBeEnabled();
  });

  it('downloads the backup and warns about workspaces left out', async () => {
    svc.createBackup.mockResolvedValue({ pkg: { x: 1 }, workspaceCount: 2, failed: ['Broken'], undecryptableSecrets: 3 });
    render(<BackupPanel />);
    fill('Backup passphrase', 'long-enough-1');
    fill('Confirm backup passphrase', 'long-enough-1');
    fireEvent.click(screen.getByLabelText(/Encrypt the whole file/));
    fireEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    await waitFor(() => expect(dl.downloadJsonFile).toHaveBeenCalled());
    expect(svc.createBackup).toHaveBeenCalledWith('long-enough-1', { encryptAll: true });
    expect(await screen.findByText(/NOT included \(unreadable\): Broken/)).toBeInTheDocument();
    expect(screen.getByText(/3 secret value\(s\) could not be decrypted/)).toBeInTheDocument();
  });

  it('shows an error and downloads nothing when the backup fails', async () => {
    svc.createBackup.mockRejectedValue(new Error('There is no workspace to back up.'));
    render(<BackupPanel />);
    fill('Backup passphrase', 'long-enough-1');
    fill('Confirm backup passphrase', 'long-enough-1');
    fireEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no workspace');
    expect(dl.downloadJsonFile).not.toHaveBeenCalled();
  });
});

describe('BackupPanel restore', () => {
  function pick(content: string) {
    const f = new File([content], 'b.json', { type: 'application/json' });
    Object.defineProperty(f, 'text', { value: async () => content });
    fireEvent.change(screen.getByLabelText('Backup file'), { target: { files: [f] } });
  }

  it('rejects a file that is not a backup', async () => {
    render(<BackupPanel />);
    pick('{"hello":1}');
    expect(await screen.findByRole('alert')).toHaveTextContent('not an Apilix backup');
    expect(screen.queryByLabelText('Passphrase of the backup')).toBeNull();
  });

  it('restores with the chosen conflict mode and asks for a reload', async () => {
    svc.restoreBackup.mockResolvedValue({ imported: ['A'], replaced: [], skipped: ['B'] });
    render(<BackupPanel />);
    pick('{"apilixBackup":"1"}');
    await screen.findByLabelText('Passphrase of the backup');
    fill('Passphrase of the backup', 'pw');
    fireEvent.change(screen.getByLabelText('When a workspace already exists'), { target: { value: 'copy' } });
    fireEvent.click(await screen.findByRole('button', { name: /Restore b.json/ }));
    await waitFor(() => expect(svc.restoreBackup).toHaveBeenCalled());
    expect(svc.restoreBackup.mock.calls[0][1]).toBe('pw');
    expect(svc.restoreBackup.mock.calls[0][2].onConflict).toBe('copy');
    expect(await screen.findByText(/1 imported, 1 skipped/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload now' })).toBeInTheDocument();
  });

  it('shows the wrong-passphrase error', async () => {
    svc.restoreBackup.mockRejectedValue(new Error('Wrong passphrase — decryption failed'));
    render(<BackupPanel />);
    pick('{"apilixBackup":"1"}');
    await screen.findByLabelText('Passphrase of the backup');
    fill('Passphrase of the backup', 'bad');
    fireEvent.click(await screen.findByRole('button', { name: /Restore/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong passphrase');
    expect(screen.queryByRole('button', { name: 'Reload now' })).toBeNull();
  });

  it('repair mode only repairs secrets, does not restore, and reports what is left', async () => {
    svc.repairSecretsFromBackup.mockResolvedValue({ repaired: [{ name: 'A', count: 2 }], remaining: 1, notFound: ['Z'] });
    render(<BackupPanel />);
    pick('{"apilixBackup":"1"}');
    await screen.findByLabelText('Passphrase of the backup');
    fill('Passphrase of the backup', 'pw');
    fireEvent.change(screen.getByLabelText('When a workspace already exists'), { target: { value: 'repair' } });
    fireEvent.click(screen.getByRole('button', { name: /Repair secrets from b.json/ }));
    await waitFor(() => expect(svc.repairSecretsFromBackup).toHaveBeenCalledWith({ apilixBackup: '1' }, 'pw'));
    expect(svc.restoreBackup).not.toHaveBeenCalled();
    expect(await screen.findByText(/2 secret value\(s\) repaired in 1 workspace/)).toBeInTheDocument();
    expect(screen.getByText(/1 secret value\(s\) are still unreadable/)).toBeInTheDocument();
    expect(screen.getByText(/Not on this computer, left alone: Z/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload now' })).toBeInTheDocument();
  });

  it('repair mode does not ask for a reload when nothing was repaired', async () => {
    svc.repairSecretsFromBackup.mockResolvedValue({ repaired: [], remaining: 0, notFound: [] });
    render(<BackupPanel />);
    pick('{"apilixBackup":"1"}');
    await screen.findByLabelText('Passphrase of the backup');
    fill('Passphrase of the backup', 'pw');
    fireEvent.change(screen.getByLabelText('When a workspace already exists'), { target: { value: 'repair' } });
    fireEvent.click(screen.getByRole('button', { name: /Repair secrets/ }));
    expect(await screen.findByText(/No secret value was repaired/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reload now' })).toBeNull();
  });
});
