import type { SurfaceContext, SurfaceFieldSource, SurfaceProvenance } from '../results/surface-contracts';
import { stableToken } from './identity';
import type { CitationFact } from './types';

/** The material index includes provenance but no grid buffers or original files. */
interface CubeCitationMaterial {
  readonly id: string;
  readonly kind: string;
  readonly source: { id: string; name: string; revision: string; jobIndex?: number | null; frameIndex?: number | null };
  readonly field?: { context: SurfaceContext; source: SurfaceFieldSource; provenance?: SurfaceProvenance };
  readonly original?: { sha256: string; bytes: number };
  readonly provenance?: Readonly<Record<string, unknown>>;
  readonly deleted?: true;
  readonly recycledAt?: number;
}

const sha256 = /^[a-f0-9]{64}$/;
const main5 = new Map<number, string>([[9, 'elf'], [10, 'lol'], [12, 'esp'], [13, 'rdg'], [14, 'rdg'], [24, 'iri']]);
const interactions = new Map<number, string>([[1, 'rdg'], [2, 'rdg'], [4, 'iri'], [5, 'dori'], [10, 'igm'], [-10, 'migm'], [11, 'igmh']]);

export function collectCubeCitationFacts(ownerDocumentId: string, materials: readonly CubeCitationMaterial[]): CitationFact[] {
  const output: CitationFact[] = [];
  for (const material of materials) {
    if (material.deleted || material.recycledAt !== undefined) continue;
    const { field, source, original } = material;
    const base: Omit<CitationFact, 'id' | 'feature' | 'evidence'> = { documentId: ownerDocumentId,
      sourceId: source.id, taskId: material.id, jobId: source.jobIndex == null ? undefined : String(source.jobIndex),
      frameId: source.frameIndex == null ? undefined : String(source.frameIndex), kind: 'retained-result' };
    const add = (feature: string, method: string, software: string, version: unknown, purpose: string, detail: unknown) => {
      const id = `citation:${stableToken(JSON.stringify([ownerDocumentId, material.id, source.revision, feature, method]))}`;
      output.push({ ...base, id, feature, method, software, version: typeof version === 'string' ? version : undefined,
        kind: feature === 'runtime-dependency' ? 'runtime-dependency' : base.kind, purpose,
        evidence: [{ kind: 'metadata', locator: `cube:${material.id}:${source.revision}`, detail: JSON.stringify(detail) }] });
    };
    if (material.kind === 'cube' && field?.source.kind === 'generated-cube' && field.source.producer === 'multiwfn') {
      const provenance = field.provenance;
      if (provenance?.backend?.name !== 'Multiwfn' || !provenance.parameters ||
          !Array.isArray(provenance.sourceIds) || !provenance.sourceIds.includes(field.context.sourceId) || !sha256.test(source.revision) ||
          !Array.isArray(provenance.rawArtifacts) || !provenance.rawArtifacts.some(row => row?.role === 'cube' && row.name === field.source.name)) continue;
      const { route, nativeFunction, generationSourceRoute } = provenance.parameters;
      const detail = { backend: provenance.backend, sourceIds: provenance.sourceIds, sourceRevision: field.context.sourceRevision,
        generatedCubeSha256: source.revision, route, nativeFunction, generationSourceRoute };
      const purpose = '由 Multiwfn 实际生成且在项目保留的 CUB';
      add('runtime-dependency', 'Multiwfn', 'Multiwfn', provenance.backend.version, purpose, detail);
      const methods = route === 'main5' ? main5 : route === 'interaction' ? interactions : undefined;
      const method = typeof nativeFunction === 'number' ? methods?.get(nativeFunction) : undefined;
      if (method) add(method === 'esp' || method === 'igm' ? 'cube-analysis' : 'analysis', method,
        'Multiwfn', provenance.backend.version, purpose, detail);
    } else if ((material.kind === 'wavefunction' || material.kind === 'file') && original && original.bytes > 0 &&
        sha256.test(original.sha256) && source.id === `xtb-molden:${original.sha256}` && source.revision === original.sha256) {
      const provenance = material.provenance as Partial<SurfaceProvenance> | undefined;
      const backend = provenance?.backend, receipt = provenance?.parameters;
      const software = backend?.name === 'GFN2-xTB' ? 'xTB' : backend?.name === 'g-xTB' ? 'g-xTB' : undefined;
      if (!software || !receipt || typeof receipt.engineFingerprint !== 'string' || !sha256.test(receipt.engineFingerprint) ||
          !Number.isFinite(receipt.energyHartree) || !Array.isArray(provenance?.rawArtifacts) || !provenance.rawArtifacts.some(row =>
            (row.role === 'molden' || row.role === 'analysis-molden') && row.revision === original.sha256)) continue;
      const purpose = '保留的格点工作台原生单点与 Molden 波函数';
      const detail = { backend, energyHartree: receipt.energyHartree, producerSha256: receipt.engineFingerprint,
        moldenSha256: original.sha256, sourceIds: provenance.sourceIds, sourceRevision: receipt.sourceRevision };
      add('method', software === 'xTB' ? 'gfn2-xtb' : 'g-xtb', software, backend?.version, purpose, detail);
      add('runtime-dependency', software, software, backend?.version, purpose, detail);
    }
  }
  return output;
}
