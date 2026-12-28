/** Asks once more before something that can't be undone. */
import { useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { Modal, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';

export function ConfirmDialog({ title, confirm, children, onConfirm, onClose }: { title: string; confirm: string; children: ReactNode; /** When it fails, its message is shown here. */ onConfirm: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose} locked={busy}>
      <div className="space-y-6">
        <p>{children}</p>
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={primaryButtonClass} onClick={() => void go()} disabled={busy}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            {confirm}
          </button>
        </div>
      </div>
    </Modal>
  );
}
