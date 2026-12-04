import { useEffect, useRef, useState } from 'react';
import type { Structure } from '../../core/types';
import { borrowProjectCubeMaterial, type ProjectCubeMaterialEntry, type ProjectCubeMaterialLease } from '../../projects/cube-material-registry';
import { gridFieldLegacyBondSourceIds } from './grid-material-frame-bonds';

interface GeometryOwner {
  wanted:Set<string>;
  pending:Set<string>;
  leases:Map<string,ProjectCubeMaterialLease>;
}
const empty = new Map<string, Structure>();

export function useGridMaterialGeometry(entries: readonly ProjectCubeMaterialEntry[], visibleIds: readonly string[], focusedId: string | undefined,
  generation: number, active: boolean, onError: (cause: unknown) => void) {
  const [loaded, setLoaded] = useState<{generation:number; structures: Map<string,Structure>}>();
  const scope = useRef<GeometryOwner | undefined>(undefined);
  const ids = new Set([...visibleIds, focusedId]);
  for (const row of entries) if (ids.has(row.id))
    for (const id of gridFieldLegacyBondSourceIds(row.field)) ids.add(id);
  const requests = JSON.stringify(entries.filter(row => row.kind !== 'cube' && row.hasStructure && ids.has(row.id)).map(row => row.id));
  useEffect(() => {
    const owner:GeometryOwner = { wanted:new Set(), pending:new Set(), leases:new Map() };
    scope.current = owner;
    return () => {
      if (scope.current === owner) scope.current = undefined;
      for (const lease of owner.leases.values()) lease.release();
    };
  }, [generation]);
  useEffect(() => {
    const owner = scope.current;
    if (!owner) return;
    owner.wanted = new Set(active ? JSON.parse(requests) as string[] : []);
    const publish = () => setLoaded({generation,structures:new Map([...owner.leases]
      .flatMap(([id,lease]) => lease.structure ? [[id,lease.structure] as const] : []))});
    let removed = false;
    for (const [id,lease] of owner.leases) {
      if (owner.wanted.has(id)) continue;
      owner.leases.delete(id); lease.release(); removed = true;
    }
    if (removed) publish();
    for (const id of owner.wanted) {
      if (owner.leases.has(id) || owner.pending.has(id)) continue;
      owner.pending.add(id);
      void borrowProjectCubeMaterial(id,{original:false}).then(lease => {
        owner.pending.delete(id);
        if (scope.current !== owner || !owner.wanted.has(id)) { lease.release(); return; }
        owner.leases.set(id,lease); publish();
      }, error => {
        owner.pending.delete(id);
        if (scope.current === owner && owner.wanted.has(id)) onError(error);
      });
    }
  }, [requests, generation, active, onError]);
  return loaded?.generation === generation ? loaded.structures : empty;
}
