import { useSyncExternalStore, type ReactNode } from 'react';
import type { Structure } from '../core/types';

export type EsNativeModuleId = 'modeling' | 'advanced-modeling' | 'input' | 'advanced' | 'analysis' | 'plot';

export interface EsPrototypeDocumentSummary {
  id: string;
  label: string;
  structure: Structure;
}

export interface EsPrototypeContext {
  activeModule: EsNativeModuleId | 'tasks';
  activeDocumentId: string | null;
  activeDocumentLabel: string | null;
  activeStructure: Structure | null;
  documents: readonly EsPrototypeDocumentSummary[];
  navigateNativeModule(module: EsNativeModuleId): void;
  openGlobalSettings(): void;
}

export interface EsPrototypeRailItem {
  id: string;
  label: string;
  title?: string;
  icon: ReactNode;
  onSelect(ctx: EsPrototypeContext): void;
}

export interface EsLivePrototypeExtension {
  id: string;
  title: string;
  hideLegacyTaskCenter?: boolean;
  railItems?: readonly EsPrototypeRailItem[];
  activeRailId?(ctx: EsPrototypeContext): string | null;
  onNativeModuleSelect?(module: EsNativeModuleId): void;
  /** Compact control rendered at the left edge of the 38px real ES topbar (e.g. L1/L2 toggle). Zero <select>. */
  renderTopbarStart?(ctx: EsPrototypeContext): ReactNode;
  /** Compact action rendered in the real ES topbar right action cluster (e.g. register structure to L2). */
  renderTopbarActions?(ctx: EsPrototypeContext): ReactNode;
  /** When non-null, replaces the right-side document area while keeping all native ES tabs & 3D state mounted in memory. */
  renderActiveOverlay?(ctx: EsPrototypeContext): ReactNode | null;
}

interface ExtensionState {
  extension: EsLivePrototypeExtension | null;
  version: number;
}

let currentState: ExtensionState = { extension: null, version: 0 };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!isEsLivePrototypeEnabled()) return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readSnapshot(): ExtensionState {
  return currentState;
}

const DISABLED_SNAPSHOT: ExtensionState = { extension: null, version: 0 };

export function isEsLivePrototypeEnabled(): boolean {
  return Boolean(import.meta.env.VITE_ES_PROTOTYPE);
}

/** Register an incremental live extension mounted onto the full real Ester Studio app. */
export function registerEsLivePrototype(extension: EsLivePrototypeExtension | null): void {
  if (!isEsLivePrototypeEnabled()) return;
  currentState = { extension, version: currentState.version + 1 };
  emit();
}

/** Trigger WorkspaceShell to re-evaluate extension slots after external state updates. */
export function notifyEsPrototypeUpdate(): void {
  if (!isEsLivePrototypeEnabled()) return;
  currentState = { extension: currentState.extension, version: currentState.version + 1 };
  emit();
}

export function useEsLivePrototypeExtension(): EsLivePrototypeExtension | null {
  const snapshot = useSyncExternalStore(
    subscribe,
    isEsLivePrototypeEnabled() ? readSnapshot : () => DISABLED_SNAPSHOT,
    () => DISABLED_SNAPSHOT,
  );
  return snapshot.extension;
}
