import { looksLikeEncryptedBlob } from '../utils/storageDriver';

/**
 * Warns when secret values are still encrypted blobs: they were encrypted on another
 * computer or account (the key never leaves the machine) and cannot be read here.
 */
export default function UndecryptableSecretsNotice({ secretValues }: { secretValues: string[] }) {
  const count = secretValues.filter(looksLikeEncryptedBlob).length;
  if (count === 0) return null;
  return (
    <div
      role="alert"
      className="mb-2 rounded border border-amber-700 bg-amber-900/40 px-3 py-2 text-xs text-amber-300"
    >
      <strong className="font-semibold">
        {count} secret value{count === 1 ? '' : 's'} cannot be decrypted on this computer.
      </strong>{' '}
      They were encrypted on another computer or account, whose key is not available here. Re-enter
      the value{count === 1 ? '' : 's'} (shown as encoded text below), or restore a backup made on the other computer
      (Manage Workspaces → Backup). Until then they are kept as-is
      and are not pushed to sync.
    </div>
  );
}
