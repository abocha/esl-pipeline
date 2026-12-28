import { type ReactNode, useEffect, useRef } from 'react';

import { useDialogBackdropDismiss } from '../system/useDialogBackdropDismiss';

/** Native modal isolation/focus return, with explicit positioning over the app reset. */
export function StudentDialog({
  open,
  titleId,
  onCancel,
  children,
}: {
  open: boolean;
  titleId: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropDismiss = useDialogBackdropDismiss(open ? onCancel : undefined);
  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    if (!open && dialog?.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="student-workspace-dialog"
      aria-labelledby={titleId}
      {...backdropDismiss}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onClose={(event) => {
        // The browser may still force a close; an open dialog must not vanish with its edits.
        if (open && event.target === ref.current && !ref.current.open) ref.current.showModal();
      }}
    >
      {children}
    </dialog>
  );
}
