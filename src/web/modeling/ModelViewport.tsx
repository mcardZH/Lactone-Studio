import { type CalculationRangeFeedback } from '../../results/calculation-range';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { claimTransientCanvasDismiss } from '../TransientLayer';
import { isTextEntryOrDialogBlocked } from './shortcut-guard';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { DisplaySettings, InteractionState, MeasurementRecord, MeasurementState, ModelCommand, ModelDocument, ModelSelection, PickResult, ScreenPoint, SelectionCaptureRequest } from '../../modeling/contracts';
import type { Atom, Structure, Vector3, PeriodicCell } from '../../core/types';
import type { TransformPreviewGuides } from './render/transform-guides';
import { captureSelectionPresentation, captureVisibleStateMarkers } from './viewport-overlays';
import type { BondOrderEntry } from '../../modeling/xtb/contracts';
import type { ViewportOrbitalLayer } from '../../results/orbital-contracts';
import { getFrozenAtomIds } from '../../core/modeling';
import {ScientificEditCancelledError} from '../../core/modeling/analysis-binding';
import type { ViewerHighlights } from '../../core/display-highlights';
import { createRenderAdapter,requiresCooperativeDisplay, type RenderAdapter, type RenderFeedbackOptions, type ViewportVibrationVector, type ViewportAtomScalarValue, type ViewportDipoleVector, type ViewportCameraControls } from './render/adapter';
import { CAMERA_ROTATION_DEGREES_PER_PIXEL } from './render/camera';
import CanvasOverlay, { type FingertipCanvasOptions } from './fingertip/CanvasOverlay';
import { buildFingertipRenderScene } from './render/fingertip-geometry-layer';
import type { FingertipReadonlyProjection } from './fingertip/CanvasGeometry';
import { useCanvasDrag } from './fingertip/CanvasDrag';
import type { FingertipLiveSceneReader } from './fingertip/live-scene';
import {cameraRotationDrag} from './render/display-settings';
import {viewportSamplingSphere} from './render/sampling-sphere-preview';
import type {CipDisplayUsage,CipLabelWarning} from './render/stereochemistry';
import './stereochemistry-warning.css';
import { modelHighlights } from './render/display';
import { atomHoverLabel, captureViewportDisplay, dispatchMeasurementPick, measurementConnectionPair, createFragmentPreviewSource, fragmentFramePresentation, fragmentPointerStep, gestureLeaseCurrent, hoverBondLength, hoverBondLabel, indexHoverBondOrders, useBoxGesture, type FragmentPreviewSource, type PointerMode } from './modeling-interaction-policy';
import { createLatestMoveScheduler } from './viewport-move-scheduler';
import {createProjectionPlanCache,useProjectedState,type ProjectionCounters} from './viewport-projection-cache';
import { viewportProjectionSignature } from './viewport-projection-signature';
import type { SurfaceMeshState, SurfaceLayerMeshState } from './render/surface-layer';
import type { ViewportNtoLayer, NtoMeshState } from './render/orbital-layer';
import {createViewportResizeQueue,VIEWPORT_LAYOUT_RESIZE_EVENT} from './render/resize-lifecycle';
import { presentElementColors } from './render/element-colors';
import { emptyObservationView, updateObservationView, identityTransform, type RigidTransform } from './render/alignment';
import { multiframeDisplayDiagnostics, type MultiframeDisplayPlan, type SamplingSphereDisplay } from '../../modeling/view-multiframe';
import { add, centroid, coordinates, planeDelta, scale, selectionAfterPick, ViewportProjectionError, type DragPlane } from './render/geometry';
import { resolveFinitePeriodicFragment } from '../../core/modeling/periodic-modeling';
import { latticeImagePosition } from '../../modeling/fingertip/geometry';
import './modeling-viewport.css';
import { molecularFormula } from '../../core/elements';
import { molecularMass } from '../../core/molecular-mass';
import { isReadOnlyImagePick, persistentToolCommand } from './workspace-actions';
import { captureBoxAtomIds, captureBoxCoordinateIds, captureRenderDocument, resolveKnownCoordinateMarkerAction, projectCaptureMarkers, projectMeasurementLabels, controlDragBondCommand, pointerStateAction, overlayClickAllowed, selectionWithAtomState, selectionWithCoordinateState, sameViewportPick, projectStateMarkers, stateMarkerObjects, type AtomStateAction, type ViewportObjectState, type ViewportStateMarker, type MeasurementLabel } from './viewport-overlays';
import { coordinateSelectionObjects } from '../../core/modeling/coordinate-selection';
import type { PhysicalAxisProjection } from './render/camera';
import PhysicalAxesOverlay from './PhysicalAxesOverlay';
import { DismissibleNotice } from '../DismissibleNotice';
import { FREEZE_COLOR } from '../../core/display-highlights';
import { FREEZE_ICON_PATHS } from './freeze-marker-presentation';
import { assignmentDisplayKey, projectAssignmentBadges, projectAssignmentDisplay, type AssignmentDisplayRegion } from '../../modeling/application/assignment-display';
import AssignmentBadges from './AssignmentBadges';
import CompactModelLegend from './CompactModelLegend';
import {projectResultAtomLabels,projectResultBondLabels,projectResultMeasurementLabels,resultSelectionPresentation,resultMeasurementValueLabel,resultTargetLabel,projectResultBondColors,resultBondHover,resultBondHoverText,sameResultProjectionInputs,type ResultProjectionInputs,type ViewportResultHighlights,type ViewportResultBondValue,type ViewportResultAtomLabel} from './result-overlays';
import {ResultLabelLayer,mergeResultLabelItems,resultLabelTargetKey,resultLabelPresentation,type ResultLabelItem} from './result-label-presentation';

import type {AnalysisColorbar} from '../results/analysis-display';
import type {AnalysisColorbarLayout} from '../results/analysis-colorbar-layout';
import AnalysisColorbarOverlay from '../results/AnalysisColorbarOverlay';
import { markStaticVibrationPresented, vibrationAnimationFor } from '../results/vibration-animation';
import type { ViewportSurfaceLayer, ViewportSurfaceExtrema } from './render/surface-layer';
import { projectSurfaceExtremaLabels } from './surface-overlays';
import { sameViewportRenderIdentity, type ViewportRenderIdentity, type ViewportRenderObserver } from './render/render-completion';
import CellEditorOverlay, { ReadOnlyCellOverlay } from './CellEditorOverlay';
import type { CellPresentationOptions } from '../../core/modeling/cell-presentation';
import type { CellEditorViewportDraft } from './CellEditorPanel';
import SamplingSphereOverlay from './SamplingSphereOverlay';
import type {SamplingSphereViewportDraft,SamplingSphereRadiusChange} from '../../modeling/advanced/sampling-sphere';
import GridViewOverlay from '../grid-processing/grid-view-overlay';
import { gridSceneCurrent, gridViewportAtomIdentity, gridViewportAtomKey, type GridViewportScene } from '../grid-processing/grid-view';
import { getOpusCellAccent, useOpusVisualEdition } from '../opus-review-edition';
import { useInterfaceParadigm, useViewportBackdrop } from '../interface-paradigm-preferences';

/** Temporary box/rope overlays share the exact client-space hit surface. */
export function viewportBondRopeBounds(drawing: boolean, surface: Pick<Element, 'getBoundingClientRect'> | null | undefined): DOMRect | undefined {
  return drawing ? surface?.getBoundingClientRect() : undefined;
}
const RENDER_DIAGNOSTIC_KEYS=['sceneCreated','sceneReused','sceneRetired','sceneCommands','sceneMetadataBytes','ownedShapes','ownedModels','ownedResources','shapeSlots','modelSlots','gpuGeometries','gpuTextures','gpuPrograms','fragmentSamples','fragmentRetirementBatches','fragmentPartialPresents','fragmentFullPresents','fragmentFallbackCode','fragmentRigidPresents','molecularMeshBuilds','coordinateBufferUpdates','coordinateGpuUpdates','coordinateGpuBytes','residentCoordinateFrames','scenePreparations','sceneAborts','sphereGeometryBuilds','sphereNativeCompilations','sphereTransformUpdates','sphereFallbacks','sphereOwnedHandles','glyphRegistrations','glyphBatches','glyphBonds','glyphWorkerStarts','glyphWorkerStops','glyphCancellations','glyphAdjacencyBuilds','glyphPending'] as const;

export function viewportBoxAtomIds(atoms: Atom[], start: ScreenPoint, end: ScreenPoint, project: RenderAdapter['project'], projectMany?: RenderAdapter['projectMany'], hiddenAtomIds:readonly string[]=[]):string[] {
  const hidden = new Set(hiddenAtomIds), visible = hidden.size ? atoms.filter(atom => !hidden.has(atom.id!)) : atoms;
  const rect={left:Math.min(start.x,end.x),right:Math.max(start.x,end.x),top:Math.min(start.y,end.y),bottom:Math.max(start.y,end.y)};
  if (!visible.length) return [];
  if (!projectMany) return captureBoxAtomIds(visible, project, rect);
  const points = projectMany(visible.map(coordinates)), ids:string[]=[];
  for(let i=0;i<visible.length;i++) {
    const p=points[i];
    if(p.x>=rect.left&&p.x<=rect.right&&p.y>=rect.top&&p.y<=rect.bottom)ids.push(visible[i].id!);
  }
  return ids;
}

/** Independent, display-only analysis draft; never an input or model selection. */
export interface AnalysisAtomCapture {
  requestId: string; ownerId: string; contextKey: string; atomIds: readonly string[]; kind?:'atoms'|'coordinate';
  periodicImages?: boolean;
  orderedAtoms?: boolean;
  images?: readonly Vector3[];
  acceptsAtom?(id: string): boolean;
  boxSelection?: boolean;
  removeByPointer?: boolean;
  assertCurrent(): void;
  onPick(atomId: string | null, image?: Vector3): void;
  onBox(atomIds: string[], action?: 'add' | 'remove'): void;
  onCoordinate?(atomIds: string[],images?:Vector3[]): void;
  onCancel(): void;
}
function supportsAnalysisBox(capture?: AnalysisAtomCapture): boolean {
  return Boolean(capture && capture.kind !== 'coordinate' && !capture.orderedAtoms && capture.boxSelection !== false);
}
export function analysisCaptureCurrent(captured: Pick<AnalysisAtomCapture, 'requestId' | 'ownerId' | 'contextKey'>, current?: AnalysisAtomCapture): boolean {
  if (!current || captured.requestId !== current.requestId || captured.ownerId !== current.ownerId || captured.contextKey !== current.contextKey) return false;
  try { current.assertCurrent(); return true; } catch { return false; }
}
function captureCoordinate(capture:AnalysisAtomCapture,atomIds:readonly string[],images?:readonly Vector3[]){
  if(images?.some(image=>image.some(Boolean)))capture.onCoordinate?.([...atomIds],images.map(image=>[...image]));
  else capture.onCoordinate?.([...atomIds]);
}
/** Input capture has its own draft callbacks and never falls into Store edits. */
export function finishInputCaptureGesture(document:ModelDocument,request:SelectionCaptureRequest|undefined,atomIds:readonly string[],gesture:{documentId:string;revision:number;captureRequestId?:string;kind:'box'|'camera'|'fragment';button:number;moved:boolean;start:ScreenPoint;end:ScreenPoint;pick:PickResult},project:(position:Vector3)=>ScreenPoint,callbacks:{onCapturePick?:(id:string|null)=>void;onCaptureBox?:(ids:string[],images?:Vector3[])=>void},releasePick:PickResult,hiddenAtomIds:readonly string[]=[],projectMany?:RenderAdapter['projectMany']){
  if(!request||request.requestId!==gesture.captureRequestId||request.documentId!==document.id||request.revision!==document.revision||gesture.documentId!==document.id||gesture.revision!==document.revision)return;
  if(gesture.kind==='box'&&gesture.moved&&request.kind==='atoms'){
    const ids=viewportBoxAtomIds(document.draft.structure.atoms,gesture.start,gesture.end,project,projectMany,hiddenAtomIds);
    const boxed=new Set(ids);
    callbacks.onCaptureBox?.(gesture.button===2?atomIds.filter(id=>!boxed.has(id)):[...new Set([...atomIds,...ids])]);
  }else if(!gesture.moved&&(sameViewportPick(gesture.pick,releasePick)||gesture.pick.kind==='none'&&releasePick.kind==='none')){
    if(gesture.pick.kind==='atom'){
      const atomId=gesture.pick.atomId;
      if(gesture.button===0)callbacks.onCapturePick?.(atomId);
      else if(gesture.button===2)callbacks.onCaptureBox?.(atomIds.filter(id=>id!==atomId));
    }else if(gesture.button===0&&gesture.pick.kind==='none')callbacks.onCapturePick?.(null);
    else if(gesture.button===0&&gesture.pick.kind==='bond'&&(request.kind==='B'||request.kind==='coordinate'))callbacks.onCaptureBox?.([...gesture.pick.atomIds],gesture.pick.image?.some(Boolean)?[[0,0,0],[...gesture.pick.image]]:undefined);
    else if(gesture.button===0&&gesture.pick.kind==='coordinate'&&request.kind!=='atoms'){
      const coordinateId=gesture.pick.coordinateId,object=coordinateSelectionObjects(document).find(row=>row.id===coordinateId);
      if(object&&(request.kind==='coordinate'||request.kind===object.type))callbacks.onCaptureBox?.([...object.atomIds],object.images?structuredClone(object.images):undefined);
    }
  }
}
/** Consumes analysis gestures before the read-only/measurement/model routes. */
export function finishAnalysisAtomCapture(
  captured: Pick<AnalysisAtomCapture, 'requestId' | 'ownerId' | 'contextKey'>,
  current: AnalysisAtomCapture | undefined,
  gesture: { kind: 'box' | 'camera' | 'fragment'; button: number; moved: boolean; start: ScreenPoint; end: ScreenPoint; pick: PickResult },
  atoms: Atom[], project: (position: Vector3) => ScreenPoint, releasePick: PickResult,
  coordinateAtoms?: (id:string) => readonly string[] | {atomIds:readonly string[];images?:readonly Vector3[]} | undefined,
  projectMany?: RenderAdapter['projectMany'], hiddenAtomIds?: readonly string[],
): void {
  if (!current || !analysisCaptureCurrent(captured, current) || (gesture.button !== 0 && !(gesture.button === 2 && current.removeByPointer))) return;
  const action = gesture.button === 2 ? 'remove' : 'add';
  if (gesture.kind === 'box' && gesture.moved) {
    if (!supportsAnalysisBox(current)) return;
    const { start, end } = gesture;
    const eligible = current.acceptsAtom ? atoms.filter(atom => atom.id && current.acceptsAtom!(atom.id)) : atoms;
    const ids=viewportBoxAtomIds(eligible,start,end,project,projectMany,hiddenAtomIds);
    if(current.removeByPointer)current.onBox(ids,action);else current.onBox(ids);
  } else if (!gesture.moved && (sameViewportPick(gesture.pick, releasePick) || (gesture.pick.kind === 'none' && releasePick.kind === 'none'))) {
    if (gesture.pick.kind === 'atom') {
      if (current.acceptsAtom && !current.acceptsAtom(gesture.pick.atomId)) return;
      if (!current.periodicImages && isReadOnlyImagePick(gesture.pick)) return;
      if (action==='remove') current.onBox([gesture.pick.atomId], action);
      else if (current.periodicImages) current.onPick(gesture.pick.atomId, gesture.pick.image);
      else current.onPick(gesture.pick.atomId);
    } else if (action==='remove') return;
    else if (gesture.pick.kind === 'none') current.onPick(null);
    else if (current.kind === 'coordinate' && gesture.pick.kind === 'bond') captureCoordinate(current,gesture.pick.atomIds,gesture.pick.image?[[0,0,0],gesture.pick.image]:undefined);
    else if (current.kind === 'coordinate' && gesture.pick.kind === 'coordinate') {
      const object=coordinateAtoms?.(gesture.pick.coordinateId);
      if(object&&'atomIds' in object)captureCoordinate(current,object.atomIds,object.images);
      else if(object)captureCoordinate(current,object);
    }
  }
}

function projectImageCaptureMarkers(structure: Structure, capture: AnalysisAtomCapture, hidden: ReadonlySet<string>,
  project: (position: Vector3) => ScreenPoint, offset: ScreenPoint) {
  const atoms = new Map(structure.atoms.map(atom => [atom.id, atom]));
  return capture.atomIds.flatMap((atomId, i) => {
    const atom = atoms.get(atomId), image = capture.images?.[i];
    if (!atom || !image || hidden.has(atomId)) return [];
    const screen = project(latticeImagePosition(structure, coordinates(atom), image));
    return [screen.x, screen.y].every(Number.isFinite)
      ? [{ atomId, ordinal: i + 1, x: screen.x - offset.x, y: screen.y - offset.y }] : [];
  });
}

function gridCaptureKey(scene: GridViewportScene | undefined) {
  const capture = scene?.atomCapture;
  return scene && capture && JSON.stringify([scene.documentId, scene.geometryRevision, scene.contextKey,
    capture.requestId, capture.materialId, capture.sourceRevision, capture.frameIndex]);
}

function gridCaptureMaterialFor(scene: GridViewportScene | undefined) {
  const capture = scene?.atomCapture;
  if (!capture) return;
  const materialId = capture.materialId ?? scene?.focusedMaterialId ?? (scene?.structures?.length === 1 ? scene.structures[0].materialId : undefined);
  return scene?.structures?.find(row => row.materialId === materialId
    && (capture.sourceRevision === undefined || row.sourceRevision === capture.sourceRevision)
    && (capture.frameIndex === undefined || (row.frameIndex ?? null) === capture.frameIndex));
}

function gridCaptureAccepts(scene: GridViewportScene | undefined, key: string) {
  if (!scene?.atomCapture) return false;
  const identity = gridViewportAtomIdentity(key);
  if (!identity) return !scene.structures?.length && !scene.atomCapture.materialId;
  const material = gridCaptureMaterialFor(scene);
  return material && material.materialId === identity.materialId && material.sourceRevision === identity.sourceRevision
    && (material.frameIndex ?? null) === identity.frameIndex;
}

export interface ModelViewportProps extends CalculationRangeFeedback {
  fingertipLiveScene?: FingertipLiveSceneReader;
  onFingertipSceneSubmitted?: (identity: ViewportRenderIdentity) => void;
  onFingertipSceneComplete?: ViewportRenderObserver;
  fingertip?: FingertipCanvasOptions;
  fingertipProjection?: FingertipReadonlyProjection;
  previewGuides?: TransformPreviewGuides;
  previewCell?: PeriodicCell;
  hiddenAtomIds?:readonly string[];
  multiframeDisplay?: MultiframeDisplayPlan;
  /** Keep a periodic result in its source cell through single and layered views. */
  fixedCellView?: boolean;
  samplingSphere?: SamplingSphereDisplay;
  document: ModelDocument;
  display: DisplaySettings;
  interaction: InteractionState;
  temporaryPointerMode?: 'select' | 'freeze' | null;
  /** Immediate held-key lease; does not wait for a React state render. */
  getPointerMode?(): PointerMode;
  getDocument?(): ModelDocument;
  selectionShortcut?: string;
  /** Persistent thaw tool only; captured at press time, held F takes priority. */
  freezeRemovalMode?: boolean;
  effectiveFrozenAtomIds?: readonly string[];
  /** Blue material and snowflake IDs only. Never used by drag/edit guards. */
  displayFrozenAtomIds?: readonly string[];
  /** Only validated current-document atom IDs; never inferred from error text. */
  /** Display only; stable atom IDs (or legacy zero-based indices), Cartesian Å
   * mode directions independent of playback phase. */
  vibrationVectors?: readonly ViewportVibrationVector[];
  /** Transient animation coordinates, with the same atom identities/topology as document. */
  displayAtoms?: Atom[];
  /** Display only; values use the current valid atom range for blue/white/red. */
  atomScalarValues?: readonly ViewportAtomScalarValue[];
  atomScalarColor?: boolean;
  atomScalarLabels?: boolean;
  orbitalLayer?: ViewportOrbitalLayer;
  ntoLayer?: ViewportNtoLayer;
  surfaceLayer?: ViewportSurfaceLayer;
  /** Explicit e/h array takes precedence over the legacy single layer. */
  surfaceLayers?: readonly ViewportSurfaceLayer[];
  gridScene?: GridViewportScene;
  gridSceneChannel?: import('../grid-processing/grid-scene-channel').GridSceneChannel;
  showGridBounds?: boolean;
  surfaceExtrema?: ViewportSurfaceExtrema;
  onSurfaceExtremumHover?(id: string | null): void;
  onSurfaceExtremumPick?(id: string): void;
  /** Read-only opt-in GPU completion proxy; not compositor/monitor timing. */
  renderIdentity?: ViewportRenderIdentity;
  onRenderComplete?: ViewportRenderObserver;
  onSceneSubmitted?: (identity:ViewportRenderIdentity)=>void;
  /** Called only after a current, successful draw actually consumed CIP labels. */
  onCipLabelsUsed?(receipt:CipDisplayUsage&{documentId:string;sourceRevision:string}):void;
  /** Scientific frame topology for CIP. Null means the frame has no such evidence. */
  cipStructure?: Structure | null;
  /** Actual adapter CPU mesh/submission state, not compositor completion. */
  onSurfaceMeshState?(state: Readonly<SurfaceMeshState>, document: Pick<ModelDocument, 'id' | 'revision'>): void;
  onSurfaceMeshStates?(states: readonly SurfaceLayerMeshState[], document: Pick<ModelDocument, 'id' | 'revision'>): void;
  onNtoMeshState?(state: Readonly<NtoMeshState>, document: Pick<ModelDocument, 'id' | 'revision'>): void;
  /** Explicit display-only Å arrow, absent/off by default. */
  dipoleVector?: ViewportDipoleVector;
  /** Temporarily pause periodic display wrapping during preview/transform workflows. */
  suppressPeriodicWrap?: boolean;
  /** Exclude over-stretched edges when grouping molecules on dynamic MD/trajectory frames. */
  dynamicPeriodicBonds?: boolean;
  /** Valid current-geometry GFN2 results supplied by the owning workspace. */
  bondOrderEntries?: readonly BondOrderEntry[];
  /** Read-only continuous numerical results; never converted into topology. */
  resultBondValues?:readonly ViewportResultBondValue[];
  resultBondLabels?:boolean;
  resultBondColor?:boolean;
  resultAtomLabels?:readonly ViewportResultAtomLabel[];
  resultHighlights?:ViewportResultHighlights;
  resultColorbar?:AnalysisColorbar;
  /** Stable Local analysis identity for display-only cross-window changes. */
  resultColorbarOwnerKey?:string;
  onResultColorbarLayoutChange?(layout:AnalysisColorbarLayout):void;
  onResultBondHighlight?(atomIds:[string,string]|null):void;
  stateMarkers?: readonly ViewportStateMarker[];
  onAtomStateChange?: (atomIds: string[], action: AtomStateAction) => void;
  /** One handler/transaction for a mixed F box. Coordinate IDs never expand to
   * atom IDs. If absent, legacy atom-only actions retain their previous route. */
  onObjectStateChange?: (objects:ViewportObjectState,action:AtomStateAction)=>void;
  onStateMarkerDelete?: (marker: ViewportStateMarker) => void;
  onStateMarkerHover?: (marker: ViewportStateMarker | null) => void;
  onObjectDelete?: (pick: Exclude<PickResult, { kind: 'none' }>) => void;
  highlights?: ViewerHighlights;
  /** Last validated dynamics observation; may remain after Stop or an edit. */
  observationReference?: Structure;
  observationEpoch?: string;
  observationFrame?: number;
  observationFixedFrame?: boolean;
  /** Soft display anchors never change editor freezes or edit permissions. */
  observationAnchorAtomIds?: readonly string[];
  /** Owner-computed observation pose, shared with images and detached views. */
  observationTransform?: RigidTransform;
  measurement?: MeasurementState;
  /** The active geometry editor owns this temporary label highlight. */
  measurementEditorRecordId?: string;
  onMeasurementPick?: (atomId: string | null,image?:Vector3) => void;
  onMeasurementBondPick?: (pick:Extract<PickResult,{kind:'bond'}>) => void;
  structureLocked?: boolean;
  observationTool?: 'rotate' | 'pan' | 'select' | 'box';
  /** Only observation selection callbacks are enabled; source editing stays blocked. */
  observationSelection?: boolean;
  /** Select current drawing objects without granting atom/geometry editing. */
  readonlyDrawing?:boolean;
  resetViewRequest?: number;
  fitAllGridRangesRequest?: number;
  persistentTool?: 'hydrogen' | 'delete' | 'fragment' | null;
  placementAnchor?: Vector3;
  fragmentTool?: { templateId: string; activeAtomIndex?: number };
  captureRequest?: SelectionCaptureRequest;
  analysisAtomCapture?: AnalysisAtomCapture;
  captureAtomIds?: string[];
  onCapturePick?: (atomId: string | null) => void;
  onCaptureBox?: (atomIds: string[], images?:Vector3[]) => void;
  onAtomNumberPick?: (atomId:string) => void;
  numberingPickActive?:boolean;
  linkedAtomsActive?:boolean;
  onMeasurementRecordSelect?: (record: MeasurementRecord) => void;
  onMeasurementRecordWheel?: (record: MeasurementRecord, deltaY: number) => void;
  onMeasurementRecordHover?: (record: MeasurementRecord | null) => void;
  onMeasurementRecordDelete?: (recordId: string) => void;
  cameraRequest?: { serial: number; kind: 'standard' | 'cell' | 'step'; preset?: 'a' | 'a*' | 'b' | 'b*' | 'c' | 'c*'; direction?: 'left' | 'right' | 'up' | 'down' };
  showAxes?: boolean;
  readOnly?: boolean;
  /** Result annotations remain visible while the shared editor owns commands. */
  allowModelEditing?: boolean;
  freezeEditingAllowed?:boolean;
  /** Scientific frame used by gestures; animation geometry is display only. */
  editingDocument?: ModelDocument;
  /** Local verified document lifetime; absent shared/standalone callers rebuild. */
  sceneOwnerEpoch?: string;
  /** Pause transient displays and expose the actual static editing geometry. */
  onBeginModelInteraction?(): ModelDocument | void;
  cellEditorDraft?: CellEditorViewportDraft | null;
  cellGuides?: CellPresentationOptions;
  cellHover?: boolean;
  broadcastCameraDuringGesture?: boolean;
  samplingSphereDraft?:SamplingSphereViewportDraft|null;
  onSamplingSphereRadiusChange?(change:SamplingSphereRadiusChange):void;
  viewTransform?: RigidTransform;
  cameraView?: number[];
  onCameraViewChange?: (view: number[]) => void;
  /** Read-only camera access for isolated image export, never a model command. */
  onViewReady?: (getView: (() => number[]) | null) => void;
  onCameraZoomReady?: (controls:ViewportCameraControls|null)=>void;
  active?: boolean;
  /** Workspace presentation gate, independent of the user's display.legend. */
  legendVisible?: boolean;
  legendExpanded?:boolean;
  onLegendExpandedChange?:(expanded:boolean)=>void;
  onLegendSurfaceChange?:(surface:ReactNode)=>void;
  onHover: (pick: PickResult) => void;
  onGestureStart: (kind: 'box' | 'camera' | 'fragment') => void;
  onGestureEnd: (commit?: boolean) => void;
  onSelection: (selection: ModelSelection) => void;
  onCommand: (command: ModelCommand) => ModelDocument | void;
  onGestureCommand?: (command: Extract<ModelCommand, { type: 'transform-fragment' }>) => ModelDocument;
  /** Workspace-owned cancellation without changing scientific revision/history. */
  fragmentCancelEpoch?: number;
  onError?: (message: string) => void;
}
interface Gesture {
  gestureId?:number;sampleGeneration?:number;
  analysisCapture?: Pick<AnalysisAtomCapture, 'requestId' | 'ownerId' | 'contextKey'>;
  surfaceExtremumId?: string;
  numberingPick?:boolean;
  pointerId: number; kind: 'box' | 'camera' | 'fragment'; button: number;
  start: ScreenPoint; end: ScreenPoint; moved: boolean; view: number[];
  documentId: string; revision: number; pick: PickResult; element: string | null;
  source: Atom[]; atomIds: string[]; plane?: DragPlane; pivot?: Vector3;
  unwrapPeriodic?:boolean;
  previewSource?: FragmentPreviewSource;
  previewAtoms?: Atom[];
  previewIndices?: ReadonlyMap<string,number>;
  overlayBaseline?: {
    markers: ReturnType<typeof projectStateMarkers>;
    captures: ReturnType<typeof projectCaptureMarkers>;
    badges: ReturnType<typeof projectAssignmentBadges>;
  };
  command?: Extract<ModelCommand, { type: 'transform-fragment' }>;
  cameraOnly?:boolean;
  cameraMode?: 'rotate' | 'pan';
  observedSelectionSource?: { atoms: readonly Atom[]; identity?: ViewportRenderIdentity };
  captureRequestId?: string;
  persistentTool?: ModelViewportProps['persistentTool'];
  fragmentTool?: ModelViewportProps['fragmentTool'];
  stateAction?: AtomStateAction;
  contextDelete?: boolean;
}
const DRAG_THRESHOLD = 4;
const EMPTY: ViewerHighlights = {};
export interface ViewportFailure { kind: 'projection' | 'interaction' | 'context' | 'fatal'; message: string }
export function viewportEmptyHint(readOnly?:boolean):string {
  return readOnly?'导入结构或计算结果以查看三维模型':'选择元素后点击空白添加原子，或导入结构';
}
export function viewportEditingBlocked(props: Pick<ModelViewportProps,'readOnly'|'allowModelEditing'|'viewTransform'|'multiframeDisplay'|'displayAtoms'>): boolean {
  return Boolean(vibrationAnimationFor(props.displayAtoms)) || !props.allowModelEditing&&Boolean(props.readOnly || props.viewTransform || props.multiframeDisplay);
}
export function observationSelectionGesture(props:Pick<ModelViewportProps,'readOnly'|'observationSelection'|'interaction'>,mode:'select'|'freeze'|null,button:number):boolean {
  return Boolean(props.readOnly&&props.observationSelection&&(mode==='select'||props.interaction.box)&&[0,2].includes(button));
}
export function observedSelectionSourceCurrent(source: Gesture['observedSelectionSource'],
  props: Pick<ModelViewportProps, 'document' | 'renderIdentity' | 'observationSelection'>): boolean {
  return !source || Boolean(props.observationSelection && source.atoms === props.document.draft.structure.atoms
    && (source.identity === props.renderIdentity || sameViewportRenderIdentity(source.identity, props.renderIdentity)));
}
/** A prepared observation may remove its yellow selection decoration without
 * obtaining permission to edit atoms, coordinates or scientific constraints. */
export function observationSelectionMarkerRemoval(props:Pick<ModelViewportProps,'active'|'readOnly'|'observationSelection'|'captureRequest'|'analysisAtomCapture'>,marker:ViewportStateMarker|undefined,button:number,mode:'select'|'freeze'|null):boolean {
  return Boolean(props.active!==false&&props.readOnly&&props.observationSelection&&!props.captureRequest&&!props.analysisAtomCapture&&
    marker?.kind==='selection'&&marker.removable!==false&&button===2&&mode!=='freeze');
}
export function recoverViewportProjectionFailure(failure: ViewportFailure | null, projectionHealthy: boolean): ViewportFailure | null {
  return projectionHealthy && failure?.kind === 'projection' ? null : failure;
}
interface BondRope { pointerId: number; documentId: string; revision: number; atomId: string; start: ScreenPoint; pointerStart: ScreenPoint; end: ScreenPoint; targetAtomId: string | null; moved: boolean }
type PointerMoveSample = Pick<ReactPointerEvent<HTMLDivElement>, 'pointerId' | 'clientX' | 'clientY'> & { currentTarget: HTMLDivElement };

/** Per-view lifetime latch: undefined keeps the existing enabled-view default. */
export function viewportInitializationRequested(requested: boolean, active?: boolean): boolean {
  return requested || active !== false;
}
// Match the orbital mesh's 500 ms warm period for a rapid return to a tab.
// Only the rebuildable physical renderer expires. The document stays mounted.
const VIEWPORT_HIDDEN_GRACE_MS = 500;
const SURFACE_RECT_CACHE_TTL_MS = 150;
function setDatasetIfChanged(target: HTMLElement, key: string, value: string) {
  if (target.dataset[key] !== value) target.dataset[key] = value;
}
function sameShallowArray(a: readonly unknown[], b: readonly unknown[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function hasViewportArea(node: Element | null): boolean {
  const bounds = node?.getBoundingClientRect();
  return !!bounds && bounds.width > 0 && bounds.height > 0;
}
export function successfulFirstPointerPlacement(before: ModelDocument, after: ModelDocument | void, command: ModelCommand): after is ModelDocument {
  return ['place-element', 'place-fragment'].includes(command.type) && before.draft.structure.atoms.length === 0 && Boolean(after && after.id === before.id && after.revision > before.revision && after.draft.structure.atoms.length > 0);
}
export function FreezeStateIcon({inactive=false}:{inactive?:boolean}={}) { return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke={inactive?'#d59e1f':FREEZE_COLOR} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{FREEZE_ICON_PATHS.map(path=><path key={path} d={path}/>)}</svg>; }

export function visibleViewportAssignmentRegions(document: ModelDocument, display: DisplaySettings): AssignmentDisplayRegion[] {
  return projectAssignmentDisplay(document.draft.assignments, document.draft.structure.atoms).filter(region => region.atomIds.length && (display.regionLabels || display.colorMode === region.category));
}
/** Selection resolves a real assignment in the current document. A stale or
 * partially invalid membership cannot quietly select a different atom set. */
export function viewportAssignmentSelection(document: ModelDocument, region: AssignmentDisplayRegion): ModelSelection | null {
  const rows = document.draft.assignments[region.category].filter(row => row.id === region.id);
  if (rows.length !== 1) return null;
  const atomIds = rows[0].atomIds, known = new Set(document.draft.structure.atoms.map(atom => atom.id));
  if (!atomIds.length || new Set(atomIds).size !== atomIds.length || atomIds.some(id => !known.has(id)) || atomIds.length !== region.atomIds.length || atomIds.some(id => !region.atomIds.includes(id))) return null;
  return { atomIds: [...atomIds], bonds: [], auxiliaryIds: [], portIds: [], coordinateIds: [] };
}
export function viewportCaptureFeedback(document: ModelDocument, request?: SelectionCaptureRequest, resultDisplay?: Pick<RenderFeedbackOptions, 'vibrationVectors' | 'atomScalarValues' | 'atomScalarColor' | 'atomScalarLabels' | 'linkedAtomsActive' | 'dipoleVector'>): RenderFeedbackOptions {
  return { ...(request?.documentId === document.id ? { capturePurpose: request.purpose } : {}), ...(resultDisplay?.vibrationVectors ? { vibrationVectors: resultDisplay.vibrationVectors } : {}), ...(resultDisplay?.atomScalarValues ? { atomScalarValues: resultDisplay.atomScalarValues } : {}), ...(resultDisplay?.atomScalarColor !== undefined ? { atomScalarColor: resultDisplay.atomScalarColor } : {}), ...(resultDisplay?.atomScalarLabels !== undefined ? { atomScalarLabels: resultDisplay.atomScalarLabels } : {}), ...(resultDisplay?.dipoleVector ? { dipoleVector: resultDisplay.dipoleVector } : {}),...(resultDisplay?.linkedAtomsActive?{linkedAtomsActive:true}:{}) };
}
/** Only atoms producing a visible assignment badge need screen projection.
 * Empty/default regions therefore perform zero native/DOM projections. */
export function projectViewportAssignmentBadges(regions: readonly AssignmentDisplayRegion[], atoms: readonly Atom[], project: (position: Vector3) => ScreenPoint, offset: ScreenPoint) {
  const ids = new Set(regions.flatMap(region => [...region.atomIds]));
  return projectAssignmentBadges(regions, atoms.flatMap(atom => {
    if (!atom.id || !ids.has(atom.id)) return [];
    const screen = project(coordinates(atom));
    return [{ atomId: atom.id, x: screen.x - offset.x, y: screen.y - offset.y }];
  }));
}
/** Native centroid labels are replaced by interactive atom-attached badges;
 * theme-coordinated cell color is injected presentation-only when the user has
 * not customized display.cellStyle, never rewriting saved preferences. */
export function viewportRenderDisplay(display: DisplaySettings, themeCellColor?: string): DisplaySettings {
  const needsRegion = Boolean(display.regionLabels);
  const needsCellColor = Boolean(themeCellColor && !display.cellStyle);
  if (!needsRegion && !needsCellColor) return display;
  return {
    ...display,
    ...(needsRegion ? { regionLabels: false } : {}),
    ...(needsCellColor ? { cellStyle: { lineStyle: 'solid', width: 1.1, color: themeCellColor! } } : {}),
  };
}

/** Prepared frames share their raw atom array. Connectivity can still arrive
 * later at the same revision, so it needs its own constant-time identity. */
export function viewportConnectivityStamp(structure:Pick<Structure,'bonds'|'bondPerceptionIssues'>,stamps:WeakMap<object,number>,next:()=>number):readonly [number,number] {
  const stamp=(value:object|undefined)=>{if(!value)return 0;let id=stamps.get(value);if(id===undefined){id=next();stamps.set(value,id);}return id;};
  return [stamp(structure.bonds),stamp(structure.bondPerceptionIssues)];
}

const noGridSubscription = () => () => {};
const emptyGridSnapshot = () => undefined;
const noFingertipDrag = () => false;
export default function ModelViewport(input: ModelViewportProps) {
  const channel = input.gridSceneChannel;
  const sceneSnapshot = useSyncExternalStore(channel?.subscribe ?? noGridSubscription,
    channel?.getSnapshot ?? emptyGridSnapshot, emptyGridSnapshot);
  const fingerprint = input.fingertipLiveScene;
  const fingertipScene = useSyncExternalStore(fingerprint?.subscribe ?? noGridSubscription,
    fingerprint?.getSnapshot ?? emptyGridSnapshot, emptyGridSnapshot);
  const gridProps = useMemo(() => {
    const gridScene = channel ? sceneSnapshot : input.gridScene;
    return gridScene && input.showGridBounds !== undefined
      ? {...input, gridScene:{...gridScene,showGridBounds:input.showGridBounds}}
      : channel ? {...input,gridScene} : input;
  }, [input, channel, sceneSnapshot]);
  let props = useMemo(() => {
    if (gridProps.active === false || fingertipScene?.documentId !== gridProps.document.id) return gridProps;
    return { ...gridProps, document: { ...gridProps.document, draft: { ...gridProps.document.draft, structure: fingertipScene.structure } },
      fingertip: fingertipScene.canvas, renderIdentity: fingertipScene.identity, observationFixedFrame: true,
      onSceneSubmitted: input.onFingertipSceneSubmitted, onRenderComplete: input.onFingertipSceneComplete };
  }, [gridProps, fingertipScene, input.onFingertipSceneSubmitted, input.onFingertipSceneComplete]);
  // Multi-frame geometry is a read-only observation, not a modeling selection.
  if (props.multiframeDisplay && !props.readOnly) props = { ...props, readOnly: true };
  const latest = useRef(props);
  const scene = gridSceneCurrent(props.gridScene, props.document) && props.active !== false ? props.gridScene : undefined;
  const gridCapture = scene?.atomCapture;
  const gridCaptureOwner = gridCaptureKey(scene);
  const gridCaptureMaterial = gridCaptureMaterialFor(scene);
  const gridCaptureAtoms = useMemo(() => {
    if (!gridCapture || !gridCaptureMaterial) return gridCapture?.atomIds ?? [];
    const keys=new Map<string,string>();
    gridCaptureMaterial.structure.atoms.forEach((atom,index)=>{
      const key=gridViewportAtomKey(gridCaptureMaterial,atom,index);
      keys.set(atom.id??String(index+1),key);keys.set(key,key);
    });
    return gridCapture.atomIds.flatMap(id=>keys.has(id)?[keys.get(id)!]:[]);
  },[gridCapture,gridCaptureMaterial]);
  const gridCapturePresentation = useMemo<AnalysisAtomCapture | undefined>(() => gridCapture && gridCaptureOwner && scene ? {
    requestId: gridCaptureOwner, ownerId: scene.documentId, contextKey: scene.contextKey, atomIds: gridCaptureAtoms,
    kind: gridCapture.onMaterialBondPick?'coordinate':'atoms',
    acceptsAtom(id) { return Boolean(gridCaptureAccepts(latest.current.gridScene, id)); },
    boxSelection:Boolean(gridCapture.onBox),
    removeByPointer: Boolean(gridCapture.onBox && !gridCapture.onMaterialBondPick),
    assertCurrent() {
      const active = latest.current.gridScene;
      if (latest.current.active === false || gridCaptureKey(active) !== gridCaptureOwner) throw new ScientificEditCancelledError();
    },
    onPick(atomId) {
      const active=latest.current.gridScene, capture=active?.atomCapture;
      if(!atomId||!capture||!gridCaptureAccepts(active,atomId))return;
      const pick=gridViewportAtomIdentity(atomId);
      if(pick&&capture.onMaterialPick)capture.onMaterialPick(pick);
      else capture.onPick(pick?.atomId??atomId);
    },
    onCoordinate(ids,images){
      const active=latest.current.gridScene, capture=active?.atomCapture;
      if(!capture?.onMaterialBondPick||ids.length!==2||ids.some(id=>!gridCaptureAccepts(active,id)))return;
      const first=gridViewportAtomIdentity(ids[0]),second=gridViewportAtomIdentity(ids[1]);
      if(!first||!second||first.materialId!==second.materialId||first.sourceRevision!==second.sourceRevision||first.frameIndex!==second.frameIndex)return;
      capture.onMaterialBondPick([first,second],images);
    },
    onBox(ids, action='add') {
      const active=latest.current.gridScene;
      active?.atomCapture?.onBox?.(ids.filter(id=>gridCaptureAccepts(active,id))
        .map(id=>gridViewportAtomIdentity(id)?.atomId??id),action);
    },
    onCancel() { latest.current.gridScene?.atomCapture?.onCancel?.(); },
  } : undefined, [gridCapture, gridCaptureOwner,gridCaptureAtoms]);
  if (gridCapturePresentation) props = { ...props, analysisAtomCapture: gridCapturePresentation };
  latest.current = props;
  const opusEdition = useOpusVisualEdition();
  const [interfaceParadigm] = useInterfaceParadigm();
  const [viewportBackdrop] = useViewportBackdrop();
  const darkCellCanvas = viewportBackdrop !== 'white' && interfaceParadigm === 'dark-studio';
  const resolvedThemeCellColor = !props.display.cellStyle && !props.multiframeDisplay ? getOpusCellAccent(opusEdition, darkCellCanvas) : undefined;
  const themeCellColorRef = useRef<string | undefined>(resolvedThemeCellColor);
  themeCellColorRef.current = resolvedThemeCellColor;
  const container = useRef<HTMLDivElement>(null), hitSurface = useRef<HTMLDivElement>(null), adapter = useRef<RenderAdapter | null>(null);
  const recoveryFront = useRef<HTMLDivElement>(null);
  const savedViewportCamera = useRef<{documentId:string;view:number[]} | null>(null);
  const requestContextRecovery = useRef<((force?:boolean)=>void) | null>(null);
  const recoveryAttempted = useRef(false);
  const viewportElement = useRef<HTMLElement>(null);
  const [narrowLegend, setNarrowLegend] = useState(false);
  const gesture = useRef<Gesture | null>(null), preview = useRef<Atom[] | undefined>(undefined);
  const analysisBoxHeld = useRef(false);
  const cameraJoinsFrame = useRef(false);
  const [moveScheduler] = useState(() => createLatestMoveScheduler<PointerMoveSample>(callback => window.requestAnimationFrame(callback), id => window.cancelAnimationFrame(id), sample => applyMove(sample)));
  const rawCameraMove = useRef<{ gesture: Gesture; at: number; immediateAt: number } | null>(null);
  const lastDraw = useRef<string | null>(null), lastDrawDeps = useRef<readonly unknown[] | null>(null), lastProjectionView = useRef<string | null>(null);
  const lastDrawDocument = useRef<string | null>(null);
  const clearLastDraw = (value: string | null = null) => { lastDraw.current = value; lastDrawDeps.current = null; };
  const lastEmptySurfaceMesh = useRef(false);
  const surfaceRectCache = useRef<{ node: Element; rect: DOMRect; at: number } | null>(null);
  const containerRectCache = useRef<{ node: Element; rect: DOMRect; at: number } | null>(null);
  const resizeObserverSeen = useRef(false);
  const invalidateRectCaches = () => { surfaceRectCache.current = null; containerRectCache.current = null; };
  const readCachedRect = (node: Element | null, cache: typeof surfaceRectCache): DOMRect | null => {
    if (!node) return null;
    if (resizeObserverSeen.current) {
      const hit = cache.current;
      const now = performance.now();
      if (hit && hit.node === node && hit.rect.width > 0 && hit.rect.height > 0 && now - hit.at < SURFACE_RECT_CACHE_TTL_MS) {
        return hit.rect;
      }
      const rect = node.getBoundingClientRect();
      cache.current = rect.width > 0 && rect.height > 0 ? { node, rect, at: now } : null;
      return rect;
    }
    return node.getBoundingClientRect();
  };
  const acknowledgedScene = useRef<ViewportRenderIdentity|undefined>(undefined);
  const renderSource = useRef<{owner:string; source:string}|undefined>(undefined);
  const asynchronousDraw=useRef<{signature:string;controller:AbortController}|null>(null);
  const renderSerial=useRef(0);
  const lastResultProjectionInputs=useRef<ResultProjectionInputs|null>(null);
  const resultProjectionOwner=useRef<{documentId:string;revision:number;highlights:ModelViewportProps['resultHighlights']}|null>(null);
  const previewStamps = useRef(new WeakMap<object, number>()), previewSerial = useRef(0);
  const multiframeStamps = useRef(new WeakMap<MultiframeDisplayPlan, number>());
  const bondRope = useRef<BondRope | null>(null);
  const overlayPress = useRef<{ id: string; pointerId: number; button: number; start: ScreenPoint; documentId: string; revision: number; moved: boolean; pointerMode: 'select' | 'freeze' | null; freezeRemoval?: boolean; marker?: ViewportStateMarker; modeGestureStarted?: boolean } | null>(null);
  const overlayClick = useRef<{ id: string; allowed: boolean } | null>(null);
  const [ropeDrawing, setRopeDrawing] = useState<BondRope | null>(null);
  const alignment = useRef(emptyObservationView());
  const hoverScreen = useRef<ScreenPoint | null>(null);
  const hoveredAtomOrder = useRef(new WeakMap<Atom[], ReadonlyMap<string,number>>());
  const hoverDetail = useRef<{document:ModelDocument;pick:PickResult;pair:ReturnType<typeof measurementConnectionPair>;length:string|null}|null>(null);
  function viewportAtomOrder(atoms:Atom[]):ReadonlyMap<string,number>{
    let indices=hoveredAtomOrder.current.get(atoms);
    if(!indices){indices=new Map(atoms.map((atom,index)=>[atom.id!,index]));hoveredAtomOrder.current.set(atoms,indices);}
    return indices;
  }
  const [ready, setReady] = useState(false), [failure, setFailure] = useState<ViewportFailure | null>(null);
  const [cipWarning,setCipWarning]=useState<(CipLabelWarning&{documentId:string;structure:ModelDocument['draft']['structure'];projected?:Structure|null})|null>(null),dismissedCipWarnings=useRef(new Set<string>());
  const overlayChannel = useMemo(() => {
    let version = 0;
    const listeners = new Set<() => void>();
    return {
      get: () => version,
      bump: () => { version += 1; for (const listener of listeners) listener(); },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
  }, []);
  const [fingertipPresentedDocId, setFingertipPresentedDocId] = useState<string | null>(null);
  const [gridNotice,setGridNotice]=useState('');
  const failureRef = useRef<ViewportFailure | null>(null);
  const [initializationRequested, setInitializationRequested] = useState(() => viewportInitializationRequested(false, props.active));
  const [rendererGeneration, setRendererGeneration] = useState(0);
  const projectionCounters=useRef<ProjectionCounters>({attempts:0,commits:0,plans:0});
  const sceneUnavailable=useRef(false);
  const projectionPlans=useRef(createProjectionPlanCache(projectionCounters.current));
  const [cursor, setCursor] = useProjectedState<ScreenPoint | null>(null,projectionCounters.current), [box, setBox] = useState<{ start: ScreenPoint; end: ScreenPoint } | null>(null);
  const [moving, setMoving] = useState<'camera' | 'fragment' | 'box' | null>(null);
  const [recordLabels, setRecordLabels] = useProjectedState<(MeasurementLabel&{analysis?:boolean})[]>([],projectionCounters.current);
  const [transientLabel, setTransientLabel] = useProjectedState<MeasurementLabel | null>(null,projectionCounters.current);
  const [captureMarkers, setCaptureMarkers] = useProjectedState<ReturnType<typeof projectCaptureMarkers>>([],projectionCounters.current);
  const [axes, setAxes] = useProjectedState<PhysicalAxisProjection[]>([],projectionCounters.current);
  const [stateMarkerLabels, setStateMarkerLabels] = useProjectedState<ReturnType<typeof projectStateMarkers>>([],projectionCounters.current);
  const [assignmentBadges, setAssignmentBadges] = useProjectedState<ReturnType<typeof projectAssignmentBadges>>([],projectionCounters.current);
  const [resultBondLabels,setResultBondLabels]=useProjectedState<{documentId:string;revision:number;values:ModelViewportProps['resultBondValues'];rows:ReturnType<typeof projectResultBondLabels>}>({documentId:'',revision:-1,values:undefined,rows:[]},projectionCounters.current);
  const [resultAtomLabels,setResultAtomLabels]=useProjectedState<{documentId:string;revision:number;values:ModelViewportProps['resultAtomLabels'];rows:ReturnType<typeof projectResultAtomLabels>}>({documentId:'',revision:-1,values:undefined,rows:[]},projectionCounters.current);
  const [resultBondColors,setResultBondColors]=useProjectedState<ReturnType<typeof projectResultBondColors>>([],projectionCounters.current);
  const [surfaceLabels,setSurfaceLabels]=useProjectedState<{layer:ModelViewportProps['surfaceExtrema'];items:ResultLabelItem[]}>({layer:undefined,items:[]},projectionCounters.current);
  const hoveredSurfacePoint=useRef<string|null>(null);
  const [hoverAtomLabel, setHoverAtomLabel] = useProjectedState<{ label: string; readOnlyImage?: true; atomId?: string; x: number; y: number; bond?: boolean; bondPick?: Extract<PickResult,{kind:'bond'}>;auxiliaryId?:string } | null>(null,projectionCounters.current);
  const handledCameraRequest = useRef<number | null>(null);
  const handledResetViewRequest = useRef<number | null>(null);
  const handledGridFitAllRequest = useRef<number | null>(null);
  const { document: model, display, interaction, highlights = EMPTY } = props;
  const resultPresentation=useMemo(()=>resultSelectionPresentation(model.draft.structure,props.resultHighlights),[model.draft.structure,props.resultHighlights]);
  const captureDisplay = captureViewportDisplay(display, props.captureRequest);
  const fingertipOwner = JSON.stringify([model.id, props.fingertip?.ownerKey]);
  const fingertipPresented = useRef<{ documentId: string; revision: number; structure: Structure; options?: FingertipCanvasOptions } | null>(null);
  const fingertipObjectPointer = useRef(false);
  const fingertipCanvasAvailable = (p: ModelViewportProps) => Boolean(p.fingertip && p.active !== false && !p.captureRequest
    && !p.analysisAtomCapture && !p.onAtomNumberPick && !vibrationAnimationFor(p.displayAtoms));
  const hasFingertip = Boolean(props.fingertip);
  const fingertipFrozen = useMemo(() => hasFingertip ? props.effectiveFrozenAtomIds ?? getFrozenAtomIds(model) : [],
    [hasFingertip, props.effectiveFrozenAtomIds, model]);
  const fingertipDrag = useCanvasDrag(hitSurface, {
    owner: fingertipOwner,
    enabled: ready && fingertipCanvasAvailable(props) && Boolean(props.fingertip?.dragEnabled),
    options: props.fingertip,
    selection: model.selection.atomIds,
    frozenIds: fingertipFrozen,
    onError: report,
  });
  const fingertipDragging = useSyncExternalStore(fingertipDrag.presentation.subscribe,
    fingertipDrag.presentation.isActive, noFingertipDrag);
  const pointerMode = (p: ModelViewportProps) => {const mode=p.getPointerMode ? p.getPointerMode() : p.temporaryPointerMode ?? null;return mode==='freeze'&&p.freezeEditingAllowed===false?null:mode;};
  const assignmentActivation = useRef({ documentId: model.id, active: props.active !== false, epoch: 0 });
  if (assignmentActivation.current.documentId !== model.id || assignmentActivation.current.active !== (props.active !== false)) assignmentActivation.current = { documentId: model.id, active: props.active !== false, epoch: assignmentActivation.current.epoch + 1 };
  const assignmentRegions = useMemo(() => projectAssignmentDisplay(model.draft.assignments, model.draft.structure.atoms), [model.draft.assignments, model.draft.structure.atoms]);
  const bondOrders = useMemo(() => indexHoverBondOrders(props.bondOrderEntries), [props.bondOrderEntries]);
  useEffect(() => {
    const node = viewportElement.current; if (!node) return;
    const doc = node.ownerDocument, win = doc.defaultView;
    const update = () => {
      resizeObserverSeen.current = true;
      invalidateRectCaches();
      const width = node.getBoundingClientRect().width;
      if (width > 0) setNarrowLegend(width < 300);
    };
    const invalidate = () => { invalidateRectCaches(); };
    update();
    const Observer = win?.ResizeObserver;
    const observer = Observer ? new Observer(update) : null;
    observer?.observe(node);
    if (hitSurface.current) observer?.observe(hitSurface.current);
    win?.addEventListener('resize', invalidate, { passive: true });
    doc.addEventListener('scroll', invalidate, { capture: true, passive: true });
    return () => {
      observer?.disconnect();
      win?.removeEventListener('resize', invalidate);
      doc.removeEventListener('scroll', invalidate, true);
    };
  }, []);
  function replaceFailure(value: ViewportFailure | null) { failureRef.current = value; setFailure(value); }
  function observeRenderCounters(submitted=false) {
    const node = container.current;if(!node)return;
    const counters=adapter.current?.diagnostics?.(),target=viewportElement.current??node;
    if(submitted)renderSerial.current++;
    setDatasetIfChanged(target,'renderSerial',String(renderSerial.current));
    setDatasetIfChanged(target,'renderRevision',String(latest.current.document.revision));
    for(const key of RENDER_DIAGNOSTIC_KEYS)setDatasetIfChanged(target,'renderer'+key[0].toUpperCase()+key.slice(1),counters?String(counters[key]??''):key.startsWith('gpu')?'':'0');
  }
  function observeGridViewport() {
    const section = viewportElement.current;
    if (!section) return;
    const p = latest.current;
    const state = p.active !== false && gridSceneCurrent(p.gridScene, p.document) ? adapter.current?.gridViewportState?.() : undefined;
    if (state) {
      setDatasetIfChanged(section, 'gridRangeCount', String(state.rangeCount));
      setDatasetIfChanged(section, 'gridSurfaceStates', JSON.stringify(state.surfaces));
      setDatasetIfChanged(section, 'gridRenderPerformance', JSON.stringify(state.diagnostics));
    } else {
      if (section.dataset.gridRangeCount !== undefined) delete section.dataset.gridRangeCount;
      if (section.dataset.gridSurfaceStates !== undefined) delete section.dataset.gridSurfaceStates;
      if (section.dataset.gridRenderPerformance !== undefined) delete section.dataset.gridRenderPerformance;
    }
    const notice = state?.errors.join('；') ?? '';
    setGridNotice(current => current === notice ? current : notice);
  }
  function observeSurfaceMesh(submitted=false) {
    if (latest.current.gridScene) observeGridViewport();
    const node = container.current, state = adapter.current?.surfaceMeshState?.(); if (!node) return;
    observeRenderCounters(submitted);
    const states = adapter.current?.surfaceMeshStates?.() ?? [];
    const ntoState = adapter.current?.ntoMeshState?.();
    if (!state && !ntoState && states.length === 0) {
      latest.current.onSurfaceMeshStates?.(states, latest.current.document);
      if (!lastEmptySurfaceMesh.current) {
        setDatasetIfChanged(node, 'surfaceMeshLayers', '[]');
        setDatasetIfChanged(node, 'ntoMeshState', 'empty');
        setDatasetIfChanged(node, 'ntoMesh', 'null');
        for (const key of Object.keys(node.dataset)) if (key.startsWith('surfaceMesh') && key !== 'surfaceMeshLayers' && key !== 'surfaceMeshState') delete node.dataset[key];
        setDatasetIfChanged(node, 'surfaceMeshState', 'empty');
        lastEmptySurfaceMesh.current = true;
      }
      return;
    }
    lastEmptySurfaceMesh.current = false;
    setDatasetIfChanged(node, 'surfaceMeshLayers', JSON.stringify(states));
    latest.current.onSurfaceMeshStates?.(states, latest.current.document);
    setDatasetIfChanged(node, 'ntoMeshState', ntoState?.status ?? 'empty');
    setDatasetIfChanged(node, 'ntoMesh', JSON.stringify(ntoState ?? null));
    if (ntoState) latest.current.onNtoMeshState?.(ntoState, latest.current.document);
    if (!state) {
      for (const key of Object.keys(node.dataset)) if (key.startsWith('surfaceMesh') && key !== 'surfaceMeshLayers' && key !== 'surfaceMeshState') delete node.dataset[key];
      setDatasetIfChanged(node, 'surfaceMeshState', 'empty'); return;
    }
    setDatasetIfChanged(node, 'surfaceMeshState', state.status); setDatasetIfChanged(node, 'surfaceMeshKey', state.attemptKey ?? '');
    setDatasetIfChanged(node, 'surfaceMeshCommittedKey', state.committedKey ?? ''); setDatasetIfChanged(node, 'surfaceMeshSourceId', state.sourceId ?? '');
    setDatasetIfChanged(node, 'surfaceMeshSourceRevision', state.sourceRevision ?? ''); setDatasetIfChanged(node, 'surfaceMeshShapeId', state.shapeId ?? '');
    setDatasetIfChanged(node, 'surfaceMeshMappingId', state.mappingId ?? ''); setDatasetIfChanged(node, 'surfaceMeshShapes', String(state.shapeCount));
    setDatasetIfChanged(node, 'surfaceMeshVertices', String(state.vertexCount)); setDatasetIfChanged(node, 'surfaceMeshTriangles', String(state.triangleCount));
    setDatasetIfChanged(node, 'surfaceMeshColored', String(state.colored)); setDatasetIfChanged(node, 'surfaceMeshError', state.error ?? '');
    setDatasetIfChanged(node, 'surfaceMeshSubmitted', String(state.submitted));
    latest.current.onSurfaceMeshState?.(state, latest.current.document);
  }
  function report(error: unknown, fatal = false) {
    observeSurfaceMesh();
    const message = error instanceof Error ? error.message : String(error);
    if (fatal) { replaceFailure({ kind: 'fatal', message }); return; }
    if (error instanceof ViewportProjectionError) {
      // Hidden owners are intentionally retained. Their missing presentation
      // size is not a user operation or an invented scientific coordinate.
      const bounds = container.current?.getBoundingClientRect();
      if (error.code === 'viewport-unavailable' && (!bounds || bounds.width <= 0 || bounds.height <= 0)) return;
      if (failureRef.current?.kind !== 'fatal') replaceFailure({ kind: 'projection', message });
    } else if (latest.current.onError) latest.current.onError(message);
    else if (failureRef.current?.kind !== 'fatal') replaceFailure({ kind: 'interaction', message });
  }
  function recoverProjection(knownHealthy = false) {
    if (failureRef.current?.kind !== 'projection') return;
    const recovered = recoverViewportProjectionFailure(failureRef.current, knownHealthy || Boolean(adapter.current?.projectionReady()));
    if (recovered !== failureRef.current) replaceFailure(recovered);
  }
  function updateHover(screen: ScreenPoint | null) {
    if (latest.current.active === false) screen=null;
    hoverScreen.current = screen;
    const surfacePoint=screen&&!latest.current.analysisAtomCapture?adapter.current?.surfaceExtremumAt?.(screen)??null:null;
    if(surfacePoint!==hoveredSurfacePoint.current){hoveredSurfacePoint.current=surfacePoint;latest.current.onSurfaceExtremumHover?.(surfacePoint);}
    if(surfacePoint){adapter.current?.hover({kind:'none'});latest.current.onHover({kind:'none'});setHoverAtomLabel(null);return;}
    const pick = screen && adapter.current ? adapter.current.hitTest(screen,true) : { kind: 'none' as const };
    const mirror=isReadOnlyImagePick(pick);
    adapter.current?.hover(mirror?{kind:'none'}:pick); latest.current.onHover(pick);
    const document=latest.current.document, atoms=document.draft.structure.atoms;
    const atomIndex = pick.kind === 'atom'&&!mirror ? viewportAtomOrder(atoms).get(pick.atomId)??-1 : -1;
    const bounds = screen ? readCachedRect(hitSurface.current, surfaceRectCache) : null;
    if(pick.kind==='bond'||pick.kind==='auxiliary'){
      const previous=hoverDetail.current;
      if(!previous||previous.document!==document||!sameViewportPick(previous.pick,pick)){
        const pair=measurementConnectionPair(document,pick);
        hoverDetail.current={document,pick,pair,length:pair?hoverBondLength(document.draft.structure,pair):null};
      }
    }else hoverDetail.current=null;
    const pairPick=hoverDetail.current?.pair,bondLength=hoverDetail.current?.length;
    const label=mirror?'周期镜像 · 只读':bondLength??(atomIndex>=0?`${atoms[atomIndex].element}${atomIndex+1}`:null);
    setHoverAtomLabel(screen && bounds && label ? { label, ...(mirror ? { readOnlyImage: true as const } : pick.kind === 'atom' ? { atomId: pick.atomId } : {}), x: screen.x - bounds.left, y: screen.y - bounds.top - 24, ...(bondLength&&pairPick?{bond:true,bondPick:pairPick,...pick.kind==='auxiliary'?{auxiliaryId:pick.relationId}:{}}:{}) } : null);
    if (screen) recoverProjection();
  }
  function refreshProjection(previewAtoms?: Atom[], documentOverride?: ModelDocument, premeasuredSurface?: DOMRect | null) {
    if(adapter.current?.presentationReady?.()===false)return;
    if(latest.current.cellEditorDraft||latest.current.samplingSphereDraft||latest.current.fingertip||latest.current.gridScene)overlayChannel.bump();
    const instance = adapter.current, surface = hitSurface.current;
    if (!instance || !surface || latest.current.active === false) return;
    const containerRect = premeasuredSurface ?? readCachedRect(container.current, containerRectCache);
    if (!containerRect || containerRect.width <= 0 || containerRect.height <= 0) return;
    const bounds = premeasuredSurface ?? readCachedRect(surface, surfaceRectCache);
    if (!bounds) return;
    const p = { ...latest.current, document: documentOverride ?? latest.current.document }, offset = { x: bounds.left, y: bounds.top };
    const shownStructure = instance.displayedStructure?.();
    const displayStructure = shownStructure && shownStructure.atoms.length === p.document.draft.structure.atoms.length ? shownStructure : p.document.draft.structure;
    const isVibrationPlaying = Boolean(vibrationAnimationFor(p.displayAtoms));
    const staticDisplayAtoms = !isVibrationPlaying && p.displayAtoms && p.displayAtoms.length === displayStructure.atoms.length ? p.displayAtoms : undefined;
    const measurementValueStructure = isVibrationPlaying ? latest.current.document.draft.structure : undefined;
    const measurementDisplayStructure = staticDisplayAtoms ? { ...displayStructure, atoms: staticDisplayAtoms } : displayStructure;
    const atoms = previewAtoms ?? vibrationAnimationFor(p.displayAtoms)?.readPresented()?.atoms ?? staticDisplayAtoms ?? displayStructure.atoms;
    const plan=projectionPlans.current.read([p.document,p.display,p.measurement,p.resultHighlights,p.captureRequest,p.captureAtomIds,p.analysisAtomCapture,p.hiddenAtomIds,p.stateMarkers,p.effectiveFrozenAtomIds,p.displayFrozenAtomIds,p.resultBondValues,p.resultAtomLabels,p.readOnly,p.resultBondLabels,p.resultBondColor,p.highlights],()=>{
      const hidden=new Set(p.hiddenAtomIds),visible=(ids:readonly string[])=>ids.every(id=>!hidden.has(id));
      const rawAnalysis=resultSelectionPresentation(p.document.draft.structure,p.resultHighlights),analysis={...rawAnalysis,records:rawAnalysis.records.filter(row=>visible(row.atomIds)),markers:rawAnalysis.markers.filter(row=>visible(row.atomIds))};
      const state=p.measurement,count=state?.atomIds.length??0;
      const pending=state&&state.mode&&count>=2&&count<=4?{id:'transient-auto',mode:state.mode==='auto'?count===2?'distance' as const:count===3?'angle' as const:'dihedral' as const:state.mode,atomIds:state.atomIds,...(state.images?{images:state.images}:{}),color:'#277fdf'}:null;
      const capture=captureSelectionPresentation(p.document,p.analysisAtomCapture?analysisCaptureCurrent(p.analysisAtomCapture,p.analysisAtomCapture)?p.analysisAtomCapture.atomIds:[]:p.captureRequest?p.captureRequest.documentId===p.document.id&&p.captureRequest.revision===p.document.revision?p.captureAtomIds??[]:[]:undefined);
      const h=modelHighlights(p.document,p.highlights,p.displayFrozenAtomIds);
      const markers:ViewportStateMarker[]=[
      ...analysis.markers,
      ...p.document.selection.atomIds.filter(atomId => !capture.atomIds.includes(atomId)&&!p.stateMarkers?.some(marker => marker.kind === 'selection' && marker.atomIds.includes(atomId))).map(atomId => ({ id: `selection:${atomId}`, kind: 'selection' as const, atomIds: [atomId], label: '取消选区' })),
      ...coordinateSelectionObjects(p.document).filter(object=>p.document.selection.coordinateIds?.includes(object.id)).map(object=>({id:`selection-coordinate:${object.id}`,kind:'selection' as const,coordinateId:object.id,atomIds:object.atomIds,label:'取消内坐标选区'})),
      ...(p.stateMarkers ?? [
        ...(p.displayFrozenAtomIds ?? p.effectiveFrozenAtomIds ?? getFrozenAtomIds(p.document)).map(atomId => ({ id: `freeze:${atomId}`, kind: 'freeze' as const, atomIds: [atomId], removable:p.displayFrozenAtomIds===undefined, label: p.displayFrozenAtomIds===undefined?'解除原子冻结':'保护核心' })),
        ...(h.frozenCoordinates ?? []).map(coordinate => ({ id: `freeze-coordinate:${coordinate.id}`, coordinateId: coordinate.id, kind: 'freeze' as const, atomIds: coordinate.atoms.map(i => atoms[i]?.id ?? ''), label: `解除${coordinate.type}冻结` })),
        ...(h.scan ?? []).map(coordinate => ({ id: `scan:${coordinate.id}`, coordinateId: coordinate.id, kind: 'scan' as const, atomIds: coordinate.atoms.map(i => atoms[i]?.id ?? ''), label: `移除${coordinate.type}扫描` })),
      ]),
      ].filter(marker=>marker.kind==='selection'||(marker.kind==='freeze'?p.display.frozenMarks:p.display.scanMarks));
      const imageCapture = p.analysisAtomCapture?.periodicImages && p.analysisAtomCapture.images && analysisCaptureCurrent(p.analysisAtomCapture,p.analysisAtomCapture) ? p.analysisAtomCapture : undefined;
      if (imageCapture) capture.markers = [];
      return {hidden,analysis,records:p.display.measurementMarks?(state?.records??[]).filter(row=>visible(row.atomIds)):[],transient:p.display.measurementMarks&&pending&&visible(pending.atomIds)?pending:null,
        imageCapture,orderedIds:p.analysisAtomCapture?.kind==='coordinate'||p.analysisAtomCapture?.orderedAtoms||p.gridScene?.atomCapture
          ?capture.atomIds:p.captureRequest&&p.captureRequest.kind!=='atoms'?capture.atomIds:[],
        regions:visibleViewportAssignmentRegions(p.document,captureViewportDisplay(p.display,p.captureRequest)).filter(region=>region.atomIds.some(id=>!hidden.has(id))),
        markers:captureVisibleStateMarkers(markers,capture).filter(row=>visible(row.atomIds)),
        bondLabels:p.readOnly&&p.resultBondLabels?(p.resultBondValues??[]).filter(row=>visible(row.atomIds)&&!analysis.records.some(record=>record.atomIds.every(id=>row.atomIds.includes(id)))):[],
        bondColors:p.readOnly&&p.resultBondColor?(p.resultBondValues??[]).filter(row=>visible(row.atomIds)):[],atomLabels:p.readOnly?(p.resultAtomLabels??[]).filter(row=>!hidden.has(row.atomId)):[]};
    });
    resultProjectionOwner.current={documentId:p.document.id,revision:p.document.revision,highlights:p.resultHighlights};
    setRecordLabels([...(plan.records.length?projectMeasurementLabels(atoms,plan.records,instance.project,offset,measurementDisplayStructure,undefined,measurementValueStructure):[]),...(plan.analysis.records.length?projectResultMeasurementLabels({...measurementDisplayStructure,atoms},plan.analysis.records,instance.project,offset,measurementValueStructure):[])]);
    setTransientLabel(plan.transient?projectMeasurementLabels(atoms,[plan.transient],instance.project,offset,measurementDisplayStructure,undefined,measurementValueStructure)[0]??null:null);
    setCaptureMarkers(plan.imageCapture ? projectImageCaptureMarkers({...displayStructure,atoms},plan.imageCapture,plan.hidden,instance.project,offset)
      : plan.orderedIds.length?projectCaptureMarkers(atoms.filter(atom=>!plan.hidden.has(atom.id!)),plan.orderedIds,instance.project,offset):[]);
    setAssignmentBadges(plan.regions.length?projectViewportAssignmentBadges(plan.regions,atoms,instance.project,offset).filter(row=>!plan.hidden.has(row.atomId)):[]);
    setStateMarkerLabels(plan.markers.length?projectStateMarkers(atoms,plan.markers,instance.project,offset,displayStructure,instance.projectMany):[]);
    setAxes(p.showAxes ? instance.axes() : []);
    const projectedBonds = plan.bondLabels.length ? projectResultBondLabels(displayStructure,plan.bondLabels,instance.project,offset) : [];
    setResultBondLabels(previous => projectedBonds.length
      ? { documentId:p.document.id, revision:p.document.revision, values:p.resultBondValues, rows:projectedBonds }
      : previous.rows.length ? { documentId:'', revision:-1, values:undefined, rows:[] } : previous);
    setResultBondColors(plan.bondColors.length?projectResultBondColors(displayStructure,plan.bondColors,instance.project,offset):[]);
    const projectedAtoms = plan.atomLabels.length ? projectResultAtomLabels(displayStructure,plan.atomLabels,instance.project,offset) : [];
    setResultAtomLabels(previous => projectedAtoms.length
      ? { documentId:p.document.id, revision:p.document.revision, values:p.resultAtomLabels, rows:projectedAtoms }
      : previous.rows.length ? { documentId:'', revision:-1, values:undefined, rows:[] } : previous);
    setSurfaceLabels({layer:p.surfaceExtrema,items:p.surfaceExtrema?.visible?projectSurfaceExtremaLabels(p.surfaceExtrema,p.document,instance.project,offset,p.display.fontSize):[]});
    const stats=projectionCounters.current,node=viewportElement.current;if(node){setDatasetIfChanged(node,'overlayProjectionPlans',String(stats.plans));setDatasetIfChanged(node,'overlayStateAttempts',String(stats.attempts));setDatasetIfChanged(node,'overlayStateCommits',String(stats.commits));}
  }
  /** Reproject only the moving overlay members; their static rows retain identity. */
  function refreshFragmentProjection(current:Gesture, atoms:Atom[]) {
    const instance=adapter.current,surface=hitSurface.current,baseline=current.overlayBaseline;
    if(!instance||!surface||!baseline||!current.previewAtoms||!current.previewIndices)return;
    const bounds=surface.getBoundingClientRect(),offset={x:bounds.left,y:bounds.top},ids=new Set(current.atomIds);
    const affected=baseline.markers.filter(marker=>marker.atomIds.some(id=>ids.has(id)));
    const simple=affected.filter(marker=>!marker.coordinateId);
    const coordinateMarkers=affected.filter(marker=>Boolean(marker.coordinateId));
    const markerRows=[...projectStateMarkers(atoms,simple,instance.project,offset,undefined,instance.projectMany),...(coordinateMarkers.length?projectStateMarkers(current.previewAtoms,coordinateMarkers,instance.project,offset,latest.current.document.draft.structure,instance.projectMany):[])];
    const markers=new Map(markerRows.map(marker=>[marker.id,marker]));
    if(affected.length)setStateMarkerLabels(baseline.markers.map(marker=>markers.get(marker.id)??marker));
    const captures=baseline.captures.some(row=>ids.has(row.atomId)),badges=baseline.badges.some(row=>ids.has(row.atomId));
    if(captures||badges){
      const attachedIds=new Set([...baseline.captures,...baseline.badges].map(row=>row.atomId));
      const moved=atoms.filter(atom=>attachedIds.has(atom.id!)), inputs=moved.flatMap(atom=>[coordinates(current.source[current.previewIndices!.get(atom.id!)!]),coordinates(atom)]);
      const points=instance.projectMany?.(inputs)??inputs.map(instance.project), displacement=new Map<string,ScreenPoint>();
      for(let i=0;i<moved.length;i++){const before=points[2*i],after=points[2*i+1];displacement.set(moved[i].id!,{x:after.x-before.x,y:after.y-before.y});}
      function attached<T extends {atomId:string;x:number;y:number}>(rows:T[]):T[]{return rows.map(row=>{const delta=displacement.get(row.atomId);return delta?{...row,x:row.x+delta.x,y:row.y+delta.y}:row;});}
      if(captures)setCaptureMarkers(attached(baseline.captures));
      if(badges)setAssignmentBadges(attached(baseline.badges));
    }
    const p=latest.current,records=p.display.measurementMarks?(p.measurement?.records??[]).filter(record=>record.atomIds.some(id=>ids.has(id))):[];
    if(records.length){const next=new Map(projectMeasurementLabels(current.previewAtoms,records,instance.project,offset,p.document.draft.structure).map(row=>[row.record.id,row]));setRecordLabels(previous=>previous.map(row=>next.get(row.record.id)??row));}
    const state=p.measurement,count=state?.atomIds.length??0;
    if(p.display.measurementMarks&&state?.mode&&count>=2&&count<=4&&state.atomIds.some(id=>ids.has(id))){
      const record:MeasurementRecord={id:'transient-auto',mode:state.mode==='auto'?count===2?'distance':count===3?'angle':'dihedral':state.mode,atomIds:state.atomIds,images:state.images,color:'#277fdf'};
      setTransientLabel(projectMeasurementLabels(current.previewAtoms,[record],instance.project,offset,p.document.draft.structure)[0]??null);
    }
  }
  function finishRope(commit: boolean, event?: ReactPointerEvent<HTMLDivElement>) {
    const current = bondRope.current; if (!current) return;
    bondRope.current = null; setRopeDrawing(null);
    const surface = hitSurface.current;
    if (surface?.hasPointerCapture(current.pointerId)) surface.releasePointerCapture(current.pointerId);
    const p = latest.current;
    const document=(p.readonlyDrawing?p.editingDocument:undefined)??p.getDocument?.()??p.document;
    if (commit && (p.readonlyDrawing || !viewportEditingBlocked(p)) && !pointerMode(p) && !p.captureRequest && !p.analysisAtomCapture && !p.onAtomNumberPick && p.active !== false && adapter.current) {
      const pick = event ? adapter.current.hitTest({ x: event.clientX, y: event.clientY },true) : null;
      const moved = current.moved || Boolean(event && Math.hypot(event.clientX - current.pointerStart.x, event.clientY - current.pointerStart.y) >= DRAG_THRESHOLD);
      const command = moved ? controlDragBondCommand(document, current, pick?.kind === 'atom'&&!isReadOnlyImagePick(pick) ? pick.atomId : null, Boolean(p.structureLocked&&!p.readonlyDrawing)) : null;
      if (command) try { p.onCommand(command); } catch (error) { report(error); }
    }
    updateHover(null);
    p.onGestureEnd(commit && current.moved && current.documentId === document.id && current.revision === document.revision);
  }
  function applyAtomState(atomIds: string[], action: AtomStateAction) {
    const p = latest.current;
    if(p.freezeEditingAllowed===false&&(action==='freeze'||action==='unfreeze'))return;
    if (p.onAtomStateChange) p.onAtomStateChange(atomIds, action);
    else if (action === 'select-add' || action === 'select-remove') p.onSelection(selectionWithAtomState(p.document.selection, atomIds, action));
  }
  function selectAssignmentRegion(region: AssignmentDisplayRegion) {
    const p = latest.current;
    if (p.active === false || viewportEditingBlocked(p) || p.captureRequest || p.analysisAtomCapture || p.structureLocked || p.temporaryPointerMode || p.interaction.box || gesture.current || bondRope.current) return;
    const selection = viewportAssignmentSelection(p.document, region);
    if (!selection) return;
    try { updateHover(null); p.onSelection(selection); } catch (error) { report(error); }
  }
  function applyObjectState(objects:ViewportObjectState,action:AtomStateAction){
    const p=latest.current;
    if(p.freezeEditingAllowed===false&&(action==='freeze'||action==='unfreeze'))return;
    if(!objects.atomIds.length&&!objects.coordinateIds.length)return;
    if(action==='select-add'||action==='select-remove'){
      p.onSelection(selectionWithCoordinateState(selectionWithAtomState(p.document.selection,objects.atomIds,action),objects.coordinateIds,action));return;
    }
    if(p.onObjectStateChange)p.onObjectStateChange(objects,action);
    else if(!objects.coordinateIds.length)applyAtomState(objects.atomIds,action);
    else throw new Error('内坐标对象冻结操作未连接；未改变原子或内坐标状态。');
  }
  /** F box uses absolute screen anchors of persistent/task coordinates. */
  function coordinateLabelsForFreeze():MeasurementLabel[]{
    const p=latest.current;if(!adapter.current||!p.display.measurementMarks)return [];
    const shown=adapter.current.displayedStructure?.();
    const displayStructure=shown&&shown.atoms.length===p.document.draft.structure.atoms.length?shown:p.document.draft.structure;
    const known=new Set(coordinateSelectionObjects(p.document).map(object=>object.id));
    return projectMeasurementLabels(displayStructure.atoms,(p.measurement?.records??[]).filter(record=>known.has(record.id)),adapter.current.project,{x:0,y:0},displayStructure);
  }
  function removeStateMarker(marker:ViewportStateMarker){
    const p=latest.current;if(p.captureRequest||p.analysisAtomCapture||marker.removable===false)return;
    if(p.freezeEditingAllowed===false&&marker.kind!=='selection')return;
    if(marker.kind==='selection'&&marker.coordinateId!==undefined)applyObjectState(stateMarkerObjects(marker),'select-remove');
    else if(p.onStateMarkerDelete)p.onStateMarkerDelete(marker);
    else if(marker.kind==='selection')applyAtomState([...marker.atomIds],'select-remove');
    else if(marker.kind==='freeze'&&!marker.coordinateId)applyAtomState([...marker.atomIds],'unfreeze');
  }
  function beginOverlayPress(event: ReactPointerEvent<HTMLButtonElement>, id: string, marker?: ViewportStateMarker) {
    // Middle gestures belong to the viewport even when started on a selected marker.
    if (event.button === 1) return;
    if(latest.current.analysisAtomCapture){event.stopPropagation();return;}
    event.stopPropagation();
    overlayClick.current = null;
    if (event.button !== 0 && event.button !== 2) return;
    const p = latest.current;
    overlayPress.current = { id, pointerId: event.pointerId, button: event.button, start: { x: event.clientX, y: event.clientY }, documentId: p.document.id, revision: p.document.revision, moved: false, pointerMode: p.captureRequest?null:pointerMode(p) ?? (p.interaction.box||p.observationTool==='box' ? 'select' : null), freezeRemoval: p.freezeRemovalMode, marker: marker && { ...marker, atomIds: [...marker.atomIds] } };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (overlayPress.current.pointerMode && !viewportEditingBlocked(p) && !p.structureLocked && p.active !== false) { overlayPress.current.modeGestureStarted = true; p.onGestureStart('box'); }
  }
  function cancelOverlayPress() { const press = overlayPress.current; overlayPress.current = null; if (press) overlayClick.current = { id: press.id, allowed: false }; if (press?.modeGestureStarted) latest.current.onGestureEnd(false); }
  function consumeOverlayClick(id: string, detail: number) {
    const own = overlayClick.current; overlayClick.current = null;
    return detail === 0 || !own || own.id !== id || own.allowed;
  }
  function moveOverlayPress(event: ReactPointerEvent<HTMLButtonElement>) {
    if(latest.current.analysisAtomCapture)return;
    event.stopPropagation(); const press = overlayPress.current;
    if (press?.pointerId === event.pointerId) press.moved ||= Math.hypot(event.clientX - press.start.x, event.clientY - press.start.y) >= DRAG_THRESHOLD;
  }
  function endOverlayPress(event: ReactPointerEvent<HTMLButtonElement>, id: string, remove: () => void) {
    if(latest.current.analysisAtomCapture)return;
    event.stopPropagation(); const press = overlayPress.current; overlayPress.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const p = latest.current;
    if (press?.modeGestureStarted) p.onGestureEnd(false);
    const ownerCurrent = Boolean(press && press.id === id && press.pointerId === event.pointerId && press.documentId === p.document.id && press.revision === p.document.revision && p.active !== false && !p.analysisAtomCapture && !bondRope.current && !gesture.current);
    const valid = ownerCurrent&&!viewportEditingBlocked(p)&&!p.structureLocked;
    const moved = Boolean(press && (press.moved || Math.hypot(event.clientX - press.start.x, event.clientY - press.start.y) >= DRAG_THRESHOLD));
    const selectionMode = p.temporaryPointerMode || p.interaction.box || (!p.captureRequest && (pointerMode(p) || p.observationTool==='box'));
    overlayClick.current = { id, allowed: overlayClickAllowed(press ? { pointerMode: press.pointerMode, moved, valid } : { pointerMode: null, moved: false, valid: false }, 1) && !selectionMode };
    if(press&&ownerCurrent&&!moved&&observationSelectionMarkerRemoval(p,press.marker,press.button,press.pointerMode)){
      overlayClick.current={id,allowed:false};
      try { if(press.marker!.coordinateId!==undefined)applyObjectState(stateMarkerObjects(press.marker!),'select-remove');else applyAtomState([...press.marker!.atomIds],'select-remove'); }
      catch(error){report(error);}
      return;
    }
    if (!press || !valid || moved) return;
    const state = resolveKnownCoordinateMarkerAction(p.document, press.marker, press.pointerMode, press.button, press.freezeRemoval);
    if (state.consumed) {
      if (state.action) try {
        if (state.objects.coordinateIds.length) applyObjectState(state.objects, state.action);
        else if (state.objects.atomIds.length) applyAtomState(state.objects.atomIds, state.action);
      } catch (error) { report(error); }
      else if (press.pointerMode === 'freeze' && press.marker && 'coordinateId' in press.marker && (press.button === 0 || press.button === 2)) report('该内坐标标记没有当前模型中的有效对象身份；请先建立或重新选择 B/A/D 对象。');
      return;
    }
    if (selectionMode) return;
    if (press.button === 2 || (press.button === 0 && p.persistentTool === 'delete')) try { remove(); } catch (error) { report(error); }
  }
  function redraw(atoms?: Atom[], documentOverride?: ModelDocument) {
    const p = latest.current;
    const instance = adapter.current;
    if (p.active === false || !instance) return;
    if (instance.presentationContextAvailable?.() === false) {
      requestContextRecovery.current?.();
      return;
    }
    const document = documentOverride ?? p.document;
    const held = gesture.current;
    // The incremental presenter owns the visible geometry until this gesture
    // commits or cancels. The normal redraw at that point uses the latest props.
    if (held?.kind === 'fragment' && adapter.current?.previewFragment
      && held.documentId === document.id && held.revision === document.revision) return;
    const samplingSphere=viewportSamplingSphere(document,p.samplingSphereDraft,p.samplingSphere);
    const vibration = vibrationAnimationFor(p.displayAtoms);
    atoms ??= vibration?.readPresented()?.atoms ?? p.displayAtoms;
    const viewportBounds = readCachedRect(container.current, containerRectCache);
    if (!viewportBounds || viewportBounds.width <= 0 || viewportBounds.height <= 0) return;
    const surfaceBounds = readCachedRect(hitSurface.current, surfaceRectCache);
    const fixedCellView=Boolean(p.fixedCellView&&document.draft.structure.cell?.pbc.some(Boolean));
    if (!fixedCellView && !p.multiframeDisplay && p.viewTransform && (p.observationReference || p.observationEpoch || p.observationFrame !== undefined || p.observationTransform)) { report('显式视图叠合与动态观察叠合不能同时启用。'); return; }
    const frozen = p.observationReference ? modelHighlights(document, p.highlights).frozenAtoms ?? [] : [];
    if (!fixedCellView && !p.multiframeDisplay) alignment.current = p.observationTransform
      ? {...emptyObservationView(),documentId:document.id,modelKey:document.draft.structure.id,epoch:p.observationEpoch,frame:p.observationFrame,mode:p.display.alignment,base:p.observationTransform,transform:p.observationTransform}
      : updateObservationView(alignment.current, { documentId: document.id, structure: document.draft.structure, reference: p.observationReference, epoch: p.observationEpoch, frame: p.observationFrame, mode: p.display.alignment, frozenAtomIds: frozen.map(i => document.draft.structure.atoms[i]?.id ?? ''), softAnchorAtomIds:p.observationAnchorAtomIds, fixedFrame: p.observationFixedFrame });
    const drawTransform = fixedCellView ? identityTransform() : p.viewTransform ?? (p.multiframeDisplay ? identityTransform() : alignment.current.transform);
    let multiframeStamp = 0;
    if (p.multiframeDisplay) { if (!multiframeStamps.current.has(p.multiframeDisplay)) multiframeStamps.current.set(p.multiframeDisplay, ++previewSerial.current); multiframeStamp = multiframeStamps.current.get(p.multiframeDisplay)!; }
    let previewStamp=0;if(atoms){if(!previewStamps.current.has(atoms))previewStamps.current.set(atoms,++previewSerial.current);previewStamp=previewStamps.current.get(atoms)!;}
    // Display-only vibration phases keep the parent scientific revision. Their
    // immutable atom projection still needs a redraw when arrows are disabled.
    const documentAtoms=document.draft.structure.atoms;
    if(!previewStamps.current.has(documentAtoms))previewStamps.current.set(documentAtoms,++previewSerial.current);
    const geometryStamp=previewStamps.current.get(documentAtoms)!;
    const connectivityStamp=viewportConnectivityStamp(document.draft.structure,previewStamps.current,()=>++previewSerial.current);
    const cipStructure=p.display.stereochemistry?p.cipStructure:undefined;
    if(cipStructure&&!previewStamps.current.has(cipStructure))previewStamps.current.set(cipStructure,++previewSerial.current);
    const cipStamp=cipStructure?previewStamps.current.get(cipStructure):cipStructure;
    const vectors=p.vibrationVectors;
    if(vectors&&!previewStamps.current.has(vectors))previewStamps.current.set(vectors,++previewSerial.current);
    const vibrationVectorStamp=vectors&&previewStamps.current.get(vectors);
    const themeCellColor = !p.display.cellStyle && !p.multiframeDisplay ? themeCellColorRef.current : undefined;
    const view=viewportProjectionSignature(adapter.current?.getView(),p);
    const resultInputs={bondValues:p.resultBondValues,atomLabels:p.resultAtomLabels,highlights:p.resultHighlights};
    const acknowledge=(identity:ViewportRenderIdentity|undefined) => {
      if(!identity?.requestId||!latest.current.onSceneSubmitted||sameViewportRenderIdentity(acknowledgedScene.current,identity))return;
      acknowledgedScene.current=identity;
      latest.current.onSceneSubmitted(identity);
    };
    const fastDrawDeps: readonly unknown[] = [
      document, p.resultHighlights, p.analysisAtomCapture, p.captureRequest, p.captureAtomIds,
      p.display, themeCellColor, p.highlights, p.measurement,
      fixedCellView, p.viewTransform, p.multiframeDisplay, multiframeStamp, alignment.current.transform,
      p.calculationRanges, p.hiddenAtomIds, p.previewGuides, p.previewCell, p.cellGuides,
      p.linkedAtomsActive, p.stateMarkers, p.effectiveFrozenAtomIds, p.displayFrozenAtomIds,
      vibrationVectorStamp, p.atomScalarValues, p.atomScalarColor, p.atomScalarLabels, p.dipoleVector,
      p.observationFrame, p.observationEpoch, previewStamp, geometryStamp, connectivityStamp, cipStamp, p.sceneOwnerEpoch, p.renderIdentity?.requestId, p.suppressPeriodicWrap, p.dynamicPeriodicBonds,
    ];
    if(lastDraw.current!==null&&lastDrawDeps.current!==null&&sameShallowArray(lastDrawDeps.current,fastDrawDeps)&&instance.presentationReady?.()!==false&&!sceneUnavailable.current){
      instance.observeScene?.(document,p.renderIdentity,p.onRenderComplete);
      acknowledge(p.renderIdentity);
      if(lastProjectionView.current===view&&sameResultProjectionInputs(lastResultProjectionInputs.current,resultInputs))return;
      refreshProjection(atoms,atoms?{...document,draft:{...document.draft,structure:{...document.draft.structure,atoms}}}:document,surfaceBounds);
      lastResultProjectionInputs.current=resultInputs;
      lastProjectionView.current=viewportProjectionSignature(adapter.current?.getView(),p);
      if (!gesture.current && hoverScreen.current) updateHover(hoverScreen.current);
      return;
    }
    const analysis=resultSelectionPresentation(document.draft.structure,p.resultHighlights);
    const analysisCapture=p.analysisAtomCapture;
    const capture=captureSelectionPresentation(document,analysisCapture?analysisCaptureCurrent(analysisCapture,analysisCapture)&&
      !(analysisCapture.periodicImages&&analysisCapture.images?.some(image=>image.some(Boolean)))?analysisCapture.atomIds:[]:p.captureRequest?p.captureRequest.documentId===document.id&&p.captureRequest.revision===document.revision?p.captureAtomIds??[]:[]:undefined);
    const signature=JSON.stringify([capture.active,analysis.atomIds,analysis.records,document.id,document.revision,document.selection,document.draft.assignments,document.sharedConstraints,document.coordinateObjects,document.gaussianBoundCoordinates,captureViewportDisplay(p.display,p.captureRequest),themeCellColor,p.highlights,p.measurement,drawTransform,fixedCellView,multiframeStamp,p.calculationRanges,p.hiddenAtomIds,
       p.captureRequest&&[p.captureRequest.requestId,p.captureRequest.purpose],capture.atomIds,p.previewGuides,p.previewCell,p.cellGuides,p.linkedAtomsActive,p.stateMarkers,p.effectiveFrozenAtomIds,p.displayFrozenAtomIds,vibrationVectorStamp,p.atomScalarValues,p.atomScalarColor,p.atomScalarLabels,p.dipoleVector,p.observationFrame,p.observationEpoch,previewStamp,geometryStamp,connectivityStamp,cipStamp,p.sceneOwnerEpoch,p.suppressPeriodicWrap,p.dynamicPeriodicBonds]);
    if(lastDraw.current===signature&&instance.presentationReady?.()!==false&&!sceneUnavailable.current){
      lastDrawDeps.current=fastDrawDeps;
      instance.observeScene?.(document,p.renderIdentity,p.onRenderComplete);
      acknowledge(p.renderIdentity);
      if(lastProjectionView.current===view&&sameResultProjectionInputs(lastResultProjectionInputs.current,resultInputs))return;
    }
    if(lastDraw.current!==signature){
      // The adapter belongs to this viewport even when its result window has
      // no workspace registry lease. Use the same scene reuse in both routes.
      const displayOwner=JSON.stringify([p.sceneOwnerEpoch??null,p.observationEpoch??null,document.id]);
      if(displayOwner&&p.renderIdentity)renderSource.current={owner:displayOwner,source:JSON.stringify([p.renderIdentity.sourceId,p.renderIdentity.sourceRevision,p.renderIdentity.generation??null])};
      const fingertipScene = p.fingertip && !p.captureRequest
        ? buildFingertipRenderScene(
            p.fingertip,
            atoms && atoms !== document.draft.structure.atoms ? { ...document.draft.structure, atoms } : document.draft.structure,
            fingertipLivePreview.current.draft,
            fingertipLivePreview.current.visualLengths,
          )
        : undefined;
      const feedback:RenderFeedbackOptions={...viewportCaptureFeedback(document,p.captureRequest,p),sceneOwnerEpoch:JSON.stringify([displayOwner,renderSource.current?.owner===displayOwner?renderSource.current.source:null]),displayFrozenAtomIds:p.displayFrozenAtomIds,hiddenAtomIds:p.hiddenAtomIds,multiframeDisplay:p.multiframeDisplay,fixedCellView,initialFixedCellCamera:p.cameraView,samplingSphere,fingertipScene,calculationRanges:p.calculationRanges,displayCaptureAtomIds:capture.active?capture.atomIds:undefined,previewGuides:p.previewGuides,previewCell:p.previewCell,cellGuides:p.cellGuides,displayHighlightAtomIds:analysis.atomIds,displayMeasurementRecords:analysis.records,renderIdentity:p.renderIdentity,onRenderComplete:p.onRenderComplete,suppressPeriodicWrap:p.suppressPeriodicWrap,dynamicPeriodicBonds:p.dynamicPeriodicBonds};
      const renderDocument=captureRenderDocument(document,p.captureRequest,p.captureAtomIds),renderDisplay=viewportRenderDisplay(captureViewportDisplay(p.display,p.captureRequest),themeCellColor);
      const activation=assignmentActivation.current.epoch,structure=renderDocument.draft.structure;
      const submitted=()=>{
        const identity=p.renderIdentity,live=latest.current,now=live.renderIdentity;
        if(adapter.current===instance&&live.active!==false&&assignmentActivation.current.epoch===activation&&
          live.document.id===p.document.id&&live.document.revision===p.document.revision&&live.document.draft.structure.atoms===p.document.draft.structure.atoms&&
          live.displayAtoms===p.displayAtoms){
          if(instance.presentationReady?.()===false)return;
          // For a fingertip frame, the request distinguishes the moving
          // graph from the exact graph on the same accepted coordinates.
          if(p.fingertip&&identity&&now&&!sameViewportRenderIdentity(identity,now))return;
          lastDrawDocument.current=document.id;
          fingertipPresented.current = { documentId: document.id, revision: document.revision,
            structure: atoms && atoms !== structure.atoms ? { ...structure, atoms } : structure, options: p.fingertip };
          setFingertipPresentedDocId(prev => prev === document.id ? prev : document.id);
          recoveryAttempted.current=false;
          if(failureRef.current?.kind==='context')replaceFailure(null);
          recoveryFront.current?.replaceChildren();
          if(container.current)container.current.style.visibility='';
          if(atoms){
            vibration?.markPresented(atoms);
            if(atoms===live.displayAtoms)markStaticVibrationPresented(atoms);
          }
          if(sceneUnavailable.current){sceneUnavailable.current=false;live.onViewReady?.(()=>instance.getView());}
          if(!identity||!now||sameViewportRenderIdentity(identity,now))acknowledge(now);
          else if(identity.sourceId===now.sourceId&&identity.sourceRevision===now.sourceRevision&&identity.generation===now.generation&&identity.jobIndex===now.jobIndex&&identity.frameIndex===now.frameIndex){
            instance.observeScene?.(document,now,live.onRenderComplete);
            acknowledge(now);
          }
        }
      };
      const drawFailed=(error:unknown)=>{
        const live=latest.current;
        if(adapter.current===instance&&live.active!==false&&assignmentActivation.current.epoch===activation&&live.document.id===p.document.id&&live.document.draft.structure.atoms===p.document.draft.structure.atoms){
          if(instance.presentationContextAvailable?.()===false)return;
          if(!sceneUnavailable.current){sceneUnavailable.current=true;live.onViewReady?.(null);}
          report(error);
        }
      };
      const restoreCamera = () => {
        const saved=savedViewportCamera.current;
        if(!saved)return;
        if(saved.documentId===document.id)instance.setView(latest.current.cameraView??saved.view);
        savedViewportCamera.current=null;
      };
      feedback.liveCip=true;
      feedback.cipStructure=cipStructure;
      feedback.cipGeometryPreview=Boolean(
        (atoms&&atoms===preview.current&&gesture.current?.kind==='fragment')
        ||p.observationFrame!==undefined
        ||(p.fingertip&&!p.observationFixedFrame)
      );
      feedback.isCipCurrent=()=>{
        const live=latest.current,source=live.document.draft.structure;
        return adapter.current===instance&&assignmentActivation.current.epoch===activation&&live.active!==false&&live.document.id===document.id&&live.document.revision===document.revision&&source.atoms===structure.atoms&&source.bonds===structure.bonds&&source.bondPerceptionIssues===structure.bondPerceptionIssues&&live.cipStructure===p.cipStructure&&live.sceneOwnerEpoch===p.sceneOwnerEpoch&&live.observationEpoch===p.observationEpoch&&Boolean(live.display.stereochemistry)===Boolean(p.display.stereochemistry);
      };
      feedback.onCipWarning=warning=>{
        const identity=warning?JSON.stringify([document.id,warning.identity]):'';
        setCipWarning(old=>!warning||dismissedCipWarnings.current.has(identity)?null:old?.identity===identity&&old.structure===structure&&old.projected===cipStructure?old:{...warning,identity,documentId:document.id,structure,projected:cipStructure});
      };
      feedback.onCipLabelsUsed=usage=>latest.current.onCipLabelsUsed?.({...usage,documentId:document.id,sourceRevision:String(document.revision)});
      if(instance?.drawAsync&&(asynchronousDraw.current||requiresCooperativeDisplay(renderDocument,renderDisplay,feedback))){
        if(asynchronousDraw.current?.signature===signature)return;asynchronousDraw.current?.controller.abort();
        const own={signature,controller:new AbortController()};asynchronousDraw.current=own;container.current?.setAttribute('data-render-preparing','true');
        feedback.isCurrent=()=>!own.controller.signal.aborted&&asynchronousDraw.current===own&&adapter.current===instance&&assignmentActivation.current.epoch===activation&&latest.current.active!==false&&latest.current.document.id===p.document.id&&latest.current.document.revision===p.document.revision&&latest.current.document.draft.structure.atoms===p.document.draft.structure.atoms&&latest.current.displayAtoms===p.displayAtoms&&latest.current.sceneOwnerEpoch===p.sceneOwnerEpoch&&latest.current.observationEpoch===p.observationEpoch;
        void instance.drawAsync(renderDocument,renderDisplay,p.highlights,atoms,drawTransform,p.measurement,feedback,own.controller.signal).then(()=>{
          if(!feedback.isCurrent?.())return;
          instance.updateSamplingSphere?.(viewportSamplingSphere(latest.current.document,latest.current.samplingSphereDraft,latest.current.samplingSphere),latest.current.document);
          restoreCamera();
          if(instance.presentationReady?.()===false)return;
          lastDraw.current=signature;lastDrawDeps.current=fastDrawDeps;observeSurfaceMesh(true);refreshProjection(atoms,atoms?{...document,draft:{...document.draft,structure:{...document.draft.structure,atoms}}}:document);
          lastResultProjectionInputs.current=resultInputs;lastProjectionView.current=viewportProjectionSignature(instance.getView(),latest.current);
          submitted();
        }).catch(error=>{if(!own.controller.signal.aborted&&asynchronousDraw.current===own&&error?.name!=='AbortError')drawFailed(error);}).finally(()=>{if(asynchronousDraw.current===own){asynchronousDraw.current=null;container.current?.removeAttribute('data-render-preparing');}});return;
      }
      if(instance&&held?.kind==='camera'&&instance.presentationReady?.()!==false){
        cameraJoinsFrame.current=true;
        try{moveScheduler.flush();}
        finally{cameraJoinsFrame.current=false;}
      }
      try{instance.draw(renderDocument,renderDisplay,p.highlights,atoms,drawTransform,p.measurement,feedback);restoreCamera();}
      catch(error){drawFailed(error);return;}
      if(instance.presentationReady?.()===false)return;
      observeSurfaceMesh(true);lastDraw.current=signature;lastDrawDeps.current=fastDrawDeps;
      submitted();
    }
    refreshProjection(atoms,atoms?{...document,draft:{...document.draft,structure:{...document.draft.structure,atoms}}}:document,surfaceBounds);
    lastResultProjectionInputs.current=resultInputs;
    lastProjectionView.current=viewportProjectionSignature(adapter.current?.getView(),p);
    if (!gesture.current && hoverScreen.current) updateHover(hoverScreen.current);
  }
  function pointerPlacement(command: Extract<ModelCommand, { type: 'place-element' | 'place-fragment' }>) {
    const p = latest.current;
    if(p.structureLocked||viewportEditingBlocked(p))return;
    p.onBeginModelInteraction?.();
    const before = p.document, after = p.onCommand(command);
    if (successfulFirstPointerPlacement(before, after, command)) adapter.current?.preserveEmptyPlacementView(before.id, before.revision, after.revision);
  }
  function finish(commit: boolean, event?: ReactPointerEvent<HTMLDivElement>) {
    if (!commit) fingertipDrag.finish();
    cancelPendingMove();
    const current = gesture.current; if (!current) return;
    gesture.current = null; preview.current = undefined; setBox(null); setMoving(null);
    rawCameraMove.current = null;
    const target = hitSurface.current;
    if (target?.hasPointerCapture(current.pointerId)) target.releasePointerCapture(current.pointerId);
    const p = latest.current, live = current.cameraOnly ? p.document : p.getDocument?.()??p.document;
    const vibrating = Boolean(vibrationAnimationFor(p.displayAtoms));
    const valid = gestureLeaseCurrent(current.contextDelete?{...current,kind:'edit'}:current,live,p.captureRequest) && observedSelectionSourceCurrent(current.observedSelectionSource,p) && (current.kind !== 'fragment' || !p.structureLocked && !viewportEditingBlocked(p)) && (!current.analysisCapture || (live.id === current.documentId && live.revision === current.revision && analysisCaptureCurrent(current.analysisCapture,p.analysisAtomCapture)));
    const canCommit=commit&&valid&&p.active!==false&&!current.cameraOnly&&!vibrating;
    const presentationReady=()=>adapter.current?.presentationReady?.()!==false;
    const fragmentCommit=current.kind==='fragment'&&canCommit&&presentationReady()&&current.moved&&Boolean(current.command);
    const restoreFragment=()=>{
      if(adapter.current?.previewFragment)adapter.current.previewFragment(null);
      else clearLastDraw();
      lastProjectionView.current=null;
      redraw();
    };
    try {
      // Keep the last complete preview visible until the accepted Store revision
      // is ready. A guarded edit may instead defer the command for a new tab.
      if(current.kind==='fragment'&&!fragmentCommit)restoreFragment();
      else if(!fragmentCommit&&!current.cameraOnly)redraw();
      if (canCommit&&presentationReady()&&(current.kind!=='fragment'||fragmentCommit)) {
        if (current.analysisCapture) {
           if (adapter.current) {
            const shown = adapter.current.displayedStructure?.();
            const boxAtoms = shown && shown.atoms.length === p.document.draft.structure.atoms.length ? shown.atoms : p.document.draft.structure.atoms;
            finishAnalysisAtomCapture(current.analysisCapture, p.analysisAtomCapture,
             { ...current, end: event ? { x: event.clientX, y: event.clientY } : current.end },
              boxAtoms, adapter.current.project,
             !current.moved&&event ? adapter.current.hitTest({ x: event.clientX, y: event.clientY },p.analysisAtomCapture?.periodicImages) : { kind: 'none' },
              id => coordinateSelectionObjects(p.document).find(object=>object.id===id),adapter.current.projectMany,p.hiddenAtomIds);
           }
          return;
        }
        if(!current.moved&&isReadOnlyImagePick(current.pick))return;
        if(current.captureRequestId){
           if(adapter.current){
            const shown = adapter.current.displayedStructure?.();
            const captureDoc = shown && shown.atoms.length === live.draft.structure.atoms.length ? { ...live, draft: { ...live.draft, structure: shown } } : live;
            finishInputCaptureGesture(captureDoc,p.captureRequest,p.captureAtomIds??[],{...current,end:event?{x:event.clientX,y:event.clientY}:current.end},adapter.current.project,p,!current.moved&&event?adapter.current.hitTest({x:event.clientX,y:event.clientY}):{kind:'none'},p.hiddenAtomIds,adapter.current.projectMany);
           }
          return;
        }
        if(current.surfaceExtremumId){
          if(!current.moved&&current.button===0&&event&&adapter.current?.surfaceExtremumAt?.({x:event.clientX,y:event.clientY})===current.surfaceExtremumId)p.onSurfaceExtremumPick?.(current.surfaceExtremumId);
          return;
        }
        if(current.numberingPick){
          if(p.onAtomNumberPick&&!p.structureLocked&&!viewportEditingBlocked(p)&&!current.moved&&current.button===0&&current.pick.kind==='atom')p.onAtomNumberPick(current.pick.atomId);
          return;
        }
        if (viewportEditingBlocked(p) && !(p.observationSelection && current.stateAction && ['select-add','select-remove'].includes(current.stateAction))) {
          if(p.readonlyDrawing&&!current.moved&&current.button===0&&!p.measurement?.mode&&current.pick.kind!=='none'){
            if(current.pick.kind==='port')p.onSelection({atomIds:[],bonds:[],auxiliaryIds:[],portIds:[current.pick.portId]});
            else p.onSelection(selectionAfterPick(p.document.selection,current.pick));
            return;
          }
          if (p.readOnly && !p.viewTransform && !current.moved && current.button === 0 && p.measurement?.mode) {
            dispatchMeasurementPick(current.pick,p.measurement.mode,p,{periodic:!!live.draft.structure.cell?.pbc.some(Boolean),document:live});
          }
          return;
        }
        if (current.stateAction && adapter.current) {
          if (p.structureLocked && !p.observationSelection) return;
          const end = event ? { x: event.clientX, y: event.clientY } : current.end;
          const rect={left:Math.min(current.start.x,end.x),right:Math.max(current.start.x,end.x),top:Math.min(current.start.y,end.y),bottom:Math.max(current.start.y,end.y)};
           const shown=adapter.current.displayedStructure?.();
           const boxAtoms=shown&&shown.atoms.length===p.document.draft.structure.atoms.length?shown.atoms:p.document.draft.structure.atoms;
           const ids = current.moved ? viewportBoxAtomIds(boxAtoms,current.start,end,adapter.current.project,adapter.current.projectMany,p.hiddenAtomIds) : current.pick.kind === 'atom' ? [current.pick.atomId] : [];
          const freeze=current.stateAction==='freeze'||current.stateAction==='unfreeze';
          const coordinateIds=!freeze?[]:current.moved?captureBoxCoordinateIds(coordinateLabelsForFreeze(),rect):current.pick.kind==='coordinate'?[current.pick.coordinateId]:[];
          if(coordinateIds.length)applyObjectState({atomIds:ids,coordinateIds},current.stateAction);else if(ids.length)applyAtomState(ids,current.stateAction);
        } else if (current.contextDelete) {
          if (!p.structureLocked && !current.moved && adapter.current && event && sameViewportPick(current.pick, adapter.current.hitTest({ x: event.clientX, y: event.clientY },true)) && current.pick.kind !== 'none') {
            p.onBeginModelInteraction?.();
            if (p.onObjectDelete) p.onObjectDelete(current.pick);
            else { const command = persistentToolCommand('delete', current.pick, p.document); if (command) p.onCommand(command); }
          }
        } else if (current.kind === 'box' && adapter.current) {
          const end = event ? { x: event.clientX, y: event.clientY } : current.end;
           const shown=adapter.current.displayedStructure?.();
           const boxAtoms=shown&&shown.atoms.length===p.document.draft.structure.atoms.length?shown.atoms:p.document.draft.structure.atoms;
           const ids=viewportBoxAtomIds(boxAtoms,current.start,end,adapter.current.project,adapter.current.projectMany,p.hiddenAtomIds);
           p.onSelection({...p.document.selection,atomIds:[...new Set([...p.document.selection.atomIds,...ids])]});
        } else if (current.kind === 'fragment') {
          if (current.moved && current.command) {
            const accepted = p.onGestureCommand ? p.onGestureCommand(current.command) : p.onCommand(current.command);
            if(accepted&&(accepted.id!==live.id||accepted.revision!==live.revision))redraw(undefined,accepted);
            else restoreFragment();
          }
        }
        else if (!current.moved && current.button === 0) {
          if (!p.structureLocked && current.persistentTool) {
            if (current.persistentTool === 'fragment' && current.fragmentTool && (current.pick.kind === 'atom' || current.pick.kind === 'port' || current.pick.kind === 'none')) {
              const targetAtomId = current.pick.kind === 'atom' ? current.pick.atomId : undefined;
              const atom = targetAtomId ? current.source.find(a => a.id === targetAtomId) : undefined;
              pointerPlacement({ type: 'place-fragment', ...current.fragmentTool,
                position: atom ? coordinates(atom) : current.pick.kind === 'none' ? placementPoint(current.start) : [0, 0, 0],
                ...(current.pick.kind === 'atom' ? { targetAtomId: current.pick.atomId } : {}),
                ...(current.pick.kind === 'port' ? { targetPortId: current.pick.portId } : {}),
              });
            } else if (current.persistentTool !== 'fragment') {
              const command = persistentToolCommand(current.persistentTool, current.pick, p.document);
              if (command) {p.onBeginModelInteraction?.();p.onCommand(command);}
            }
          } else if (p.measurement?.mode) {
            dispatchMeasurementPick(current.pick,p.measurement.mode,p,{periodic:!!live.draft.structure.cell?.pbc.some(Boolean),document:live});
          } else if (!p.structureLocked && current.element && (current.pick.kind === 'atom' || current.pick.kind === 'none' || current.pick.kind === 'port')) {
            const targetAtomId = current.pick.kind === 'atom' ? current.pick.atomId : undefined;
            const atom = targetAtomId ? current.source.find(a => a.id === targetAtomId) : undefined;
            const position = atom ? coordinates(atom) : current.pick.kind === 'none' ? placementPoint(current.start) : [0, 0, 0] as Vector3;
            pointerPlacement({ type: 'place-element', element: current.element, position, ...(targetAtomId ? { targetAtomId } : {}), ...(current.pick.kind === 'port' ? { targetPortId: current.pick.portId } : {}) });
          } else if (!p.structureLocked && current.pick.kind !== 'none') {
            if (current.pick.kind === 'port') p.onSelection({ atomIds: [], bonds: [], auxiliaryIds: [], portIds: [current.pick.portId] });
            else p.onSelection(selectionAfterPick(p.document.selection, current.pick));
          } else if (current.pick.kind === 'none') p.onMeasurementPick?.(null);
        }
      }
    } catch (error) {
      if(fragmentCommit)try{restoreFragment();}catch(cause){report(cause);}
      if(!(error instanceof ScientificEditCancelledError))report(error);
    }
    finally { if (commit && valid && p.active !== false && current.kind === 'camera' && current.moved && adapter.current) p.onCameraViewChange?.(adapter.current.getView()); p.onGestureEnd(commit && valid); }
  }
  function placementPoint(screen: ScreenPoint): Vector3 {
    if (!adapter.current) throw new ViewportProjectionError('viewport-unavailable', '视口尚未就绪。');
    const position = adapter.current.worldPoint(screen, latest.current.placementAnchor); recoverProjection(true); return position;
  }
  function saveViewportCamera() {
    if(!adapter.current||!lastDrawDocument.current)return;
    try{savedViewportCamera.current={documentId:lastDrawDocument.current,view:adapter.current.getView()};}
    catch{/* The controlled camera, if set, remains in the parent. */}
  }
  useEffect(() => {
    const node=container.current!;
    const win=node.ownerDocument.defaultView!;
    let releaseTimer:number|undefined;
    const cancelRelease=()=>{
      if(releaseTimer!==undefined)win.clearTimeout(releaseTimer);
      releaseTimer=undefined;
    };
    const updateResidence=()=>{
      if(hasViewportArea(node)){
        cancelRelease();
        if(latest.current.active!==false){
          setInitializationRequested(true);
          if(adapter.current?.presentationContextAvailable?.()===false)requestContextRecovery.current?.();
        }
        return;
      }
      if(!initializationRequested||releaseTimer!==undefined)return;
      if(!adapter.current){setInitializationRequested(false);return;}
      releaseTimer=win.setTimeout(()=>{
        releaseTimer=undefined;
        if(hasViewportArea(node))return;
        saveViewportCamera();
        clearLastDraw();
        lastDrawDocument.current=null;
        lastProjectionView.current=null;
        sceneUnavailable.current=true;
        recoveryAttempted.current=false;
        recoveryFront.current?.replaceChildren();
        node.style.visibility='';
        setReady(false);
        setInitializationRequested(false);
      },VIEWPORT_HIDDEN_GRACE_MS);
    };
    const Observer=(win as unknown as {ResizeObserver:typeof ResizeObserver}).ResizeObserver;
    const visibility=new Observer(updateResidence);
    visibility.observe(node);
    updateResidence();
    return ()=>{visibility.disconnect();cancelRelease();};
  }, [props.active,initializationRequested]);
  useEffect(() => {
    if (!initializationRequested||!hasViewportArea(container.current)) return;
    let cancelled = false, resize: ResizeObserver | undefined, resizeQueue:ReturnType<typeof createViewportResizeQueue>|undefined;
    let resizeRoots:HTMLElement[]=[],layoutResize:(()=>void)|undefined;
    let recoveryFrame:number|undefined, preserveFront=false;
    const node = container.current!;
    const win = node.ownerDocument.defaultView!;
    const cancel = () => { analysisBoxHeld.current=false; latest.current.analysisAtomCapture?.onCancel(); cancelOverlayPress(); finishRope(false); finish(false); updateHover(null); latest.current.onStateMarkerHover?.(null); };
    const recover = (force = false) => {
      const live=latest.current;
      if(cancelled||live.active===false||!hasViewportArea(node)||recoveryFrame!==undefined)return;
      if(!sceneUnavailable.current)live.onViewReady?.(null);
      sceneUnavailable.current=true;
      if(recoveryAttempted.current&&!force) {
        if(failureRef.current?.kind!=='context')replaceFailure({kind:'context',message:'WebGL 绘制环境未能恢复。'});
        return;
      }
      recoveryAttempted.current=true;
      preserveFront=Boolean(lastDrawDocument.current);
      if(preserveFront)saveViewportCamera();
      clearLastDraw();
      lastProjectionView.current=null;
      replaceFailure({kind:'context',message:'WebGL 绘制环境已失活，正在恢复当前结构。'});
      recoveryFrame=win.requestAnimationFrame(()=>{
        recoveryFrame=undefined;
        if(cancelled)return;
        setReady(false);
        setRendererGeneration(value=>value+1);
      });
    };
    requestContextRecovery.current=recover;
    if(recoveryFront.current?.firstChild)node.style.visibility='hidden';
    void createRenderAdapter(node,{asyncMeshes:true,onAsyncMeshState:()=>observeSurfaceMesh(),onAsyncMeshError:report,
      onAsyncGridFit:()=>{
        if(latest.current.active===false||!adapter.current)return;
        refreshProjection();latest.current.onCameraViewChange?.(adapter.current.getView());
      },onContextLost:()=>recover()}).then(instance => {
      if (cancelled) { instance.dispose(); return; }
      adapter.current = instance;
      if(instance.presentationContextAvailable?.()===false) {
        recover();
        return;
      }
      const requireCameraInput=()=>{
        if(adapter.current!==instance||latest.current.active===false||sceneUnavailable.current||instance.cameraInputReady?.(latest.current.document.id)===false)
          throw Object.assign(new Error('目标视口已切换或尚未准备就绪。'),{code:'CAMERA_UNAVAILABLE'});
        if(gesture.current||bondRope.current)throw Object.assign(new Error('视口正在处理手势，请结束后再调整视角。'),{code:'CAMERA_BUSY'});
      };
      const finishCameraUpdate=()=>{const view=instance.getView();updateHover(null);refreshProjection();recoverProjection();latest.current.onCameraViewChange?.(view);return view;};
      const controls:ViewportCameraControls={
        read(){
          if(adapter.current!==instance||latest.current.active===false||sceneUnavailable.current||!node.isConnected||
            !node.checkVisibility({visibilityProperty:true,opacityProperty:true})||instance.cameraInputReady?.(latest.current.document.id)===false)return;
          return {view:instance.getView(),perceivedDistance:instance.getZoomDistance()};
        },
        getZoomDistance(){
          if(adapter.current!==instance||sceneUnavailable.current)throw Object.assign(new Error('目标视口尚未准备就绪。'),{code:'CAMERA_ZOOM_UNAVAILABLE'});
          return instance.getZoomDistance();
        },
        zoomByFactor(factor){
          if(adapter.current!==instance||latest.current.active===false||sceneUnavailable.current)throw Object.assign(new Error('目标视口已切换或尚未准备就绪。'),{code:'CAMERA_ZOOM_UNAVAILABLE'});
          if(gesture.current||bondRope.current)throw Object.assign(new Error('视口正在处理手势，请结束后再缩放。'),{code:'CAMERA_BUSY'});
          const receipt=instance.zoomByFactor(factor);
          updateHover(null);refreshProjection();recoverProjection();
          latest.current.onCameraViewChange?.(receipt.view);
          return receipt;
        },
        gesture(command){
          requireCameraInput();
          const previousView=instance.getView();
          if(command.kind==='pan')instance.camera(previousView,command.dxPx,command.dyPx,'pan');
          else{
            const delta=command.degrees/CAMERA_ROTATION_DEGREES_PER_PIXEL;
            instance.camera(previousView,command.axis==='screen-y'?delta:0,command.axis==='screen-x'?delta:0,'rotate');
          }
          return {previousView,view:finishCameraUpdate()};
        },
        apply(command){
          requireCameraInput();
          if(command.kind==='pan'||command.kind==='rotate')return controls.gesture!(command);
          if(command.kind==='zoom')return controls.zoomByFactor(command.factor);
          const previousView=instance.getView();
          if(command.kind==='view')instance.setView(command.view);
          else if(command.kind==='reset')instance.resetView();
          else if(command.kind==='step'){if(command.direction)instance.step(command.direction);}
          else instance.orient(command.kind,command.preset);
          return {previousView,view:finishCameraUpdate()};
        },
      };
      latest.current.onCameraZoomReady?.(controls);
      resizeRoots=[node.closest<HTMLElement>('[data-testid="model-document-deck"]'),node.closest<HTMLElement>('[data-testid="workspace-v18"]')].filter((value):value is HTMLElement=>Boolean(value));
      layoutResize=()=>{try{const active=resizeRoots.some(root=>root.dataset.layoutResizing==='true');instance.setLayoutResizing(active);if(!active&&latest.current.active!==false){refreshProjection();recoverProjection();}}catch(error){report(error);}};
      for(const root of resizeRoots)root.addEventListener(VIEWPORT_LAYOUT_RESIZE_EVENT,layoutResize);if(resizeRoots.length)layoutResize();
      const waitingForScene=sceneUnavailable.current;
      redraw(); setReady(true);
      if(latest.current.fixedCellView&&asynchronousDraw.current)sceneUnavailable.current=true;
      else if(!waitingForScene&&!sceneUnavailable.current&&latest.current.active!==false)latest.current.onViewReady?.(() => instance.getView());
      const Observer = (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver;
      resizeQueue=createViewportResizeQueue(callback=>win.requestAnimationFrame(callback),id=>win.cancelAnimationFrame(id),()=>{try { instance.resize(true,error=>{try{if(error)throw error;if (latest.current.active === false) return; if (gesture.current || fingertipDrag.pointer.current) finish(false); finishRope(false); updateHover(null); refreshProjection(); recoverProjection();}catch(error){report(error);}}); } catch (error) { report(error); }});
      resize = new Observer(() => resizeQueue?.request()); resize.observe(node);
    }).catch(error => {
      if(cancelled)return;
      try{adapter.current?.dispose();}finally{adapter.current=null;}
      if(recoveryAttempted.current)replaceFailure({kind:'context',message:'WebGL 绘制环境未能恢复。'});
      else report(error,true);
    });
    win.addEventListener('blur', cancel); win.addEventListener('pagehide', cancel);
    return () => {
      asynchronousDraw.current?.controller.abort();asynchronousDraw.current=null;container.current?.removeAttribute('data-render-preparing');
      cancelled = true; cancel(); resize?.disconnect();resizeQueue?.dispose();
      if(requestContextRecovery.current===recover)requestContextRecovery.current=null;
      if(recoveryFrame!==undefined)win.cancelAnimationFrame(recoveryFrame);
      if(layoutResize)for(const root of resizeRoots)root.removeEventListener(VIEWPORT_LAYOUT_RESIZE_EVENT,layoutResize);
      win.removeEventListener('blur', cancel); win.removeEventListener('pagehide', cancel);
      latest.current.onViewReady?.(null);
      latest.current.onCameraZoomReady?.(null);
      const instance=adapter.current;
      adapter.current=null;
      try{instance?.dispose(preserveFront&&hasViewportArea(node)?recoveryFront.current??undefined:undefined);}
      catch(error){if(!preserveFront)report(error);}
      observeSurfaceMesh();
    };
  }, [initializationRequested,rendererGeneration]);
  useEffect(()=>{analysisBoxHeld.current=false;},[props.analysisAtomCapture?.requestId]);
  useEffect(() => {
    if (!ready) return;
    const rope=bondRope.current;
    const displayAtoms=props.readonlyDrawing?(props.editingDocument??props.document).draft.structure.atoms:undefined;
    if (rope&&(rope.documentId!==model.id||rope.revision!==model.revision||props.analysisAtomCapture
      ||(displayAtoms?!displayAtoms.some(atom=>atom.id===rope.atomId):props.structureLocked||viewportEditingBlocked(props)))) finishRope(false);
    const own=gesture.current;
    if(own&&(own.documentId!==model.id||((own.kind!=='camera'||own.analysisCapture)&&own.revision!==model.revision)
      ||(own.analysisCapture?!analysisCaptureCurrent(own.analysisCapture,props.analysisAtomCapture):viewportEditingBlocked(props)&&own.kind!=='camera')))finish(false);
    if (hoverScreen.current) updateHover(null);
  }, [ready,model.id,model.revision,model.draft.structure,props.structureLocked,props.captureRequest,props.readOnly,props.allowModelEditing,
    props.readonlyDrawing,props.editingDocument?.draft.structure,props.viewTransform,props.multiframeDisplay,
    props.analysisAtomCapture?.requestId,props.analysisAtomCapture?.contextKey]);
  useEffect(()=>{if(!display.stereochemistry)dismissedCipWarnings.current.clear();},[display.stereochemistry]);
  useEffect(()=>{if(!ready||props.active===false)return;try{const p=latest.current,instance=adapter.current;if(!instance?.updateSamplingSphere){clearLastDraw();redraw(preview.current);}else if(!instance.updateSamplingSphere(viewportSamplingSphere(p.document,p.samplingSphereDraft,p.samplingSphere),p.document))redraw(preview.current);observeRenderCounters();}catch(error){report(error);}},[ready,props.active,props.samplingSphere,props.samplingSphereDraft]);
  const fingertipLivePreview = useRef<{ draft?: import('./fingertip/CanvasGeometry').CanvasObjectPreview; visualLengths?: ReadonlyMap<string, number> }>({});
  const syncFingertipWebGL = useCallback(() => {
    const p = latest.current, instance = adapter.current;
    if (!instance?.updateFingertipScene || p.active === false) return;
    try {
      const activeStruct = p.displayAtoms && p.displayAtoms !== p.document.draft.structure.atoms
        ? { ...p.document.draft.structure, atoms: p.displayAtoms }
        : p.document.draft.structure;
      const scene = p.fingertip && !p.captureRequest
        ? buildFingertipRenderScene(p.fingertip, activeStruct, fingertipLivePreview.current.draft, fingertipLivePreview.current.visualLengths)
        : undefined;
      instance.updateFingertipScene(scene, p.document);
    } catch (error) { report(error); }
  }, []);
  useEffect(() => { if (!ready || props.active === false) return; syncFingertipWebGL(); }, [ready, props.active, props.fingertip, props.displayAtoms, props.document, props.captureRequest, syncFingertipWebGL]);
  const immediateObservation = Boolean(props.readOnly || props.observationFixedFrame || props.onSceneSubmitted);
  const sceneInputs = [ready, props.active, immediateObservation, model.id, model.revision, model.draft.structure,
    props.structureLocked, props.readOnly, props.allowModelEditing, props.renderIdentity, props.onRenderComplete, props.sceneOwnerEpoch, props.displayAtoms,
    display, highlights, model.selection, model.draft.assignments, props.observationReference, props.observationEpoch,
    props.observationFrame, props.observationFixedFrame, props.observationAnchorAtomIds, props.observationTransform, props.measurement,
    props.captureRequest, props.captureAtomIds, props.analysisAtomCapture, props.showAxes, props.viewTransform, props.fixedCellView,
    props.stateMarkers, props.effectiveFrozenAtomIds, props.displayFrozenAtomIds, props.linkedAtomsActive,
    props.vibrationVectors, props.atomScalarValues, props.atomScalarColor, props.atomScalarLabels, props.dipoleVector,
    props.multiframeDisplay, props.calculationRanges, props.hiddenAtomIds, props.cipStructure, resolvedThemeCellColor,
    props.previewGuides, props.previewCell, props.cellGuides, props.resultHighlights,
    props.resultBondValues, props.resultBondLabels, props.resultAtomLabels, props.resultBondColor];
  useLayoutEffect(() => {
    if (ready && props.active !== false && immediateObservation) redraw(preview.current);
  }, sceneInputs);
  useEffect(() => {
    if (ready && props.active !== false && !immediateObservation) redraw(preview.current);
  }, sceneInputs);
  useEffect(() => {
    const surface = hitSurface.current;
    if (!ready || !surface) return;
    const moveCamera: EventListener = rawEvent => {
      const event = rawEvent as PointerEvent;
      const current = gesture.current;
      if (!current || current.kind !== 'camera' || current.pointerId !== event.pointerId || !event.buttons || latest.current.active === false) return;
      const now = performance.now();
      const previous = rawCameraMove.current;
      const immediate = previous?.gesture !== current || now - previous.immediateAt >= 1000 / 60;
      rawCameraMove.current = { gesture: current, at: event.timeStamp, immediateAt: immediate ? now : previous.immediateAt };
      const sample = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, currentTarget: surface };
      // Chromium can defer pointermove to a later visual update. Apply the
      // first raw camera sample promptly, coalescing bursts through the same
      // existing latest-move scheduler.
      if (immediate) moveScheduler.flush(sample);
      else moveScheduler.schedule(sample);
    };
    surface.addEventListener('pointerrawupdate', moveCamera);
    return () => surface.removeEventListener('pointerrawupdate', moveCamera);
  }, [ready, moveScheduler]);
  const drawVibration = useRef(redraw);
  drawVibration.current = redraw;
  useEffect(() => {
    const anchor = props.displayAtoms;
    if (!ready || props.active === false || !anchor) return;
    const animation = vibrationAnimationFor(anchor);
    if (!animation) return;
    cancelOverlayPress();
    finishRope(false);
    if (gesture.current?.kind !== 'camera') finish(false);
    return animation.subscribe(atoms => {
      if (latest.current.displayAtoms !== anchor || asynchronousDraw.current) return;
      drawVibration.current(atoms);
    });
  }, [ready, props.active, props.displayAtoms]);
  useEffect(() => { if (gesture.current?.kind === 'fragment') finish(false); }, [props.fragmentCancelEpoch]);
  useEffect(() => { if (ready) try {
    if (props.ntoLayer !== undefined) adapter.current?.setNtoLayer(props.active === false ? null : props.ntoLayer);
    else adapter.current?.setOrbitalLayer(props.active === false ? null : props.orbitalLayer ?? null);
  } catch (error) { report(error); } finally { observeSurfaceMesh(); } }, [ready, props.active, props.orbitalLayer, props.ntoLayer]);
  useEffect(() => { if (ready) try {
    if (props.surfaceLayers !== undefined) adapter.current?.setSurfaceLayers?.(props.active === false ? [] : props.surfaceLayers);
    else adapter.current?.setSurfaceLayer?.(props.active === false ? null : props.surfaceLayer ?? null);
  } catch (error) { report(error); } finally { observeSurfaceMesh(); } }, [ready, props.active, props.surfaceLayer, props.surfaceLayers]);
  useEffect(() => {
    if (!ready) return;
    try { if (adapter.current?.setGridScene?.(scene)) refreshProjection(); }
    catch (error) { report(error); }
    finally { observeGridViewport(); }
  }, [ready, scene]);
  useEffect(() => { if (ready) try { adapter.current?.setSurfaceExtrema?.(props.active===false?null:props.surfaceExtrema??null); refreshProjection(); } catch (error) { report(error); } }, [ready, props.active, props.surfaceExtrema, display.fontSize]);
  useEffect(() => { if (!ready) return; invalidateRectCaches(); if (props.active === false) { analysisBoxHeld.current=false;cancelOverlayPress();setCursor(null);updateHover(null); latest.current.onStateMarkerHover?.(null); finishRope(false); finish(false); } else { try { adapter.current?.resize(); redraw(); recoverProjection(); } catch (error) { report(error); } } }, [ready, props.active]);
  useEffect(() => { if (!ready || props.active === false || !props.cameraView || !adapter.current) return; try { if (JSON.stringify(adapter.current.getView()) !== JSON.stringify(props.cameraView)) { finishRope(false); finish(false); adapter.current.setView(props.cameraView); refreshProjection(); recoverProjection(); } } catch (error) { report(error); } }, [ready, props.active, props.cameraView]);
  useEffect(() => { if (ready && props.active === false) { asynchronousDraw.current?.controller.abort();asynchronousDraw.current=null;container.current?.removeAttribute('data-render-preparing');adapter.current?.cancelDraw?.();adapter.current?.clearObservationLayers(); clearLastDraw(''); } }, [ready, props.active]);
  useEffect(() => {
    const instance = adapter.current;
    if (!ready || props.active === false || !instance) return;
    const all = Boolean(props.fitAllGridRangesRequest && props.fitAllGridRangesRequest !== handledGridFitAllRequest.current);
    const reset = Boolean(props.resetViewRequest && props.resetViewRequest !== handledResetViewRequest.current);
    if (!all && !reset) return;
    handledGridFitAllRequest.current = props.fitAllGridRangesRequest ?? null;
    handledResetViewRequest.current = props.resetViewRequest ?? null;
    try {
      finishRope(false); finish(false); instance.resetView(all);
      updateHover(null); refreshProjection(); recoverProjection();
      props.onCameraViewChange?.(instance.getView());
    } catch (error) { report(error); }
  }, [ready, props.active, props.resetViewRequest, props.fitAllGridRangesRequest]);
  useEffect(() => {
    const request = props.cameraRequest, instance = adapter.current;
    if (!ready || props.active === false || !instance || !request || handledCameraRequest.current === request.serial) return;
    handledCameraRequest.current = request.serial; finishRope(false); finish(false);
    try {
      if (request.kind === 'step') { if (request.direction) instance.step(request.direction); }
      else instance.orient(request.kind, request.preset);
      updateHover(null); refreshProjection();
      recoverProjection();
      latest.current.onCameraViewChange?.(instance.getView());
    } catch (error) { report(error); }
  }, [ready, props.active, props.cameraRequest]);
  // Escape is scoped to this Window; held-key management stays in the shared
  // interaction port. Blur/pointercancel never dispatch a document command.
  useEffect(() => {
    const win = container.current!.ownerDocument.defaultView!;
    const key = (event: KeyboardEvent) => {
      const p=latest.current; if(p.active===false)return;
      if(event.key==='Escape'){analysisBoxHeld.current=false;if(!event.defaultPrevented)p.analysisAtomCapture?.onCancel();cancelOverlayPress();finishRope(false);finish(false);}
      if(supportsAnalysisBox(p.analysisAtomCapture)&&event.key.toLowerCase()===(p.selectionShortcut??'R').toLowerCase()&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!isTextEntryOrDialogBlocked(event,container.current)){
        analysisBoxHeld.current=true;event.preventDefault();
      }
    };
    const release=(event:KeyboardEvent)=>{if(event.key.toLowerCase()===(latest.current.selectionShortcut??'R').toLowerCase())analysisBoxHeld.current=false;};
    const settleHover=(event:KeyboardEvent)=>{
      if(latest.current.active===false||gesture.current||bondRope.current)return;
      if(event.key==='Escape')cancelPendingMove();
      else moveScheduler.flush();
    };
    win.addEventListener('keydown',settleHover,true);win.addEventListener('keyup',settleHover,true);
    win.addEventListener('keydown',key);win.addEventListener('keyup',release);
    return()=>{win.removeEventListener('keydown',settleHover,true);win.removeEventListener('keyup',settleHover,true);win.removeEventListener('keydown',key);win.removeEventListener('keyup',release);};
  }, []);
  useEffect(() => {
    const surface = hitSurface.current!;
    const wheel = (event: WheelEvent) => {
      if (latest.current.active === false) return;
      // React delegates wheel passively in supported browsers. Own a native,
      // nonpassive surface listener so even a clamped zoom consumes scrolling.
      event.preventDefault(); event.stopPropagation();
      const pending=adapter.current?.presentationReady?.()===false;
      if(pending&&!adapter.current?.cameraInputReady?.(latest.current.document.id))return;
      const target = event.target instanceof Element ? event.target.closest('[data-measurement-record-id]') : null;
      if (target) {
        if(pending)return;
        const record = latest.current.measurement?.records?.find(item => item.id === target.getAttribute('data-measurement-record-id'));
        if (record && !record.readOnly && !gesture.current && !bondRope.current && !viewportEditingBlocked(latest.current) && !latest.current.analysisAtomCapture && !latest.current.structureLocked && !pointerMode(latest.current) && !latest.current.interaction.box) {
          try { latest.current.onMeasurementRecordWheel?.(record, event.deltaY); } catch (error) { report(error); }
        }
        return;
      }
      if (!gesture.current && !bondRope.current && !fingertipDrag.pointer.current && !fingertipObjectPointer.current) { try { adapter.current?.zoom(event.deltaY); refreshProjection(); recoverProjection(); if (!pending&&hoverScreen.current) updateHover(hoverScreen.current); if (adapter.current) latest.current.onCameraViewChange?.(adapter.current.getView()); } catch (error) { report(error); } }
    };
    surface.addEventListener('wheel', wheel, { passive: false });
    const win = surface.ownerDocument.defaultView!, scroll = () => { try { updateHover(null); refreshProjection(); } catch (error) { report(error); } };
    // Scrolling changes client-space projections even while the mouse is still.
    win.addEventListener('scroll', scroll, true);
    return () => { surface.removeEventListener('wheel', wheel); win.removeEventListener('scroll', scroll, true); };
  }, []);
  function down(event: ReactPointerEvent<HTMLDivElement>) {
    const instance=adapter.current, latestProps=latest.current;
    if (!instance || latestProps.active === false || gesture.current || bondRope.current || fingertipDrag.pointer.current || fingertipObjectPointer.current) return;
    cancelPendingMove();
    try {
    const vibrating = Boolean(vibrationAnimationFor(latestProps.displayAtoms));
    const preparing = instance.presentationReady?.() === false;
    const presented = fingertipPresented.current;
    const samePresentedDocument = presented?.documentId === latestProps.document.id && presented.revision === latestProps.document.revision;
    if (preparing && !vibrating && samePresentedDocument && presented.options?.canRegrabDisplayed?.() &&
        event.button === 1 && event.ctrlKey && instance.cameraInputReady?.(presented.documentId)) {
      const hit = instance.hitTest({ x: event.clientX, y: event.clientY }, true);
      if (fingertipDrag.begin(event, hit, instance.plane, presented.structure, presented.options)) { updateHover(null); return; }
    }
    // A vibration phase belongs to the displayed document. The same camera
    // path used during preparation avoids picking through that transient pose.
    if(vibrating || preparing){
      const p=latestProps, document=p.document;
      if((preparing&&!instance.cameraInputReady?.(document.id))||(event.button!==0&&event.button!==1)||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey)return;
      if(!vibrating&&(p.interaction.alt||p.interaction.box||pointerMode(p)||p.observationTool==='box'||p.captureRequest||p.analysisAtomCapture||p.onAtomNumberPick))return;
      const screen={x:event.clientX,y:event.clientY};
      event.preventDefault();
      const current:Gesture={pointerId:event.pointerId,kind:'camera',button:event.button,start:screen,end:screen,moved:false,view:instance.getView(),documentId:document.id,revision:document.revision,pick:{kind:'none'},element:null,source:document.draft.structure.atoms,atomIds:[],captureRequestId:p.captureRequest?.requestId,cameraOnly:true,cameraMode:event.button===1||p.observationTool==='pan'?'pan':'rotate'};
      if(vibrating) updateHover(null);
      p.onGestureStart('camera');gesture.current=current;
      setMoving('camera');event.currentTarget.setPointerCapture(event.pointerId);return;
    }
    const screen={x:event.clientX,y:event.clientY}, hit=instance.hitTest(screen,true);
    if (samePresentedDocument && fingertipDrag.begin(event, hit, instance.plane, presented.structure, presented.options)) {
      updateHover(null); return;
    }
    if (!latest.current.captureRequest && !latest.current.analysisAtomCapture && !latest.current.onAtomNumberPick && event.button === 0 && event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
      event.preventDefault();
      const p = latest.current;
      if ((!p.readonlyDrawing&&(viewportEditingBlocked(p)||p.structureLocked)) || pointerMode(p) || hit.kind !== 'atom' || isReadOnlyImagePick(hit)) return;
      if (!p.readonlyDrawing) p.onBeginModelInteraction?.();
      const editableAtoms=(p.readonlyDrawing?p.editingDocument??p.document:p.document).draft.structure.atoms;
      if(!editableAtoms.some(atom=>atom.id===hit.atomId))return;
      const shown=instance.displayedStructure?.();
      const atoms=shown&&shown.atoms.length===p.document.draft.structure.atoms.length?shown.atoms:p.document.draft.structure.atoms, index=viewportAtomOrder(atoms).get(hit.atomId), atom=index===undefined?undefined:atoms[index]; if (!atom) return;
      const rope: BondRope = { pointerId: event.pointerId, documentId: p.document.id, revision: p.document.revision, atomId: hit.atomId, start: instance.project(coordinates(atom)), pointerStart: screen, end: screen, targetAtomId: null, moved: false };
      bondRope.current = rope; setRopeDrawing(rope); updateHover(null); event.currentTarget.setPointerCapture(event.pointerId); p.onGestureStart('box'); return;
    }
    if (![0, 1, 2].includes(event.button)) return;
    if (event.button === 2 && viewportEditingBlocked(latest.current)&&!latest.current.analysisAtomCapture?.removeByPointer&&!observationSelectionGesture(latest.current,pointerMode(latest.current),event.button)) { event.preventDefault(); return; }
    if (event.button !== 1 && latest.current.structureLocked && !latest.current.readOnly && !latest.current.analysisAtomCapture && !latest.current.viewTransform && (event.shiftKey || event.altKey || latest.current.interaction.alt)) { event.preventDefault(); return; }
    event.preventDefault();
    const shown = latest.current,p=shown.allowModelEditing&&shown.editingDocument?{...shown,document:shown.editingDocument}:shown;
    if(claimTransientCanvasDismiss(event.nativeEvent,hit.kind==='none')){event.preventDefault();event.stopPropagation();return;}
    const current: Gesture = { pointerId: event.pointerId, kind: 'camera', button: event.button, start: screen, end: screen, moved: false, view: instance.getView(), documentId: p.document.id, revision: p.document.revision, pick: hit, element: p.interaction.element, source: p.document.draft.structure.atoms, atomIds: [], cameraMode: event.button === 1 || p.observationTool === 'pan' ? 'pan' : 'rotate', captureRequestId: p.captureRequest?.requestId, persistentTool: p.persistentTool, fragmentTool: p.fragmentTool && { ...p.fragmentTool } };
      if(p.analysisAtomCapture){
        p.analysisAtomCapture.assertCurrent();
        current.analysisCapture={requestId:p.analysisAtomCapture.requestId,ownerId:p.analysisAtomCapture.ownerId,contextKey:p.analysisAtomCapture.contextKey};
        if(supportsAnalysisBox(p.analysisAtomCapture)
          &&(event.button===0||event.button===2&&p.analysisAtomCapture.removeByPointer)
          &&(analysisBoxHeld.current||pointerMode(p)==='select'||event.shiftKey)){
          current.kind='box';setBox({start:screen,end:screen});
        }
      }
      else if(p.readOnly&&event.button===0)current.surfaceExtremumId=instance.surfaceExtremumAt?.(screen)??undefined;
      if(p.captureRequest&&!current.analysisCapture){
        if(p.captureRequest.documentId!==p.document.id||p.captureRequest.revision!==p.document.revision)return;
        if(p.captureRequest.kind==='atoms'&&useBoxGesture(pointerMode(p),p.interaction.box,p.observationTool,event.button)){current.kind='box';setBox({start:screen,end:screen});}
      }
      if(current.analysisCapture||p.captureRequest){ /* Capture gestures only affect their own draft. */ }
      else if(p.onAtomNumberPick){current.numberingPick=true;}
      else if (observationSelectionGesture(p,pointerMode(p),event.button)) {
        if (p.fingertip) current.observedSelectionSource = { atoms: shown.document.draft.structure.atoms, identity: shown.renderIdentity };
        current.kind='box';current.stateAction=event.button===2?'select-remove':'select-add';setBox({start:screen,end:screen});
      }
      else if (viewportEditingBlocked(p)) { /* Display-only observations do not own model commands. */ }
      else if (event.button === 1 && (p.structureLocked || !(event.altKey || event.shiftKey || p.interaction.alt))) { /* Unmodified/read-only middle drag pans the camera. */ }
      else if (useBoxGesture(pointerMode(p), p.interaction.box, p.observationTool, event.button)) {
        if (p.structureLocked) return;
        current.kind = 'box'; current.stateAction = pointerStateAction(pointerMode(p) ?? 'select', event.button, p.freezeRemovalMode) ?? undefined;
        setBox({ start: screen, end: screen });
      }
      else if (event.button === 2) {
        // Capture, modifiers and edit locks own this pointer; measurement owns only left picks.
        if (p.structureLocked || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || p.interaction.alt || hit.kind === 'none') return;
        current.contextDelete = true;
      }
      else if (event.shiftKey && !(event.altKey || p.interaction.alt)) {
        const source = p.onBeginModelInteraction?.() ?? p.document;
        const selected = new Set(source.selection.atomIds);
        current.source = source.draft.structure.atoms;
        current.atomIds = current.source.flatMap(atom => selected.has(atom.id!) ? [atom.id!] : []);
        if (!current.atomIds.length) return;
        const frozen = new Set(source === p.document ? p.effectiveFrozenAtomIds ?? getFrozenAtomIds(source) : getFrozenAtomIds(source));
        if (current.atomIds.some(id => frozen.has(id))) throw new Error('选区含冻结原子，不能拖动；请先调整选区或明确解除冻结。');
        current.kind = 'fragment';
        current.previewSource = createFragmentPreviewSource(current.source,current.atomIds);
        current.pivot = centroid(current.previewSource.atoms);
        current.plane = instance.plane(current.pivot);
        recoverProjection(true);
      }
      else if (event.button === 0 && (p.interaction.box || p.observationTool==='box') && !p.structureLocked && !p.measurement?.mode) { current.kind = 'box'; setBox({ start: screen, end: screen }); }
      else if (event.altKey || p.interaction.alt) {
        const id = hit.kind === 'atom' ? hit.atomId : hit.kind === 'bond' ? hit.atomIds[0] : undefined;
        if (!id || isReadOnlyImagePick(hit)) return;
        const source = p.onBeginModelInteraction?.() ?? p.document;
        const fragment = resolveFinitePeriodicFragment(source.draft.structure, id);
        current.source = source.draft.structure.atoms;
        current.kind = 'fragment'; current.atomIds = [id,...fragment.atomIds.filter(atomId=>atomId!==id)];
        current.unwrapPeriodic=Boolean(source.draft.structure.cell?.pbc.some(Boolean));
        if (!current.atomIds.length) return;
        const frozen = new Set(source === p.document ? p.effectiveFrozenAtomIds ?? getFrozenAtomIds(source) : getFrozenAtomIds(source));
        if (current.atomIds.some(atomId => frozen.has(atomId))) throw new Error('片段含冻结原子，不能拖动；请先明确解除冻结。');
        current.previewSource = createFragmentPreviewSource(current.source,current.atomIds,fragment.positions);
        current.pivot = centroid(current.previewSource.atoms);
        current.plane = instance.plane(current.pivot);
        recoverProjection(true);
      }
      if(current.kind==='fragment'){
        current.gestureId=++previewSerial.current;current.sampleGeneration=0;
        // One full projection shell at press time; RAF only replaces selected slots.
        current.previewAtoms = current.source.slice();
         current.previewIndices = viewportAtomOrder(current.source);
        current.overlayBaseline = {markers:stateMarkerLabels,captures:captureMarkers,badges:assignmentBadges};
      }
      p.onGestureStart(current.kind);
      if (current.kind === 'fragment') asynchronousDraw.current?.controller.abort();
      updateHover(null); gesture.current = current; setMoving(current.kind); event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) { if (!(error instanceof ScientificEditCancelledError)) report(error); }
  }
  function cancelPendingMove(){moveScheduler.cancel();}
  function flushMove(event?: ReactPointerEvent<HTMLDivElement>){
    moveScheduler.flush(event?{pointerId:event.pointerId,clientX:event.clientX,clientY:event.clientY,currentTarget:event.currentTarget}:undefined);
  }
  function move(event: ReactPointerEvent<HTMLDivElement>){
     if (fingertipDrag.move(event) || fingertipObjectPointer.current) return;
     const owner=bondRope.current??gesture.current;
     if(owner&&owner.pointerId!==event.pointerId)return;
    const raw = rawCameraMove.current;
    if (raw?.gesture === gesture.current && gesture.current?.kind === 'camera' && event.timeStamp <= raw.at) return;
    moveScheduler.schedule({pointerId:event.pointerId,clientX:event.clientX,clientY:event.clientY,currentTarget:event.currentTarget});
  }
  function applyMove(event: PointerMoveSample) {
    if (latest.current.active === false) return;
    const p=latest.current;
    const cursorVisible=!gesture.current&&!bondRope.current&&!viewportEditingBlocked(p)&&!p.structureLocked&&!p.measurement?.mode&&!p.temporaryPointerMode&&!p.interaction.box&&(p.interaction.element||p.persistentTool);
    if(cursorVisible){const bounds=readCachedRect(event.currentTarget,surfaceRectCache)??event.currentTarget.getBoundingClientRect();setCursor({x:event.clientX-bounds.left,y:event.clientY-bounds.top});}else setCursor(null);
    const instance = adapter.current; if (!instance) return;
    const current = gesture.current, screen = { x: event.clientX, y: event.clientY };
    const rope = bondRope.current;
    if (rope) {
      if (rope.pointerId !== event.pointerId) return;
      const p = latest.current;
      const document=(p.readonlyDrawing?p.editingDocument:undefined)??p.getDocument?.()??p.document;
      if (p.structureLocked&&!p.readonlyDrawing || document.id !== rope.documentId || document.revision !== rope.revision) { finishRope(false); return; }
      const hit = instance.hitTest(screen,true), mirror=isReadOnlyImagePick(hit);
      const targetAtomId = hit.kind==='atom'&&!mirror&&hit.atomId!==rope.atomId
        &&(!p.readonlyDrawing||document.draft.structure.atoms.some(atom=>atom.id===hit.atomId))?hit.atomId:null;
      const atoms=p.document.draft.structure.atoms,index=targetAtomId?viewportAtomOrder(atoms).get(targetAtomId):undefined;
      const target = index===undefined?undefined:atoms[index];
      const next = { ...rope, end: target ? instance.project(coordinates(target)) : screen, targetAtomId, moved: rope.moved || Math.hypot(screen.x - rope.pointerStart.x, screen.y - rope.pointerStart.y) >= DRAG_THRESHOLD };
      bondRope.current = next; setRopeDrawing(next); instance.hover(mirror||p.readonlyDrawing&&!targetAtomId?{kind:'none'}:hit); return;
    }
    if (!current) { if(instance.presentationReady?.()===false)return; try { updateHover(screen); } catch (error) { report(error); } return; }
    if (current.pointerId !== event.pointerId) return;
    const live=current.cameraOnly?p.document:p.getDocument?.()??p.document;
    if(current.kind!=='camera'&&vibrationAnimationFor(p.displayAtoms)){finish(false);return;}
    if(!gestureLeaseCurrent(current,live,latest.current.captureRequest)||!observedSelectionSourceCurrent(current.observedSelectionSource,p)||(current.analysisCapture&&(live.id!==current.documentId||live.revision!==current.revision||!analysisCaptureCurrent(current.analysisCapture,latest.current.analysisAtomCapture)))){finish(false);return;}
    if(current.end.x===screen.x&&current.end.y===screen.y)return;
    current.end = screen; const dx = screen.x - current.start.x, dy = screen.y - current.start.y;
    current.moved ||= Math.hypot(dx, dy) >= DRAG_THRESHOLD;
    if (current.kind === 'box') { setBox({ start: current.start, end: screen }); return; }
    if (current.contextDelete) return;
    if (!current.moved) return;
    try {
      if (current.kind === 'camera') {
        if(instance.cameraInputReady?.(p.document.id)===false)return;
        const joined=cameraJoinsFrame.current;
        if (current.cameraMode === 'pan') instance.camera(current.view, dx, dy, 'pan', joined);
        else {const [rotationX,rotationY]=cameraRotationDrag(p.display,dx,dy);instance.camera(current.view, rotationX, rotationY, 'rotate', joined);}
        if(!joined){refreshProjection();recoverProjection();}
        if(latest.current.broadcastCameraDuringGesture)latest.current.onCameraViewChange?.(instance.getView());
      }
      else if (current.plane && current.pivot) {
        const step = fragmentPointerStep(current.start, screen);
        if (!step) {
           const wasPreviewing=Boolean(preview.current);
           current.command=undefined;preview.current=undefined;
           if(wasPreviewing){if(instance.previewFragment){instance.previewFragment(null);refreshProjection();}else{clearLastDraw();redraw();}}
           return;
        }
        const { stepX, stepY } = step;
        if (current.button === 1) {
          const delta = planeDelta(current.plane, stepX, stepY);
          current.command = { type: 'transform-fragment', atomIds: current.atomIds, delta, unwrapPeriodic:current.unwrapPeriodic };
        } else {
          const axis = add(scale(current.plane.right, stepY), scale(current.plane.up, stepX)), rotation = { axis, degrees: Math.hypot(stepX, stepY) * .55, pivot: current.pivot };
          current.command = { type: 'transform-fragment', atomIds: current.atomIds, rotation, unwrapPeriodic:current.unwrapPeriodic };
        }
        const frame = fragmentFramePresentation(current.previewSource!,current.command);
        for(const atom of frame.preview)current.previewAtoms![current.previewIndices!.get(atom.id!)!]=atom;
        preview.current = current.previewAtoms;
        if(instance.previewFragment){current.sampleGeneration=(current.sampleGeneration??0)+1;instance.previewFragment(frame.preview,{documentId:current.documentId,revision:current.revision,gestureId:current.gestureId,sampleGeneration:current.sampleGeneration,rotation:current.command.rotation});observeRenderCounters(true);refreshFragmentProjection(current,frame.preview);}
        else { clearLastDraw();redraw(preview.current); }
      }
    } catch (error) { finish(false); report(error); }
  }
  const atomsRefForComposition = model.draft.structure.atoms;
  const compositionKey = useMemo(() => {
    let out = '';
    for (let i = 0; i < atomsRefForComposition.length; i++) {
      if (i > 0) out += ',';
      out += atomsRefForComposition[i].element;
    }
    return out;
  }, [atomsRefForComposition]);
  const stableCompositionAtoms = useRef(atomsRefForComposition);
  const prevCompositionKey = useRef(compositionKey);
  if (prevCompositionKey.current !== compositionKey) {
    prevCompositionKey.current = compositionKey;
    stableCompositionAtoms.current = atomsRefForComposition;
  } else if (atomsRefForComposition.length === 0 && stableCompositionAtoms.current.length !== 0) {
    stableCompositionAtoms.current = atomsRefForComposition;
  }
  const elementLegend = useMemo(()=>presentElementColors(stableCompositionAtoms.current, display.elementColors),[compositionKey,display.elementColors]);
  const hasLegend = display.legend && props.legendVisible !== false;
  const assignmentInteractionDisabled = Boolean(props.active === false || viewportEditingBlocked(props) || props.captureRequest || props.analysisAtomCapture || props.onAtomNumberPick || props.structureLocked || props.temporaryPointerMode || interaction.box);
  const currentAssignmentBadges = useMemo(() => {
    if (!assignmentBadges.length || !assignmentRegions.length) return [];
    const byKey = new Map<string, AssignmentDisplayRegion[]>();
    for (const region of assignmentRegions) {
      const key = assignmentDisplayKey(region);
      const list = byKey.get(key);
      if (list) list.push(region);
      else byKey.set(key, [region]);
    }
    return assignmentBadges.flatMap(badge => {
      const candidates = byKey.get(assignmentDisplayKey(badge.region));
      if (!candidates) return [];
      const badgeSet = new Set(badge.region.atomIds);
      const region = candidates.find(candidate => candidate.atomIds.length === badge.region.atomIds.length && candidate.atomIds.every(id => badgeSet.has(id)));
      return region && (captureDisplay.regionLabels || captureDisplay.colorMode === region.category) ? [{ ...badge, region }] : [];
    });
  }, [assignmentBadges, assignmentRegions, captureDisplay.regionLabels, captureDisplay.colorMode]);
  const selectedAssignment = useMemo(() => {
    const selectedIds = model.selection.atomIds;
    if (!selectedIds.length || !assignmentRegions.length) return undefined;
    const selectedSet = new Set(selectedIds);
    return assignmentRegions.find(region => region.atomIds.length === selectedIds.length && region.atomIds.every(id => selectedSet.has(id)));
  }, [assignmentRegions, model.selection.atomIds]);
  const resultProjectionCurrent=resultProjectionOwner.current?.documentId===model.id&&resultProjectionOwner.current?.revision===model.revision&&resultProjectionOwner.current?.highlights===props.resultHighlights;
  const vibrating = Boolean(vibrationAnimationFor(props.displayAtoms));
  const selectionKey = props.selectionShortcut ?? 'R';
  const gridHelp = gridCapture?.onMaterialBondPick ? '依次点选键的两端，或直接点键 · Esc取消'
    : gridCapture?.onBox ? `点选参考原子 · ${selectionKey} / Shift框选 · 左键加选、右键减选 · Esc取消` : '依次点选参考原子 · Esc取消';
  const helpText = vibrating ? `振动播放：${props.observationTool==='pan'?'拖动平移':'左拖旋转 · 中键平移'} · 滚轮缩放`
    : gridCapture ? gridHelp
    : props.analysisAtomCapture?.kind === 'coordinate' ? '有序内坐标选择：依次点选原子 · 拖动旋转 · Esc取消'
    : props.analysisAtomCapture?.orderedAtoms ? '依次点选参考原子 · 拖动旋转 · Esc取消'
    : props.analysisAtomCapture ? `原子区域选择：点选原子 · ${selectionKey} / Shift框选 · 拖动旋转 · Esc取消`
    : Boolean(props.fingertip?.dragEnabled) ? '指尖模式：Ctrl + 鼠标中键拖动原子 · 左拖旋转 · 中键平移 · Esc取消'
    : viewportEditingBlocked(props) ? '观察：拖动旋转 · 滚轮缩放'
    : props.structureLocked ? '观察：左拖旋转 · 中键平移 · 滚轮缩放'
    : `左拖旋转 · 中键平移 · 滚轮缩放 · ${selectionKey}框选 · Shift选区 · Alt片段`;
  const gridCaptureStatus = gridCapturePresentation ? `取样参考原子 · ${gridCapturePresentation.atomIds.length} 个原子` : undefined;
  const footerHelpText = gridCaptureStatus ? `${gridCaptureStatus} · ${helpText}` : helpText;
  const bounds = viewportBondRopeBounds(Boolean(ropeDrawing||box), hitSurface.current);
  const {summaryFormula,summaryMass}=useMemo(()=>({summaryFormula:molecularFormula(stableCompositionAtoms.current),summaryMass:molecularMass(stableCompositionAtoms.current)}),[compositionKey]);
  // Clearing current results updates an existing label without another move.
  const resultBond=props.readOnly&&hoverAtomLabel?.bondPick?resultBondHover(hoverAtomLabel.bondPick,props.resultBondValues??[]):null;
  const hoveredAnalysisAtom=props.readOnly&&hoverAtomLabel?.atomId?(props.resultAtomLabels?.find(row=>row.atomId===hoverAtomLabel.atomId)?.label??props.atomScalarValues?.find(row=>model.draft.structure.atoms[row.atomIndex]?.id===hoverAtomLabel.atomId)?.label):undefined;
  const hoverMeasurementStructure = !vibrationAnimationFor(props.displayAtoms) && props.displayAtoms && props.displayAtoms.length === model.draft.structure.atoms.length
    ? { ...model.draft.structure, atoms: props.displayAtoms }
    : model.draft.structure;
  const hoverLabel = hoverAtomLabel?.auxiliaryId&&hoverAtomLabel.bondPick ? [hoverBondLength(hoverMeasurementStructure,hoverAtomLabel.bondPick),'辅助关系 0.5'].filter(Boolean).join('\n') : hoverAtomLabel?.bondPick ? props.readOnly&&props.resultBondValues!==undefined ? resultBondHoverText(hoverAtomLabel.bondPick,props.resultBondValues??[])??[hoverBondLength(hoverMeasurementStructure,hoverAtomLabel.bondPick),resultBond].filter(Boolean).join(' · ') : hoverBondLabel(hoverMeasurementStructure, hoverAtomLabel.bondPick, bondOrders) : hoverAtomLabel?.atomId ? hoveredAnalysisAtom??atomHoverLabel(model.draft.structure.atoms, hoverAtomLabel.atomId, props.atomScalarValues) : hoverAtomLabel?.label;
  // atomHoverLabel's first line is its existing C1 identity. Keep its scientific
  // body and let the common formatter supply the same 1C header as fixed/PNG.
  const gridHoverAtom=hoverAtomLabel?.atomId?gridViewportAtomIdentity(hoverAtomLabel.atomId):undefined;
  const gridHoverSource=gridHoverAtom&&scene?.structures?.find(row=>row.materialId===gridHoverAtom.materialId&&row.sourceRevision===gridHoverAtom.sourceRevision);
  const gridHoverLabel=gridHoverSource&&gridHoverAtom
    ?`${gridHoverSource.name} · ${gridHoverSource.structure.atoms.find(atom=>atom.id===gridHoverAtom.atomId)?.element??''}${gridHoverAtom.sourceIndex}` : undefined;
  const completeHoverLabel=gridHoverLabel??(hoverAtomLabel?.readOnlyImage?hoverLabel:hoverAtomLabel?.atomId?resultTargetLabel(model.draft.structure,[hoverAtomLabel.atomId],hoveredAnalysisAtom??(hoverLabel?.split('\n').slice(1).join('\n')??'')):hoverLabel?.split('\n').filter(line=>/\d/.test(line)&&!/(未知|配位|辅助关系)/.test(line)).map(line=>line.replace(/（来源）|（聚合）|^原子对键级\s*/g,'')).join('\n'));
  const hoverPresentation=hoverAtomLabel&&completeHoverLabel?resultLabelPresentation(completeHoverLabel,hoverAtomLabel,'center',display.fontSize):null;
  const visibleResultLabels:ResultLabelItem[]=[];
  if(props.active!==false&&surfaceLabels.layer===props.surfaceExtrema&&props.surfaceExtrema?.documentId===model.id&&props.surfaceExtrema.geometryRevision===model.revision)visibleResultLabels.push(...surfaceLabels.items);
  if(props.readOnly&&resultAtomLabels.documentId===model.id&&resultAtomLabels.revision===model.revision&&resultAtomLabels.values===props.resultAtomLabels)
    for(const row of resultAtomLabels.rows)visibleResultLabels.push({id:resultLabelTargetKey('atom',[row.atomId]),presentation:resultLabelPresentation(resultTargetLabel(model.draft.structure,[row.atomId],row.label)??row.label,row,'top-left',display.fontSize),target:{x:row.x-13,y:row.y-15},attributes:{'data-testid':'result-atom-contribution','data-atom-id':row.atomId}});
  if(resultProjectionCurrent)for(const row of recordLabels.filter(row=>row.analysis&&resultPresentation.records.some(record=>record.id===row.record.id))){
    const body=resultMeasurementValueLabel(row.record,row.valueLabel,props.resultBondValues),text=resultTargetLabel(model.draft.structure,row.record.atomIds,body)??body;
    visibleResultLabels.push({id:resultLabelTargetKey('pair',row.record.atomIds),presentation:resultLabelPresentation(text,row,'center',display.fontSize),bond:true,target:{x:row.x,y:row.y},attributes:{'data-testid':'model-measurement-record','data-measurement-record-id':row.record.id,'data-analysis-record':'true','data-mode':row.record.mode,'aria-label':row.detail+' · '+text}});
  }
  if(props.readOnly&&(props.resultBondLabels||!!props.resultHighlights?.bondPairs.length)&&resultBondLabels.documentId===model.id&&resultBondLabels.revision===model.revision&&resultBondLabels.values===props.resultBondValues)
    for(const row of resultBondLabels.rows)visibleResultLabels.push({id:resultLabelTargetKey('pair',row.atomIds),presentation:resultLabelPresentation(resultTargetLabel(model.draft.structure,row.atomIds,row.valueLabel)??row.valueLabel,row,'center',display.fontSize),bond:true,target:{x:row.x,y:row.y},attributes:{'data-testid':'result-bond-label','data-atom-ids':JSON.stringify(row.atomIds),'aria-label':row.valueLabel,title:row.label}});
  const visibleLabels=mergeResultLabelItems(visibleResultLabels);
  const pointerTargetKey=hoverAtomLabel?.atomId?resultLabelTargetKey('atom',[hoverAtomLabel.atomId]):hoverAtomLabel?.bondPick&&!hoverAtomLabel.bondPick.image?.some(Boolean)?resultLabelTargetKey('pair',hoverAtomLabel.bondPick.atomIds):'pointer';
  // Keep fixed scientific labels in place. A temporary pointer label uses the
  // same measured box and edge avoidance without displacing those fixed slots.
  const pointerLabels:ResultLabelItem[]=props.active!==false&&hoverPresentation&&!visibleLabels.some(item=>item.id===pointerTargetKey)?[{id:pointerTargetKey,presentation:hoverPresentation,bond:hoverAtomLabel?.bond,attributes:{'data-testid':hoverAtomLabel?.bond?'model-hover-bond':'model-hover-atom',style:{textAlign:'center'}}}]:[];
  const legendRegionSelect=useRef(selectAssignmentRegion);legendRegionSelect.current=selectAssignmentRegion;
  const onLegendRegionSelect=useCallback((region:AssignmentDisplayRegion)=>legendRegionSelect.current(region),[]);
  const hasInactiveFreeze=Boolean(props.stateMarkers?.some(marker=>marker.kind==='freeze'&&marker.inactive));
  const legendNode=useMemo(()=><CompactModelLegend sourceDocumentId={model.id} hasInactiveFreeze={hasInactiveFreeze} visible={hasLegend} compact={narrowLegend} elements={elementLegend} regions={assignmentRegions} onRegionSelect={assignmentInteractionDisabled ? undefined : onLegendRegionSelect} fontSize={display.fontSize} expanded={props.legendExpanded} onExpandedChange={props.onLegendExpandedChange} />,
    [model.id,hasInactiveFreeze,hasLegend,narrowLegend,elementLegend,assignmentRegions,assignmentInteractionDisabled,onLegendRegionSelect,display.fontSize,props.legendExpanded,props.onLegendExpandedChange]);
  useLayoutEffect(()=>{props.onLegendSurfaceChange?.(legendNode);},[props.onLegendSurfaceChange,legendNode]);
  return <section ref={viewportElement} className="model-viewport" data-testid="model-viewport" data-document-id={model.id} data-capture-kind={props.captureRequest?.kind??''} data-capture-purpose={props.captureRequest?.purpose??''} data-color-mode={display.colorMode} data-region-highlights={display.regionHighlights} data-has-legend={hasLegend} data-legend-layout="attached" data-viewport-narrow={narrowLegend} data-ready={ready} data-active={props.active !== false} data-read-only={Boolean(props.readOnly || props.viewTransform)} data-multiframe-count={props.multiframeDisplay?.frameCount??0} data-multiframe-atom-instances={props.multiframeDisplay?.atomInstances??0} data-multiframe-fit={props.multiframeDisplay?.fitKind??''} data-sampling-sphere-radius={props.samplingSphere?.radiusAngstrom??''} aria-label="桌面三维建模视口">
    <div className="model-viewport-stage">
      <div className="model-viewport-canvas" ref={recoveryFront} aria-hidden="true" />
      <div className="model-viewport-canvas" ref={container} data-testid="model-render-canvas" />
      {ready&&props.active!==false&&props.cellEditorDraft&&adapter.current&&<CellEditorOverlay draft={props.cellEditorDraft} cellGuides={props.cellGuides} fontSize={display.fontSize} project={adapter.current.project} viewport={container.current} projectionChannel={overlayChannel}/>}
      {ready&&props.active!==false&&!props.cellEditorDraft&&(props.cellGuides||display.cell)&&model.draft.structure.cell&&adapter.current&&<ReadOnlyCellOverlay cell={model.draft.structure.cell} cellGuides={props.cellGuides} documentId={model.id} fontSize={display.fontSize} project={adapter.current.project} viewport={container.current} projectionChannel={overlayChannel}/>}
      {ready&&props.active!==false&&props.samplingSphereDraft&&props.onSamplingSphereRadiusChange&&adapter.current&&<SamplingSphereOverlay draft={props.samplingSphereDraft} project={adapter.current.project} projectSphere={adapter.current.projectSphere} viewport={container.current} projectionChannel={overlayChannel} onRadiusChange={props.onSamplingSphereRadiusChange}/>}
      {ready&&scene&&adapter.current&&<GridViewOverlay scene={scene} adapter={adapter.current} viewport={container.current}/>}
      <div ref={hitSurface} tabIndex={-1} className="model-viewport-interaction" data-testid="model-interaction-surface" data-vibration-playing={vibrating||undefined} data-fingertip-ready={(Boolean(props.fingertip?.dragEnabled) && !fingertipDragging && Boolean(hoverAtomLabel?.atomId && !fingertipFrozen.includes(hoverAtomLabel.atomId))) || undefined} data-gesture={fingertipDragging ? 'fingertip' : bondRope.current ? 'bond-rope' : moving ?? 'none'} data-element={interaction.element ?? ''} onPointerDown={event => { invalidateRectCaches(); down(event); }} onPointerMove={move} onPointerUp={event => { if (fingertipDrag.finish(event.pointerId, 'release')) return; if (bondRope.current?.pointerId === event.pointerId) { flushMove(event);finishRope(true, event); } else if (gesture.current?.pointerId === event.pointerId) { flushMove(event); finish(true, event); } }} onPointerCancel={event => { if (!fingertipDrag.finish(event.pointerId) && !fingertipDrag.pointer.current) { finishRope(false); finish(false); } }} onLostPointerCapture={event => { if (!fingertipDrag.finish(event.pointerId) && !fingertipDrag.pointer.current) { finishRope(false); finish(false); } }} onPointerLeave={() => { if (!gesture.current && !bondRope.current) { cancelPendingMove();setCursor(null); updateHover(null); } }} onContextMenu={event => event.preventDefault()}>
        {ready && props.active !== false && Boolean(props.fingertip?.dragEnabled) && !fingertipDragging && (
          <div className="fingertip-viewport-guide" data-testid="fingertip-viewport-guide" role="status">
            指尖模式已开启 · 对准原子按 <kbd>Ctrl</kbd> + <kbd>鼠标中键</kbd> 拖动
          </div>
        )}
        {ready && props.active !== false && props.fingertip && adapter.current && hitSurface.current
          && (fingertipPresentedDocId === model.id || fingertipPresented.current?.documentId === model.id) && fingertipPresented.current?.documentId === model.id && <CanvasOverlay key={fingertipOwner}
            options={props.fingertip} adapter={adapter.current} viewport={hitSurface.current} structure={fingertipPresented.current.structure}
            getStructure={() => fingertipPresented.current?.documentId === model.id ? fingertipPresented.current.structure : model.draft.structure}
            atomRadius={element => adapter.current?.atomRadius(element, display) ?? 0}
            editable={fingertipCanvasAvailable(props) && !props.temporaryPointerMode && !interaction.box}
            native3D={Boolean(adapter.current?.updateFingertipScene)}
            canInteract={() => fingertipCanvasAvailable(latest.current) && !pointerMode(latest.current) && !latest.current.interaction.box
              && adapter.current?.presentationReady?.() !== false}
            busy={Boolean(moving || ropeDrawing || fingertipDragging)} projectionVersion={overlayChannel.get()} projectionChannel={overlayChannel}
            onGesture={owned => { fingertipObjectPointer.current = owned; if (owned) { cancelPendingMove(); updateHover(null); } }}
            onLiveGeometryPreview={(draft, visualLengths) => { fingertipLivePreview.current = { draft, visualLengths }; syncFingertipWebGL(); }}
            onError={report} drag={fingertipDrag.presentation} />}
        {ropeDrawing && bounds && <svg className="model-bond-rope" data-testid="model-bond-rope" data-source-atom-id={ropeDrawing.atomId} data-target-atom-id={ropeDrawing.targetAtomId ?? ''}><line x1={ropeDrawing.start.x - bounds.left} y1={ropeDrawing.start.y - bounds.top} x2={ropeDrawing.end.x - bounds.left} y2={ropeDrawing.end.y - bounds.top}/></svg>}
        {box && bounds && <div className="model-selection-box" data-testid="model-selection-box" style={{ left: Math.min(box.start.x, box.end.x) - bounds.left, top: Math.min(box.start.y, box.end.y) - bounds.top, width: Math.abs(box.end.x - box.start.x), height: Math.abs(box.end.y - box.start.y) }} />}
        {!viewportEditingBlocked(props) && props.active !== false && !props.structureLocked && !props.measurement?.mode && !props.temporaryPointerMode && !interaction.box && !hoverAtomLabel && !ropeDrawing && cursor && (interaction.element || props.persistentTool) && <span className="model-element-cursor" data-testid="model-element-cursor" style={{ left: cursor.x + 15, top: cursor.y + 15 }}>{props.persistentTool === 'hydrogen' ? '加H' : props.persistentTool === 'delete' ? '删除' : props.persistentTool === 'fragment' ? props.fragmentTool?.templateId ?? '片段' : interaction.element}</span>}
        <ResultLabelLayer items={[...visibleLabels,...pointerLabels]} surface={hitSurface}/>
        {props.readOnly&&props.resultBondColor&&<svg className="result-analysis-colors" aria-hidden="true" style={{position:'absolute',inset:0,width:'100%',height:'100%',pointerEvents:'none'}}>{resultBondColors.map(row=><line key={JSON.stringify(row.atomIds)} x1={row.x1} y1={row.y1} x2={row.x2} y2={row.y2} stroke={row.color} strokeWidth={4} opacity=".85"/>)}</svg>}
        {scene?.colorbar
          ? <AnalysisColorbarOverlay colorbar={scene.colorbar} onLayoutChange={scene.onColorbarLayoutChange} contextKey={scene.contextKey}/>
          : props.readOnly&&props.resultColorbar&&<AnalysisColorbarOverlay colorbar={props.resultColorbar} onLayoutChange={props.onResultColorbarLayoutChange} contextKey={`${model.id}:${model.revision}:${props.resultColorbarOwnerKey??''}`}/>}
        <AssignmentBadges badges={currentAssignmentBadges} onRegionSelect={selectAssignmentRegion} contextKey={`${model.id}:${assignmentActivation.current.epoch}:${model.revision}`} selectedRegionKey={selectedAssignment && assignmentDisplayKey(selectedAssignment)} disabled={assignmentInteractionDisabled} fontSize={display.fontSize} />
        {stateMarkerLabels.filter(marker=>!marker.id.startsWith('result-')||resultProjectionCurrent&&resultPresentation.markers.some(current=>current.id===marker.id)).map(marker => <button key={marker.id} type="button" className="model-state-marker" data-testid={marker.id.startsWith('result-atom:')?'result-highlight-atom':marker.id.startsWith('result-coordinate:')?'result-highlight-bond':'model-state-marker'} data-analysis-marker={marker.id.startsWith('result-')?true:undefined} data-state-marker-id={marker.id} data-state-kind={marker.kind} data-freeze-state={marker.kind==='freeze'?marker.inactive?'inactive':'applied':undefined} data-coordinate-id={marker.coordinateId} data-removable={marker.removable !== false} aria-disabled={marker.removable === false&&!(props.analysisAtomCapture?.kind==='coordinate'&&marker.atomIds.length>1)} aria-label={marker.label ?? marker.kind} title={marker.label} style={{ left: marker.x, top: marker.y,pointerEvents:props.analysisAtomCapture&&(props.analysisAtomCapture.kind!=='coordinate'||marker.atomIds.length<2)?'none':undefined }} onPointerDown={event => beginOverlayPress(event, marker.id, marker)} onPointerMove={moveOverlayPress} onPointerUp={event => endOverlayPress(event, marker.id, () => removeStateMarker(marker))} onPointerCancel={cancelOverlayPress} onLostPointerCapture={cancelOverlayPress} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event=>{event.stopPropagation();const p=latest.current,capture=p.analysisAtomCapture;if(p.active!==false&&capture?.kind==='coordinate'&&marker.atomIds.length>1)try{capture.assertCurrent();captureCoordinate(capture,marker.atomIds,marker.images);}catch(cause){report(cause);}}} onPointerEnter={() => { updateHover(null); latest.current.onStateMarkerHover?.(marker); }} onPointerLeave={() => latest.current.onStateMarkerHover?.(null)} onFocus={() => latest.current.onStateMarkerHover?.(marker)} onBlur={() => latest.current.onStateMarkerHover?.(null)}>{marker.kind === 'freeze' ? <FreezeStateIcon inactive={marker.inactive}/> : <span aria-hidden="true">{marker.kind === 'selection' ? '✓' : 'S'}</span>}<span className="model-state-marker-detail">{marker.label ?? (marker.kind === 'selection' ? '选区' : marker.kind === 'freeze' ? '冻结' : '扫描')}</span></button>)}
        {recordLabels.filter(row=>!row.analysis).map(({ record, valueLabel, displayLabel, detail, x, y }) => {
          if(record.readOnly)return <output key={record.id} className="model-measurement-record model-coordinate-annotation" data-testid="model-measurement-record" data-measurement-record-id={record.id} data-coordinate-readonly="true" data-mode={record.mode}
            title={detail} aria-label={detail} style={{left:x,top:y,color:record.color,fontSize:display.fontSize}}>{displayLabel??valueLabel}</output>;
          const selected=!props.captureRequest&&!props.analysisAtomCapture&&(props.measurementEditorRecordId===record.id||model.selection.coordinateIds?.includes(record.id));
          return <button key={record.id} type="button"
          className={`model-measurement-record${selected?' model-coordinate-selected':''}`}
          data-testid="model-measurement-record" data-measurement-record-id={record.id} data-coordinate-id={record.id}
          data-coordinate-selected={selected?'true':'false'} data-mode={record.mode}
          aria-label={detail} aria-pressed={props.measurement?.activeRecordId === record.id}
          title={detail + (props.captureRequest ? ' · 点击用于当前输入选择' : props.readOnly || props.viewTransform ? '' : ' · 点击选择和编辑；F冻结；滚轮调整实际几何')}
          style={{left:x,top:y,color:record.color,fontSize:display.fontSize,pointerEvents:props.analysisAtomCapture&&props.analysisAtomCapture.kind!=='coordinate'?'none':undefined}}
          onPointerDown={event => beginOverlayPress(event, `measurement:${record.id}`,{id:record.id,kind:'selection',coordinateId:record.id,atomIds:record.atomIds})}
          onPointerMove={moveOverlayPress} onPointerUp={event => endOverlayPress(event, `measurement:${record.id}`, () => latest.current.onMeasurementRecordDelete?.(record.id))}
          onPointerCancel={cancelOverlayPress} onLostPointerCapture={cancelOverlayPress} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
          onPointerEnter={() => { const p=latest.current;if(p.active!==false){updateHover(null);if(coordinateSelectionObjects(p.document).some(object=>object.id===record.id))p.onHover({kind:'coordinate',coordinateId:record.id});p.onMeasurementRecordHover?.(record);} }}
          onPointerLeave={() => {updateHover(null);latest.current.onMeasurementRecordHover?.(null);}}
          onFocus={() => {const p=latest.current;if(p.active!==false){if(coordinateSelectionObjects(p.document).some(object=>object.id===record.id))p.onHover({kind:'coordinate',coordinateId:record.id});p.onMeasurementRecordHover?.(record);}}}
          onBlur={() => {updateHover(null);latest.current.onMeasurementRecordHover?.(null);}}
          onClick={event => {
            event.stopPropagation();const p=latest.current;
            if(p.analysisAtomCapture){if(p.active!==false&&p.analysisAtomCapture.kind==='coordinate')try{p.analysisAtomCapture.assertCurrent();captureCoordinate(p.analysisAtomCapture,record.atomIds,record.images);}catch(error){report(error);}return;}
            if(!consumeOverlayClick(`measurement:${record.id}`,event.detail))return;
            if(p.active===false||viewportEditingBlocked(p)||p.analysisAtomCapture||p.structureLocked||p.temporaryPointerMode||p.interaction.box||(!p.captureRequest&&(pointerMode(p)||p.observationTool==='box'))||bondRope.current||p.persistentTool==='delete')return;
            try{
              if(p.captureRequest&&p.captureRequest.kind!=='atoms'&&(p.captureRequest.kind==='coordinate'||p.captureRequest.kind===(record.mode==='distance'?'B':record.mode==='angle'?'A':'D'))){p.onCaptureBox?.([...record.atomIds],record.images?structuredClone(record.images):undefined);return;}
              if(p.onMeasurementRecordSelect)p.onMeasurementRecordSelect(record);
              else if(!p.captureRequest&&coordinateSelectionObjects(p.document).some(object=>object.id===record.id))p.onSelection(selectionWithCoordinateState(p.document.selection,[record.id],p.document.selection.coordinateIds?.includes(record.id)?'select-remove':'select-add'));
            }catch(error){report(error);}
          }}>{displayLabel??valueLabel}</button>;})}
        {transientLabel && <output className="model-measurement model-measurement-scalar" data-testid="model-measurement" title={transientLabel.detail} aria-label={transientLabel.detail} style={{ left: transientLabel.x, top: transientLabel.y, fontSize:display.fontSize }}><span className="model-visually-hidden">{transientLabel.label}</span>{transientLabel.valueLabel}</output>}
        {captureMarkers.map(marker => {
          const ordered = Boolean(gridCapturePresentation) || props.analysisAtomCapture?.kind !== 'atoms' || props.analysisAtomCapture.orderedAtoms;
          return <span key={marker.ordinal + ':' + marker.atomId} data-testid="model-capture-marker" data-atom-id={marker.atomId} aria-label={ordered ? `选取顺序 ${marker.ordinal}` : '本次选择'} style={{position:'absolute',pointerEvents:'none',zIndex:5,left:marker.x+12,top:marker.y+8,color:'#946b00',font:`600 ${display.fontSize}px system-ui`}}>{ordered ? marker.ordinal : '✓'}</span>;
        })}
      </div>
      {!model.draft.structure.atoms.length && ready && !scene?.fields?.length && !props.fingertip?.walls?.length && !props.fingertip?.arrows?.length && <div className="model-empty-hint">{viewportEmptyHint(props.readOnly)}</div>}
      {!ready && !failure && <div className="model-empty-hint">正在载入三维视口…</div>}
      <DismissibleNotice identity={failure} className="model-viewport-error" data-error-kind={failure?.kind}>{failure?.message}{failure?.kind==='context'&&<button type="button" style={{pointerEvents:'auto'}} onClick={()=>requestContextRecovery.current?.(true)}>重试绘制</button>}</DismissibleNotice>
      {scene&&<DismissibleNotice identity={scene.contextKey} className="model-viewport-error" data-testid="grid-view-render-notice">{gridNotice}</DismissibleNotice>}
      {display.stereochemistry&&cipWarning&&cipWarning.documentId===model.id&&cipWarning.structure.atoms===model.draft.structure.atoms&&cipWarning.structure.bonds===model.draft.structure.bonds&&cipWarning.structure.bondPerceptionIssues===model.draft.structure.bondPerceptionIssues&&cipWarning.projected===props.cipStructure&&<div className="model-stereochemistry-warning" data-testid="model-stereochemistry-warning"><details><summary aria-label={cipWarning.partial?'部分立体化学标注失败':'立体化学标注失败'} title="立体化学标注">⚠</summary><div><strong>{cipWarning.partial?'部分立体化学标注失败':'立体化学标注失败'}</strong><pre>{cipWarning.reason}</pre><button type="button" onClick={()=>adapter.current?.retryCip?.()}>重试标注</button></div></details><button type="button" aria-label="关闭立体化学标注警告" onClick={()=>{dismissedCipWarnings.current.add(cipWarning.identity);setCipWarning(null);}}>×</button></div>}
      {props.captureRequest && <output className="model-capture-status" data-testid="model-capture-status">输入选择 · {props.captureRequest.kind} · {(props.captureAtomIds ?? []).length} 个原子</output>}
      {props.analysisAtomCapture && !gridCaptureStatus && <output className="model-capture-status" data-testid="analysis-atom-capture-status">{props.analysisAtomCapture.kind === 'coordinate' ? '有序内坐标选择' : '原子区域选择'} · {props.analysisAtomCapture.atomIds.length} 个原子</output>}
      {props.multiframeDisplay && !props.analysisAtomCapture && <output className="model-capture-status" data-testid="multiframe-display-status">叠合 {props.multiframeDisplay.frameCount} 帧 · {props.multiframeDisplay.atomInstances} 原子实例{multiframeDisplayDiagnostics(props.multiframeDisplay).map(text => ' · '+text)}</output>}
      {props.showAxes && axes.length > 0 && <PhysicalAxesOverlay axes={axes} display={display}/>}
      <div className="model-metadata-overlay model-metadata-inline" data-testid="model-metadata-overlay" aria-label="分子结构信息"><span aria-label={'化学式 '+summaryFormula}>{summaryFormula.split(/(\d+)/).map((part,index)=>/^\d+$/.test(part)?<sub key={index}>{part}</sub>:part)}</span><span data-testid="structure-atom-count">N={model.draft.structure.atoms.length}</span><span data-testid="structure-molecular-mass" title={summaryMass.unknownElements.length?'无标准原子量：'+summaryMass.unknownElements.join('、'):'分子量，单位 g/mol'}>M={summaryMass.value===null?'未知':summaryMass.value.toFixed(3)}</span></div>
      {!props.onLegendSurfaceChange&&legendNode}
    </div>
    <footer className="model-viewport-help" aria-label={footerHelpText} title={narrowLegend ? footerHelpText : undefined} tabIndex={narrowLegend ? 0 : undefined}>
      <span className="model-viewport-help-text">{gridCaptureStatus && <><output data-testid="analysis-atom-capture-status">{gridCaptureStatus}</output> · </>}{helpText}</span>
      <span className="model-viewport-unit">Å</span>
    </footer>
  </section>;
}
