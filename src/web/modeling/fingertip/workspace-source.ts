import { getFrozenAtomIds } from '../../../core/modeling';
import type { Structure, Vector3 } from '../../../core/types';
import type { FragmentSnapshot, ModelCoordinate, ModelDocument } from '../../../modeling/contracts';
import { canonicalFreezeRows } from '../../../modeling/application/canonical-freezes';
import { effectiveModelCoordinates } from '../../../modeling/constraints';
import { fingertipFrameRequest, fingertipRunLive, type FingertipCard, type FingertipFrame, type FingertipRequest, type FingertipRun, type FingertipState } from '../../../modeling/fingertip/contracts';
import { emptyFingertipState, type FingertipController } from '../../../modeling/fingertip/controller';
import type { PesMethodDraft } from '../../../modeling/pes/contracts';

export interface FingertipSnapshotSource {
  run: FingertipRun;
  frame: FingertipFrame;
  structure: Structure;
}

export interface FingertipDocumentReceipt { modelRef:string;documentEpoch:string;revision:number }

export interface FingertipDocumentActions {
  role?: 'initial' | 'snapshot' | 'trajectory' | 'finger';
  level?: PesMethodDraft;
  setLevel?(level:PesMethodDraft):void;
  openTrajectory(request: FingertipRequest): FingertipController | undefined;
  openFinger(state: FingertipState): Promise<FingertipDocumentReceipt>;
  snapshot(source: FingertipSnapshotSource): FingertipDocumentReceipt;
  snapshotModel(state: FingertipState): FingertipDocumentReceipt;
}

/** While the selected recorded scene is being prepared, the visible model can
 * still own a selection for the same stable atoms. This grants no frame edits. */
export function retainedFingertipAtomSelection(model: ModelDocument, run: FingertipRun | undefined, frameIndex: number): boolean {
  const frame = run?.frames[frameIndex];
  if (!run || !frame || frame.pendingObservation || fingertipRunLive(run)) return false;
  const request = fingertipFrameRequest(run, frame), atoms = model.draft.structure.atoms;
  return request.documentId === model.id && atoms.length > 0 && request.structure.atoms.length === atoms.length
    && atoms.every((atom, index) => Boolean(atom.id) && atom.id === request.structure.atoms[index].id
      && atom.element === request.structure.atoms[index].element);
}

export function fingertipChildFragment(source: ModelDocument, geometry: Structure,
  frozenAtomIds = getFrozenAtomIds(source), coordinates = effectiveModelCoordinates(source)): FragmentSnapshot {
  if (source.draft.structure.atoms.length !== geometry.atoms.length || source.draft.structure.atoms.some((atom, i) =>
    atom.id !== geometry.atoms[i].id || atom.element !== geometry.atoms[i].element)) {
    throw Error('指尖快照的原子与当前模型不一致，请重新选择来源帧。');
  }
  const freezeRows = canonicalFreezeRows(geometry, coordinates.filter((row: ModelCoordinate) => row.action === 'freeze'), source.coordinateObjects);
  const assignments = {
    ...source.draft.assignments,
    frozenAtomIds: [],
    layers: source.draft.assignments.layers.map(layer => layer.frozen ? { ...layer, frozen: false } : layer),
  };
  return structuredClone({
    structure: { ...geometry, id: crypto.randomUUID() }, assignments,
    auxiliaryRelations: source.auxiliaryRelations, deletedBonds: source.deletedBonds,
    attachmentPorts: source.attachmentPorts, coordinateObjects: freezeRows.coordinateObjects,
    sharedConstraints: { canonical: true, frozenAtomIds: [...frozenAtomIds], coordinates: freezeRows.coordinates },
  });
}

export function fingertipChildConfiguration(source: FingertipState, card?: FingertipCard, mode?: 'finger'): FingertipState {
  const blank = emptyFingertipState();
  const finger = { ...structuredClone(source.finger), frozen: [] };
  const cards = structuredClone(card ? [card] : source.cards).map(value => ({ ...value, frozen: [] }));
  const activeTaskId = mode === 'finger' ? finger.id : card?.id ??
    (cards.some(value => value.id === source.activeTaskId) ? source.activeTaskId : cards[0]?.id ?? finger.id);
  return { ...blank, cards, activeTaskId, finger, fingerEnabled: mode === 'finger' };
}

/** A real source observation is available on entering the independent tab.
 * The first native observation may supply energy and replace its frame ID. */
export function fingertipInitialObservation(state:FingertipState, request:Omit<FingertipRequest,'runId'|'operation'|'taskId'>):FingertipState {
  const id=crypto.randomUUID();
  const frame:FingertipFrame={id:`source-${id}`,index:0,pendingObservation:true,energyHartree:null,abscissa:0,abscissaUnit:'angstrom',
    coordinates:request.structure.atoms.map(({x,y,z}):Vector3=>[x,y,z])};
  const sealed:FingertipRequest=structuredClone({...request,operation:'finger',runId:id,taskId:state.finger.id});
  return {...state,runs:[{id,taskId:state.finger.id,request:sealed,operation:'finger',status:'stopped',frames:[frame],gestures:[],gestureCursor:0}],
    selectedRunId:id,selectedFrame:0};
}

/** Pose fields refer to the selected frame. A wall's stored center and image
 * remain its authored anchor; position is the observed offset from that anchor. */
export function fingertipSnapshotCard(run: FingertipRun, frame: FingertipFrame): FingertipCard | undefined {
  const card = fingertipFrameRequest(run, frame).card;
  if (!card) return;
  return { ...card, walls: card.walls.map(wall => {
    const pose = frame.objects?.[wall.id];
    const travel = frame.measures?.[`wall:${wall.id}:travelAngstrom`];
    const visualDirection = pose?.direction ?? wall.direction;
    if (wall.shape === 'plane') {
      const position = pose?.position ?? (travel === undefined ? wall.position : wall.position + travel);
      return { ...wall, position, direction: visualDirection };
    }
    const radius = pose?.radius ?? (travel === undefined ? wall.radius : wall.radius - travel);
    return { ...wall, radius, direction:visualDirection };
  }) };
}
