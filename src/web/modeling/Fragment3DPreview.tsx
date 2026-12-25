import {DismissibleNotice} from '../DismissibleNotice';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Structure } from '../../core/types';
import { DEFAULT_DISPLAY, type AttachmentPort, type ModelDocument, type DisplaySettings } from '../../modeling/contracts';
import { validateAttachmentPorts } from '../../core/modeling/attachment-ports';
import { cellSegments, type CellFramePresentation } from './render/geometry';
import { createRenderAdapter,requiresCooperativeDisplay, type RenderAdapter } from './render/adapter';
import { bondDisplayRadius } from './structure-display';
import PhysicalAxesOverlay from './PhysicalAxesOverlay';
import type { PhysicalAxisProjection } from './render/camera';
import { observeCanvasBackground, workspaceDefaultBackgroundColor } from './render/viewport-background';
import { getOpusCellAccent, useOpusVisualEdition } from '../opus-review-edition';
import { createLatestMoveScheduler } from './viewport-move-scheduler';
import './fragment-preview.css';

const PREVIEW_HIDDEN_GRACE_MS = 500;

/** Exact read snapshot adapter: no builder initialization, bond perception,
 * hydrogen policy, forcefield, generation, seed edit or application store. */
export type FragmentPreviewKind = 'fragment' | 'copy' | 'crystal' | 'drawing' | 'appearance';
export function fragmentPreviewDocument(snapshot: Structure, sourceKey = snapshot.id, attachmentPorts: readonly AttachmentPort[] = [], kind: FragmentPreviewKind = 'fragment'): ModelDocument {
  const structure = structuredClone(snapshot), ids = structure.atoms.map(atom => atom.id);
  if (kind === 'crystal' && ids.length > 10000) throw new Error('结构超过10000个原子，请选择更小晶胞。');
  if (kind === 'fragment' && ids.length > 500) throw new Error('片段预览需要1–500个有稳定身份的真实有限坐标原子。');
  if (!ids.length || ids.some(id => !id) || new Set(ids).size !== ids.length
    || structure.atoms.some(atom => ![atom.x, atom.y, atom.z].every(Number.isFinite))) throw new Error('三维预览需要非空结构、具有唯一稳定身份的原子和有限坐标。');
  if ((structure.bonds ?? []).some(bond => ![bond.a, bond.b].every(index => Number.isSafeInteger(index) && index >= 0 && index < ids.length))) throw new Error('片段预览的真实键端点无效。');
  validateAttachmentPorts(attachmentPorts, structure);
  const assignments = { layers: [], basis: [], fragments: [], frozenAtomIds: [] };
  return { id: `fragment-preview:${sourceKey}`, revision: 0, draft: { structure, assignments,
    revision: 0, selectedIds: [], touchedIds: [], assignmentIssues: [], createdFrom: {}, past: [], future: [], dirty: false,
    baseAtomIds: ids as string[], baseStructure: structuredClone(structure), baseAssignments: structuredClone(assignments),
  }, selection: { atomIds: [], bonds: [], auxiliaryIds: [], portIds: [] }, auxiliaryRelations: [], deletedBonds: [], attachmentPorts: structuredClone([...attachmentPorts]), canUndo: false, canRedo: false };
}

export interface FragmentPreviewControls { center(): void; resetView(): void }
export interface Fragment3DPreviewProps { snapshot: Structure; attachmentPorts?: readonly AttachmentPort[]; sourceKey?: string; activeAtomIndex?: number; onActiveAtomChange?(index: number): void; disabled?: boolean; compact?: boolean; display?: DisplaySettings; height?: number; kind?: FragmentPreviewKind; summary?: string; cellPresentation?: CellFramePresentation; preserveCamera?: boolean; active?: boolean; showAxes?: boolean; onControlsReady?(controls: FragmentPreviewControls | null): void }
/** Preview observes appearance defaults, but keeps its own port/anchor semantics. */
export function fragmentPreviewDisplay(display: DisplaySettings = DEFAULT_DISPLAY, kind: FragmentPreviewKind = 'fragment', canvasBackground?: string): DisplaySettings {
  if(kind==='appearance')return {...display,alignment:'off',legend:false,colorMode:'elements',atomNumbers:false,elementNames:false,stereochemistry:false};
  return { ...DEFAULT_DISPLAY, ...(canvasBackground ? { backgroundColor: display.backgroundColor ?? canvasBackground } : {}), periodicDisplay:display.periodicDisplay, structurePreset:display.structurePreset,structureFinish:display.structureFinish,structureLighting:display.structureLighting,structureSizing:display.structureSizing,vdwShell:display.vdwShell, representation: display.representation, elementColors: display.elementColors, atomScale: display.atomScale, bondScale: display.bondScale, elementScales: display.elementScales, depthFade: display.depthFade, atomNumbers: kind === 'fragment' || (kind === 'copy' && display.atomNumbers), legend: false, cell: kind === 'crystal', alignment: 'off' };
}
export const FRAGMENT_PREVIEW_CAMERA = { orthographic: true } as const;
/** Project atom centres with the renderer's exact current atom envelope.
 * Radius is display-only, never an atom-coordinate edit or bond length.
 * Orthographic projection is affine; the row norms give its screen radius
 * in any current rotation, including a one-atom snapshot. */
export function fragmentPreviewProjectedExtent(instance:Pick<RenderAdapter,'project'|'atomRadius'>,snapshot:Structure,display?:DisplaySettings,cellPresentation?:CellFramePresentation):number {
  const settings=display??DEFAULT_DISPLAY,bonded=new Set((snapshot.bonds??[]).flatMap(bond=>[bond.a,bond.b]));
  const points=snapshot.atoms.map((atom,index)=>{
    const origin:[number,number,number]=[atom.x,atom.y,atom.z],centre=instance.project(origin);
    // Thick rods can exceed a small CPK sphere. Their centreline lies between
    // these endpoints, so the shared bond radius also belongs in the bound.
    const envelope=Math.max(instance.atomRadius(atom.element,settings),settings.representation!=='vdw'&&bonded.has(index)?bondDisplayRadius(settings):0);
    const axes=([0,1,2] as const).map(axis=>{const p:[number,number,number]=[...origin];p[axis]+=envelope;const projected=instance.project(p);return {x:projected.x-centre.x,y:projected.y-centre.y};});
    return {x:centre.x,y:centre.y,rx:Math.hypot(...axes.map(p=>p.x)),ry:Math.hypot(...axes.map(p=>p.y))};
  });
  if (settings.cell && snapshot.cell) for (const corner of cellSegments(snapshot.cell,cellPresentation).flat()) {
    const projected = instance.project(corner);
    points.push({ x: projected.x, y: projected.y, rx: 0, ry: 0 });
  }
  if(!points.length||points.some(p=>![p.x,p.y,p.rx,p.ry].every(Number.isFinite)))return NaN;
  const bounds=points.reduce((box,p)=>({left:Math.min(box.left,p.x-p.rx),right:Math.max(box.right,p.x+p.rx),top:Math.min(box.top,p.y-p.ry),bottom:Math.max(box.bottom,p.y+p.ry)}),{left:Infinity,right:-Infinity,top:Infinity,bottom:-Infinity});return Math.max(bounds.right-bounds.left,bounds.bottom-bounds.top);
}
/** Bounded measured fit. The adapter's verified zoom mapping is exp(-.0015
 * delta), with delta capped at 300; remeasure after every step instead of
 * assuming a fixed model size or imposing an unverified zoom constant. */
export function fitFragmentPreview(instance:Pick<RenderAdapter,'project'|'atomRadius'|'zoom'>,snapshot:Structure,width:number,height:number,display?:DisplaySettings,cellPresentation?:CellFramePresentation):boolean {
  const shortSide=Math.min(width,height);if(!Number.isFinite(shortSide)||shortSide<32)return false;
  for(let step=0;step<12;step++){
    const extent=fragmentPreviewProjectedExtent(instance,snapshot,display,cellPresentation);if(!Number.isFinite(extent)||extent<=0)return false;
    if(extent>=shortSide*.62&&extent<=shortSide*.72)return true;
    const delta=Math.max(-300,Math.min(300,-Math.log(shortSide*.67/extent)/.0015));
    instance.zoom(delta);
  }
  const extent=fragmentPreviewProjectedExtent(instance,snapshot,display,cellPresentation);return extent>=shortSide*.6&&extent<=shortSide*.75;
}
export function fragmentPreviewChoiceIndex(snapshot: Structure, sourceKey: string | undefined, start: { snapshot: Structure; sourceKey?: string }, atomId: string): number | null {
  if (snapshot !== start.snapshot || sourceKey !== start.sourceKey) return null;
  const index = snapshot.atoms.findIndex(atom => atom.id === atomId);
  return index < 0 ? null : index;
}

export default function Fragment3DPreview(props: Fragment3DPreviewProps) {
  const canvas = useRef<HTMLDivElement>(null), surface = useRef<HTMLDivElement>(null), adapter = useRef<RenderAdapter | null>(null), latest = useRef(props);
  latest.current = props;
  const preview = useMemo(() => { try { return { document: fragmentPreviewDocument(props.snapshot, props.sourceKey, props.attachmentPorts, props.kind), error: '' }; } catch (error) { return { document: null, error: error instanceof Error ? error.message : String(error) }; } }, [props.snapshot, props.sourceKey, props.attachmentPorts, props.kind]);
  const current = useRef(preview); current.current = preview;
  const framed = useRef<{snapshot:Structure;sourceKey?:string;sizeKey:string}|null>(null),lastSize=useRef({width:0,height:0});
  const drag = useRef<{ pointerId: number; x: number; y: number; view: number[]; moved: boolean; snapshot: Structure; sourceKey?: string; mode:'rotate'|'pan' } | null>(null);
  const [ready, setReady] = useState(false), [failure, setFailure] = useState('');
  const [generation,setGeneration]=useState(0);
  const redrawFailure=useRef<(error:unknown)=>void>(()=>{});
  const recoveryUsed=useRef(false);
  const [axes,setAxes]=useState<PhysicalAxisProjection[]>([]);
  const [activated,setActivated]=useState(props.active!==false);
  const savedCamera=useRef<{sourceKey?:string;snapshot:Structure;view:number[]}|null>(null);
  const [darkCanvasBg, setDarkCanvasBg] = useState<string | undefined>(undefined);
  const opusEdition = useOpusVisualEdition();
  const darkCanvasBgRef = useRef<string | undefined>(undefined);
  darkCanvasBgRef.current = darkCanvasBg;
  const opusEditionRef = useRef(opusEdition);
  opusEditionRef.current = opusEdition;
  const [moveScheduler] = useState(() => createLatestMoveScheduler<
    | { kind: 'drag'; view: number[]; dx: number; dy: number; mode: 'rotate' | 'pan' }
    | { kind: 'hover'; x: number; y: number }
  >(
    cb => (canvas.current?.ownerDocument.defaultView ?? window).requestAnimationFrame(cb),
    id => (canvas.current?.ownerDocument.defaultView ?? window).cancelAnimationFrame(id),
    sample => {
      const instance = adapter.current;
      if (!instance) return;
      if (sample.kind === 'drag') {
        instance.camera(sample.view, sample.dx, sample.dy, sample.mode);
        updateAxes();
      } else if (!drag.current) {
        instance.hover(instance.pick({ x: sample.x, y: sample.y }));
      }
    },
  ));
  useEffect(()=>{
    if(props.active!==false){setActivated(true);return;}
    // Retain the live 2D-drawing preview renderer across brief hides; release
    // idle settings/library WebGL contexts after the standard 500ms grace period.
    if(!activated||props.kind==='drawing')return;
    const win=canvas.current?.ownerDocument.defaultView??window;
    const timer=win.setTimeout(()=>{
      if(adapter.current&&framed.current){
        try{savedCamera.current={sourceKey:framed.current.sourceKey,snapshot:framed.current.snapshot,view:adapter.current.getView()};}
        catch{/* ignore disposed view */}
      }
      setActivated(false);
    },PREVIEW_HIDDEN_GRACE_MS);
    return()=>win.clearTimeout(timer);
  },[props.active,activated,props.kind]);
  useEffect(() => {
    const owner = canvas.current?.ownerDocument;
    if (!owner) return;
    const syncBg = () => {
      const ds = owner.documentElement?.dataset;
      const dark = ds?.interfaceParadigm === 'dark-studio' || ds?.viewportBackdrop === 'dark';
      setDarkCanvasBg(dark ? workspaceDefaultBackgroundColor(owner) : undefined);
    };
    syncBg();
    return observeCanvasBackground(owner, syncBg);
  }, []);
  const drawing=useRef<AbortController|null>(null);
  function clearDrag() { moveScheduler.cancel(); const own = drag.current; drag.current = null; if (own && surface.current?.hasPointerCapture(own.pointerId)) surface.current.releasePointerCapture(own.pointerId); }
  function updateAxes() {
    if(latest.current.showAxes&&adapter.current)setAxes(adapter.current.axes());
  }
  function draw() {
    const document = current.current.document, p = latest.current; if (!document || !adapter.current || p.active===false) return;
    const atom = !p.kind || p.kind==='fragment' || p.kind==='copy' ? document.draft.structure.atoms[p.activeAtomIndex ?? 0] : undefined;
    const settings = fragmentPreviewDisplay(p.display, p.kind, darkCanvasBgRef.current);
    const instance=adapter.current,renderDocument={ ...document, selection: { ...document.selection, atomIds: atom?.id ? [atom.id] : [] } };
    const fit=()=>{
    const sizeKey=JSON.stringify([p.kind,p.cellPresentation,p.display?.representation,p.display?.atomScale,p.display?.bondScale,p.display?.elementScales]);
    const sourceChanged=framed.current?.snapshot!==p.snapshot||framed.current.sourceKey!==p.sourceKey;
    const retained=p.preserveCamera && framed.current && framed.current.sourceKey===p.sourceKey;
    if((sourceChanged||framed.current?.sizeKey!==sizeKey)&&!retained){
      const restored = savedCamera.current && savedCamera.current.snapshot === p.snapshot && savedCamera.current.sourceKey === p.sourceKey ? savedCamera.current.view : null;
      if (restored) {
        savedCamera.current = null;
        instance.setView(restored);
        const bounds=canvas.current!.getBoundingClientRect();lastSize.current={width:bounds.width,height:bounds.height};
        framed.current={snapshot:p.snapshot,sourceKey:p.sourceKey,sizeKey};
      } else {
        if(sourceChanged){instance.resetView();if(p.kind==='drawing'){const view=instance.getView();view.splice(4,4,0,0,0,1);instance.setView(view);}}
        const bounds=canvas.current!.getBoundingClientRect();lastSize.current={width:bounds.width,height:bounds.height};
        fitFragmentPreview(instance,p.snapshot,bounds.width,bounds.height,settings,p.cellPresentation);framed.current={snapshot:p.snapshot,sourceKey:p.sourceKey,sizeKey};
      }
    }
    framed.current={snapshot:p.snapshot,sourceKey:p.sourceKey,sizeKey};
    updateAxes();
    };
    const themeCellColor = p.kind === 'crystal' && !p.display?.cellStyle ? getOpusCellAccent(opusEditionRef.current, Boolean(darkCanvasBgRef.current)) : undefined;
    const renderSettings: DisplaySettings = themeCellColor ? { ...settings, cellStyle: { color: themeCellColor, lineStyle: 'solid', width: 1, ...settings.cellStyle } } : settings;
    if(instance.drawAsync&&(drawing.current||instance.cooperativeDisplay?.()||requiresCooperativeDisplay(renderDocument,renderSettings))){
      drawing.current?.abort();const own=new AbortController();drawing.current=own;
      const isCurrent=()=>!own.signal.aborted&&drawing.current===own&&adapter.current===instance&&latest.current.snapshot===p.snapshot&&latest.current.sourceKey===p.sourceKey&&latest.current.display===p.display;
      void instance.drawAsync(renderDocument,renderSettings,undefined,undefined,undefined,undefined,{cellPresentation:p.cellPresentation,isCurrent},own.signal).then(()=>{if(isCurrent())fit();}).catch(error=>{if(isCurrent())redrawFailure.current(error);}).finally(()=>{if(drawing.current===own)drawing.current=null;});
    }else{
      try{instance.draw(renderDocument,renderSettings,undefined,undefined,undefined,undefined,{cellPresentation:p.cellPresentation});fit();}
      catch(error){redrawFailure.current(error);}
    }
  }
  useEffect(() => {
    if (!current.current.document || !activated) return;
    let cancelled = false, resize: ResizeObserver | undefined;
    const node = canvas.current!, win = node.ownerDocument.defaultView!;
    const cancel = () => clearDrag();
    setReady(false);setFailure('');
    // A lost thumbnail context must never unmount the model workspace.
    let retry:number|undefined,failed=false;
    const fail=(error:unknown,lost=false)=>{
      if(cancelled||failed)return;
      failed=true;
      setReady(false);
      const instance=adapter.current;
      const contextLost=lost||instance?.presentationContextAvailable?.()===false;
      clearDrag();drawing.current?.abort();resize?.disconnect();
      adapter.current=null;framed.current=null;
      instance?.dispose();
      if(contextLost&&!recoveryUsed.current){
        recoveryUsed.current=true;
        retry=win.setTimeout(()=>{if(!cancelled)setGeneration(n=>n+1);},250);
      }else setFailure(error instanceof Error?error.message:String(error));
    };
    redrawFailure.current=fail;
    void createRenderAdapter(node, {...FRAGMENT_PREVIEW_CAMERA,onContextLost:()=>queueMicrotask(()=>fail('三维预览的绘图环境已失活，请重新打开预览。',true))}).then(instance => {
      if (cancelled||failed) { instance.dispose(); return; }
      adapter.current = instance; draw(); if(failed)return; setReady(true);
      resize = new ResizeObserver(() => {
        const {width,height}=node.getBoundingClientRect(), prior=lastSize.current;
        if(width<=0||height<=0)return;
        clearDrag();
        try{instance.resize();}catch(error){fail(error);return;}
        if(failed)return;
        if(width===prior.width&&height===prior.height)return;
        lastSize.current={width,height};
        const p=latest.current, currentFrame=framed.current;
        if(p.kind!=='appearance'||p.active===false||currentFrame?.snapshot!==p.snapshot||currentFrame.sourceKey!==p.sourceKey)return;
        const settings=fragmentPreviewDisplay(p.display,p.kind);
        // A narrower stage can become shorter without changing the source or
        // orientation. Keep a fitting view and only correct oversized zoom.
        if(fragmentPreviewProjectedExtent(instance,p.snapshot,settings,p.cellPresentation)>.9*Math.min(width,height)){
          fitFragmentPreview(instance,p.snapshot,width,height,settings,p.cellPresentation);
          updateAxes();
        }
      });
      resize.observe(node);
    }).catch(error=>fail(error));
    win.addEventListener('blur', cancel);
    const wheel = (event: WheelEvent) => {
      if(latest.current.kind==='appearance'&&!event.altKey)return;
      event.preventDefault(); event.stopPropagation();
      if(!drag.current&&adapter.current){adapter.current.zoom(event.deltaY);updateAxes();}
    };
    surface.current!.addEventListener('wheel', wheel, { passive: false });
    const target = surface.current!;
    return () => { cancelled = true;if(retry!==undefined)win.clearTimeout(retry);drawing.current?.abort();drawing.current=null; clearDrag(); win.removeEventListener('blur', cancel); target.removeEventListener('wheel', wheel); resize?.disconnect(); adapter.current?.dispose(); adapter.current = null;framed.current=null; };
  }, [Boolean(preview.document),activated,generation]);
  useEffect(() => { clearDrag(); if (ready) draw(); }, [ready, preview, props.sourceKey, props.activeAtomIndex, props.display, props.cellPresentation, props.active, props.showAxes, darkCanvasBg, opusEdition]);
  useEffect(()=>{
    if(!ready)return;
    const reset=(retainRotation:boolean)=>{const instance=adapter.current,p=latest.current;if(!instance||!current.current.document||p.active===false)return;clearDrag();const previous=instance.getView();instance.resetView();const view=instance.getView();view.splice(4,4,...(retainRotation?previous.slice(4,8):p.kind==='drawing'?[0,0,0,1]:view.slice(4,8)));instance.setView(view);const bounds=canvas.current!.getBoundingClientRect();fitFragmentPreview(instance,p.snapshot,bounds.width,bounds.height,fragmentPreviewDisplay(p.display,p.kind),p.cellPresentation);updateAxes();};
    props.onControlsReady?.({center:()=>reset(true),resetView:()=>reset(false)});
    return()=>props.onControlsReady?.(null);
  },[ready,props.onControlsReady]);
  function down(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation(); if (!adapter.current || !current.current.document || (event.button !== 0 && !(props.kind==='drawing'&&event.button===1)) || drag.current) return;
    event.preventDefault(); drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, view: adapter.current.getView(), moved: false, snapshot: latest.current.snapshot, sourceKey: latest.current.sourceKey,mode:props.kind==='drawing'&&(event.button===1||event.shiftKey)?'pan':'rotate' };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation(); const instance = adapter.current; if (!instance) return;
    const own = drag.current;
    if (!own) {
      const p = latest.current;
      if (!p.onActiveAtomChange || p.disabled || p.kind==='crystal' || p.kind==='drawing' || p.kind==='appearance') return;
      moveScheduler.schedule({ kind: 'hover', x: event.clientX, y: event.clientY });
      return;
    }
    if (own.pointerId !== event.pointerId) return;
    const dx = event.clientX - own.x, dy = event.clientY - own.y; own.moved ||= Math.hypot(dx, dy) >= 4;
    if (own.moved) moveScheduler.schedule({ kind: 'drag', view: own.view, dx, dy, mode: own.mode });
  }
  function up(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation(); const own = drag.current; if (!own || own.pointerId !== event.pointerId) return;
    move(event); moveScheduler.flush(); clearDrag(); const p = latest.current;
    if (own.moved || p.disabled || p.kind==='crystal' || p.kind==='drawing' || p.kind==='appearance') return;
    const pick = adapter.current?.pick({ x: event.clientX, y: event.clientY });
    if (pick?.kind === 'atom') { const index = fragmentPreviewChoiceIndex(p.snapshot, p.sourceKey, own, pick.atomId); if (index !== null) p.onActiveAtomChange?.(index); }
  }
  return <section className={`fragment-3d-preview${props.compact?' fragment-3d-preview-compact':''}`} data-testid="fragment-3d-preview" data-preview-kind={props.kind ?? 'fragment'} data-source-key={props.sourceKey ?? props.snapshot.id} data-ready={ready} data-projection="orthographic" aria-label={props.kind === 'appearance' ? props.snapshot.name+'外观预览' : props.kind === 'drawing' ? '二维草稿的只读三维预览' : props.kind === 'crystal' ? '真实晶体三维预览' : '真实片段三维预览'}>
    <div className="fragment-3d-stage" style={props.height===undefined?undefined:{height:props.height,minHeight:160}}><div ref={canvas} className="fragment-3d-canvas"/>{props.showAxes && props.display && axes.length>0 && <PhysicalAxesOverlay axes={axes} display={props.display}/>}<div data-no-reorder ref={surface} className="fragment-3d-surface" data-testid="fragment-3d-surface" tabIndex={0} aria-label="拖动或按方向键旋转，加减号缩放" onKeyDown={event=>{if(props.kind==='drawing')event.stopPropagation();if(event.key==='+'||event.key==='='||event.key==='-'){event.preventDefault();event.stopPropagation();adapter.current?.zoom(event.key==='-'?80:-80);updateAxes();}else if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)){event.preventDefault();event.stopPropagation();adapter.current?.step(({ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down'} as const)[event.key as 'ArrowLeft'|'ArrowRight'|'ArrowUp'|'ArrowDown']);updateAxes();}}} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={clearDrag} onLostPointerCapture={clearDrag} onPointerLeave={() => { if (!drag.current) adapter.current?.hover({ kind: 'none', worldPoint: [0, 0, 0] }); }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}/></div>
    {(preview.error || failure) && <DismissibleNotice role="alert">{preview.error || failure}</DismissibleNotice>}
    {props.kind === 'crystal' && <p>{props.summary ?? <>实际 {props.snapshot.atoms.length} 个原子</>}</p>}
  </section>;
}
