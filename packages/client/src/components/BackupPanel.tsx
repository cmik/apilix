import { useState } from 'react';
import { generateId } from '../store';
import { downloadJsonFile } from '../utils/syncExportUtils';
import { createBackup, restoreBackup, repairSecretsFromBackup, type ConflictMode } from '../utils/backupService';
import { isBackupPackage } from '../utils/backupUtils';

type Notice = { kind: 'error' | 'warning' | 'ok'; text: string } | null;

const NOTICE_CLASS: Record<'error' | 'warning' | 'ok', string> = {
  error: 'border-red-700 bg-red-900/40 text-red-300',
  warning: 'border-amber-700 bg-amber-900/40 text-amber-300',
  ok: 'border-emerald-700 bg-emerald-900/40 text-emerald-300',
};

const MIN_PASSPHRASE = 8;

/** Full backup of every workspace, protected by a passphrase, to move Apilix to another computer. */
export default function BackupPanel() {
  // export
  const [exportPass, setExportPass] = useState('');
  const [exportPass2, setExportPass2] = useState('');
  const [encryptAll, setEncryptAll] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<Notice>(null);
  // import
  const [file, setFile] = useState<{ name: string; raw: unknown } | null>(null);
  const [importPass, setImportPass] = useState('');
  const [onConflict, setOnConflict] = useState<ConflictMode | 'repair'>('skip');
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<Notice>(null);
  const [restored, setRestored] = useState(false);

  const exportReady = exportPass.length >= MIN_PASSPHRASE && exportPass === exportPass2 && !exporting;

  async function handleExport() {
    setExporting(true);
    setExportNotice(null);
    try {
      const r = await createBackup(exportPass, { encryptAll });
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJsonFile(`apilix-backup-${stamp}.json`, r.pkg);
      const warnings: string[] = [];
      if (r.failed.length > 0) warnings.push(`NOT included (unreadable): ${r.failed.join(', ')}.`);
      if (r.undecryptableSecrets > 0) {
        warnings.push(`${r.undecryptableSecrets} secret value(s) could not be decrypted on this computer and were saved as encoded text.`);
      }
      setExportNotice(warnings.length > 0
        ? { kind: 'warning', text: `Backup of ${r.workspaceCount} workspace(s) saved. ${warnings.join(' ')}` }
        : { kind: 'ok', text: `Backup of ${r.workspaceCount} workspace(s) saved. Keep the passphrase: it cannot be recovered.` });
      setExportPass('');
      setExportPass2('');
    } catch (err) {
      setExportNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setExporting(false);
    }
  }

  async function handleFile(f: File | undefined) {
    setImportNotice(null);
    setFile(null);
    if (!f) return;
    try {
      const raw = JSON.parse(await f.text());
      if (!isBackupPackage(raw)) throw new Error('This file is not an Apilix backup.');
      setFile({ name: f.name, raw });
    } catch (err) {
      setImportNotice({ kind: 'error', text: err instanceof SyntaxError ? 'This file is not valid JSON.' : (err as Error).message });
    }
  }

  async function handleImport() {
    if (!file) return;
    setImporting(true);
    setImportNotice(null);
    try {
      if (onConflict === 'repair') {
        const r = await repairSecretsFromBackup(file.raw, importPass);
        const total = r.repaired.reduce((n, w) => n + w.count, 0);
        const extra = [
          r.remaining > 0 && `${r.remaining} secret value(s) are still unreadable (not in this backup).`,
          r.notFound.length > 0 && `Not on this computer, left alone: ${r.notFound.join(', ')}.`,
        ].filter(Boolean).join(' ');
        setImportNotice({
          kind: total > 0 && r.remaining === 0 ? 'ok' : 'warning',
          text: total > 0
            ? `${total} secret value(s) repaired in ${r.repaired.length} workspace(s). Nothing else was changed. Reload Apilix to see them. ${extra}`.trim()
            : `No secret value was repaired. ${extra}`.trim(),
        });
        setRestored(total > 0);
        setImportPass('');
        return;
      }
      const r = await restoreBackup(file.raw, importPass, { onConflict, newId: generateId });
      const parts = [
        r.imported.length > 0 && `${r.imported.length} imported`,
        r.replaced.length > 0 && `${r.replaced.length} replaced`,
        r.skipped.length > 0 && `${r.skipped.length} skipped (already exist)`,
      ].filter(Boolean);
      setImportNotice({ kind: 'ok', text: `Done: ${parts.join(', ') || 'nothing to import'}. Reload Apilix to see the restored workspaces.` });
      setRestored(true);
      setImportPass('');
    } catch (err) {
      setImportNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setImporting(false);
    }
  }

  const input = 'w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-200 focus:border-orange-400 focus:outline-none';

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-200">Export a backup</h3>
        <p className="text-xs text-slate-400">
          Saves all workspaces in one file, to move to a new computer. Secret values are re-encrypted with your passphrase,
          because the key that protects them here does not leave this computer. Not included: sync settings (set up sync again
          after restoring), request history and snapshots.
        </p>
        <input type="password" aria-label="Backup passphrase" placeholder={`Passphrase (min ${MIN_PASSPHRASE} characters)`}
          value={exportPass} onChange={e => setExportPass(e.target.value)} className={input} autoComplete="new-password" />
        <input type="password" aria-label="Confirm backup passphrase" placeholder="Confirm passphrase"
          value={exportPass2} onChange={e => setExportPass2(e.target.value)} className={input} autoComplete="new-password" />
        {exportPass2 !== '' && exportPass !== exportPass2 && (
          <p className="text-[11px] text-red-400">The passphrases do not match.</p>
        )}
        <label className="flex items-start gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={encryptAll} onChange={e => setEncryptAll(e.target.checked)} className="mt-0.5" />
          <span>Encrypt the whole file <span className="text-slate-500">(also hides names, URLs and scripts; otherwise only secret values are encrypted)</span></span>
        </label>
        <button onClick={handleExport} disabled={!exportReady}
          className="rounded bg-orange-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-orange-500 disabled:opacity-50 transition-colors">
          {exporting ? 'Creating backup…' : 'Create backup'}
        </button>
        {exportNotice && (
          <p role={exportNotice.kind === 'error' ? 'alert' : 'status'} className={`rounded border px-3 py-2 text-xs ${NOTICE_CLASS[exportNotice.kind]}`}>
            {exportNotice.text}
          </p>
        )}
      </section>

      <section className="space-y-2 border-t border-slate-800 pt-4">
        <h3 className="text-xs font-semibold text-slate-200">Restore a backup</h3>
        <p className="text-xs text-slate-400">Existing workspaces are not changed unless you choose to replace them or to repair their secrets.</p>
        <input type="file" accept=".json,application/json" aria-label="Backup file"
          onChange={e => handleFile(e.target.files?.[0])} className="text-xs text-slate-300" />
        {file && (
          <>
            <input type="password" aria-label="Passphrase of the backup" placeholder="Passphrase of this backup"
              value={importPass} onChange={e => setImportPass(e.target.value)} className={input} autoComplete="off" />
            <select aria-label="When a workspace already exists" value={onConflict}
              onChange={e => setOnConflict(e.target.value as ConflictMode | 'repair')} className={input}>
              <option value="skip">If a workspace already exists: skip it</option>
              <option value="copy">If a workspace already exists: import a copy</option>
              <option value="replace">If a workspace already exists: replace it</option>
              <option value="repair">Only repair unreadable secrets (nothing else changes)</option>
            </select>
            {onConflict === 'repair' && (
              <p className="text-[11px] text-slate-400">Only secret values shown as encoded text are replaced, from the same variable in the backup. Other values, and workspaces missing here, are not touched.</p>
            )}
            {onConflict === 'replace' && (
              <p className="text-[11px] text-amber-300">Replacing overwrites the local data of those workspaces with the backup.</p>
            )}
            <button onClick={handleImport} disabled={!importPass || importing || restored}
              className="rounded bg-orange-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-orange-500 disabled:opacity-50 transition-colors">
              {importing ? 'Restoring…' : onConflict === 'repair' ? `Repair secrets from ${file.name}` : `Restore ${file.name}`}
            </button>
          </>
        )}
        {importNotice && (
          <p role={importNotice.kind === 'error' ? 'alert' : 'status'} className={`rounded border px-3 py-2 text-xs ${NOTICE_CLASS[importNotice.kind]}`}>
            {importNotice.text}
          </p>
        )}
        {restored && (
          <button onClick={() => window.location.reload()}
            className="rounded border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 transition-colors">
            Reload now
          </button>
        )}
      </section>
    </div>
  );
}
