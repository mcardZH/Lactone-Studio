import type { Structure } from '../../../core/types';
import { fingertipFrameRequest, type FingertipFrame, type FingertipRequest, type FingertipRun } from '../../../modeling/fingertip/contracts';
import { fingertipFrameStructure } from '../../../modeling/fingertip/controller';
import { fingertipBoundaryAlignment } from '../../../modeling/fingertip/geometry';
import { superposeViewAtoms } from '../../../modeling/view-superposition';
import type { RigidTransform } from '../render/alignment';
import { fingertipCanvasBoundaryPose } from './canvas-options';

type Reference = { request: FingertipRequest; structure: Structure };
type Alignment = { first: FingertipFrame; reference: Reference; request: FingertipRequest; forceSuperpose: boolean; transform?: RigidTransform };
const references = new WeakMap<FingertipFrame, Reference>();
const alignments = new WeakMap<Structure['atoms'], WeakMap<FingertipFrame, Alignment>>();

function alignFrame(structure: Structure, frame: FingertipFrame, request: FingertipRequest,
  first: FingertipFrame, { structure: reference, request: referenceRequest }: Reference, forceSuperpose: boolean): RigidTransform | undefined {
  const wall = request.card?.walls.find(row => row.shape === 'plane' && row.mode !== 'static') ??
    request.card?.walls.find(row => row.shape === 'sphere');
  if (wall) {
    try {
      const referenceWall = referenceRequest.card?.walls.find(row => row.id === wall.id);
      const currentPose = fingertipCanvasBoundaryPose(structure, wall, frame);
      const referencePose = referenceWall && fingertipCanvasBoundaryPose(reference, referenceWall, first);
      if (currentPose && referencePose) return { ...fingertipBoundaryAlignment(currentPose, referencePose), anchorIds: [] };
    } catch { /* An unavailable boundary pose leaves atom-based display alignment available. */ }
  }
  // Pulling MD (loads present without moving plane wall): keep laboratory frame
  // by default so fixed-axis pulling arrows never jitter from rigid Kabsch rotation.
  if (!forceSuperpose && request.operation === 'md' && request.card?.loads?.length) {
    return undefined;
  }
  const frozen = request.frozenAtomIds;
  const pairs = frozen.length ? frozen.map(id => ({ movingAtomId:id, referenceAtomId:id })) : undefined;
  const alignment = superposeViewAtoms({ movingAtoms:structure.atoms, referenceAtoms:reference.atoms, pairs, mappingConfirmed:true });
  return alignment.ok ? alignment.transform : undefined;
}

/** Cache by the actually shown observation and its fixed reference. New
 * frames, progress and other segments don't change a still-visible scene. */
export function fingertipFrameAlignment(
  structure: Structure,
  run: FingertipRun,
  frame: FingertipFrame,
  options?: { forceSuperpose?: boolean },
): RigidTransform | undefined {
  const first = run.frames[0];
  if (!first || first === frame) return;
  const forceSuperpose = Boolean(options?.forceSuperpose);
  const request = fingertipFrameRequest(run, frame), referenceRequest = fingertipFrameRequest(run, first);
  let reference = references.get(first);
  if (reference?.request !== referenceRequest) {
    reference = { request: referenceRequest, structure: fingertipFrameStructure(run, first) };
    references.set(first, reference);
  }
  let byFrame = alignments.get(structure.atoms);
  if (!byFrame) alignments.set(structure.atoms, byFrame = new WeakMap());
  const cached = byFrame.get(frame);
  if (cached?.first === first && cached.reference === reference && cached.request === request && cached.forceSuperpose === forceSuperpose)
    return cached.transform;
  const transform = alignFrame(structure, frame, request, first, reference, forceSuperpose);
  byFrame.set(frame, { first, reference, request, forceSuperpose, transform });
  return transform;
}
