import {observedOptimizerMethods} from './geometry-optimizer-methods';
import { fingertipFrameRef, type FingertipFrame, type FingertipRun, type FingertipState } from '../modeling/fingertip/contracts';
import { stableToken } from './identity';
import { collectNetCorrectionFacts, netCitationEvidence, netEvaluationObserved } from './net-facts';
import type { CitationFact } from './types';
import { normalizeCitationMethod } from './workspace-facts';

const terminal = new Set(['completed', 'stopped', 'failed']);
const xtbMethods = new Set(['gfn0', 'gfn1', 'gfn2', 'gfnff']);
const aseDrivers = new Set(['ASE V-rescale', 'ASE Bussi', 'ASE velocity Verlet', 'ASE FIRE2']);
type CitationRun = Omit<FingertipRun, 'frames'> & { frames: readonly FingertipFrame[] };

function recordedSegments(run: Pick<FingertipRun, 'segments' | 'request' | 'status' | 'provenance'>) {
  return run.segments?.length ? run.segments : [{ id: run.request.runId, request: run.request,
    status: run.status, provenance: run.provenance, startFrame: 0 }];
}

/** Saved segment boundaries also exist in old project headers. Shared endpoint
 * frames can belong to the preceding segment, so try the next accepted frame. */
export function fingertipCitationIndices(run: Pick<FingertipRun, 'segments' | 'request' | 'status' | 'provenance'>, visibleCount: number) {
  return [...new Set(recordedSegments(run).flatMap(segment => segment.provenance && terminal.has(segment.status)
    ? [segment.startFrame, segment.startFrame + 1,...(segment.provenance.releaseOptimizer?[segment.endFrame??visibleCount-1]:[])] : []))].filter(index => index < visibleCount);
}

/** Consume already retained frames only. Historic redo frames and pending
 * coordinates never establish a completed evaluation for a segment. */
export function collectFingertipCitationFacts(
  states: ReadonlyMap<string, FingertipState>, retainedDocumentIds: readonly string[],
): CitationFact[] {
  const owners = new Set(retainedDocumentIds);
  const output: CitationFact[] = [];
  for (const [documentId, state] of states) {
    if (!owners.has(documentId)) continue;
    for (const run of state.runs) {
      const indices = fingertipCitationIndices(run, run.frames.length);
      output.push(...collectFingertipRunCitationFacts(documentId, run, indices.map(index => run.frames[index])));
    }
  }
  return output;
}

export function collectFingertipRunCitationFacts(documentId: string, run: CitationRun, witnesses: readonly FingertipFrame[]): CitationFact[] {
  const output: CitationFact[] = [];
  const byIndex = new Map(witnesses.map(frame => [frame.index, frame]));
  const segments = new Map(recordedSegments(run).filter(segment => terminal.has(segment.status) &&
    segment.request.documentId === documentId && segment.provenance).map(segment => [segment.id, segment]));
  const identity = { ...run, frames: [] };
  for (const frame of witnesses) {
    if (!segments.size) break;
    if (frame.pendingObservation || !Number.isFinite(frame.energyHartree)) continue;
    const { segmentId, frameId } = fingertipFrameRef(identity, frame);
    const segment = segments.get(segmentId!);
    if (!segment) continue;
    segments.delete(segment.id);
    const evidence = segment.provenance!;
    const requested = segment.request.level.method;
    const base: Omit<CitationFact, 'id' | 'feature'> = {
      documentId, sourceId: segment.request.sourceKey, taskId: run.taskId, jobId: run.id, stage: segment.id, frameId,
      kind: 'retained-result', purpose: '指尖建模保留帧所属计算段的实际求值与运行来源',
      evidence: [{ kind: 'metadata', locator: `fingertip:${documentId}:${run.id}:${segment.id}:${frameId}`,
        detail: JSON.stringify({ operation: segment.request.operation, backend: evidence.backend, method: evidence.method,
          version: evidence.version, physicalEvaluations: evidence.physicalEvaluations, netCalls: evidence.netCalls,
          assetId: evidence.assetId, head: evidence.head, weightSha256: evidence.weightSha256, driver: evidence.driver }) }],
    };
    const add = (feature: string, method: string, software: string, version: unknown) => output.push({
      ...base, id: `citation:${stableToken(JSON.stringify([documentId, run.id, segment.id, feature, method, software]))}`,
      feature, method, software, version: typeof version === 'string' ? version : undefined,
      kind: feature === 'runtime-dependency' ? 'runtime-dependency' : base.kind,
    });
    const final=witnesses.find(f=>f.relaxationStage==='release' && !f.pendingObservation && Number.isFinite(f.energyHartree) && fingertipFrameRef(identity,f).segmentId===segment.id);
    const release=evidence.releaseOptimizer;
    if(final && release && typeof release==='object'){
      const ref=fingertipFrameRef(identity,final);
      for(const method of observedOptimizerMethods(release as Record<string,unknown>,final.steps))
        output.push({...base,id:'citation:'+stableToken(JSON.stringify([documentId,run.id,segment.id,ref.frameId,method])),frameId:ref.frameId,feature:'pes-method',method,
          purpose:'指尖松手精修实际接受的几何步',evidence:[{kind:'metadata',locator:'fingertip:'+documentId+':'+segment.id+':'+ref.frameId,detail:JSON.stringify(release)}]});
    }
    const receipt = { ...evidence, engine: evidence.backend };
    const net = netCitationEvidence(requested, receipt);
    if (net && netEvaluationObserved(receipt)) {
      add('method', net.method, net.software, net.version);
      output.push(...collectNetCorrectionFacts(base, net, receipt));
    }
    if (evidence.method === requested && xtbMethods.has(requested) && typeof evidence.physicalEvaluations === 'number' &&
        Number.isSafeInteger(evidence.physicalEvaluations) && evidence.physicalEvaluations > 0 &&
        (evidence.backend === 'libxtb' || evidence.backend === 'tblite')) {
      const software = evidence.backend === 'libxtb' ? 'xTB' : 'tblite';
      add('method', normalizeCitationMethod(requested, software), software, evidence.version);
      add('runtime-dependency', software, software, evidence.version);
    }
    if (typeof evidence.driver === 'string' && aseDrivers.has(evidence.driver))
      add('runtime-dependency', 'ASE', 'ASE', evidence.aseVersion);
    if ((evidence.driver === 'ASE Bussi' || evidence.driver === 'ASE V-rescale') && evidence.thermostatActive !== false) {
      const step = byIndex.get(segment.startFrame + 1);
      if (step && !step.pendingObservation && Number.isFinite(step.energyHartree) &&
          fingertipFrameRef(identity, step).segmentId === segment.id)
        add('analysis', 'bussi-thermostat', 'ASE', evidence.aseVersion);
    }
  }
  return output;
}
