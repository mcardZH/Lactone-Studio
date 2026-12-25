import { blockingModelDialog, editableTarget } from './workspace-actions';

const EDITABLE_SELECTOR = 'input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="textbox"]';

export function hasNonEmptyTextSelection(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  try {
    const selection = doc.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0);
  } catch {
    return false;
  }
}

export function isEditableElement(target: EventTarget | null | undefined): boolean {
  if (editableTarget(target ?? null)) return true;
  if (!target || typeof target !== 'object') return false;
  const candidate = target as { tagName?: unknown; isContentEditable?: unknown; closest?: (selector: string) => unknown };
  if (typeof candidate.tagName === 'string' && /^(?:INPUT|TEXTAREA|SELECT)$/i.test(candidate.tagName)) return true;
  if (candidate.isContentEditable === true) return true;
  if (typeof candidate.closest === 'function') return Boolean(candidate.closest(EDITABLE_SELECTOR));
  return false;
}

export function isTextEntryOrDialogBlocked(
  event: { target: EventTarget | null; isComposing?: boolean },
  scope?: Element | null,
): boolean {
  if (event.isComposing) return true;
  const ownerDoc =
    (event.target instanceof Node ? event.target.ownerDocument : null) ??
    scope?.ownerDocument ??
    (typeof document !== 'undefined' ? document : null);
  if (isEditableElement(event.target) || isEditableElement(ownerDoc?.activeElement ?? null)) return true;
  if (scope instanceof HTMLElement && blockingModelDialog(scope)) return true;
  return false;
}
