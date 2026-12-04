import { borrowProjectCubeField, type ProjectCubeFieldLease } from '../../projects/cube-field-registry';

interface GridFieldLeaseRequest { id: string; metadata: string }
export type GridFieldLeasePool = Map<string, { metadata: string; lease: ProjectCubeFieldLease }>;

export function reconcileGridFieldLeases(
  pool: GridFieldLeasePool,
  requests: readonly GridFieldLeaseRequest[],
  allowed: ReadonlySet<string>,
  active: boolean,
  observe: {
    current(): boolean;
    publish(leases: Map<string, ProjectCubeFieldLease>): void;
    error(reason: unknown): void;
  },
  borrow: (id: string) => Promise<ProjectCubeFieldLease> = borrowProjectCubeField,
): () => void {
  let listening = true;
  const isCurrent = () => listening && observe.current();
  const publish = () => observe.publish(new Map([...pool].map(([id, row]) => [id, row.lease])));
  let released = false;
  for (const [id, row] of pool) {
    if (allowed.has(id)) continue;
    row.lease.release();
    pool.delete(id);
    released = true;
  }
  if (released) publish();
  if (active) {
    for (const request of requests) {
      if (pool.get(request.id)?.metadata === request.metadata) continue;
      void borrow(request.id).then(lease => {
        if (!isCurrent()) { lease.release(); return; }
        pool.get(request.id)?.lease.release();
        pool.set(request.id, { metadata: request.metadata, lease });
        // An unrelated pending borrow must never hide a field that is already available.
        publish();
      }, error => { if (isCurrent()) observe.error(error); });
    }
  }
  return () => { listening = false; };
}
