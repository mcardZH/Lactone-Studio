/** Tab focus belongs to a model only after that tab is activated. */
export function modelTabShortcutOwner(document: Document, workbench: Element | null | undefined, documentId: string): boolean {
  const focus = document.activeElement;
  if (!workbench || workbench.ownerDocument !== document || focus?.localName !== 'button' || focus.matches(':disabled')) return false;
  const tablist = focus.closest('.workspace-document-tabs[role="tablist"]');
  if (!tablist || !workbench.contains(tablist)) return false;
  const nearestWorkbench = tablist.closest('.sciyue-workspace-v18');
  if (nearestWorkbench && nearestWorkbench !== workbench) return false;
  return focus.classList.contains('workspace-tab-new') || (
    focus.getAttribute('role') === 'tab' && focus.getAttribute('aria-selected') === 'true' &&
    focus.getAttribute('aria-controls') === 'doc-' + documentId
  );
}

export function modelTabEditingChord(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey) return false;
  const key = event.key.toLowerCase();
  return event.shiftKey ? key === 'z' : ['a', 'c', 'v', 'z', 'y'].includes(key);
}

/** Events from floated tools have their own document and DOM realm. */
export function modelKeyEventDocument(event: KeyboardEvent, fallback: Document): Document {
  const target = event.target as (Node & { document?: Document }) | null;
  if (target?.nodeType === 9) return target as Document;
  const listener = event.currentTarget as Window | null;
  return target?.ownerDocument ?? target?.document ?? event.view?.document ?? listener?.document ?? fallback;
}
