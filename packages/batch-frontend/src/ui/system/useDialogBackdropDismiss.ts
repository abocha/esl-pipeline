import { type KeyboardEvent, type MouseEvent, useRef } from 'react';

function isBackdropPress(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget || event.button !== 0) return false;
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
  );
}

/** Backdrop and Escape dismissal that a guarded or busy dialog can refuse. */
export function useDialogBackdropDismiss(onDismiss: (() => void) | undefined) {
  const pressedBackdrop = useRef(false);

  return {
    onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      // Chrome stops honoring a prevented `cancel` when Escape is repeated, and closes the dialog
      // behind React's back. Handling the key itself never starts that native close.
      event.preventDefault();
      onDismiss?.();
    },
    onPointerDown(event: MouseEvent<HTMLDialogElement>) {
      pressedBackdrop.current = Boolean(onDismiss) && isBackdropPress(event);
    },
    onPointerCancel() {
      pressedBackdrop.current = false;
    },
    onClick(event: MouseEvent<HTMLDialogElement>) {
      const dismiss = pressedBackdrop.current && isBackdropPress(event);
      pressedBackdrop.current = false;
      if (dismiss) onDismiss?.();
    },
  };
}
