import { useSyncExternalStore } from 'react';
import { isEncryptionRefused, looksLikeEncryptedBlob, onEncryptionRefused } from '../utils/storageDriver';

const BOX = 'mb-2 rounded border border-amber-700 bg-amber-900/40 px-3 py-2 text-xs text-amber-300';

interface Props {
  secretValues: Array<string | undefined>;
  /** What to do about the unreadable values. Default: the advice for variables and databases. */
  advice?: string;
}

/**
 * Warns when secret values are still encrypted blobs: they were encrypted on another
 * computer or account (the key never leaves the machine) and cannot be read here.
 * Warns too when this computer refuses to encrypt what is being saved.
 */
export default function UndecryptableSecretsNotice({ secretValues, advice }: Props) {
  const refused = useSyncExternalStore(onEncryptionRefused, isEncryptionRefused);
  const count = secretValues.filter(looksLikeEncryptedBlob).length;
  const hasReadable = secretValues.some(v => v && !looksLikeEncryptedBlob(v));
  return (
    <>
      {count > 0 && (
        <div role="alert" className={BOX}>
          <strong className="font-semibold">
            {count} secret value{count === 1 ? '' : 's'} cannot be decrypted on this computer.
          </strong>{' '}
          They were encrypted on another computer or account, whose key is not available here.{' '}
          {advice ?? `Re-enter the value${count === 1 ? '' : 's'}, or restore a backup made on the other computer (Manage Workspaces → Backup).`}{' '}
          Until then they are kept as-is and are not pushed to sync.
        </div>
      )}
      {refused && hasReadable && (
        <div role="alert" className={BOX}>
          <strong className="font-semibold">New secret values are saved without encryption.</strong>{' '}
          This computer did not let Apilix use its keychain. Allow the access, then restart Apilix.
        </div>
      )}
    </>
  );
}
