/** Ref for the field a tutor fills first. The attribute wins over a dialog's own initial focus. */
export function focusOnMount(element: HTMLElement | null) {
  element?.setAttribute('autofocus', '');
  element?.focus();
}
