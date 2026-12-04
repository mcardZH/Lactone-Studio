import { useState, useSyncExternalStore } from 'react';
import { useProjectUiScope } from '../../projects/ui-state';

const noSubscription = () => () => {};
const defaultVisibility = () => true;

/** The grid editor and its docked viewport are siblings in different UI
 * scopes. Both consume the setting owned by the same grid document. */
export function useGridBoundsVisibility(documentId?: string | null) {
  const context = useProjectUiScope();
  const key = documentId ? JSON.stringify(['document', documentId, 'grid.viewport.showRanges']) : undefined;
  const [local, setLocal] = useState(true);
  const saved = useSyncExternalStore(context?.store.subscribe ?? noSubscription,
    () => key ? context?.store.get(key, true) ?? true : true, defaultVisibility);
  const setVisible = (visible:boolean) => {
    if (context && key) context.store.set(key, visible, context.generation);
    else setLocal(visible);
  };
  return [context && key ? saved : local, setVisible] as const;
}
