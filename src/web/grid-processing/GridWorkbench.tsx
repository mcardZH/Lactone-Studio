import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Crosshair, Layers, Plus, Trash2 } from 'lucide-react';
import { previewCubeRigidField } from '../../results/grid-processing/grid-rigid';
import { cubeDisplayStructure, gridFieldLegacyBondSource } from './grid-material-frame-bonds';
import { GridRigidControls, useGridRigidSelection } from './GridRigidControls';
import { defaultGridRigidSettings, type GridRigidSettings } from './grid-rigid-settings';
import { GRID_RIGID_ROLES } from './grid-rigid-roles';
import { builderVector } from '../../core/builder-geometry';
import type { Atom, Structure, Vector3 } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { subscribeAnalysisProjectState } from '../../projects/analysis-state';
import {
  annotateProjectCubeField, borrowProjectCubeField, isProjectCubeBookSaved, listProjectCubeFieldEntries, listProjectCubeFields,
  getProjectCubeBookRevision, setProjectCubeBookSaved, subscribeProjectCubeBook,
  type ProjectCubeFieldEntry, type ProjectCubeFieldLease,
} from '../../projects/cube-field-registry';
import {
  getProjectCubeMaterialsRevision, listProjectCubeMaterials, renameProjectCubeMaterial,
  setProjectCubeMaterialSaveMode, subscribeProjectCubeMaterials, type ProjectCubeMaterialEntry,
} from '../../projects/cube-material-registry';
import { addPostprocessCubeField, listPostprocessCubeFields, type PostprocessCubeFieldCandidate } from '../../projects/postprocess-cube-fields';
import { CubeReadError } from '../../results/cube-reader';
import { convertGridPosition, resolveCubeGridPeriodicity, rotateCubeGridPeriodicity, type CubeGridRegistration } from '../../results/grid-processing/grid-geometry';
import { fitGridLine, fitGridPlane, gridAverageDimensions, gridAverageLayerIndex, planeThroughThreeGridPoints, type GridPlane, type GridSampleResult } from '../../results/grid-processing/sampling';
import { gridDirectionUsesAtoms, gridLineFromDirection, gridPlaneFromBond, gridPlaneRanges, isGridPrincipalDirection, resolveGridDirection, type GridGeometryAtom, type GridGeometryBond } from '../../results/grid-processing/sampling-geometry';
import type { ScientificSourceFile } from '../../results/input-file';
import type { PostprocessDocument } from '../../results/postprocess-document';
import type { SurfaceContext, SurfaceLengthUnit, SurfaceScalarField } from '../../results/surface-contracts';
import WorkspaceChoiceDialog from '../WorkspaceChoiceDialog';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsCardHeader, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsLayout, InputSettingsSection } from '../InputSettingsLayout';
import GridGeneration, { type GridGenerationProps } from './GridGeneration';
import { readGridGenerationCardRun, runGridGenerationCard, subscribeGridGenerationCardRuns } from './grid-generation-card';
import GridPlot from './GridPlot';
import { GridPlotHost } from './GridPlotHost';
import GridIntegralSummary from './GridIntegralSummary';
import GridSurfaceProperties from './GridSurfaceProperties';
import { GridAnalysisControls } from './GridAnalysisControls';
import { GridAnalysisResults } from './GridAnalysisResults';
import { gridCumulativeUsesAtoms, type GridAnalysisCaptureKey } from './grid-analysis-configuration';
import { gridAnalysisRegionGeometry, gridAnalysisTopologyGeometry, gridBasinMask, projectGridTopologyPaths } from './grid-analysis-geometry';
import { gridBasinColor } from './GridBasinSlicePlot';
import { useGridAnalysisSelection } from './useGridAnalysisSelection';
import type { GridSurfaceExtremum, GridSurfaceInterval } from '../modeling/render/grid-surface-statistics';
import { publishGridViewportMcpResult } from '../mcp/grid-viewport-mcp-results';
import { forgetGridCameraFocus, gridCameraFocus, requestGridCameraFocus, subscribeGridCameraFocus } from './grid-camera-focus';
import { exportSavedCube } from '../results/export-saved-cube';
import { analysisColorbarGradient, analysisColorbarValues, type AnalysisColorbar } from '../results/analysis-display';
import type { AnalysisColorbarLayout } from '../results/analysis-colorbar-layout';
import { createGridPlotSampler, type GridPlotSampler } from './GridPlotSampling';
import { gridPlaneLayerStep, gridThicknessLayerStep } from './grid-sampling-drag';
import { gridMappingColorbar, gridPlaneCorners, gridPointAngstrom, gridRangeViewAxes, groupGridRanges, type GridViewportAtomIdentity, type GridViewportDragPhase, type GridViewportMaterialStructure, type GridViewportScene, type GridViewportViewResult } from './grid-view';
import { useGridBoundsVisibility } from './grid-view-settings';
import {
  assertGridProject, createGridWorkbenchCard, defaultGridMappingAppearance, editGridLineDefinition, editGridPlaneDefinition,
  emptyGridWorkbenchState, getGridWorkbenchRevision, getGridWorkbenchState, gridCardFieldIds, gridCardNames, gridLineRange, gridProjectGeneration, gridWorkbenchKinds,
  isRetiredGridKind, selectGridWorkbenchCard, selectGridWorkbenchMaterial, setGridWorkbenchMaterialVisible, setGridLinePlaneSource, setGridWorkbenchCardOverlay,
  gridMappedColors, readResidentGridWorkbenchState, subscribeGridWorkbenchState, updateGridWorkbenchCard,
  type GridDefinitionSource, type GridLine, type GridLineDefinition, type GridPlaneDefinition, type GridSamplingRange,
  type GridWorkbenchCard, type GridWorkbenchCardPatch, type GridWorkbenchState,
} from './grid-workbench-state';
import {
  gridCartesianFrameIssue, gridSampleRequest, gridWorkbenchPeriodicity, isGridSampleCard, isGridQuantitativeCard, projectGridSliceAtoms,
  applyGridWorkbenchRigidTransform, fitGridWorkbenchRigid, isGridViewCard, positionedGridField, readGridWorkbenchResult, readResidentGridWorkbenchResult, registerGridWorkbenchPlacement, runGridWorkbenchCard, waitForGridWorkbenchCardIdle, type GridWorkbenchResult,
} from './grid-workbench-actions';
import { GridChoice, GridFieldChoice, GridLineEditor, GridOperationEditor, GridPlaneEditor, GridSampleOptions, GridSamplingWindow, GridText, GridViewOptions, gridAxisPlanes, gridLineSelectionApply, gridPlaneSelectionApply } from './GridWorkbenchControls';
import { reconcileGridFieldLeases, type GridFieldLeasePool } from './grid-workbench-field-leases';
import GridMaterialLibrary, { GridMaterialListDialog, GridMaterialDeleteDialog, materialKindLabel } from './GridMaterialLibrary';
import GridRegistrationDialog, { type GridPlacementDraft } from './GridRegistrationDialog';
import { useGridAlignmentCapture } from './grid-alignment-capture';
import { useGridMaterialGeometry } from './useGridMaterialGeometry';
import { captureGridDeletion, deleteGridWorkbenchAfterSettlement, type GridDeletionConfirmation } from './grid-workbench-card-lifecycle';
import { addGridProjectMaterialCandidate, importGridWorkbenchMaterialFile, type GridProjectMaterialCandidate } from './grid-workbench-material-actions';
import './grid-workbench.css';
import './grid-card-suite.css';

export interface GridWorkbenchProps {
  documentId?: string | null;
  structure?: Structure | null;
  geometryRevision?: number;
  contextKey?: string;
  configurationHost?: HTMLElement | null;
  resultHost?: HTMLElement | null;
  active: boolean;
  desktop?: DesktopBridge;
  document?: PostprocessDocument | null;
  sourceContext?: SurfaceContext | null;
  onSceneChange?(scene: GridViewportScene | undefined): void;
  displayMaterial?(material: GridViewportMaterialStructure): GridViewportMaterialStructure;
  incomingFiles?: readonly ScientificSourceFile[];
  onIncomingFilesTaken?(): void;
  projectMaterialCandidates?: readonly GridProjectMaterialCandidate[];
}
type Feedback = { message: string; error?: boolean };
type GridResultRead = { generation: number; id: string } & ({ value: GridWorkbenchResult } | { error: string });
type InputLease = { file: ScientificSourceFile; release(): void };
type GeometryPreview = { cardId:string; plane?:GridPlane; line?:GridLine; thickness?:GridSamplingRange };
type Capture = { requestId: string; cardId: string; context: string; atoms: readonly string[]; text:string; kind:'atoms'|'bond'|'direction'; bondId?:string };
type GridPreviewSession = {cardId:string; scope:string; firstRevision:number};
const isGridLiveCard = (card:GridWorkbenchCard) => !isRetiredGridKind(card.kind)&&card.kind!=='generate'&&card.kind!=='rigid';
type GeometryUndo = {kind:'plane';row:GridPlaneDefinition} | {kind:'line';row:GridLineDefinition} | {kind:'thickness';value:GridSamplingRange};
const {add,sub,scale} = builderVector;
const atomPosition = (atom:Atom):Vector3 => [atom.x,atom.y,atom.z];
const atomId = (atom:Atom,index:number) => atom.id ?? String(index+1);
function captureAtomNumbers(atoms:readonly Atom[], ids:readonly string[]) {
  const numbers=new Map(atoms.map((atom,index)=>[atomId(atom,index),atom.sourceIndex??index+1]));
  return ids.flatMap(id=>numbers.has(id)?[numbers.get(id)!]:[]).join(', ');
}
function captureBondIds(bonds:readonly GridGeometryBond[], ids:readonly string[], image?:readonly number[]) {
  if (ids.length!==2) return [];
  return bonds.filter(bond=>{
    const [start,end,periodicImage]=JSON.parse(bond.id) as [string,string,string];
    const forward=start===ids[0]&&end===ids[1], reverse=start===ids[1]&&end===ids[0];
    if (!forward&&!reverse) return false;
    if (!image) return true;
    const offset=periodicImage?periodicImage.split(',').map(Number):[0,0,0];
    return offset.every((value,index)=>(forward?value:-value)===image[index]);
  });
}
function sameGeometryOwner(left:GridDefinitionSource, right:GridDefinitionSource) {
  return left.materialId === right.materialId && left.documentId === right.documentId
    && left.sourceRevision === right.sourceRevision && (left.frameIndex ?? null) === (right.frameIndex ?? null);
}
function structureGeometry(structure?:Structure | null) {
  const atoms = structure?.atoms ?? [];
  const indexed = atoms.map((atom,i) => ({ id:atomId(atom,i),
    label:atom.element + (atom.sourceIndex ?? i + 1), position:atomPosition(atom) }));
  const bonds = (structure?.bonds ?? []).flatMap((bond):GridGeometryBond[] => {
    const left = indexed[bond.a], right = indexed[bond.b];
    if (!left || !right) return [];
    const end = [...right.position] as Vector3;
    if (bond.image && structure?.cell) for (let i=0;i<3;i++) for (let j=0;j<3;j++) end[j] += bond.image[i] * structure.cell.vectors[i][j];
    const image = bond.image?.join(',') ?? '';
    return [{id:JSON.stringify([left.id,right.id,image]),label:left.label+' – '+right.label,start:left.position,end}];
  });
  return { atoms:indexed as GridGeometryAtom[], bonds };
}
interface PlotSamplerOwner { sampler: GridPlotSampler; runs: number; detached: boolean }
const rangeColors = ['#14818a', '#c17257', '#666eb0', '#308260', '#9b7252', '#53778b'];
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';
const pretty = (value: number) => {
  if (!Number.isFinite(value)) return '';
  if (Math.abs(value) < 1e-5) return '0';
  return String(Number(value.toPrecision(6)));
};
const formatField = (entry?: ProjectCubeFieldEntry) => entry ? entry.alias + ' · ' + entry.name : '';
const colorFor = (entry: ProjectCubeFieldEntry) => rangeColors[(entry.index - 1) % rangeColors.length];
const emptyEntries: readonly ProjectCubeFieldEntry[] = [];
const emptyMaterials: readonly ProjectCubeMaterialEntry[] = [];
const emptyProjectCandidates: readonly GridProjectMaterialCandidate[] = [];
function atomNumbers(text: string) {
  const ids = text.trim().split(/[,，\s]+/).filter(Boolean).map(Number);
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) throw new Error('请选择不同的有效原子序号。');
  return ids;
}
function modelSelections(atoms: readonly Atom[], ids: readonly number[], source?: GridDefinitionSource) {
  const rows = source?.atoms?.length ? source.atoms.map(id => atoms.findIndex((atom,i) => atomId(atom,i) === id))
    : ids.map(id => atoms.findIndex((atom,i) => (atom.sourceIndex ?? i + 1) === id));
  if (rows.some(index => index < 0)) throw new Error('有选定原子在当前材料中不可用。');
  return { positions:rows.map(index => atomPosition(atoms[index])), ids:rows.map(index => atomId(atoms[index],index)) };
}
type GeometryOption = { id: string; name: string };
type GridCardPresentation = {
  overlayVisible?: boolean;
  fields: readonly ProjectCubeFieldEntry[];
  activeFieldIds: ReadonlySet<string>;
  canWrap?:boolean;
  plane?: GridPlaneDefinition;
  line?: GridLineDefinition;
  preview?: GeometryPreview;
  capturing: boolean;
  capturingBond?: boolean;
  capturingDirection?: boolean;
  captureAtomText?: string;
  allowCapture: boolean;
  planes?: readonly GeometryOption[];
  geometry?: ReturnType<typeof structureGeometry>;
  canUndo?: boolean;
  generationSource?: GridGenerationProps;
  mappingAutoRange?: readonly [number,number];
  colorbar?: AnalysisColorbar;
  coordinateIssue?: string;
};
type GridCardHandlers = {
  renderForm(card: GridWorkbenchCard, presentation: GridCardPresentation): ReactNode;
  overlay(card:GridWorkbenchCard, value:boolean):void;
  patch(card: GridWorkbenchCard, value: GridWorkbenchCardPatch): void;
  remove(card: GridWorkbenchCard): void;
  select(card: GridWorkbenchCard): void;
  run(card: GridWorkbenchCard): void;
  stop(card: GridWorkbenchCard): void;
  clear(id: string): void;
};

const GridCardRow = memo(function GridCardRow({ card, current, busy, feedback, handlers, ...presentation }: {
  card: GridWorkbenchCard; current: boolean; busy: boolean; feedback?: Feedback;
  handlers: { current: GridCardHandlers };
} & GridCardPresentation) {
  const bodyId = useId();
  const generationBusy = useSyncExternalStore(
    subscribeGridGenerationCardRuns,
    () => card.kind === 'generate' ? readGridGenerationCardRun(card.id) !== null : false,
    () => false,
  );
  const running = busy || generationBusy;
  const title = gridCardNames[card.kind];
  const expanded = current && card.open;
  const alias = (id?:string) => presentation.fields.find(row => row.id === id)?.alias;
  const input = card.kind === 'math' ? card.formula : card.kind === 'mapped'
    ? [alias(card.fieldId), alias(card.mappingId)].filter(Boolean).join(' / ') : alias(card.fieldId);
  const toggle = () => {
    if (expanded) handlers.current.patch(card, { open: false });
    else handlers.current.select(card);
  };
  return <div data-grid-card={card.id} data-editor-open={expanded || undefined}>
    <section
      className={'shared-input-card grid-task-card' + (current ? ' grid-card-current' : '') + (expanded ? '' : ' grid-card-folded') + (running ? ' is-compute-running' : '')}
      data-running={running || undefined}
      data-compute-state={running ? 'running' : undefined}
    >
      <InputSettingsCardHeader
        title={<button type="button" className="shared-input-card-toggle" aria-expanded={expanded} aria-controls={bodyId} onClick={toggle}>
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
          <span className="shared-input-card-title-text"><span className="grid-card-title">
            <strong>{title}</strong>
            {!expanded && input && <small aria-hidden="true" title={input}>{input}</small>}
          </span></span>
        </button>}
        actions={<>
          <button type="button" className="icon-button grid-icon-button" aria-label={'查看 ' + title} title={'定位到「' + title + '」'}
            aria-pressed={current} onClick={() => handlers.current.select(card)}><Crosshair size={15} aria-hidden="true"/></button>
          {card.result?.display && <button type="button" className="icon-button grid-icon-button" aria-label={'3D 叠加 ' + title}
            title="保留在 3D 叠加层" aria-pressed={presentation.overlayVisible??false}
            onClick={()=>handlers.current.overlay(card,!presentation.overlayVisible)}><Layers size={15} aria-hidden="true"/></button>}
          <button type="button" className="icon-button grid-icon-button" aria-label={'删除卡片 ' + title} title="永久删除卡片"
            onClick={() => handlers.current.remove(card)}><Trash2 size={15} aria-hidden="true"/></button>
        </>}
      />
      <div className="shared-input-card-body" id={bodyId} hidden={!expanded}>
        {!isRetiredGridKind(card.kind) && (expanded || card.kind === 'generate') && <div hidden={!expanded}>{handlers.current.renderForm(card, presentation)}</div>}
        {expanded && card.kind !== 'generate' && card.kind!=='rigid' && !isRetiredGridKind(card.kind) && <InputSettingsRow variant="actions" className="grid-run-row">
          {busy ? <><span role="status" className="opus-compute-state-pill" data-state="running">计算中…</span><InputSettingsAction onClick={() => handlers.current.stop(card)}>停止</InputSettingsAction></>
            : <InputSettingsAction variant="primary" ariaLabel={'执行 ' + title} disabled={card.kind==='math'&&!card.formula.trim()}
              onClick={() => handlers.current.run(card)}>
              {card.kind === 'math' || isGridQuantitativeCard(card) ? '计算' : isGridViewCard(card.kind) ? '绘制' : '取样'}
            </InputSettingsAction>}
        </InputSettingsRow>}
        {expanded && feedback && <DismissibleNotice identity={feedback.message} role={feedback.error?'alert':'status'}
          onDismiss={()=>handlers.current.clear(card.id)}>{feedback.message}</DismissibleNotice>}
      </div>
    </section>
  </div>;
});

function useGeometryOptions(definitions: readonly GeometryOption[]): readonly GeometryOption[] {
  const key = useMemo(() => JSON.stringify(definitions.map(({ id, name }) => ({ id, name }))), [definitions]);
  return useMemo(() => JSON.parse(key) as GeometryOption[], [key]);
}
export default function GridWorkbench(props: GridWorkbenchProps) {
  const { active, configurationHost, resultHost, documentId, geometryRevision, contextKey,
    structure, desktop, document: postprocess, sourceContext, onSceneChange, displayMaterial, incomingFiles, onIncomingFilesTaken,
    projectMaterialCandidates = emptyProjectCandidates } = props;
  const generation = useSyncExternalStore(subscribeAnalysisProjectState, gridProjectGeneration);
  const revision = useSyncExternalStore(subscribeGridWorkbenchState, getGridWorkbenchRevision);
  const bookRevision = useSyncExternalStore(subscribeProjectCubeBook, getProjectCubeBookRevision);
  const materialRevision = useSyncExternalStore(subscribeProjectCubeMaterials, getProjectCubeMaterialsRevision);
  const [materialBook, setMaterialBook] = useState<{generation:number; entries:readonly ProjectCubeMaterialEntry[]}>();
  const [recycleTarget, setRecycleTarget] = useState<GridDeletionConfirmation>();
  const [recycling, setRecycling] = useState(false);
  const [recycleError, setRecycleError] = useState('');
  const [addingProject, setAddingProject] = useState<ReadonlySet<string>>(new Set());
  const [addedProject, setAddedProject] = useState<ReadonlySet<string>>(new Set());
  const [projectFeedback, setProjectFeedback] = useState<Feedback>();
  const [loaded, setLoaded] = useState<{ generation: number; state: GridWorkbenchState }>();
  const [book, setBook] = useState<{ generation: number; entries: readonly ProjectCubeFieldEntry[]; saved: boolean }>();
  const [hiddenEntries, setHiddenEntries] = useState<{ generation: number; rows: readonly ProjectCubeFieldEntry[] }>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [cardFeedback, setCardFeedback] = useState<Record<string, Feedback>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const cardPickerId = useId();
  const [resultRead, setResultRead] = useState<GridResultRead>();
  const [resultRetry, setResultRetry] = useState(0);
  const [preview, setPreview] = useState<GeometryPreview>();
  const [previewData, setPreviewData] = useState<{ card: string; data: GridSampleResult }>();
  const [geometryUndo, setGeometryUndo] = useState<ReadonlyMap<string,GeometryUndo>>(new Map());
  const [capture, setCapture] = useState<Capture>();
  const captureRequest = useRef(0);
  const stopCapture = useCallback(() => {captureRequest.current++;setCapture(undefined);}, []);
  const [placement, setPlacement] = useState<GridPlacementDraft>();
  const [placementBusy, setPlacementBusy] = useState(false);
  const alignment=useGridAlignmentCapture({active,generation,makeStructure:cubeDisplayStructure,fieldColor:colorFor,onUse:selection=>{
    setPlacement(current=>current?.cardId===selection.cardId&&current[selection.side]===selection.fieldId
      ? {...current,[selection.side==='moving'?'movingAtoms':'targetAtoms']:selection.text,error:undefined} : current);
  }});
  useEffect(()=>{setPlacementBusy(false);setAdding(false);},[generation]);
  const [annotation, setAnnotation] = useState<{ entry: ProjectCubeFieldEntry; label: string; unit: string }>();
  const [available, setAvailable] = useState<readonly PostprocessCubeFieldCandidate[] | null>(null);
  const [unknown, setUnknown] = useState<InputLease[]>([]);
  const [coordinateUnit, setCoordinateUnit] = useState<SurfaceLengthUnit | ''>('');
  const [importing, setImporting] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const cameraFocus = useSyncExternalStore(subscribeGridCameraFocus, gridCameraFocus);
  const [leased, setLeased] = useState<{ generation: number; rows: Map<string, ProjectCubeFieldLease> }>();
  const [viewportResult, setViewportResult] = useState<GridViewportViewResult>();
  const [liveSession, setLiveSession] = useState<GridPreviewSession>();
  const [liveSettled, setLiveSettled] = useState(0);
  const liveUpdate = useRef<{work:AbortController; timer:ReturnType<typeof setTimeout>} | undefined>(undefined);
  const attemptedPreview = useRef<{session:GridPreviewSession; revision:number} | undefined>(undefined);
  const latestPreview = useRef<{session?:GridPreviewSession; revision?:number; busy?:boolean}>({});
  const pool = useRef<GridFieldLeasePool>(new Map());
  const plotSampler = useRef<PlotSamplerOwner | undefined>(undefined);
  const filePicker = useRef<HTMLInputElement>(null);
  const cardsRoot = useRef<HTMLDivElement>(null);
  const operations = useRef(new Map<string, AbortController>());
  const imports = useRef(new Map<AbortController, 'files' | 'export' | {sourceId: string}>());
  const sourceListRequest = useRef(0);
  const inputLeases = useRef(new Set<InputLease>());
  const consumed = useRef<readonly ScientificSourceFile[] | undefined>(undefined);
  const note = useCallback((message: string, error = false) => setFeedback({ message, error }), []);
  const report = useCallback((error: unknown) => { if (!isAbort(error)) note(errorMessage(error), true); }, [note]);
  const source = loaded?.generation === generation ? loaded : undefined;
  const sourceBook = book?.generation === generation ? book : undefined;
  // A result publication can retire the old payload before the async restore state updates.
  const state = readResidentGridWorkbenchState(generation) ?? source?.state ?? emptyGridWorkbenchState;
  const entries = sourceBook?.entries ?? emptyEntries;
  const materials = materialBook?.generation === generation ? materialBook.entries : emptyMaterials;
  const liveMaterials = useMemo(() => materials.filter(row => row.recycledAt === undefined && !row.deleted), [materials]);
  const focusedMaterial = liveMaterials.find(row => row.id === state.selectedMaterialId);
  const selected = state.cards.find(card => card.id === state.selectedId);
  const selectedId = selected?.id, selectedResult = selected?.result;
  const focusSerial = useRef(0);
  const [analysisPick,setAnalysisPick] = useState<{resultId:string; id:number; request:number}>();
  const [surfacePick,setSurfacePick] = useState<{analysisKey:string; interval?:GridSurfaceInterval; extremum?:GridSurfaceExtremum; request?:number}>();
  const previewScope = JSON.stringify([generation, documentId, contextKey]);
  const liveCard = active && liveSession &&
    liveSession.cardId === selectedId && liveSession.scope === previewScope ? liveSession : undefined;
  const previewRevision = liveCard ? selected?.revision : undefined;
  const previewBusy = !!liveCard && pending.has(liveCard.cardId);
  const resultRevision = selectedResult?.cardRevision;
  // Ready results can switch in the same render. Only restored, unread assets need I/O.
  const readyResult = selectedResult?.display ? undefined : readResidentGridWorkbenchResult(selected);
  const currentRead = resultRead?.generation === generation && resultRead.id === selectedResult?.id ? resultRead : undefined;
  const resultError = !readyResult && currentRead && 'error' in currentRead ? currentRead.error : undefined;
  const selectedPlane = state.planes.find(row => row.id === selected?.planeId);
  const selectedLine = state.lines.find(row => row.id === selected?.lineId);
  const fieldOptions = useMemo(() => {
    const rows = new Map(entries.map(entry => [entry.id, entry]));
    if (hiddenEntries?.generation === generation) for (const row of hiddenEntries.rows) if (!rows.has(row.id)) rows.set(row.id, row);
    return [...rows.values()].sort((a, b) => a.index - b.index);
  }, [entries, hiddenEntries, generation]);
  const activeFieldIds = useMemo(() => new Set(entries.map(row=>row.id)), [entries]);
  const display = selectedResult?.display;
  const visibleEntries = useMemo(() => fieldOptions.filter(entry => state.visibleMaterialIds.includes(entry.id)),
    [fieldOptions, state.visibleMaterialIds]);
  const cardFieldId = display?.fieldId ?? (selected?.kind==='math' ? selectedResult?.fieldId : selected?.kind==='rigid' ? selectedResult?.fieldId ?? selected.fieldId : selected?.fieldId ?? selectedResult?.fieldId);
  const referenceEntry = [cameraFocus?.materialId, focusedMaterial?.id, cardFieldId]
    .flatMap(id => fieldOptions.filter(entry => entry.id === id))[0];
  const focusId = cardFieldId ?? referenceEntry?.id ?? visibleEntries[0]?.id;
  const mappedDraft = selected?.kind === 'mapped' ? selected : undefined;
  const rigidCard = selected?.kind==='rigid' ? selected : undefined;
  const [rigidPreview,setRigidPreview] = useState<{cardId:string;revision:number;settings:GridRigidSettings}>();
  const rigidBase = useMemo(()=>rigidCard?.rigid ?? defaultGridRigidSettings(),[rigidCard?.rigid]);
  const rigidSettings = rigidCard && rigidPreview?.cardId===rigidCard.id && rigidPreview.revision===rigidCard.revision
    ? rigidPreview.settings : rigidBase;
  const overlayCards = useMemo(()=>state.cards.filter(card=>card.id!==selectedId && state.visibleCardIds?.includes(card.id) && card.result?.display),
    [state.cards,state.visibleCardIds,selectedId]);
  const ownLabelId = selected?.kind==='basin' ? selectedResult?.fieldIds?.[0] : undefined;
  const leaseKey = JSON.stringify([...new Set([focusId, referenceEntry?.id, focusedMaterial?.field?.id, display?.mappingId, mappedDraft?.fieldId, mappedDraft?.mappingId, ownLabelId,
    rigidCard?.fieldId,rigidCard?.mappingId,...overlayCards.flatMap(card=>[card.result?.display?.fieldId,card.result?.display?.mappingId]),
    ...visibleEntries.map(row => row.id)]
    .filter((id): id is string => Boolean(id)))].sort());
  const leaseMetadata = JSON.stringify((JSON.parse(leaseKey) as string[]).map(id => {
    const row = fieldOptions.find(entry => entry.id === id);
    return JSON.stringify([id, row?.functionLabel, row?.valueUnit]);
  }));
  const fields = leased?.generation === generation ? leased.rows : undefined;
  const rigidMoving = rigidCard?.fieldId ? fields?.get(rigidCard.fieldId)?.field : undefined;
  const rigidReference = rigidCard?.mappingId ? fields?.get(rigidCard.mappingId)?.field : undefined;
  const rigidPlaced = useMemo(()=>rigidMoving ? previewCubeRigidField(rigidMoving,rigidSettings.pose) : undefined,[rigidMoving,rigidSettings.pose]);
  const rigidRegistration = useMemo<CubeGridRegistration|undefined>(()=>rigidMoving ? {
    source:{id:rigidMoving.id,revision:rigidMoving.source.revision},
    target:{id:rigidReference?.id??rigidMoving.id,revision:rigidReference?.source.revision??rigidMoving.source.revision},
    transform:rigidSettings.pose,pairs:[],rmsdAngstrom:0,maxDeviationAngstrom:0,
  } : undefined,[rigidMoving,rigidReference,rigidSettings.pose]);
  const rigidAfterCommit = rigidCard?.result?.kind==='field' && rigidCard.result.cardRevision===rigidCard.revision && rigidPreview?.cardId!==rigidCard.id;
  const previewRigidId = rigidAfterCommit ? undefined : rigidCard?.fieldId;
  const rigidMovingDisplayId = rigidAfterCommit ? rigidCard?.result?.fieldId : previewRigidId;
  const draftShape = mappedDraft?.fieldId ? fields?.get(mappedDraft.fieldId) : undefined;
  const draftMapping = mappedDraft?.mappingId ? fields?.get(mappedDraft.mappingId) : undefined;
  const coordinateIssue = useMemo(() => draftShape && draftMapping && mappedDraft
    ? gridCartesianFrameIssue(draftShape,draftMapping,mappedDraft.registrations) : undefined,
  [draftShape,draftMapping,mappedDraft?.registrations]);
  const focus = focusId ? fields?.get(focusId) : undefined;
  const viewportRegistrations = display?.registrations ?? selected?.registrations;
  const displayedFocus = useMemo(() => focus && positionedGridField(focus.field, focus.entry.id, display?.registrations ?? selected?.registrations ?? {}),
    [focus, display?.registrations, selected?.registrations]);
  const cubeModel = useMemo(() => cubeDisplayStructure(displayedFocus,focus?.entry,focus?.field,focus&&viewportRegistrations?.[focus.entry.id]), [displayedFocus,focus,viewportRegistrations]);
  const cardGeometryId = selected?.kind === 'topology' ? selected.topology?.materialId
    : selected?.kind==='rigid' ? previewRigidId??selectedResult?.fieldId
      : selected?.kind==='math' || display ? cardFieldId
        : selected && (isGridSampleCard(selected.kind) || isGridQuantitativeCard(selected)) ? selected.fieldId : undefined;
  const visibleGeometryIds = useMemo(()=>cardGeometryId ? [...state.visibleMaterialIds,cardGeometryId] : state.visibleMaterialIds,
    [state.visibleMaterialIds,cardGeometryId]);
  const materialGeometry = useGridMaterialGeometry(materials, visibleGeometryIds, focusedMaterial?.id, generation, active, report);
  const materialStructures = useMemo(() => {
    const shown = new Set([...state.visibleMaterialIds, focusedMaterial?.id, cameraFocus?.materialId, cardGeometryId,
      rigidCard?.fieldId,rigidCard?.mappingId,rigidMovingDisplayId,
      ...overlayCards.map(card=>card.result?.display?.fieldId)]);
    return materials.flatMap(row => {
      if (!shown.has(row.id)) return [];
      if ((row.recycledAt !== undefined || row.deleted) && row.id !== cardGeometryId) return [];
      const field = fields?.get(row.id);
      const placed = row.id===previewRigidId ? rigidPlaced : field ? positionedGridField(field.field, row.id, viewportRegistrations ?? {}) : undefined;
      const legacy = row.field && gridFieldLegacyBondSource(row.field,materialGeometry);
      const registration=row.id===previewRigidId ? rigidRegistration : viewportRegistrations?.[row.id];
      const structure = row.field ? cubeDisplayStructure(placed,row.field,field?.field,registration,legacy) : materialGeometry.get(row.id);
      if (!structure?.atoms.length) return [];
      const sourceStructure=row.field&&field?.field!==placed?cubeDisplayStructure(field?.field,row.field,field?.field,undefined,legacy):undefined;
      const material={materialId:row.id,name:row.name,sourceRevision:row.source.revision,frameIndex:row.source.frameIndex,structure,sourceStructure};
      return [displayMaterial?.(material)??material];
    });
  }, [materials,state.visibleMaterialIds,focusedMaterial?.id,cameraFocus?.materialId,cardGeometryId,fields,materialGeometry,viewportRegistrations,displayMaterial,previewRigidId,rigidPlaced,rigidRegistration,rigidCard?.fieldId,rigidCard?.mappingId,rigidMovingDisplayId,overlayCards]);
  const rigidSelection=useGridRigidSelection({scope:previewScope,cardId:active?rigidCard?.id:undefined,
    moving:materialStructures.find(row=>row.materialId===rigidCard?.fieldId),
    reference:materialStructures.find(row=>row.materialId===rigidCard?.mappingId)});
  const rigidReferenceId=rigidCard?.mappingId;
  const rigidSourceId=rigidCard?.fieldId;
  const rigidCaptureId=rigidSelection.capture?.materialId;
  const visibleRigidMaterialIds=useMemo(()=>new Set([...state.visibleMaterialIds,rigidCaptureId]),
    [state.visibleMaterialIds,rigidCaptureId]);
  const renderedMaterialStructures=useMemo(()=>materialStructures.filter(({materialId})=>
    materialId!==rigidSourceId && materialId!==rigidMovingDisplayId && materialId!==rigidReferenceId ||
    visibleRigidMaterialIds.has(materialId)),
  [materialStructures,rigidSourceId,rigidMovingDisplayId,rigidReferenceId,visibleRigidMaterialIds]);
  const geometryMaterial=materialStructures.find(row=>row.materialId===cardGeometryId)
    ??materialStructures.find(row=>row.materialId===focusedMaterial?.id)
    ??(!structure?.atoms.length&&!focusedMaterial?materialStructures.find(row=>row.materialId===focus?.entry.id):undefined);
  const primaryStructure=geometryMaterial?.structure??(focusedMaterial?undefined:structure?.atoms.length?structure:cubeModel);
  const geometryOwner:GridDefinitionSource = {
    materialId:geometryMaterial?.materialId,
    documentId:geometryMaterial ? undefined : documentId ?? undefined,
    sourceRevision:geometryMaterial?.sourceRevision ?? focus?.entry.source.revision ?? JSON.stringify([primaryStructure?.id,geometryRevision]),
    frameIndex:geometryMaterial?.frameIndex ?? focus?.entry.context.sourceFrameIndex,
  };
  const atoms = primaryStructure?.atoms ?? [];
  const geometry = useMemo(() => structureGeometry(primaryStructure), [primaryStructure]);
  const allowCapture = atoms.length>0&&(!cardGeometryId||Boolean(fields?.has(cardGeometryId)));
  const planeOptions = useGeometryOptions(state.planes.filter(plane=>state.cards.some(card=>card.planeId===plane.id)));

  const selectProjectSourceForGeneration = useCallback(async (candidateId: string): Promise<string | undefined> => {
    const row = projectMaterialCandidates.find(item => item.id === candidateId);
    if (!row) return undefined;
    const controller = new AbortController();
    const entry = await addGridProjectMaterialCandidate(row, controller.signal);
    return entry.id;
  }, [projectMaterialCandidates]);

  const generationSource = useMemo((): GridGenerationProps => ({
    desktop, materials: liveMaterials, document: postprocess, sourceContext, structure, active,
    documentId: documentId ?? undefined, geometryRevision,
    projectCandidates: projectMaterialCandidates
      .filter((row): row is GridProjectMaterialCandidate & { kind: 'structure' | 'wavefunction' } =>
        row.kind === 'structure' || row.kind === 'wavefunction')
      .map(row => ({ id: row.id, label: row.label, kind: row.kind })),
    onSelectProjectCandidate: selectProjectSourceForGeneration,
    onImportLocalFile: () => filePicker.current?.click(),
  }), [desktop, liveMaterials, postprocess, sourceContext, structure, active, documentId, geometryRevision,
    projectMaterialCandidates, selectProjectSourceForGeneration]);
  const cumulativeDirection = selected?.cumulative?.direction;
  const captureContext = JSON.stringify([documentId,geometryRevision,contextKey,geometryOwner,cumulativeDirection?.kind,
    selectedPlane?.id,selectedPlane?.mode,selectedPlane?.pointMode,selectedPlane?.directionKind,
    selectedLine?.id,selectedLine?.mode,selectedLine?.pointMode,selectedLine?.directionKind,selectedLine?.coordinateMode]);
  const analysisCaptureKey: GridAnalysisCaptureKey | undefined = !selected?.open || !active ? undefined
    : selected.kind === 'region' && selected.region?.region.kind === 'atoms' ? 'region-centers'
    : selected.kind === 'average' && cumulativeDirection && gridCumulativeUsesAtoms(cumulativeDirection) ? 'cumulative-direction'
    : selected.kind === 'topology' ? 'topology-seeds' : undefined;
  const analysisSelection = useGridAnalysisSelection({cardId:selectedId,scope:captureContext,key:analysisCaptureKey,
    material:geometryMaterial?.materialId===cardGeometryId ? geometryMaterial : undefined,
    structure:geometryMaterial?.materialId===cardGeometryId ? geometryMaterial?.structure : undefined,
    orderedBounds:analysisCaptureKey==='cumulative-direction'&&cumulativeDirection ? {
      min:cumulativeDirection.kind==='plane-fit'?3:cumulativeDirection.kind==='principal'?1:2,
      max:cumulativeDirection.kind==='atoms'?2:undefined,
    } : undefined});

  function cardNote(id: string, message: string, error = false) {
    setCardFeedback(rows => ({ ...rows, [id]: { message, error } }));
  }
  function cancelLiveUpdate() {
    const current = liveUpdate.current;
    if (current) {
      clearTimeout(current.timer);
      current.work.abort();
      liveUpdate.current = undefined;
    }
  }
  function stopLiveDrawing() {
    if (!liveSession) return;
    cancelLiveUpdate();
    setLiveSession(undefined);
  }
  useLayoutEffect(() => {
    if (liveSession && !liveCard) stopLiveDrawing();
    return cancelLiveUpdate;
  }, [liveSession, liveCard]);
  useEffect(() => {
    let live = true;
    getGridWorkbenchState(generation).then(next => {
      if (live) setLoaded({ generation, state: next });
    }, error => { if (live) report(error); });
    return () => { live = false; };
  }, [generation, revision, report]);
  useEffect(() => {
    let live = true;
    Promise.all([listProjectCubeFields(), isProjectCubeBookSaved()]).then(([catalog, saved]) => {
      if (live) setBook({ generation, entries: catalog, saved });
    }, error => { if (live) report(error); });
    return () => { live = false; };
  }, [generation, bookRevision, report]);
  useEffect(() => {
    let live = true;
    void listProjectCubeMaterials({includeRecycled:true}).then(entries => {
      if (live) setMaterialBook({generation, entries});
    }, error => { if (live) report(error); });
    return () => { live = false; };
  }, [generation, materialRevision, report]);
  const referenceKey = useMemo(() => JSON.stringify([...new Set(state.cards.flatMap(gridCardFieldIds))].sort()), [state.cards]);
  const allowedLeaseKey = useMemo(() => JSON.stringify([...new Set([
    ...JSON.parse(referenceKey) as string[], ...visibleEntries.map(row => row.id),
  ])].sort()), [referenceKey, visibleEntries]);
  useEffect(() => {
    let live = true;
    listProjectCubeFieldEntries(JSON.parse(referenceKey) as string[]).then(rows => {
      if (live) setHiddenEntries({ generation, rows });
    }, error => { if (live) report(error); });
    return () => { live = false; };
  }, [generation, referenceKey, bookRevision, report]);
  useEffect(() => {
    setFeedback(undefined); setCardFeedback({}); setUnknown([]); setCoordinateUnit(''); setAvailable(null);
    setPlacement(undefined); setAnnotation(undefined); setImporting(false); setRecycleTarget(undefined);
    setRecycling(false); setRecycleError(''); setAddingProject(new Set()); setAddedProject(new Set()); setProjectFeedback(undefined);
    setCapture(undefined); setPreview(undefined); setPreviewData(undefined); setResultRead(undefined); setPending(new Set()); setGeometryUndo(new Map());
    return () => {
      for (const controller of operations.current.values()) controller.abort();
      operations.current.clear();
      sourceListRequest.current++;
      for (const controller of imports.current.keys()) controller.abort();
      imports.current.clear();
      for (const lease of inputLeases.current) lease.release();
      inputLeases.current.clear();
      for (const value of pool.current.values()) value.lease.release();
      pool.current.clear();
    };
  }, [generation]);
  useEffect(() => {
    const wanted = JSON.parse(leaseKey) as string[], stamps = JSON.parse(leaseMetadata) as string[];
    const allowed = new Set([...(JSON.parse(allowedLeaseKey) as string[]), ...wanted]);
    return reconcileGridFieldLeases(pool.current, wanted.map((id, i) => ({ id, metadata: stamps[i] })), allowed, active, {
      current: () => generation === gridProjectGeneration(),
      publish: rows => setLeased({ generation, rows }),
      error: report,
    });
  }, [generation, leaseKey, leaseMetadata, allowedLeaseKey, active, report]);
  useEffect(() => {
    if (!active || readyResult || currentRead || !selectedResult || !selected || selectedResult.display) return;
    const id = selectedResult.id;
    let keep = true;
    const current = () => keep && generation === gridProjectGeneration();
    void readGridWorkbenchResult(selected).then(value => {
      if (current() && value) setResultRead({ generation, id, value });
    }, error => {
      if (current() && !isAbort(error)) setResultRead({ generation, id, error: errorMessage(error) });
    });
    return () => { keep = false; };
  }, [active, generation, readyResult, currentRead, selectedResult?.id, resultRetry]);
  useEffect(() => { stopCapture(); setPreview(undefined); setPreviewData(undefined); }, [active, captureContext, stopCapture]);
  useEffect(() => { if(!selected?.open)stopCapture(); },[selected?.open,stopCapture]);
  useEffect(() => { setPreview(undefined); setPreviewData(undefined); }, [selectedId]);

  function releaseInput(lease: InputLease) { inputLeases.current.delete(lease); lease.release(); }
  function leaseFiles(files: readonly ScientificSourceFile[]) {
    return files.map(file => {
      const release = file.retain?.();
      let released = false;
      const item: InputLease = { file, release() { if (!released) { released = true; void release?.(); } } };
      inputLeases.current.add(item);
      return item;
    });
  }
  async function importFiles(files: readonly InputLease[], unit?: SurfaceLengthUnit) {
    const controller = new AbortController();
    imports.current.set(controller, 'files'); setImporting(true);
    let added = 0;
    const failed: string[] = [];
    try {
      for (const lease of files) {
        if (controller.signal.aborted) { releaseInput(lease); continue; }
        try {
          const result = await importGridWorkbenchMaterialFile(lease.file, { documentId: documentId ?? undefined, coordinateUnit: unit, desktop,
            signal: controller.signal, generation });
          assertGridProject(generation);
          for (const entry of result) if (entry.kind === 'cube') await setGridWorkbenchMaterialVisible(entry.id, true);
          added += result.length;
          releaseInput(lease);
        } catch (error) {
          if (controller.signal.aborted || isAbort(error)) { releaseInput(lease); continue; }
          if (error instanceof CubeReadError && error.code === 'ambiguous-unit' && !unit) setUnknown(rows => [...rows, lease]);
          else { failed.push(lease.file.name + ' · ' + errorMessage(error)); releaseInput(lease); }
        }
      }
      if (!controller.signal.aborted && (added || failed.length)) note([added ? '已加入 ' + added + ' 项材料。' : '', ...failed]
        .filter(Boolean).join(' '), Boolean(failed.length));
    } finally {
      imports.current.delete(controller);
      if (!controller.signal.aborted) setImporting([...imports.current.values()].includes('files'));
    }
  }
  useEffect(() => {
    if (!incomingFiles?.length || consumed.current === incomingFiles) return;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || consumed.current === incomingFiles || generation !== gridProjectGeneration()) return;
      consumed.current = incomingFiles;
      try {
        const leases = leaseFiles(incomingFiles);
        onIncomingFilesTaken?.();
        void importFiles(leases).catch(report);
      } catch (error) { onIncomingFilesTaken?.(); report(error); }
    });
    return () => { disposed = true; };
  }, [incomingFiles, onIncomingFilesTaken, generation]);
  function finishUnit(useChoice: boolean) {
    const item = unknown[0];
    if (!item) return;
    setUnknown(rows => rows.slice(1)); setCoordinateUnit('');
    if (useChoice && coordinateUnit) void importFiles([item], coordinateUnit).catch(report);
    else releaseInput(item);
  }


  function patchCard(card: GridWorkbenchCard, patch: GridWorkbenchCardPatch) {
    void updateGridWorkbenchCard(card.id, patch).then(async next=>{
      if (liveSession || !active || next.revision===card.revision || !card.result || !isGridLiveCard(card)) return;
      const state=await getGridWorkbenchState(generation);
      if (state.selectedId===card.id) setLiveSession({cardId:card.id,scope:previewScope,firstRevision:card.revision});
    }).catch(error => cardNote(card.id, errorMessage(error), true));
  }
  const onRigidChange=useCallback((settings:GridRigidSettings,phase:GridViewportDragPhase)=>{
    if (!rigidCard) return;
    const {id,revision}=rigidCard;
    if (phase==='cancel') {setRigidPreview(undefined);return;}
    setRigidPreview({cardId:id,revision,settings});
    if (phase==='commit') void updateGridWorkbenchCard(id,{rigid:settings},revision).catch(report)
      .finally(()=>setRigidPreview(current=>current?.cardId===id&&current.settings===settings?undefined:current));
  },[rigidCard,report]);
  function confirmDeletion(scope: Parameters<typeof captureGridDeletion>[0]) {
    setRecycleError('');
    void captureGridDeletion(scope).then(setRecycleTarget,report);
  }
  function deleteCard(card:GridWorkbenchCard) {
    confirmDeletion({kind:'card',id:card.id});
  }
  async function commitRecycle() {
    const target=recycleTarget;
    if (!target||recycling) return;
    setRecycling(true);
    setRecycleError('');
    try {
      if (target.cards.some(({id})=>id===liveSession?.cardId)) stopLiveDrawing();
      await deleteGridWorkbenchAfterSettlement(target);
      assertGridProject(generation);
      setRecycleTarget(undefined);
    } catch(error) {
      if (generation===gridProjectGeneration()) setRecycleError(errorMessage(error));
    } finally {
      if (generation===gridProjectGeneration()) setRecycling(false);
    }
  }

  async function run(card: GridWorkbenchCard, present = true) {
    if (operations.current.has(card.id)) return;
    if (present && cardsRoot.current?.querySelector('[data-grid-card="' + card.id + '"] [aria-invalid="true"]')) {
      cardNote(card.id, '请先修正标出的参数。', true); return;
    }
    if (present) cancelLiveUpdate();
    const work = new AbortController();
    operations.current.set(card.id, work);
    setPending(rows => new Set([...rows, card.id]));
    setCardFeedback(rows => { const { [card.id]: _value, ...rest } = rows; return rest; });
    let owner: PlotSamplerOwner | undefined;
    try {
      if (present) {
        await selectGridWorkbenchCard(card.id,true);
        if (isGridLiveCard(card)) setLiveSession({cardId:card.id,scope:previewScope,firstRevision:card.revision});
        else setLiveSession(undefined);
      }
      if (present && isGridLiveCard(card)) await waitForGridWorkbenchCardIdle(card.id);
      if ((present || card.id === selectedId) && isGridSampleCard(card.kind) && operations.current.size === 1) {
        owner = plotSampler.current;
        if (owner) owner.runs++;
      }
      await runGridWorkbenchCard(card.id, work.signal, undefined, owner?.sampler,undefined,desktop);
    } catch (error) {
      if (!work.signal.aborted) cardNote(card.id, errorMessage(error), true);
      else if (generation === gridProjectGeneration()) cardNote(card.id, '已停止。');
    } finally {
      if (owner && --owner.runs === 0 && owner.detached) owner.sampler.dispose();
      if (operations.current.get(card.id) === work) {
        operations.current.delete(card.id);
        setPending(rows => { const next = new Set(rows); next.delete(card.id); return next; });
        setPreview(current => current?.cardId === card.id ? undefined : current);
        setPreviewData(current => current?.card === card.id ? undefined : current);
      }
    }
  }
  function beginCapture(card: GridWorkbenchCard, atomText: string, kind:Capture['kind']='atoms', draftBondId?:string) {
    if (capture?.cardId === card.id && capture.kind === kind) return;
    const row = selectedPlane ?? selectedLine;
    let ids:string[] = [];
    const savedSource=kind==='bond' ? row?.bondSource ?? (row?.bondId && row.atomSource?.atoms?.length===2 ? row.atomSource : undefined)
      : kind==='direction' ? row?.directionSource : row?.atomSource;
    const unchanged=kind==='bond'?draftBondId===row?.bondId:atomText===(kind==='direction'?row?.directionAtoms:row?.atoms);
    const source=unchanged&&savedSource&&sameGeometryOwner(savedSource,geometryOwner)?savedSource:undefined;
    let bondId:string|undefined;
    try {
      if (!unchanged || !savedSource || source) {
        ids=modelSelections(atoms,atomNumbers(atomText),source).ids;
        if (kind==='bond') {
          const matches=captureBondIds(geometry.bonds,ids);
          bondId=matches.find(bond=>bond.id===draftBondId)?.id ?? (matches.length===1?matches[0].id:undefined);
        }
      }
    } catch { /* Keep the number draft available for repair. */ }
    const serial=++captureRequest.current;
    const next={requestId:String(serial),cardId:card.id,context:captureContext,atoms:ids,
      text:unchanged&&savedSource&&!source?'':ids.length?captureAtomNumbers(atoms,ids):atomText,kind,bondId};
    if (selectedId===card.id) setCapture(next);
    else void selectGridWorkbenchCard(card.id).then(()=>{
      if(captureRequest.current===serial&&gridProjectGeneration()===generation)setCapture(next);
    },report);
  }
  function samplingBond(row:GridLineDefinition|GridPlaneDefinition) {
    const owner = row.bondSource ?? (row.atomSource?.atoms?.length === 2 ? row.atomSource : undefined);
    if (owner && !sameGeometryOwner(owner,geometryOwner)) throw new Error('原化学键属于另一材料或帧，请重新选择。');
    const bond = geometry.bonds.find(item=>item.id===row.bondId);
    if (!bond) throw new Error('请选择当前材料上的化学键。');
    const [first,second] = JSON.parse(bond.id) as [string,string];
    const reversed = owner?.atoms?.[0] === second;
    return {start:reversed ? bond.end : bond.start,end:reversed ? bond.start : bond.end,
      source:{...geometryOwner,atoms:reversed ? [second,first] : [first,second]}};
  }
  function samplingAtoms(row:GridLineDefinition|GridPlaneDefinition) {
    const source = row.atomSource;
    if (source && !sameGeometryOwner(source,geometryOwner)) throw new Error('原参考原子属于另一材料或帧，请重新选择。');
    return modelSelections(atoms,atomNumbers(row.atoms),source);
  }
  function samplingDirection(row:GridLineDefinition|GridPlaneDefinition) {
    const source = row.directionSource;
    if (source && !sameGeometryOwner(source,geometryOwner)) throw new Error('原方向参考属于另一材料或帧，请重新选择。');
    const selection=row.directionAtoms?.trim() ? modelSelections(atoms,atomNumbers(row.directionAtoms),source) : undefined;
    const vector=row.direction??('pitch' in row ? sub(row.value[1],row.value[0]) : row.value.normal);
    return resolveGridDirection(row.directionKind??'vector',{
      positions:selection?.positions,atomIndices:selection?atomNumbers(captureAtomNumbers(atoms,selection.ids)):undefined,
      structure:primaryStructure??undefined,vector,flip:row.directionFlip,
    });
  }
  async function applyPlane(card:GridWorkbenchCard, selection?:Partial<GridPlaneDefinition>) {
    const current = state.planes.find(item=>item.id===card.planeId);
    if (!current) return false;
    const row = selection ? {...current,...selection} : current;
    try {
      let value = row.value;
      const unit = value.coordinateUnit ?? 'angstrom';
      const local = (point:Vector3) => convertGridPosition(point,'angstrom',unit);
      const pointMode = row.pointMode ?? (row.mode === 'manual' || row.mode === 'bond-normal' && !row.atoms.trim() ? 'xyz' : 'atom');
      let atomSource:GridDefinitionSource|undefined, bondSource:GridDefinitionSource|undefined;
      const axis = gridAxisPlanes[row.mode]?.axis;
      if (axis !== undefined && row.pointMode === 'atom') {
        const {positions,ids} = samplingAtoms(row);
        if (positions.length !== 1) throw new Error('坐标面需要一个基准原子。');
        const position = local(positions[0])[axis];
        const center = value.center.map((coord,i)=>i === axis ? position : coord) as Vector3;
        value = {...value,center};
        atomSource = {...geometryOwner,atoms:ids};
      } else if (row.mode === 'three' || row.mode === 'fit') {
        const {positions,ids} = samplingAtoms(row);
        if (row.mode === 'three' && positions.length !== 3) throw new Error('三点法需要三个不同的原子。');
        const basis = positions.length === 3 ? planeThroughThreeGridPoints(positions as [Vector3,Vector3,Vector3],value.normal) : fitGridPlane(positions,value.normal);
        value = {...value,center:local(basis.center),normal:basis.normal,uAxis:undefined};
        atomSource = {...geometryOwner,atoms:ids};
      } else if (row.mode === 'bond-axis') {
        const bond = samplingBond(row);
        value = gridPlaneFromBond(value,row.mode,bond);
        bondSource = bond.source;
      } else if (row.mode === 'direction' || row.mode === 'manual' || row.mode === 'bond-normal') {
        let anchor = row.anchor;
        if (pointMode === 'atom' && !isGridPrincipalDirection(row.directionKind)) {
          const {positions,ids} = samplingAtoms(row);
          if (positions.length !== 1) throw new Error('过点定面需要一个原子。');
          anchor = positions[0];
          atomSource = {...geometryOwner,atoms:ids};
        }
        if (row.mode === 'bond-normal') {
          const bond = samplingBond(row);
          value = {...gridPlaneFromBond(value,row.mode,bond,anchor),offset:value.offset};
          bondSource = bond.source;
        } else {
          const direction=samplingDirection(row);
          const center=isGridPrincipalDirection(row.directionKind) ? direction.center : anchor;
          value={...value,center:center?local(center):value.center,normal:direction.direction,uAxis:direction.uAxis,
            rotationAxis:undefined,angle:undefined};
        }
      }
      await editGridPlaneDefinition(row.id,{...selection,value,atomSource,bondSource,
        direction:(row.directionKind??'vector')==='vector'?row.direction??row.value.normal:row.direction});
      if (card.result?.kind === 'sample' && liveCard?.cardId!==card.id) scheduleSamplingRefresh(card,'plane',row.id);
      return true;
    } catch(error) {cardNote(card.id,errorMessage(error),true);return false;}
  }
  async function applyLine(card:GridWorkbenchCard, selection?:Partial<GridLineDefinition>) {
    const current = state.lines.find(item=>item.id===card.lineId);
    if (!current || current.mode === 'plane-normal') return false;
    const row = selection ? {...current,...selection} : current;
    try {
      const oldDirection = sub(row.value[1],row.value[0]);
      const span = Math.hypot(...oldDirection);
      const range:GridSamplingRange = row.range ?? [row.from ?? -span/2,row.to ?? span/2];
      let anchor:Vector3, direction:Vector3, reference:GridLine|undefined;
      let atomSource:GridDefinitionSource|undefined,bondSource:GridDefinitionSource|undefined;
      if (row.mode === 'direction') {
        anchor = row.anchor ?? add(row.value[0],scale(oldDirection,.5));
        const resolved=samplingDirection(row);
        if(isGridPrincipalDirection(row.directionKind)&&resolved.center) anchor=resolved.center;
        direction = resolved.direction;
        if (row.pointMode !== 'xyz' && !isGridPrincipalDirection(row.directionKind)) {
          const {positions,ids} = samplingAtoms(row);
          if (positions.length !== 1) throw new Error('过点定线需要一个原子。');
          anchor = positions[0];
          atomSource = {...geometryOwner,atoms:ids};
        }
      } else {
        if (row.mode === 'manual' && row.coordinateMode !== 'atom') reference = row.coordinates ?? row.value;
        else if (row.mode === 'bond') {
          const bond = samplingBond(row);
          reference = [bond.start,bond.end];
          bondSource = bond.source;
        } else {
          const {positions,ids} = samplingAtoms(row);
          const two = row.mode === 'two' || row.mode === 'manual';
          if (two && positions.length !== 2) throw new Error('两点法需要两个不同的原子。');
          reference = two ? [positions[0],positions[1]] : fitGridLine(positions);
          atomSource = {...geometryOwner,atoms:ids};
        }
        direction = sub(reference[1],reference[0]);
        anchor = add(reference[0],scale(direction,.5));
      }
      const value = gridLineFromDirection(anchor,direction,...range);
      await editGridLineDefinition(row.id,{...selection,value,range,atomSource,bondSource,
        ...(row.mode === 'manual' ? {coordinates:reference} : {}),planeTranslation:undefined});
      if (card.result?.kind === 'sample' && liveCard?.cardId!==card.id) scheduleSamplingRefresh(card,'line',row.id);
      return true;
    } catch(error) {cardNote(card.id,errorMessage(error),true);return false;}
  }
  const captureCurrent=(value:Capture|undefined):value is Capture=>Boolean(active&&selected?.open&&value&&value.context===captureContext&&value.cardId===selectedId);
  const planePointMode=selectedPlane?.pointMode ?? (selectedPlane?.mode==='manual'||selectedPlane?.mode==='bond-normal'&&!selectedPlane.atoms.trim()?'xyz':'atom');
  const pointCapture=planePointMode==='atom'&&(selectedPlane?.mode==='direction'||selectedPlane?.mode==='bond-normal'||selectedPlane?.mode==='manual')
    ||selectedPlane?.pointMode==='atom'&&['XY','XZ','YZ'].some(mode=>mode===selectedPlane.mode)
    ||selectedLine?.pointMode!=='xyz'&&selectedLine?.mode==='direction';

  function draftPick(current:Capture, ids:readonly string[], image?:readonly number[]) {
    const bonds=current.kind==='bond'?captureBondIds(geometry.bonds,ids,image):[];
    return {...current,atoms:ids,text:captureAtomNumbers(atoms,ids),bondId:bonds.length===1?bonds[0].id:undefined};
  }
  function pickedAtom(id:string) {
    setCapture(current=>{
      if(!captureCurrent(current))return current;
      const exists=current.atoms.includes(id);
      if(exists)return draftPick(current,current.atoms.filter(atom=>atom!==id));
      if(current.kind==='bond')return draftPick(current,current.atoms.length<2?[...current.atoms,id]:[id]);
      return draftPick(current,current.kind==='atoms'&&pointCapture?[id]:[...current.atoms,id]);
    });
  }
  function pickedBox(ids:readonly string[], action:'add'|'remove') {
    if(!ids.length)return;
    setCapture(current=>{
      if(!captureCurrent(current)||current.kind==='bond')return current;
      const selected=new Set(ids);
      return draftPick(current,action==='remove'?current.atoms.filter(id=>!selected.has(id)):[...new Set([...current.atoms,...ids])]);
    });
  }
  function pickedBond(pair:[GridViewportAtomIdentity,GridViewportAtomIdentity],images?:Vector3[]) {
    const ids=pair.map(atom=>atom.atomId);
    const image=images?.[1]?.map((value,index)=>value-(images[0]?.[index]??0));
    setCapture(current=>captureCurrent(current)&&current.kind==='bond'?draftPick(current,ids,image):current);
  }
  function editCaptureText(text:string) {
    setCapture(current=>{
      if(!captureCurrent(current))return current;
      try {return {...draftPick(current,modelSelections(atoms,atomNumbers(text)).ids),text};}
      catch {return {...current,text,atoms:[],bondId:undefined};}
    });
  }
  async function confirmCaptureNumbers(kind:Capture['kind'], numbers:string, pickedBondId?:string, requestId?:string) {
    if (!selected || !selectedPlane && !selectedLine) return false;
    try {
      const ids=modelSelections(atoms,atomNumbers(numbers)).ids;
      const matches=kind==='bond'?captureBondIds(geometry.bonds,ids):[];
      const bondId = matches.some(bond=>bond.id===pickedBondId) ? pickedBondId : matches.length===1 ? matches[0].id : undefined;
      if(kind==='atoms'&&pointCapture&&ids.length!==1)throw Error('请选择一个参考原子。');
      if(kind==='bond'&&!bondId)throw Error('请输入两个唯一相连的原子序号，或在视口选择实际化学键。');
      const directionKind=(selectedPlane??selectedLine)?.directionKind;
      if(kind==='direction'&&ids.length<(directionKind==='plane-fit'?3:isGridPrincipalDirection(directionKind)?1:2))
        throw Error(directionKind==='plane-fit'?'拟合面法向至少需要三个原子。':'请选择足够的方向参考原子。');
      if(kind==='atoms'&&(selectedLine?.mode==='two'||selectedLine?.mode==='manual')&&ids.length!==2)throw Error('请选择两个有序端点原子。');
      if(kind==='atoms'&&selectedLine?.mode==='fit'&&ids.length<2)throw Error('拟合直线至少需要两个原子。');
      if(kind==='atoms'&&selectedPlane?.mode==='three'&&ids.length!==3)throw Error('三点法需要三个不同的原子。');
      if(kind==='atoms'&&selectedPlane?.mode==='fit'&&ids.length<3)throw Error('拟合平面至少需要三个原子。');
      const atomSource={...geometryOwner,atoms:ids};
      const text=captureAtomNumbers(atoms,ids);
      const patch=kind==='bond'?{bondId,bondSource:atomSource}:
        kind==='direction'?{directionAtoms:text,directionSource:atomSource}:{atoms:text,atomSource};
      if (selectedPlane && gridPlaneSelectionApply(selectedPlane) === kind) {
        if (!await applyPlane(selected,patch)) return false;
      } else if (selectedLine && gridLineSelectionApply(selectedLine) === kind) {
        if (!await applyLine(selected,patch)) return false;
      } else if (selectedPlane) await editGridPlaneDefinition(selectedPlane.id,patch);
      else if (selectedLine) await editGridLineDefinition(selectedLine.id,patch);
      if (requestId) setCapture(current=>current?.requestId===requestId?undefined:current);
      return true;
    } catch(error) {report(error);return false;}
  }
  function confirmCapture() {
    if(captureCurrent(capture))return confirmCaptureNumbers(capture.kind,capture.text,capture.bondId,capture.requestId);
  }
  function toggleWrap(card: GridWorkbenchCard, wrapped: boolean) {
    if (!wrapped) { patchCard(card, { wrapped: false }); return; }
    const cell = primaryStructure?.cell, provenance = cell?.pbcProvenance;
    if (!cell || !cell.pbc.some(Boolean) || provenance?.kind === 'unconfirmed') {
      cardNote(card.id, '当前模型没有已确认的周期晶胞。', true); return;
    }
    patchCard(card, { wrapped: true, periodicity: { vectors: cell.vectors, periodic: cell.pbc, coordinateUnit: 'angstrom',
      evidence: (primaryStructure?.name ?? '当前模型') + (provenance?.evidence ? ' · ' + provenance.evidence : ' · 周期晶胞') } });
  }
  async function exportField(id:string) {
    const controller = new AbortController();
    imports.current.set(controller, 'export');
    try {
      const lease = await borrowProjectCubeField(id);
      try {
        assertGridProject(generation); controller.signal.throwIfAborted();
        const { alias, name } = lease.entry;
        const base = name.replace(/\.cube?$/i,'').replace(/[^A-Za-z0-9_.-]+/g,'-').replace(/^[.-]+|[.-]+$/g,'');
        await exportSavedCube(lease.field, alias + (base ? '-' + base : '') + '.cub',
          {desktop, title:name, signal:controller.signal});
      } finally { lease.release(); }
    } catch(error) { if (generation === gridProjectGeneration()) report(error); }
    finally { imports.current.delete(controller); }
  }
  async function openPostprocess() {
    const request = ++sourceListRequest.current;
    setProjectFeedback(undefined); setAddedProject(new Set()); setAvailable([]);
    const current = () => request === sourceListRequest.current && generation === gridProjectGeneration();
    try {
      const candidates = await listPostprocessCubeFields();
      if (current()) setAvailable(candidates);
    } catch (error) {
      if (current()) setProjectFeedback({message:errorMessage(error),error:true});
    }
  }
  async function addFromProject(id: string, acquire: (signal:AbortSignal) => Promise<{id:string;kind:string}>) {
    if ([...imports.current.values()].some(value => typeof value === 'object' && value.sourceId === id)) return;
    const controller = new AbortController();
    imports.current.set(controller, {sourceId: id});
    setAddingProject(rows => new Set([...rows,id])); setProjectFeedback(undefined);
    try {
      const entry = await acquire(controller.signal);
      assertGridProject(generation);
      if (entry.kind === 'cube') await setGridWorkbenchMaterialVisible(entry.id,true);
      setAddedProject(rows => new Set([...rows,id]));
    } catch (error) {
      if (!controller.signal.aborted && generation === gridProjectGeneration()) setProjectFeedback({message:errorMessage(error),error:true});
    } finally {
      imports.current.delete(controller);
      if (generation === gridProjectGeneration()) setAddingProject(rows => { const next = new Set(rows); next.delete(id); return next; });
    }
  }
  function openPlacement(card: GridWorkbenchCard) {
    const ids=Object.values(card.formulaFields);
    const target=card.fieldId??card.referenceGridId??ids[0]??entries[0]?.id;
    const moving=(card.kind==='mapped'||card.kind==='region'||card.kind==='basin')&&card.mappingId!==target?card.mappingId:undefined;
    setPlacement({cardId:card.id,moving,target,movingAtoms:'',targetAtoms:''});
  }
  async function applyPlacement(draft: GridPlacementDraft) {
    if (placementBusy || !draft.moving || !draft.target) return;
    setPlacementBusy(true);
    try {
      const result=await registerGridWorkbenchPlacement(draft.cardId,draft.moving,draft.target,atomNumbers(draft.movingAtoms),atomNumbers(draft.targetAtoms));
      if (generation!==gridProjectGeneration()) return;
      cardNote(draft.cardId,'已对齐 · RMSD '+pretty(result.registration.rmsdAngstrom)+' Å · 最大偏差 '+pretty(result.registration.maxDeviationAngstrom)+' Å');
      setPlacement(undefined);
    } catch (error) {
      if (generation===gridProjectGeneration()) setPlacement({...draft,error:errorMessage(error)});
    } finally { if (generation===gridProjectGeneration()) setPlacementBusy(false); }
  }

  function rememberGeometry(key:string, previous:GeometryUndo) {
    setGeometryUndo(rows => new Map([...rows,[key,previous]]));
  }
  async function recalculateGeometry(card:GridWorkbenchCard, _kind:'plane'|'line', _id:string) {
    const latest = await getGridWorkbenchState(generation);
    if (latest.selectedId===card.id) await run(card,false);
  }
  const samplingRefresh = useRef(new Map<string,ReturnType<typeof setTimeout>>());
  const samplingDrag = useRef<string|undefined>(undefined);
  useEffect(()=>{
    const timers = samplingRefresh.current;
    return ()=>{for (const timer of timers.values()) clearTimeout(timer);timers.clear();};
  },[generation,active]);
  function scheduleSamplingRefresh(card:GridWorkbenchCard,kind?:'plane'|'line',id?:string) {
    const timers = samplingRefresh.current;
    clearTimeout(timers.get(card.id));
    const refresh = () => {
      if (operations.current.has(card.id) || samplingDrag.current===card.id) {timers.set(card.id,setTimeout(refresh,80));return;}
      timers.delete(card.id);
      if (generation !== gridProjectGeneration()) return;
      void getGridWorkbenchState(generation).then(latest=>{
        if(latest.selectedId===card.id) return kind&&id ? recalculateGeometry(card,kind,id) : run(card,false);
      }).catch(report);
    };
    timers.set(card.id,setTimeout(refresh,130));
  }
  function geometryDragPhase(cardId:string,phase:GridViewportDragPhase) {
    samplingDrag.current = phase === 'preview' ? cardId : undefined;
    if (phase === 'commit') {
      clearTimeout(samplingRefresh.current.get(cardId));
      samplingRefresh.current.delete(cardId);
    }
    if (phase === 'cancel') {setPreview(undefined);setPreviewData(undefined);}
    return phase !== 'cancel';
  }
  async function undoGeometry(card:GridWorkbenchCard) {
    const id = card.planeId ?? card.lineId;
    const previous = id && geometryUndo.get(id);
    if (!id || !previous) return;
    try {
      if (previous.kind === 'thickness') await updateGridWorkbenchCard(card.id,{thickness:previous.value});
      else if (previous.kind === 'plane') await editGridPlaneDefinition(id,previous.row);
      else await editGridLineDefinition(id,{...previous.row,coordinates:previous.row.coordinates,anchor:previous.row.anchor,
        planeTranslation:previous.row.planeTranslation});
      setGeometryUndo(rows => { const next = new Map(rows); next.delete(id); return next; });
      if (card.fieldId) {
        if (previous.kind === 'thickness') await run(card,false);
        else await recalculateGeometry(card,previous.kind,id);
      }
    } catch(error) { report(error); }
  }
  const dragHandlers = useRef<{
    plane(value: GridPlane, phase: GridViewportDragPhase): void; line(value: GridLine, phase: GridViewportDragPhase): void;
    thickness(value:readonly [number,number],phase:GridViewportDragPhase):void;
    pick(id: string): void; box(ids:readonly string[],action:'add'|'remove'):void;
    bond(pair:[GridViewportAtomIdentity,GridViewportAtomIdentity],images?:Vector3[]):void; undo():void;
  }>({ plane() {}, line() {}, thickness() {}, pick() {}, box() {}, bond() {}, undo() {} });
  dragHandlers.current = {
    plane(value, phase) {
      if (!selected || !selectedPlane) return;
      if (!geometryDragPhase(selected.id,phase)) return;
      setPreview({ cardId: selected.id, plane: value });
      if (phase === 'commit') void editGridPlaneDefinition(selectedPlane.id, { value }).then(() => {
        rememberGeometry(selectedPlane.id,{kind:'plane',row:selectedPlane});
        if (selected.fieldId) return recalculateGeometry(selected,'plane',selectedPlane.id);
        setPreview(undefined);
      }).catch(report);
    },
    line(value, phase) {
      if (!selected || !selectedLine) return;
      if (!geometryDragPhase(selected.id,phase)) return;
      setPreview({ cardId: selected.id, line: value });
      if (phase !== 'commit') return;
      const delta = sub(value[0],selectedLine.value[0]);
      const patch:Partial<Omit<GridLineDefinition,'id'>> = {value};
      if (selectedLine.mode === 'plane-normal' && selectedLine.followPlane) patch.planeTranslation = add(selectedLine.planeTranslation ?? [0,0,0],delta);
      if (selectedLine.mode === 'manual') patch.coordinates = (selectedLine.coordinates ?? selectedLine.value).map(point=>add(point,delta)) as GridLine;
      if (selectedLine.mode === 'direction' && selectedLine.pointMode === 'xyz' && selectedLine.anchor) patch.anchor = add(selectedLine.anchor,delta);
      void editGridLineDefinition(selectedLine.id,patch).then(() => {
        rememberGeometry(selectedLine.id,{kind:'line',row:selectedLine});
        if (selected.fieldId) return recalculateGeometry(selected,'line',selectedLine.id);
        setPreview(undefined);
      }).catch(report);
    },
    thickness(value,phase) {
      if (!selected || selected.kind !== 'projection' || !selectedPlane) return;
      if (!geometryDragPhase(selected.id,phase)) return;
      const thickness:GridSamplingRange = [...value];
      setPreview({cardId:selected.id,thickness});
      if (phase === 'commit') void updateGridWorkbenchCard(selected.id,{thickness}).then(()=>{
        rememberGeometry(selectedPlane.id,{kind:'thickness',value:selected.thickness});
        if (selected.fieldId) return run(selected,false);
        setPreview(undefined);
      }).catch(report);
    },
    pick: pickedAtom, box:pickedBox, bond:pickedBond,
    undo() { if (selected) void undoGeometry(selected); },
  };
  const onPlaneDrag = useCallback((value: GridPlane, phase: GridViewportDragPhase) => dragHandlers.current.plane(value, phase), []);
  const onLineDrag = useCallback((value: GridLine, phase: GridViewportDragPhase) => dragHandlers.current.line(value, phase), []);
  const onThicknessDrag = useCallback((value:readonly [number,number],phase:GridViewportDragPhase)=>dragHandlers.current.thickness(value,phase),[]);
  const onPick = useCallback((id: string) => dragHandlers.current.pick(id), []);
  const onCaptureBox = useCallback((ids:readonly string[],action:'add'|'remove')=>dragHandlers.current.box(ids,action), []);
  const onBondPick = useCallback((pair:[GridViewportAtomIdentity,GridViewportAtomIdentity],images?:Vector3[]) => dragHandlers.current.bond(pair,images), []);
  const onGeometryUndo = useCallback(() => dragHandlers.current.undo(), []);
  const currentPreview = active && selected?.open && preview?.cardId === selectedId ? preview : undefined;
  useEffect(()=>{samplingDrag.current=undefined;setPreview(undefined);setPreviewData(undefined);},[active,selectedId,selected?.open]);
  const livePlane = currentPreview?.plane ?? selectedPlane?.value;
  const liveLine = currentPreview?.line ?? selectedLine?.value;
  const selectedOutput = readyResult ?? (currentRead && 'value' in currentRead ? currentRead.value : undefined);
  const quantitative = selectedOutput?.kind === 'quantitative' ? selectedOutput.payload : undefined;
  const [chargeDrag,setChargeDrag] = useState<{resultId?:string;position:number}>();
  const [chargeCompare,setChargeCompare] = useState<{resultId:string;position:number}>();
  const comparison = chargeCompare?.resultId===selectedResult?.id ? chargeCompare?.position : undefined;
  const plottedPosition = quantitative?.analysis === 'charge' && selected
    ? chargeDrag && chargeDrag.resultId === selectedResult?.id ? chargeDrag.position
      : quantitative.data.from + (quantitative.data.to-quantitative.data.from)*selected.fraction : undefined;
  const chargePlane = useMemo(():GridPlane|undefined => {
    if (quantitative?.analysis !== 'charge' || plottedPosition===undefined) return;
    const {origin,normal,uAxis,width,height,coordinateUnit,step} = quantitative.data.geometry;
    return {center:origin,normal,uAxis,width,height,coordinateUnit,offset:plottedPosition,pitch:step};
  },[quantitative,plottedPosition]);
  const chooseChargePosition = useCallback((position:number) => {
    if (quantitative?.analysis !== 'charge' || !selectedId || !Number.isFinite(position)) return;
    const {from,to} = quantitative.data;
    const fraction = Math.max(0,Math.min(1,(position-from)/(to-from)));
    void updateGridWorkbenchCard(selectedId,{fraction}).catch(report);
  },[quantitative,selectedId,report]);
  const onChargePlaneDrag = useCallback((plane:GridPlane,phase:GridViewportDragPhase) => {
    if (quantitative?.analysis !== 'charge') return;
    const position = Math.max(quantitative.data.from,Math.min(quantitative.data.to,plane.offset));
    if (phase==='preview') setChargeDrag({resultId:selectedResult?.id,position});
    else {
      setChargeDrag(undefined);
      if (phase==='commit') chooseChargePosition(position);
    }
  },[quantitative,selectedResult?.id,chooseChargePosition]);
  const pickResultId = selectedResult?.id;
  const selectedAnalysisItem = analysisPick?.resultId === pickResultId ? analysisPick?.id : undefined;
  const basinLabels = ownLabelId ? fields?.get(ownLabelId)?.field : undefined;
  const basinId = quantitative?.analysis==='basin' ? selectedAnalysisItem ?? quantitative.data.rows[0]?.id : undefined;
  const basinMask = useMemo(()=>basinLabels && basinId!==undefined ? gridBasinMask(basinLabels,basinId) : undefined,[basinLabels,basinId]);
  async function exportBasinMask() {
    if (!basinMask || basinId===undefined) return;
    try { await exportSavedCube(basinMask,`basin-${basinId}-mask.cub`,{desktop,title:'Basin '+basinId+' mask'}); }
    catch (error) { if (!isAbort(error)) report(error); }
  }
  const chart = active ? (currentPreview && previewData && previewData.card === selectedId ? previewData.data
    : selectedOutput?.kind === 'sample' ? selectedOutput.data : undefined) : undefined;
  const projectedAtoms = useMemo(()=>currentPreview?.plane && displayedFocus && selected?.kind==='slice'
    ? projectGridSliceAtoms(displayedFocus,currentPreview.plane)
    : selectedOutput?.kind==='sample' ? selectedOutput.projectedAtoms : undefined,
  [currentPreview?.plane,displayedFocus,selected?.kind,selectedOutput]);
  const slicePlane = selectedOutput?.kind==='sample' ? currentPreview?.plane ?? selectedOutput.slicePlane : undefined;
  const topologyCards = slicePlane ? state.cards.filter(card=>card.kind==='topology' && card.result?.kind==='quantitative') : [];
  const topologyOverlayCard = topologyCards.find(row=>row.id===selected?.topologyOverlayId);
  const [topologyOverlay,setTopologyOverlay] = useState<GridResultRead>();
  useEffect(()=>{
    if (!active || !topologyOverlayCard?.result) return;
    const id=topologyOverlayCard.result.id;
    let live=true;
    void readGridWorkbenchResult(topologyOverlayCard).then(value=>{
      if (live && value) setTopologyOverlay({generation,id,value});
    },error=>{if (live) setTopologyOverlay({generation,id,error:errorMessage(error)});});
    return ()=>{live=false;};
  },[active,generation,topologyOverlayCard?.result?.id]);
  const overlayRead = topologyOverlay && topologyOverlay.generation===generation && topologyOverlay.id===topologyOverlayCard?.result?.id
    ? topologyOverlay : undefined;
  const projectedPaths = useMemo(()=>{
    const output=overlayRead && 'value' in overlayRead ? overlayRead.value : undefined;
    return slicePlane && output?.kind==='quantitative' && output.payload.analysis==='topology'
      ? projectGridTopologyPaths(output.payload.data,slicePlane) : undefined;
  },[slicePlane,overlayRead]);
  const linePointCount = chart?.kind === 'curve' && chart.mode === 'line' ? chart.points.length : 0;
  const pointCountRef = useRef(linePointCount);
  pointCountRef.current = linePointCount;
  const lineFraction = selected?.kind === 'line' ? selected.lineFraction : undefined;
  const lineSample = useMemo(()=>liveLine && lineFraction !== undefined
    ? add(liveLine[0],scale(sub(liveLine[1],liveLine[0]),lineFraction)) : undefined,[liveLine,lineFraction]);
  useEffect(() => {
    if (!active) return;
    const owner: PlotSamplerOwner = { sampler: createGridPlotSampler(), runs: 0, detached: false };
    plotSampler.current = owner;
    return () => {
      if (plotSampler.current === owner) plotSampler.current = undefined;
      owner.detached = true;
      if (!owner.runs) owner.sampler.dispose();
    };
  }, [generation, active, focusId]);
  const latestGeometryPreview = useRef({ geometry: currentPreview, card: selected, state });
  latestGeometryPreview.current = { geometry: currentPreview, card: selected, state };
  const onLineSampleChange = useCallback((fraction:number|undefined)=>{
    const card = latestGeometryPreview.current.card;
    if (card?.kind !== 'line') return;
    const segments = pointCountRef.current-1;
    const lineFraction = fraction!==undefined && segments>0 ? Math.round(fraction*segments)/segments : fraction;
    void updateGridWorkbenchCard(card.id,{lineFraction}).catch(report);
  },[report]);
  const previewing = active && Boolean(currentPreview && selected && !pending.has(selected.id));
  useEffect(() => {
    if (!previewing || !displayedFocus) return;
    const controller = new AbortController();
    let previous: GeometryPreview | undefined;
    let frame: number;
    async function draw() {
      const { geometry, card, state } = latestGeometryPreview.current;
      if (geometry && card && geometry !== previous && !controller.signal.aborted) {
        previous = geometry;
        try {
          const request = gridSampleRequest(card, state);
          if (geometry.plane && (request.kind === 'slice' || request.kind === 'projection')) request.plane = geometry.plane;
          if (request.kind === 'slice' || request.kind === 'projection') {
            const {x,y} = gridPlaneRanges(request.plane);
            request.plane = {...request.plane,pitch:Math.max(request.plane.pitch,(x[1]-x[0])/96,(y[1]-y[0])/96)};
            if (request.kind === 'projection' && geometry.thickness) {
              const [start,end] = convertGridPosition([...geometry.thickness,0],'angstrom',request.plane.coordinateUnit ?? 'angstrom');
              request.thickness = [start,end];
            }
          }
          if (geometry.line && request.kind === 'line') {
            const unit = request.coordinateUnit ?? 'angstrom';
            request.endpoints = geometry.line.map(point => convertGridPosition(point,'angstrom',unit)) as GridLine;
            request.pitch = Math.max(request.pitch,Math.hypot(...sub(request.endpoints[1],request.endpoints[0]))/256);
          }
          const data = await plotSampler.current?.sampler.sample(displayedFocus!, request, gridWorkbenchPeriodicity(card, displayedFocus), controller.signal);
          if (data && !controller.signal.aborted) setPreviewData({ card: card.id, data });
        } catch { /* Keep the previous samples until the current drag settles. */ }
      }
      if (!controller.signal.aborted) frame = requestAnimationFrame(() => { void draw(); });
    }
    frame = requestAnimationFrame(() => { void draw(); });
    return () => { cancelAnimationFrame(frame); controller.abort(); };
  }, [previewing, selectedId, displayedFocus]);
  const {placedRanges, referenceRange} = useMemo(() => {
    function placedRange(entry:ProjectCubeFieldEntry) {
      const raw = fields?.get(entry.id)?.field;
      const grid = entry.id===previewRigidId ? rigidPlaced?.grid : !viewportRegistrations?.[entry.id] ? entry.grid
        : raw ? positionedGridField(raw, entry.id, viewportRegistrations).grid : undefined;
      const rigidRole=entry.id===rigidMovingDisplayId ? 'moving' as const
        : entry.id===rigidReferenceId ? 'reference' as const : undefined;
      if (grid) return {id:entry.id, materialId:entry.id, grid, rigidRole,
        color:rigidRole ? GRID_RIGID_ROLES[rigidRole].color : colorFor(entry)};
    }
    const rangeEntries = rigidCard
      ? fieldOptions.filter(row=>visibleRigidMaterialIds.has(row.id))
      : visibleEntries;
    const placedRanges = rangeEntries.map(placedRange).filter(value => value !== undefined);
    const reference = referenceEntry && (placedRanges.find(row => row.id === referenceEntry.id) ?? placedRange(referenceEntry));
    return {placedRanges, referenceRange:referenceEntry && reference && {...reference, label:referenceEntry.name, vectors:gridRangeViewAxes(reference.grid)}};
  }, [visibleEntries, referenceEntry, fields, viewportRegistrations, rigidCard, rigidPlaced, previewRigidId,
    rigidMovingDisplayId,rigidReferenceId,visibleRigidMaterialIds,fieldOptions]);
  const overlaySurfaces=useMemo(()=>overlayCards.flatMap(card=>{
    const view=card.result!.display!;
    const raw=fields?.get(view.fieldId)?.field, mapRaw=view.mappingId?fields?.get(view.mappingId)?.field:undefined;
    if (!raw || view.mappingId&&!mapRaw) return [];
    const movesShape=!!rigidPlaced&&view.fieldId===previewRigidId;
    const movesMapping=!!rigidPlaced&&view.mappingId===previewRigidId;
    const field=movesShape ? mapRaw ? rigidPlaced! : raw : positionedGridField(raw,view.fieldId,view.registrations);
    const map=mapRaw && (movesMapping ? rigidPlaced! : positionedGridField(mapRaw,view.mappingId!,view.registrations));
    const periodic=movesMapping&&rigidRegistration&&view.periodicity ? rotateCubeGridPeriodicity(view.periodicity,rigidRegistration) : view.periodicity;
    const bounds=view.mappingRange??[-1,1];
    return [{id:card.id,field,isovalue:view.isovalue,mode:view.mode,positiveColor:view.color,negativeColor:view.negativeColor,
      opacity:view.opacity,finish:view.finish,retainVisibleWhilePending:movesShape||movesMapping,
      rigidDisplay:movesShape&&!mapRaw ? {rotation:rigidSettings.pose.rotation,translation:rigidSettings.pose.translationAngstrom} : undefined,
      mapping:map ? {field:map,automatic:!view.mappingRange,periodic,
        color:{min:bounds[0],max:bounds[1],colors:gridMappedColors(view),reverse:view.reverse,zeroCentered:view.zeroCentered}}:undefined}];
  }),[overlayCards,fields,previewRigidId,rigidPlaced,rigidRegistration,rigidSettings.pose]);
  const mapping = useMemo(() => {
    const row = display?.mappingId ? fields?.get(display.mappingId) : undefined;
    if (!display || !row) return undefined;
    const field = positionedGridField(row.field, row.entry.id, display.registrations);
    const bounds = display.mappingRange ?? [-1,1];
    return { field, automatic:!display.mappingRange, periodic:display.periodicity, colorbarLayout:display.colorbarLayout,
      color: { min:bounds[0], max:bounds[1], colors:gridMappedColors(display),
      reverse: display.reverse, zeroCentered: display.zeroCentered } };
  }, [display, fields]);
  const viewResultKey = display && selectedResult && JSON.stringify([generation, documentId, geometryRevision, selectedResult.id, display.isovalue,
    display.mode, display.mappingRange, displayedFocus?.source.revision, mapping?.field.source.revision]);
  const viewOutput = viewResultKey && viewportResult?.resultKey === viewResultKey ? viewportResult : undefined;
  const mappedMeshPending = viewOutput?.status === 'pending' && !pending.has(selectedId??'');
  latestPreview.current = {session:liveCard,revision:previewRevision,busy:previewBusy||mappedMeshPending};
  useEffect(() => {
    if (!liveCard || previewRevision === undefined || previewBusy || mappedMeshPending || liveUpdate.current ||
      previewRevision === liveCard.firstRevision || previewRevision === resultRevision ||
      (attemptedPreview.current?.session === liveCard && attemptedPreview.current.revision === previewRevision)) return;
    const {cardId} = liveCard;
    const work = new AbortController();
    const refresh = async () => {
      let revision: number | undefined;
      let owner: PlotSamplerOwner | undefined;
      try {
        await waitForGridWorkbenchCardIdle(cardId);
        work.signal.throwIfAborted();
        ({revision} = latestPreview.current);
        if (latestPreview.current.session !== liveCard || latestPreview.current.busy || revision === undefined) return;
        attemptedPreview.current = {session:liveCard,revision};
        if (cardsRoot.current?.querySelector('[data-grid-card="' + cardId + '"] [aria-invalid="true"]')) return;
        if (selected && isGridSampleCard(selected.kind)) {
          owner=plotSampler.current;
          if (owner) owner.runs++;
        }
        await runGridWorkbenchCard(cardId, work.signal, revision, owner?.sampler,undefined,desktop);
        if (!work.signal.aborted) setCardFeedback(rows => {
          if (!rows[cardId]) return rows;
          const { [cardId]: _previous, ...rest } = rows;
          return rest;
        });
      } catch (error) {
        if (!work.signal.aborted && generation === gridProjectGeneration()) {
          const latest = await getGridWorkbenchState(generation).catch(() => undefined);
          if (!work.signal.aborted && latest?.selectedId === cardId &&
            latest.cards.some(card => card.id === cardId && card.revision === revision)) cardNote(cardId, errorMessage(error), true);
        }
      } finally {
        if (owner && --owner.runs === 0 && owner.detached) owner.sampler.dispose();
        if (liveUpdate.current?.work === work) {
          liveUpdate.current = undefined;
          if (!work.signal.aborted) setLiveSettled(count => count + 1);
        }
      }
    };
    // Keep the timer while the slider moves. One render can finish while only
    // the latest draft waits, so a continuous drag still shows intermediate frames.
    liveUpdate.current = {work,timer:setTimeout(() => void refresh(), selected?.kind==='math' || selected?.cumulative ? 220 : 65)};
  }, [liveCard, previewRevision, previewBusy, resultRevision, mappedMeshPending, liveSettled, generation, desktop, selected?.kind, selected?.cumulative]);
  const mappingMin = viewOutput?.statistics?.min, mappingMax = viewOutput?.statistics?.max;
  const mappingAutoRange = useMemo(() => mappingMin != null && mappingMax != null ? [mappingMin,mappingMax] as const : undefined,
    [mappingMin,mappingMax]);
  useLayoutEffect(() => {
    if (active && documentId && selectedId && selectedResult && display && displayedFocus && viewOutput && viewResultKey) {
      return publishGridViewportMcpResult({
        generation, tabRef:documentId, cardId:selectedId, resultId:selectedResult.id, cardRevision:selectedResult.cardRevision,
        fieldId:display.fieldId, mappingId:display.mappingId, isovalue:display.isovalue, mode:display.mode,
        fixedMappingRange:display.mappingRange, sourceRevision:displayedFocus.source.revision, mappingSourceRevision:mapping?.field.source.revision,
        mappingValueUnit:mapping?.field.valueUnit, resultKey:viewResultKey,
      }, viewOutput);
    }
  }, [active,documentId,selectedId,selectedResult,display,displayedFocus,viewOutput,viewResultKey,mapping,generation]);
  const colorbarRange = viewOutput?.statistics?.min == null ? undefined : viewOutput.mappingRange;
  const colorbarOwner = active && selected?.kind === 'mapped' ? JSON.stringify([previewScope, selectedId]) : undefined;
  const currentColorbarOwner = useRef(colorbarOwner);
  currentColorbarOwner.current = colorbarOwner;
  const colorbar = useMemo(() => mapping && colorbarRange
    ? gridMappingColorbar({ ...mapping, color:{ ...mapping.color, min:colorbarRange[0], max:colorbarRange[1] } }, colorbarOwner)
    : undefined, [mapping, colorbarRange, colorbarOwner]);
  const colorbarValues = colorbar && analysisColorbarValues(colorbar);
  const moveColorbar = useCallback((layout:AnalysisColorbarLayout) => {
    if (selectedId && colorbarOwner && currentColorbarOwner.current === colorbarOwner && generation === gridProjectGeneration()) {
      void updateGridWorkbenchCard(selectedId,{colorbarLayout:layout}).catch(report);
    }
  }, [selectedId,colorbarOwner,generation,report]);
  const liveViewKey = useMemo(() => JSON.stringify(state.cards.filter(card => card.result?.display ||
    card.kind==='basin' && card.result?.kind==='quantitative').map(card => card.id)), [state.cards]);
  const viewCache = useMemo(() => ({
    scopeId: JSON.stringify([generation, documentId, contextKey]), liveIds: JSON.parse(liveViewKey) as string[],
  }), [generation, documentId, contextKey, liveViewKey]);
  const viewKind = selected?.kind, averageAxis = selected?.kind === 'average' && !chargePlane ? selected.axis : undefined;
  const averageFraction = selected?.kind === 'average' ? selected.fraction : 0;
  const planeThickness = selected?.kind === 'projection' ? currentPreview?.thickness ?? selected.thickness : undefined;
  const averageDimensions = useMemo(()=>{
    if (averageAxis === undefined || !displayedFocus) return undefined;
    let period:readonly (number|null)[]|undefined;
    try {
      if (selected?.wrapped && selected.periodicity) period = resolveCubeGridPeriodicity(displayedFocus,selected.periodicity);
    } catch {return undefined;}
    return gridAverageDimensions(displayedFocus.grid,averageAxis,period);
  },[averageAxis,displayedFocus,selected?.wrapped,selected?.periodicity]);
  const averageLayer = averageDimensions && gridAverageLayerIndex(averageDimensions.layers,averageFraction);
  const geometryEditable = !!(selected?.open && !pending.has(selected.id));
  const viewportSnap = selected?.snapMode === 'atom' ? 'atom' : 'off';
  const visibleExtrema = viewOutput?.analysis;
  const activeSurfacePick = visibleExtrema && surfacePick?.analysisKey===visibleExtrema.key ? surfacePick : undefined;
  const analysisFocus = activeSurfacePick?.extremum?.position ?? (selectedAnalysisItem===undefined ? undefined
    : quantitative?.analysis==='topology' ? quantitative.data.points.find(row=>row.id===selectedAnalysisItem)?.position
    : quantitative?.analysis==='basin' ? quantitative.data.rows.find(row=>row.id===selectedAnalysisItem)?.position : undefined);
  const analysisFocusRequest = activeSurfacePick?.request ?? analysisPick?.request;
  const analysisGeometry = useMemo(() => {
    if (selected?.kind==='region' && selected.region && displayedFocus) {
      try { return gridAnalysisRegionGeometry(displayedFocus,selected.region); } catch { return undefined; }
    }
    if (chargePlane && comparison!==undefined) return {planes:[gridPlaneCorners({...chargePlane,offset:comparison})]};
    if (quantitative?.analysis==='topology' && selected?.topology?.materialId===selectedResult?.materialId)
      return gridAnalysisTopologyGeometry(quantitative.data,selectedAnalysisItem,selected?.topology?.pointTypes);
    if (quantitative?.analysis==='basin') return {points:quantitative.data.rows.flatMap(row=>row.position ? [{
      center:row.position,radius:row.id===basinId ? .11 : .07,color:gridBasinColor(row.id),
    }] : [])};
    if (visibleExtrema) {
      const scope=selected?.surfaceMarkerScope??'global';
      const focused=activeSurfacePick?.extremum;
      const rows=visibleExtrema.extrema.filter(row=>row.id===focused?.id || scope==='all' || scope==='global'&&row.global || scope==='local'&&!row.global);
      return {points:rows.map(row=>({center:row.position,radius:row.id===focused?.id ? .115 : .065,
        color:row.kind==='maximum'?'#af464b':'#285ab2'}))};
    }
    return undefined;
  },[selected?.kind,selected?.region,selected?.topology?.pointTypes,selected?.topology?.materialId,selectedResult?.materialId,selected?.surfaceMarkerScope,displayedFocus,quantitative,chargePlane,comparison,
    selectedAnalysisItem,basinId,visibleExtrema,activeSurfacePick?.extremum]);
  const scene = useMemo((): GridViewportScene | undefined => {
    if (!active || !documentId) return undefined;
    let layerCorners: GridViewportScene['layerCorners'];
    if (averageDimensions && averageLayer !== undefined && displayedFocus) {
      const {steps,layers:{axis}} = averageDimensions, other = ([0, 1, 2] as const).filter(i => i !== axis);
      const grid = displayedFocus.grid;
      layerCorners = [[0,0],[1,0],[1,1],[0,1]].map(([a,b]) => {
        const position: Vector3 = [0,0,0];
        position[axis] = averageLayer;
        position[other[0]] = a * steps[other[0]]; position[other[1]] = b * steps[other[1]];
        return gridPointAngstrom(grid, position);
      }) as unknown as GridViewportScene['layerCorners'];
    }
    const result: GridViewportScene = {
      documentId, geometryRevision: geometryRevision ?? 0,
      viewCache,
      contextKey: JSON.stringify([contextKey,generation,captureContext,selectedId,focusId,selected?.open]),
      structure: primaryStructure, structures:materialStructures.length ? renderedMaterialStructures : undefined,
      focusedMaterialId:rigidSelection.capture?.materialId??geometryMaterial?.materialId??focusedMaterial?.id,
      bondMaterialId:geometryMaterial?.materialId??focusedMaterial?.id,
      fields: placedRanges,referenceRange,
      cameraFocus:analysisFocus ? {kind:'field',materialId:focusId??cardGeometryId??'',position:analysisFocus,request:analysisFocusRequest} : cameraFocus,
      plane:chargePlane??livePlane,line:liveLine,lineSample,analysisGeometry,
      planeSlideOnly: Boolean(chargePlane),
      onPlaneChange: geometryEditable && chargePlane ? onChargePlaneDrag : geometryEditable && livePlane ? onPlaneDrag : undefined,
      onLineChange: geometryEditable && liveLine ? onLineDrag : undefined,
      onThicknessChange: geometryEditable && planeThickness ? onThicknessDrag : undefined,
      onLineSampleChange:liveLine ? onLineSampleChange : undefined,
      planeThickness, layerCorners,
      atomCapture: rigidSelection.capture ?? analysisSelection.capture ?? (captureCurrent(capture)
        ? { requestId:capture.requestId,atomIds:capture.atoms,materialId:geometryMaterial?.materialId,
          sourceRevision:geometryMaterial?.sourceRevision,frameIndex:geometryMaterial?.frameIndex??null,onPick,onBox:onCaptureBox,
          onMaterialPick:identity => onPick(identity.atomId),
          onMaterialBondPick:capture.kind === 'bond' ? onBondPick : undefined, onCancel:stopCapture } : undefined),
      snap:{mode:viewportSnap,atoms:geometry.atoms}, onGeometryUndo, onViewResult:setViewportResult,
      colorbar:alignment.active ? undefined : colorbar, onColorbarLayoutChange:moveColorbar,
      surfaceInspection:activeSurfacePick,
      rigid:rigidCard?.open&&rigidMoving&&visibleRigidMaterialIds.has(rigidMovingDisplayId)&&!rigidSelection.capture
        ? {settings:rigidSettings,moving:rigidMoving,reference:rigidReference,
        disabled:pending.has(rigidCard.id),onChange:onRigidChange} : undefined,
      surfaces:overlaySurfaces,
    };
    if (basinMask && basinId!==undefined && selectedId) result.surfaces=[...overlaySurfaces,{id:selectedId,field:basinMask,isovalue:.5,
      mode:'positive',positiveColor:gridBasinColor(basinId),opacity:.38}];
    if (!display || !displayedFocus || !selectedId) return result;
    if (viewKind !== 'mapped' || mapping) {
      result.surfaces = [...overlaySurfaces,{ id: selectedId, resultKey:viewResultKey, field: displayedFocus, isovalue: display.isovalue, mode: display.mode,
        positiveColor: display.color, negativeColor: display.negativeColor, opacity: display.opacity,
        finish:display.finish ?? (mapping ? defaultGridMappingAppearance.finish : undefined), mapping }];
    }
    return result;
  }, [active, documentId, geometryRevision, contextKey, generation, captureContext, selectedId, focusId, primaryStructure, materialStructures.length,renderedMaterialStructures, focusedMaterial?.id, placedRanges, referenceRange, cameraFocus,
    livePlane,liveLine,lineSample,capture,display,displayedFocus,mapping,viewCache,viewKind,viewResultKey,averageDimensions,averageLayer,planeThickness,
    geometryEditable,onPlaneDrag,onLineDrag,onLineSampleChange,onThicknessDrag,onPick,onCaptureBox,onBondPick,stopCapture,onGeometryUndo,geometryMaterial,viewportSnap,geometry,selected?.open,
    colorbar,moveColorbar,alignment.active,chargePlane,onChargePlaneDrag,analysisSelection.capture,analysisGeometry,activeSurfacePick,
    basinMask,basinId,analysisFocus,analysisFocusRequest,cardGeometryId,overlaySurfaces,rigidCard?.open,rigidCard?.id,
    rigidMoving,rigidReference,rigidMovingDisplayId,visibleRigidMaterialIds,rigidSettings,pending,onRigidChange,rigidSelection.capture]);
  const visibleScene=useMemo(()=>alignment.project(scene),[scene,alignment.project]);
  useLayoutEffect(()=>{onSceneChange?.(visibleScene);},[visibleScene,onSceneChange]);
  useLayoutEffect(() => () => onSceneChange?.(undefined), [onSceneChange]);


  function renderForm(card: GridWorkbenchCard, presentation: GridCardPresentation) {
    const patch = (value: GridWorkbenchCardPatch) => patchCard(card, value);
    const {plane,line,preview,capturing,allowCapture,generationSource,geometry,canUndo,planes,capturingBond,capturingDirection,captureAtomText} = presentation;
    const retained = new Set(gridCardFieldIds(card));
    const fieldOptions = presentation.fields.filter(row=>presentation.activeFieldIds.has(row.id) || retained.has(row.id));
    const geometryControls = {bonds:geometry?.bonds,selectionOwner:captureContext,snap:card.snapMode,canUndo,
      bondAtomText:(id:string)=>{
        const source=(plane??line)?.bondSource;
        const ids=source?.atoms?.length===2&&sameGeometryOwner(source,geometryOwner)?source.atoms:(JSON.parse(id) as string[]).slice(0,2);
        return captureAtomNumbers(atoms,ids);
      },
      onSnapChange:(snapMode:'atom'|'off')=>patch({snapMode}),
      onUndo:()=>{void undoGeometry(card);}, capturingBond, capturingDirection, captureAtomText,
      onCaptureAtomTextChange:editCaptureText, onConfirmCapture:confirmCapture, onCancelCapture:stopCapture,
      onConfirmNumbers:card.id===selectedId ? (kind:Capture['kind'],text:string,bondId?:string)=>confirmCaptureNumbers(kind,text,bondId) : undefined,
      onCaptureDirection:()=>beginCapture(card,(plane??line)?.directionAtoms??'','direction'),
      onCaptureBond: geometryMaterial ? (text:string,bondId?:string)=>beginCapture(card,text,'bond',bondId) : undefined};
    if (card.kind === 'generate') {
      return <GridGeneration {...generationSource} cardId={card.id} fields={fieldOptions} active={generationSource?.active && card.open}
        runCard={async request=>{await selectGridWorkbenchCard(card.id,true);return runGridGenerationCard({...request,cardId:card.id});}}/>;
    }
    if(card.kind==='rigid') return <GridRigidControls cardId={card.id} entries={fieldOptions.filter(entry=>activeFieldIds.has(entry.id)||entry.id===card.fieldId||entry.id===card.mappingId)}
      fieldId={card.fieldId} mappingId={card.mappingId} resultName={card.resultName} settings={rigidSettings} moving={rigidMoving} reference={rigidReference}
      movingAtoms={rigidSelection.movingAtoms} referenceAtoms={rigidSelection.referenceAtoms} disabled={pending.has(card.id)}
      onSourcesChange={(fieldId,mappingId)=>{setRigidPreview(undefined);patch({fieldId,mappingId});}}
      onTransform={async transform=>{await applyGridWorkbenchRigidTransform(card.id,transform,card.revision);}}
      onSettingsChange={settings=>onRigidChange(settings,'commit')} onNameChange={resultName=>patch({resultName})}
      onFit={()=>{void fitGridWorkbenchRigid(card.id,rigidSettings.sourceIndices??[],rigidSettings.targetIndices??[],card.revision)
        .catch(error=>cardNote(card.id,errorMessage(error),true));}} onGenerate={()=>{void run(card);}}/>;
    const port = card.id===selectedId && analysisSelection.port;
    const atomSources = analysisCaptureKey && port && geometryMaterial?.structure ? {
      [analysisCaptureKey]:{structure:geometryMaterial.structure,port},
    } : undefined;
    const analysisControls = <GridAnalysisControls card={card} entries={fieldOptions}
      materials={materials.filter(row=>row.recycledAt===undefined || card.topology?.materialId===row.id)}
      onPatch={patch} atomSources={atomSources} planes={state.planes}/>;
    if (isGridQuantitativeCard(card)) return <InputSettingsStack>
      {card.kind==='average' && <GridFieldChoice label="数据场" value={card.fieldId} entries={fieldOptions} onChange={fieldId=>patch({fieldId})}/>}
      {analysisControls}
      {card.mappingId && (card.kind==='region'||card.kind==='basin') && <InputSettingsRow>
        <InputSettingsAction onClick={()=>openPlacement(card)}>配准坐标</InputSettingsAction>
        <InputSettingsCheckbox label="当前 CUB 在同一坐标系" checked={card.sameFrame} onChange={sameFrame=>patch({sameFrame})}/>
      </InputSettingsRow>}
      {card.kind!=='topology'&&(card.wrapped||presentation.canWrap) && <InputSettingsCheckbox label="使用已确认晶胞跨胞取样"
        checked={card.wrapped} onChange={wrapped=>toggleWrap(card,wrapped)}/>}
    </InputSettingsStack>;
    if(card.kind==='math') return <GridOperationEditor card={card} entries={fieldOptions} patch={patch} onRegister={()=>openPlacement(card)}
      wrapControl={(card.wrapped||presentation.canWrap)&&<InputSettingsCheckbox
        label="使用已确认晶胞跨胞取样" checked={card.wrapped} onChange={wrapped=>toggleWrap(card,wrapped)}/>}/>;
    if (isGridViewCard(card.kind)) {
      return <GridViewOptions card={card} entries={fieldOptions} field={fieldOptions.find(row => row.id === card.fieldId)}
        mapping={fieldOptions.find(row => row.id === card.mappingId)}
        mappingAutoRange={presentation.mappingAutoRange} colorbar={presentation.colorbar} coordinateIssue={presentation.coordinateIssue}
        patch={patch} onRegister={() => openPlacement(card)} focusOnFieldChange={liveCard?.cardId !== card.id}
        onFocusField={id => requestGridCameraFocus(id, 'field')}
        wrapControl={(card.wrapped || presentation.canWrap) && <InputSettingsCheckbox label="按已确认晶胞跨胞取色" checked={card.wrapped} onChange={wrapped => toggleWrap(card, wrapped)}/>}/>;
    }
    const failed = (error:unknown)=>cardNote(card.id,errorMessage(error),true);
    const resample = (kind?:'line'|'plane',id?:string) => {
      if (card.result?.kind==='sample' && liveCard?.cardId!==card.id) scheduleSamplingRefresh(card,kind,id);
    };
    const patchSampling = (value:GridWorkbenchCardPatch) => {
      void updateGridWorkbenchCard(card.id,value).then(next=>{if (next.revision !== card.revision) resample();},failed);
    };
    const editPlane = (value:Partial<Omit<GridPlaneDefinition,'id'>>) => {
      if (!plane) return;
      const draft={...plane,...value};
      if (['direction','manual'].includes(draft.mode) &&
        ('direction' in value || 'directionKind' in value || 'directionFlip' in value || 'anchor' in value || isGridPrincipalDirection(draft.directionKind)&&'directionAtoms' in value) &&
        (isGridPrincipalDirection(draft.directionKind) ? atoms.length>0 :
          (!gridDirectionUsesAtoms(draft.directionKind) || !!draft.directionAtoms) && ((draft.pointMode??'atom')==='xyz'||!!draft.atoms))) {
        void applyPlane(card,value);
        return;
      }
      void editGridPlaneDefinition(plane.id,{...value,...('atoms' in value ? {atomSource:undefined} : {}),
        ...('bondId' in value ? {bondSource:undefined} : {}),...('directionAtoms' in value ? {directionSource:undefined} : {})})
        .then(()=>{if (value.value) resample('plane',plane.id);},failed);
    };
    const editLine = (value:Partial<Omit<GridLineDefinition,'id'>>) => {
      if (!line) return;
      const draft={...line,...value};
      if (draft.mode==='direction' &&
        ('direction' in value || 'directionKind' in value || 'directionFlip' in value || 'anchor' in value || isGridPrincipalDirection(draft.directionKind)&&'directionAtoms' in value) &&
        (isGridPrincipalDirection(draft.directionKind) ? atoms.length>0 :
          (!gridDirectionUsesAtoms(draft.directionKind) || !!draft.directionAtoms) && (draft.pointMode==='xyz'||!!draft.atoms))) {
        void applyLine(card,value);
        return;
      }
      void editGridLineDefinition(line.id,{...value,...('atoms' in value ? {atomSource:undefined} : {}),
        ...('bondId' in value ? {bondSource:undefined} : {}),...('directionAtoms' in value ? {directionSource:undefined} : {})})
        .then(()=>{if (value.value || value.pitch !== undefined || value.coordinateUnit !== undefined) resample('line',line.id);},failed);
    };
    const layer = card.kind === 'average' && averageDimensions && averageLayer !== undefined
      ? {...averageDimensions.layers,index:averageLayer} : undefined;
    const averageData = selectedOutput?.kind === 'sample' && selectedOutput.data.kind === 'curve'
      && selectedOutput.data.mode === 'average' && card.result?.cardRevision === card.revision ? selectedOutput.data : undefined;
    const layerAtoms=card.snapMode==='atom' && geometry?.atoms.length ? geometry.atoms : undefined;
    function layerActions<T>(find:(direction:-1|1)=>T|undefined,apply:(value:T)=>void) {
      const action=(direction:-1|1)=>{
        const next=pending.has(card.id)||preview ? undefined : find(direction);
        return next===undefined ? undefined : ()=>apply(next);
      };
      return {previous:action(-1),next:action(1)};
    }
    const planeSteps=plane&&layerAtoms ? layerActions(direction=>gridPlaneLayerStep(plane.value,layerAtoms,direction),
      value=>onPlaneDrag(value,'commit')) : undefined;
    const thicknessSteps=plane&&layerAtoms&&card.kind==='projection' ? ([0,1] as const).map(index=>
      layerActions(direction=>gridThicknessLayerStep(plane.value,card.thickness,index,layerAtoms,direction),
        value=>onThicknessDrag(value,'commit'))) as [{previous?:()=>void;next?:()=>void},{previous?:()=>void;next?:()=>void}] : undefined;
    return <InputSettingsStack>
      <InputSettingsRow>
        <GridFieldChoice label="CUB 文件" value={card.fieldId} entries={fieldOptions} onChange={fieldId=>patch({fieldId})}/>
      </InputSettingsRow>
      {card.kind==='average' && analysisControls}
      {(plane || line) && <div className="grid-sampling-pair-cards">
        {plane && <GridPlaneEditor {...geometryControls} key={plane.id} row={plane} displayed={preview?.plane} onChange={editPlane} layerStep={planeSteps}
          onApply={() => {void applyPlane(card);}} onCapture={text=>beginCapture(card,text)} capturing={capturing} allowCapture={allowCapture}/>}
        {line && <GridLineEditor {...geometryControls} key={line.id} row={line} planes={planes} displayed={preview?.line} onChange={editLine}
          onSourceChange={(planeId,followPlane)=>void setGridLinePlaneSource(card.id,planeId,followPlane).then(next=>{
            if (next.result?.kind === 'sample' && next.result.cardRevision !== next.revision) resample('line',line.id);
          },failed)}
          onApply={() => {void applyLine(card);}} onCapture={text=>beginCapture(card,text)} capturing={capturing} allowCapture={allowCapture}/>}
        <GridSamplingWindow plane={preview?.plane ?? plane?.value} line={line}
          onLineRange={lineRange=>patchSampling({lineRange})} onLineChange={editLine} onPlaneChange={value=>editPlane({value})}/>
      </div>}
      {isGridSampleCard(card.kind) && <GridSampleOptions card={card} patch={patchSampling} thicknessLayerSteps={thicknessSteps}
        planeUnit={plane?.value.coordinateUnit} projectedThickness={preview?.thickness}
        averageLayer={layer && {...layer,value:averageData?.points[layer.index]?.value,unit:averageData?.valueUnit}}
        wrapControl={(card.wrapped || presentation.canWrap) && <InputSettingsCheckbox label="按已确认晶胞跨胞取样" checked={card.wrapped} onChange={wrapped => toggleWrap(card, wrapped)}/>}/>}
    </InputSettingsStack>;
  }

  const cardHandlers = useRef<GridCardHandlers>(null!);
  cardHandlers.current = { renderForm, patch: patchCard, remove: deleteCard, run: card => { void run(card); },
    overlay(card,value) {void setGridWorkbenchCardOverlay(card.id,value).catch(report);},
    select(card) {
      stopCapture();
      if (liveSession && liveSession.cardId !== card.id) stopLiveDrawing();
      void selectGridWorkbenchCard(card.id, true).catch(report);
    },
    stop(card) {
      if (liveSession?.cardId === card.id) stopLiveDrawing();
      operations.current.get(card.id)?.abort();
    },
    clear(id) { setCardFeedback(rows => { const { [id]: _old, ...rest } = rows; return rest; }); },
  };
  const selectedCardRef = useRef(selected);
  selectedCardRef.current = selected;
  const setColorScale = useCallback((colorScale: NonNullable<Parameters<typeof GridPlot>[0]['valueKind']>) => {
    const card = selectedCardRef.current;
    if (card) cardHandlers.current.patch(card, { colorScale });
  }, []);
  const chartLayers = chart?.kind === 'curve' && chart.mode === 'average' && averageDimensions &&
    chart.points.length === averageDimensions.layers.count && (!chart.layers || chart.layers.axis === averageAxis)
    ? chart.layers ?? averageDimensions.layers : undefined;
  const cardTitle = selected ? gridCardNames[selected.kind] : '';
  const activeEntry = fieldOptions.find(row => row.id === (selectedResult?.fieldId ?? selected?.fieldId));
  const palette = chart && selected?.colorScale !== 'auto' ? selected?.colorScale : undefined;
  const [showGridBounds, setShowGridBounds] = useGridBoundsVisibility(documentId);
  const ranges=useMemo(()=> showGridBounds ? groupGridRanges((alignment.active&&visibleScene!==scene?visibleScene?.fields??[]:placedRanges)
    .filter(row=>!row.rigidRole)) : [],
    [showGridBounds,alignment.active,visibleScene,scene,placedRanges]);
  const rigidRanges=placedRanges.filter(row=>row.rigidRole);
  const configure = <div className="grid-workbench grid-workbench-config ui-control-surface" data-testid="grid-workbench" ref={cardsRoot} hidden={!active}
    data-drop-active={draggingFiles || undefined}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); setDraggingFiles(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false); }}
    onDrop={event => {
      setDraggingFiles(false);
      const files = Array.from(event.dataTransfer.files);
      if (!files.length) return;
      event.preventDefault(); event.stopPropagation();
      void importFiles(leaseFiles(files)).catch(report);
    }}>
    <InputSettingsLayout className="grid-settings">
      <input type="file" aria-label="导入格点材料文件" ref={filePicker} multiple hidden onChange={event => {
        const files = Array.from(event.target.files ?? []); event.target.value = '';
        if (files.length) void importFiles(leaseFiles(files)).catch(report);
      }}/>
      {alignment.panel}
      <div className="grid-workbench-main-controls" hidden={alignment.active}>
      <GridMaterialLibrary entries={liveMaterials} sourceMaterials={materials} active={active&&!alignment.active} saved={sourceBook?.saved ?? true}
        showGridBounds={showGridBounds} onShowGridBounds={setShowGridBounds}
        visible={state.visibleMaterialIds} selectedId={focusedMaterial?.id}
        onImport={() => filePicker.current?.click()} onProject={() => void openPostprocess()} onClear={() => confirmDeletion({kind:'clear'})}
        onSave={(value,entry) => { void (entry ? setProjectCubeMaterialSaveMode(entry.id,value) : setProjectCubeBookSaved(value)).catch(report); }}
        onShow={(entry, value) => void setGridWorkbenchMaterialVisible(entry.id,value).then(async()=>{
          if (gridProjectGeneration()!==generation) return;
          if(value) await selectGridWorkbenchMaterial(entry.id);
          else {
            forgetGridCameraFocus(entry.id);
            const current=await getGridWorkbenchState(generation);
            if(current.selectedMaterialId===entry.id) await selectGridWorkbenchMaterial(undefined);
          }
        }).catch(report)}
        onFocus={entry => void selectGridWorkbenchMaterial(entry.id).catch(report)}
        onDelete={entry=>confirmDeletion({kind:'material',id:entry.id})} onRename={(entry, name) => renameProjectCubeMaterial(entry.id, name)}
        onAnnotate={entry => { if(entry.field) setAnnotation({entry:entry.field,label:entry.field.functionLabel,unit:entry.field.valueUnit ?? ''}); }}
        onExport={entry => { void exportField(entry.id); }} fieldColor={entry => entry.field ? colorFor(entry.field) : undefined}/>
      {(feedback || importing || !source) && <div className="grid-feedback" data-error={feedback?.error || undefined} role={feedback?.error ? 'alert' : 'status'}>
        <span>{feedback?.message ?? (importing ? '正在读取材料…' : '正在读取项目格点…')}</span>
        {feedback && <button type="button" className="grid-text-button" aria-label="关闭提示" onClick={() => setFeedback(undefined)}>×</button>}
      </div>}
      <div className="grid-card-heading">
        <h2>计算卡片</h2>
        <button type="button" className="button opus-workflow-cta grid-card-add" aria-expanded={adding}
          aria-controls={cardPickerId} disabled={!source} onClick={()=>setAdding(open=>!open)}>
          <Plus size={15} aria-hidden="true"/>添加卡片
        </button>
      </div>
      <div id={cardPickerId} className="grid-card-picker" role="group" aria-label="计算卡片类型" hidden={!adding}
        onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();setAdding(false);cardsRoot.current?.querySelector<HTMLButtonElement>('.grid-card-add')?.focus();}}}>
        {gridWorkbenchKinds.map(kind=><InputSettingsAction key={kind} ariaLabel={'添加 '+gridCardNames[kind]} onClick={()=>{
          stopLiveDrawing();setAdding(false);void createGridWorkbenchCard(kind).catch(report);
        }}>{gridCardNames[kind]}</InputSettingsAction>)}
      </div>
      <InputSettingsStack kind="cards" className="grid-card-stack">
      {state.cards.map(card => <GridCardRow key={card.id} card={card} current={card.id === selectedId}
          overlayVisible={state.visibleCardIds?.includes(card.id)}
          busy={pending.has(card.id)} feedback={cardFeedback[card.id]} handlers={cardHandlers} fields={fieldOptions} activeFieldIds={activeFieldIds}
          canWrap={Boolean(primaryStructure?.cell?.pbc.some(Boolean)
            && primaryStructure.cell.pbcProvenance && primaryStructure.cell.pbcProvenance.kind!=='unconfirmed')}
          plane={state.planes.find(row => row.id === card.planeId)} line={state.lines.find(row => row.id === card.lineId)}
          preview={card.id === selectedId ? currentPreview : undefined} capturing={captureCurrent(capture) && capture.cardId === card.id && capture.kind === 'atoms'}
          capturingBond={captureCurrent(capture) && capture.cardId === card.id && capture.kind === 'bond'}
          capturingDirection={captureCurrent(capture) && capture.cardId === card.id && capture.kind === 'direction'}
          captureAtomText={captureCurrent(capture) && capture.cardId === card.id ? capture.text : undefined}
          allowCapture={Boolean(card.planeId || card.lineId) && allowCapture}
          planes={card.lineId ? planeOptions : undefined} geometry={card.planeId || card.lineId ? geometry : undefined}
          canUndo={geometryUndo.has(card.planeId ?? card.lineId ?? '')}
          mappingAutoRange={card.id === selectedId && card.fieldId === display?.fieldId && card.mappingId === display?.mappingId
            ? mappingAutoRange : undefined}
          colorbar={card.id === selectedId && card.fieldId === display?.fieldId && card.mappingId === display?.mappingId ? colorbar : undefined}
          coordinateIssue={card.id === selectedId ? coordinateIssue : undefined}
          generationSource={card.kind === 'generate' ? generationSource : undefined}/>)}
      </InputSettingsStack>
      </div>
    </InputSettingsLayout>


    {active && unknown[0] && <WorkspaceChoiceDialog title="确认 CUB 坐标单位" onCancel={() => finishUnit(false)} actions={<>
      <InputSettingsAction onClick={() => finishUnit(false)}>取消</InputSettingsAction>
      <InputSettingsAction variant="primary" disabled={!coordinateUnit} onClick={() => finishUnit(true)}>确认导入</InputSettingsAction>
    </>}>
      <p>{unknown[0].file.name} · 文件未给出可直接确认的坐标单位。请按源程序约定选择。</p>
      <GridChoice<SurfaceLengthUnit | ''> label="坐标单位" value={coordinateUnit} values={[[ '', '请选择' ], [ 'angstrom', 'Å · 埃' ], [ 'bohr', 'Bohr · 波尔' ]]}
        onChange={value => setCoordinateUnit(value)}/>
    </WorkspaceChoiceDialog>}
    {active && available && <GridMaterialListDialog title="从本项目加入" onClose={() => { sourceListRequest.current++; setAvailable(null); }}
      empty="本项目暂无可加入的结构、波函数、文件或格点场。"
      notice={projectFeedback && <p role={projectFeedback.error ? 'alert' : 'status'} className="grid-feedback" data-error={projectFeedback.error || undefined}>
        {projectFeedback.message}</p>}
      sections={[
        ...(['structure','wavefunction','output'] as const).map(kind => ({
          title: kind === 'output' ? '作业文件与结果' : materialKindLabel[kind],
          items: projectMaterialCandidates.filter(row => row.kind === kind).map(row => ({
            key:row.id, title:row.label,
            detail:[row.program, row.kind === 'structure' && row.format === 'sciyue' ? '项目模型' : row.format,
              row.frameIndex == null ? undefined : '第 ' + (row.frameIndex + 1) + ' 帧'].filter(Boolean).join(' · '),
            actionLabel:addedProject.has(row.id) ? '已加入' : addingProject.has(row.id) ? '正在加入…' : '加入材料库',
            disabled:addedProject.has(row.id) || addingProject.has(row.id),
            select:() => { void addFromProject(row.id, signal => addGridProjectMaterialCandidate(row, signal)); },
          })),
        })),
        {title:'CUB',items:available.map(row => ({
          key:row.id,title:row.name,detail:[row.source.name,row.functionLabel].join(' · '),
          actionLabel:addedProject.has(row.id) ? '已加入' : addingProject.has(row.id) ? '正在加入…' : '加入材料库',
          disabled:addedProject.has(row.id) || addingProject.has(row.id),
          select:() => { void addFromProject(row.id, async signal => {
            signal.throwIfAborted();
            return { ...await addPostprocessCubeField(row.id), kind:'cube' };
          }); },
        }))},
      ]}/>}
    {active && recycleTarget && <GridMaterialDeleteDialog
      title={recycleTarget.scope.kind==='clear'?'一键清空':'永久删除'}
      question={recycleTarget.scope.kind==='clear' ? '清空格点处理工作台？'
        : '永久删除「' + (recycleTarget.materials[0]?.name ?? (recycleTarget.cards[0] ? gridCardNames[recycleTarget.cards[0].kind as keyof typeof gridCardNames] ?? '旧卡片' : '所选对象')) + '」？'}
      message={'移除 '+recycleTarget.materials.length+' 项材料、'+recycleTarget.cards.length+' 张卡片和 '+recycleTarget.resultCount+' 项卡片结果。'+
        (recycleTarget.runningCount ? '会先停止 '+recycleTarget.runningCount+' 个相关任务。' : '')+'删除后不可撤回。'}
      busy={recycling} error={recycleError||undefined} onCancel={()=>setRecycleTarget(undefined)}
      onConfirm={()=>{void commitRecycle();}}/>}
    {active&&placement&&!alignment.active&&<GridRegistrationDialog
      draft={alignment.error&&!placement.error?{...placement,error:alignment.error}:placement} entries={fieldOptions} busy={placementBusy}
      onChange={setPlacement} onCancel={()=>setPlacement(undefined)} onApply={()=>{void applyPlacement(placement);}}
      onPick={side=>{
        const fieldId=placement[side];
        if(fieldId)alignment.begin(placement.cardId,side,fieldId,side==='moving'?placement.movingAtoms:placement.targetAtoms);
      }}/>}
    {active && annotation && <WorkspaceChoiceDialog title={'标注 ' + annotation.entry.alias} ariaLabel="标注 CUB 场"
      onCancel={() => setAnnotation(undefined)} actions={<>
        <InputSettingsAction onClick={() => setAnnotation(undefined)}>取消</InputSettingsAction>
        <InputSettingsAction variant="primary" disabled={!annotation.label.trim()} onClick={() => {
          void annotateProjectCubeField(annotation.entry.id, { functionLabel: annotation.label, valueUnit: annotation.unit.trim() || null })
            .then(() => setAnnotation(undefined), report);
        }}>保存标注</InputSettingsAction>
      </>}>
      <GridText label="场定义" value={annotation.label} onChange={label => setAnnotation({ ...annotation, label })}/>
      <GridText label="标量单位" value={annotation.unit} onChange={unit => setAnnotation({ ...annotation, unit })} placeholder="留空表示未知"/>
    </WorkspaceChoiceDialog>}
  </div>;
  const results = <div className="grid-workbench grid-workbench-results ui-control-surface" aria-label="格点处理结果" hidden={!active}>
    {(ranges.length > 0 || rigidRanges.length > 0 || (selectedPlane && livePlane)) && <div className="grid-range-legend" aria-label="CUB 范围">
      {rigidRanges.map(row => row.rigidRole && <span key={row.id} data-grid-rigid-role={row.rigidRole}>
        <i style={{background:row.color}}/>{GRID_RIGID_ROLES[row.rigidRole].label} · {fieldOptions.find(item=>item.id===row.id)?.alias}</span>)}
      {ranges.map(row => <span key={row.ids.join('|')}><i style={{ background: row.color }}/>{row.ids.map(id => fieldOptions.find(item => item.id === id)?.alias).filter(Boolean).join(' / ')}</span>)}
      {selectedPlane && livePlane && <small>{selectedPlane.name} · 法向偏移 {pretty(livePlane.offset)} {livePlane.coordinateUnit === 'bohr' ? 'Bohr' : 'Å'}</small>}
    </div>}
    {selected&&!alignment.active&&<InputSettingsSection title={cardTitle} className="grid-result-card">
      {isRetiredGridKind(selected.kind) && <p className="grid-note">旧项目结果 · 只读</p>}
      {resultError && <DismissibleNotice identity={JSON.stringify([generation, selectedResult?.id, resultRetry])}>
        <InputSettingsRow>{resultError}<InputSettingsAction onClick={() => { setResultRead(undefined); setResultRetry(value => value + 1); }}>重新读取</InputSettingsAction></InputSettingsRow>
      </DismissibleNotice>}
      {(selectedOutput || display) && selectedResult && selected.revision !== selectedResult.cardRevision &&
        (liveCard && previewRevision !== liveCard.firstRevision && !cardFeedback[selected.id]?.error
          ? <p className="grid-note" role="status">正在更新预览。</p>
          : <p className="grid-note">显示上次完成的结果。修改后的参数尚未执行。</p>)}
      {currentPreview && previewData && chart === previewData.data && <small className="grid-note" role="status">拖动预览</small>}
      {!!topologyCards.length && <GridChoice label="同坐标系键径投影" value={selected.topologyOverlayId??''} values={[
        ['', '关闭'],...topologyCards.map((row,index)=>[row.id,`${index+1} · ${materials.find(value=>value.id===row.result?.materialId)?.name ?? '临界点与键径'}`] as const),
      ]} onChange={id=>patchCard(selected,{topologyOverlayId:id||null})}/>}
      {overlayRead && 'error' in overlayRead && <DismissibleNotice>{overlayRead.error}</DismissibleNotice>}
      {chart && <GridPlotHost exportReady={selected.revision===selectedResult?.cardRevision&&!currentPreview} key={selected.id} data={chart} plotId={selected.id} title={cardTitle} documentId={documentId ?? undefined}
        resultId={selectedOutput?.kind === 'sample' && chart === selectedOutput.data ? selectedResult?.id : undefined}
        name={formatField(activeEntry) || cardTitle} valueKind={palette} projectedAtoms={projectedAtoms} projectedPaths={projectedPaths}
        selectedLayer={chartLayers && !selected.layerPointCleared ? averageLayer : undefined}
        onSelectLayer={chartLayers ? index=>patchCard(selected,{fraction:index/(chartLayers.span || 1),layerPointCleared:false}) : undefined}
        selectedLinePoint={linePointCount && lineFraction !== undefined ? Math.round(lineFraction*(linePointCount-1)) : undefined}
        onSelectLinePoint={linePointCount>1 ? index=>onLineSampleChange(index/(linePointCount-1)) : undefined}
        onClearPoint={chartLayers ? ()=>patchCard(selected,{layerPointCleared:true}) : linePointCount>1 ? ()=>onLineSampleChange(undefined) : undefined}
        onColorKindChange={setColorScale}/>}
      {quantitative && selectedResult && <><GridAnalysisResults exportReady={selected.revision===selectedResult.cardRevision} payload={quantitative} plotId={selected.id}
        documentId={documentId??undefined} resultId={selectedResult.id} selectedPosition={plottedPosition}
        selectedBasinId={basinId} selectedPointId={selectedAnalysisItem} visiblePointTypes={selected.topology?.pointTypes}
        onSelectCumulativePosition={chooseChargePosition}
        onCumulativeComparisonChange={position=>setChargeCompare(position===undefined?undefined:{resultId:selectedResult.id,position})}
        onSelectBasin={id=>setAnalysisPick({resultId:selectedResult.id,id,request:++focusSerial.current})}
        onSelectPoint={id=>setAnalysisPick({resultId:selectedResult.id,id,request:++focusSerial.current})}
        onExportField={id=>void exportField(id)}/>
        {basinMask && <InputSettingsAction onClick={()=>void exportBasinMask()}>导出选中盆掩膜 CUB</InputSettingsAction>}
      </>}
      {selectedOutput?.kind === 'field' && <InputSettingsStack>
        {selectedOutput.summaryUnavailable && <DismissibleNotice identity={selectedResult?.id}>原结果摘要无法读取。仍可查看和导出下面的 CUB。</DismissibleNotice>}
        <GridIntegralSummary fieldResult={selectedOutput}/>
                {selectedOutput.fields.map(id => <InputSettingsRow key={id}>
          <output>{formatField(fieldOptions.find(row => row.id === id)) || id} · 已入库</output>
          <InputSettingsAction onClick={() => { void exportField(id); }}>导出此 CUB 数据集</InputSettingsAction>
        </InputSettingsRow>)}
      </InputSettingsStack>}
      {display && <div className="grid-view-result">
        <output>{formatField(fieldOptions.find(row => row.id === display.fieldId))} · 等值 {pretty(display.isovalue)}
          {activeEntry?.valueUnit && !['1','dimensionless','无量纲'].includes(activeEntry.valueUnit) ? ' ' + activeEntry.valueUnit : ''}</output>
        {mapping && colorbar && colorbarValues && <div className="grid-mapped-scale">
          <span>{colorbarValues[0]}</span>
          <i style={{ background: analysisColorbarGradient({...colorbar,layout:undefined}) }}/>
          <span>{colorbarValues[1]}</span>
          <small>{formatField(fieldOptions.find(row => row.id === display.mappingId))} · {mapping.field.valueUnit ?? '单位未知'}</small>
        </div>}
        {viewOutput?.status === 'pending' && <p className="grid-note">正在准备等值面。</p>}
        {viewOutput?.error && <p className="grid-note" role="alert">{viewOutput.error}</p>}
        {viewOutput?.status === 'ready' && viewOutput.triangles === 0 && <p className="grid-note">当前等值下没有可显示的表面。</p>}
        {viewOutput?.status === 'ready' && !!viewOutput.triangles && mapping && viewOutput.statistics?.min === null
          && <p className="grid-note">当前等值面没有有效的取色样值。</p>}
      </div>}
      {mapping && viewOutput?.statistics && !!viewOutput.triangles && selectedResult && <InputSettingsSection title="表面性质">
        <GridSurfaceProperties cardId={selected.id} resultKey={selectedResult.id} mapping={mapping.field} statistics={viewOutput.statistics}
          analysis={visibleExtrema} selectedExtremumId={activeSurfacePick?.extremum?.id} selectedInterval={activeSurfacePick?.interval}
          markerScope={selected.surfaceMarkerScope} onMarkerScopeChange={surfaceMarkerScope=>patchCard(selected,{surfaceMarkerScope})}
          onSelectExtremum={extremum=>visibleExtrema&&setSurfacePick({analysisKey:visibleExtrema.key,extremum,request:++focusSerial.current})}
          onSelectBin={interval=>visibleExtrema&&setSurfacePick(interval ? {analysisKey:visibleExtrema.key,interval} : undefined)}/>
      </InputSettingsSection>}
      {!selectedResult && !chart && <p className="grid-note">{selected.kind === 'generate' ? '生成的 CUB 会自动加入卡片册。' : '设置参数后执行，结果在此查看。'}</p>}
    </InputSettingsSection>}
  </div>;
  return <>
    {configurationHost ? createPortal(configure, configurationHost) : configure}
    {resultHost ? createPortal(results, resultHost) : results}
  </>;
}
