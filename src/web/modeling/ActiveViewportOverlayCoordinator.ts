import { createContext, createElement, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

export type ViewportOverlayDomain =
  | 'grid-preview'
  | 'point-cloud'
  | 'orbital'
  | 'isosurface'
  | 'charge-coloring'
  | 'interaction-surface'
  | 'band-projection'
  | 'custom';

export interface ActiveViewportOverlayDescriptor {
  readonly token: string;
  readonly ownerId: string;
  readonly domain: ViewportOverlayDomain;
  readonly label?: string;
  readonly activatedAt: number;
}

export interface ActiveViewportOverlayCleanup {
  (): void;
}

/**
 * Pure coordinator registry enforcing exclusive 3D viewport overlay ownership across analysis cards
 * (DEC-35 / J-14 F4).
 *
 * When a user switches from e.g. a 3D grid preview box / point cloud card to a band, orbital, or
 * charge analysis card, activating the new overlay automatically invokes the previous owner's
 * cleanup callback so stale preview boxes / point clouds never collide in the 3D scene.
 */
export class ActiveViewportOverlayRegistry {
  private current: {
    descriptor: ActiveViewportOverlayDescriptor;
    cleanup?: ActiveViewportOverlayCleanup;
  } | null = null;
  private listeners = new Set<() => void>();

  getActive(): ActiveViewportOverlayDescriptor | null {
    return this.current?.descriptor ?? null;
  }

  activate(
    descriptor: Omit<ActiveViewportOverlayDescriptor, 'activatedAt'>,
    cleanup?: ActiveViewportOverlayCleanup,
  ): () => void {
    const prev = this.current;
    if (prev && prev.descriptor.token !== descriptor.token) {
      this.current = null;
      try {
        prev.cleanup?.();
      } catch {
        /* Previous overlay owner may already be unmounted; keep coordinator healthy. */
      }
    }
    const next: ActiveViewportOverlayDescriptor = {
      ...descriptor,
      activatedAt: Date.now(),
    };
    this.current = { descriptor: next, cleanup };
    this.emit();

    return () => {
      if (this.current?.descriptor.token === descriptor.token) {
        const teardown = this.current.cleanup;
        this.current = null;
        try {
          teardown?.();
        } catch {
          /* Ignore cleanup error on unmount. */
        }
        this.emit();
      }
    };
  }

  deactivate(token: string): void {
    if (this.current?.descriptor.token !== token) return;
    const teardown = this.current.cleanup;
    this.current = null;
    try {
      teardown?.();
    } catch {
      /* Ignore cleanup error. */
    }
    this.emit();
  }

  clearAll(): void {
    if (!this.current) return;
    const teardown = this.current.cleanup;
    this.current = null;
    try {
      teardown?.();
    } catch {
      /* Ignore cleanup error. */
    }
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

const defaultRegistry = new ActiveViewportOverlayRegistry();
const ActiveViewportOverlayContext = createContext<ActiveViewportOverlayRegistry>(defaultRegistry);

export function ActiveViewportOverlayProvider({
  registry,
  children,
}: {
  registry?: ActiveViewportOverlayRegistry;
  children: ReactNode;
}) {
  const owned = useMemo(() => registry ?? new ActiveViewportOverlayRegistry(), [registry]);
  useEffect(() => () => { if (!registry) owned.clearAll(); }, [owned, registry]);
  return createElement(ActiveViewportOverlayContext.Provider, { value: owned }, children);
}

export function useActiveViewportOverlayRegistry(): ActiveViewportOverlayRegistry {
  return useContext(ActiveViewportOverlayContext);
}

export interface UseActiveViewportOverlayOptions {
  ownerId: string;
  domain: ViewportOverlayDomain;
  active: boolean;
  label?: string;
  /** Invoked automatically when another analysis card claims the 3D viewport overlay or this card unmounts. */
  onCleanup(): void;
}

/**
 * Registers an exclusive 3D viewport overlay lease for the current analysis card.
 * Returning `isActiveOwner` lets callers avoid painting stale geometry when superseded.
 */
export function useActiveViewportOverlay({
  ownerId,
  domain,
  active,
  label,
  onCleanup,
}: UseActiveViewportOverlayOptions): {
  isActiveOwner: boolean;
  activeOverlay: ActiveViewportOverlayDescriptor | null;
  release(): void;
} {
  const registry = useActiveViewportOverlayRegistry();
  const instanceId = useId();
  const token = `${ownerId}:${domain}:${instanceId}`;
  const cleanupRef = useRef(onCleanup);
  cleanupRef.current = onCleanup;
  const [activeOverlay, setActiveOverlay] = useState<ActiveViewportOverlayDescriptor | null>(() =>
    registry.getActive(),
  );

  useEffect(() => registry.subscribe(() => setActiveOverlay(registry.getActive())), [registry]);

  useEffect(() => {
    if (!active) {
      registry.deactivate(token);
      return;
    }
    const release = registry.activate({ token, ownerId, domain, label }, () => cleanupRef.current());
    return release;
  }, [registry, token, ownerId, domain, label, active]);

  return {
    isActiveOwner: activeOverlay?.token === token,
    activeOverlay,
    release: () => registry.deactivate(token),
  };
}
