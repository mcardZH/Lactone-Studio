import { useCallback,useMemo,useState, type ReactNode, type DragEvent } from 'react';
import { Atom, Link2, Orbit, Waves, Zap, Layers, Magnet, Ruler, FlaskConical, ChartNoAxesCombined } from 'lucide-react';
import type { TrajectoryResult } from '../../results/contracts';
import type {Structure} from '../../core/types';
import type {GeneratedXtbProvenance} from '../../results/xtb-generated-source';
import {generatedXtbAnalysisRevision,generatedXtbMethodAllowed} from '../../results/generated-xtb-policy';
import type { AtomicProperty } from '../../results/scientific-contracts';
import { InputTaskChoice, InputSettingsLayout, InputSettingsCheckbox } from '../InputSettingsLayout';
import { InputSettingsCard } from '../InputSettingsFields';
import PostprocessPlot, { type PostprocessOrbitalSelection } from './PostprocessPlot';
import { PostprocessEnergyPanel } from './PostprocessNumericBook';
import OrbitalControls from './OrbitalControls';
import type {ProfessionalSourceContext,ProfessionalChargeDisplay} from './analysis-comparison';
import AnalysisControls, { type AnalysisControlsContext, type AnalysisHighlightProps, type ChargeAnalysis, type BondAnalysis, type AnalysisDisplaySettings } from './AnalysisControls';
import type {AnalysisColorbarLayout} from './analysis-colorbar-layout';
import {useAnalysisFeedback} from './AnalysisFeedback';
import { createPostprocessPlotSnapshot, postprocessScfState, type PostprocessPlotSnapshot } from './PostprocessPresentation';
import TDDFTControls from './TDDFTControls';
import VibrationControls, { type VibrationControlsProps } from './VibrationControls';
import { AnalysisTaskLayout, AnalysisMethodDetails } from './AnalysisTaskLayout';
import './Postprocess.css';

export interface PostprocessAtomicDisplay { property: AtomicProperty | null; color: boolean; labels: boolean }
export type AnalysisPage = 'energy' | 'charges' | 'bonds' | 'orbitals' | 'trajectory' | 'excited' | 'vibrations'|'surface'|'interaction'|'reactivity';
/** Trusted generation establishes only the individually accepted capabilities. */
export function generatedXtbAnalysisReason(source:GeneratedXtbProvenance|undefined,page:AnalysisPage,context?:{analysisRevision?:string;structureAvailable?:boolean}):string|undefined {
  if(!source)return undefined;
  if((page==='energy'||page==='charges')&&source.capabilities.includes('native-properties'))return undefined;
  if((page==='orbitals'||page==='reactivity')&&source.capabilities.includes('orbitals'))return undefined;
  if(page==='surface')return undefined;
  // g-xTB policies belong to the converted analysis asset, never the raw Molden.
  const revision=context&&!context.analysisRevision?'':generatedXtbAnalysisRevision(source,context?.analysisRevision);
  if(page==='bonds'&&['mayer','laplacian'].some(method=>generatedXtbMethodAllowed(source.analysisPolicy,revision,'bond-orders',method)))return undefined;
  if(page==='interaction'&&context?.structureAvailable)return undefined;
  if(page==='interaction'&&['iri','rdg','igmh'].some(method=>generatedXtbMethodAllowed(source.analysisPolicy,revision,'interaction',method)))return undefined;
  if(page==='excited')return '基态 Molden 不含激发态、跃迁或 NTO 数据。';
  if(page==='vibrations')return '当前来源不含 Hessian 或振动模式。';
  if(page==='reactivity')return '当前来源没有可用的前线轨道数据。';
  return '当前来源缺少此分析所需的数据。';
}
export interface AnalysisCardDeckProps {
  allowedPages?: readonly AnalysisPage[];
  fixedPesPages?: boolean;
  activeId?: string; disabled?: boolean;
  onSelect(page: AnalysisPage): void;
  onAdd?(page: AnalysisPage): void;
  onCardDrag?(page: AnalysisPage, event: DragEvent<HTMLDivElement>): void;
  unavailableReason?(page: AnalysisPage): string | undefined;
}
export interface PostprocessDisplayPanelProps extends AnalysisHighlightProps {
  unavailableReason?(page:AnalysisPage):string|undefined;
  result: TrajectoryResult | null; currentIndex: number; disabled?: boolean;
  structure?:Structure;
  onPrintedAtomHighlight?:AnalysisHighlightProps['onAtomHighlight'];
  analysisPage?:string; onAnalysisPageChange?(page:string):void;
  active?: boolean; hideEntries?: boolean; cancelOnInactive?: boolean;
  onAdd?(page: AnalysisPage): void;
  onCardDrag?(page: AnalysisPage, event: DragEvent<HTMLDivElement>): void;
  atomicDisplay: PostprocessAtomicDisplay; onAtomicDisplay(value: PostprocessAtomicDisplay): void;
  dipoleVisible: boolean; dipoleAvailable: boolean; onDipoleVisible(value: boolean): void;
  orbitalControls?: ReactNode; wavefunctionMissingLabel?: string;
  /** Hide capability controls without changing their native owner lifetime. */
  wavefunctionAvailable?: boolean; trajectoryControls?: ReactNode;
  vibrationControls?: Pick<VibrationControlsProps, 'onProjection' | 'onExtractStructure' | 'onExportGif' | 'onError'>;
  onOpenPlot(snapshot: PostprocessPlotSnapshot): void;
  onSelectOrbital?(selection: PostprocessOrbitalSelection): void;
  analysis?: AnalysisControlsContext;
  analysisSessionStatus?:{preparing:boolean;error?:string};
  sourceContext?:ProfessionalSourceContext;onProfessionalCharges?(projection:ProfessionalChargeDisplay|null):void;
  onColorbarLayoutReady?(setter:((layout:AnalysisColorbarLayout)=>void)|null):void;
  analysisOwnerId?:string;
  /** Legacy compatibility only; table formats are not injected across cards. */
  decimals?:number;onDecimalsChange?(value:number):void;
  surfaceControls?:ReactNode;
  interactionControls?:ReactNode;
  excitationControls?:ReactNode;
  reactivityControls?:ReactNode;
  onChargeAnalysis?(result: ChargeAnalysis | null, display: AnalysisDisplaySettings, comparisons?: readonly ChargeAnalysis[]): void;
  onBondAnalysis?(result: BondAnalysis | null, display: AnalysisDisplaySettings, comparisons?: readonly BondAnalysis[]): void;
}
export const ANALYSIS_ENTRIES = [
  { id: 'energy', label: '能量', icon: Zap }, { id: 'charges', label: '电荷', icon: Atom }, { id: 'bonds', label: '键级', icon: Link2 }, { id: 'orbitals', label: '轨道', icon: Orbit },
  { id: 'trajectory', label: '轨迹', icon: ChartNoAxesCombined },
  { id: 'vibrations', label: '振动', icon: Waves }, { id: 'excited', label: '激发', icon: Zap }, { id: 'surface', label: '分子表面', icon: Layers },
  { id: 'interaction', label: '相互作用', icon: Link2 }, { id: 'geometry', label: '几何', icon: Ruler, pending: true }, { id: 'reactivity', label: '反应性', icon: FlaskConical }, { id: 'magnetic', label: '磁性响应', icon: Magnet, pending: true },
] as const;
function setPostprocessSlotCue(role: 'output' | 'wavefunction' | null) {
  if (typeof document === 'undefined') return;
  document.querySelectorAll<HTMLElement>('.postprocess-file-slot[data-opus-slot-cue]').forEach((el) => {
    delete el.dataset.opusSlotCue;
  });
  if (!role) return;
  document.querySelectorAll<HTMLElement>(`.postprocess-file-slot[data-slot-role="${role}"]`).forEach((el) => {
    el.dataset.opusSlotCue = 'true';
  });
}

export function AnalysisCardDeck(p: AnalysisCardDeckProps) {
  const {notify,feedback}=useAnalysisFeedback();
  const request=(page:AnalysisPage,add=false)=>{const reason=p.unavailableReason?.(page);if(reason){notify(reason);return;}if(p.disabled){notify('请先载入计算来源。');return;}(add?p.onAdd??p.onSelect:p.onSelect)(page);};
  return <InputSettingsLayout>{feedback}<div className="analysis-entry-grid analysis-entry-grid-compact" role="group" aria-label="分析功能">{ANALYSIS_ENTRIES.filter(item=>!p.allowedPages||p.allowedPages.includes(item.id as AnalysisPage)).map(item => {
    const pending = 'pending' in item && item.pending,reason=!pending?p.unavailableReason?.(item.id as AnalysisPage):undefined, enabled = !pending && !p.disabled&&!reason;
    const entryState = pending ? 'pending' : enabled ? 'ready' : 'locked';
    const needRole: 'output' | 'wavefunction' | null =
      entryState !== 'locked' || p.fixedPesPages
        ? null
        : reason?.includes('波函数') || ['charges', 'bonds', 'orbitals', 'reactivity'].includes(item.id)
          ? 'wavefunction'
          : 'output';
    const codeLabel = pending ? '待开发' : needRole ? (needRole === 'wavefunction' ? '需波函数' : '需结果') : '';
    return <div key={item.id} className="analysis-entry-card" data-entry-id={item.id} data-entry-state={entryState} data-entry-need={needRole ?? undefined}
      onMouseEnter={needRole ? () => setPostprocessSlotCue(needRole) : undefined}
      onMouseLeave={needRole ? () => setPostprocessSlotCue(null) : undefined}
      draggable={enabled && Boolean(p.onCardDrag)} onDragStart={event => {const reason=!pending?p.unavailableReason?.(item.id as AnalysisPage):undefined;if(reason){event.preventDefault();notify(reason);return;} if (enabled) p.onCardDrag?.(item.id as AnalysisPage, event); }}>
      <InputTaskChoice label={item.label} code={codeLabel} icon={<item.icon size={16}/>} selected={p.activeId === item.id} disabled={pending||Boolean(reason)} title={pending ? '待开发' : reason} onSelect={() => pending?notify(`${item.label}暂未开放。`):request(item.id as AnalysisPage)}/>
      {p.onAdd && !pending && <button type="button" className="shared-input-action analysis-card-add" disabled={Boolean(reason)} aria-label={`打开${item.label}分析`} title={reason??'打开或激活唯一分析面板'} onClick={event => { event.stopPropagation();request(item.id as AnalysisPage,true); }}>+</button>}
    </div>;
  })}</div></InputSettingsLayout>;
}
function ScfPlotFold({result,currentIndex}:{result:TrajectoryResult|null;currentIndex:number}) {
  const state = postprocessScfState(result,currentIndex);
  const snapshot = state.available && result ? createPostprocessPlotSnapshot(result,currentIndex,'scf') : null;
  return <AnalysisTaskLayout title="SCF 收敛过程" variant="card">
    {snapshot ? <PostprocessPlot key={snapshot.id + ':inline'} snapshot={snapshot} compact/>
      : <p className="postprocess-empty">{state.label}；需要来源打印的逐轮能量。</p>}
    <AnalysisMethodDetails/>
  </AnalysisTaskLayout>;
}
function MissingWavefunction({kind}:{kind:'charges'|'bonds'|'orbitals'}){
 return <div className="postprocess-missing-capability"><button type="button" className="shared-input-action" disabled>{kind==='charges'?'计算电荷':kind==='bonds'?'计算键级':'计算轨道格点'}</button><p className="postprocess-note">当前帧缺少匹配波函数。</p></div>;
}
export default function PostprocessDisplayPanel(p: PostprocessDisplayPanelProps) {
  const [localPage, setLocalPage] = useState('energy');
  const active=p.analysisPage==='scf'?'energy':p.analysisPage??localPage;
  const [pageDecimals,setPageDecimals]=useState<Record<string,number>>({});
  const setPagePrecision=useCallback((page:string,value:number)=>setPageDecimals(previous=>previous[page]===value?previous:{...previous,[page]:value}),[]);
  const setVibrationPrecision=useCallback((value:number)=>setPagePrecision('vibrations',value),[setPagePrecision]);
  const setActive=(page:string)=>{setLocalPage(page);p.onAnalysisPageChange?.(page);};
  const source=useMemo(()=>p.sourceContext??(p.result&&p.structure?{result:p.result,structure:p.structure,frameIndex:p.currentIndex,wavefunctionAvailable:p.wavefunctionAvailable!==false}:undefined),[p.sourceContext,p.result,p.structure,p.currentIndex,p.wavefunctionAvailable]);
  const observationStamp=JSON.stringify([p.result?.id,p.result?.source.id,p.result?.source.sha256,p.result?.jobIndex,p.currentIndex]);
  const unavailable=p.unavailableReason?.(active as AnalysisPage);
  const pageLabel=ANALYSIS_ENTRIES.find(item=>item.id===active)?.label??'分析';
  const empty=(message:string)=><p role="status" className="postprocess-note">{message}</p>;
  if(unavailable&&p.hideEntries)return <aside className="postprocess-display postprocess-analysis-instance" aria-label="后处理显示与绘图" data-testid="postprocess-display" data-active-analysis={active} data-analysis-page={active}><button disabled title={unavailable}>{pageLabel}暂不可用</button>{empty(unavailable)}</aside>;
  return <aside className={`postprocess-display ui-control-surface${p.hideEntries?' postprocess-analysis-instance':''}`} aria-label="后处理显示与绘图" data-testid="postprocess-display" data-active-analysis={active} data-source-id={p.result?.source.id} data-frame-index={p.currentIndex}>
    {!p.hideEntries && <AnalysisCardDeck activeId={active} disabled={p.disabled} unavailableReason={page=>p.unavailableReason?.(page)??(!p.result?'请先载入当前分子的计算来源。':page==='bonds'&&!p.analysis?'请补入与当前结构匹配的 FCHK / Molden 波函数。':undefined)} onSelect={setActive} onAdd={p.onAdd} onCardDrag={p.onCardDrag}/>}
    {(!p.hideEntries || active==='energy') && <div hidden={active !== 'energy'} data-analysis-page="energy"><InputSettingsLayout><InputSettingsCard title="能量与偶极矩">{p.result ? <PostprocessEnergyPanel result={p.result} currentIndex={p.currentIndex} dipoleControl={<InputSettingsCheckbox label="显示偶极方向箭头" disabled={!p.dipoleAvailable || p.disabled} checked={p.dipoleAvailable && p.dipoleVisible} onChange={p.onDipoleVisible}/>}/> : <p className="postprocess-note">请先补入计算来源。</p>}</InputSettingsCard><ScfPlotFold result={p.result} currentIndex={p.currentIndex}/></InputSettingsLayout></div>}
    {(!p.hideEntries || active==='charges') && <div hidden={active !== 'charges'} data-analysis-page="charges"><AnalysisControls kind="charges" ownerId={p.analysisOwnerId} observationStamp={observationStamp} active={p.active!==false&&active==='charges'} cancelOnInactive={p.cancelOnInactive} context={p.analysis} sessionStatus={active==='charges'?p.analysisSessionStatus:undefined} sourceContext={source} onColorbarLayoutReady={active==='charges'?p.onColorbarLayoutReady:undefined} onProfessionalCharges={p.onProfessionalCharges} onSourceAtomHighlight={p.onPrintedAtomHighlight} onChargeAnalysis={p.onChargeAnalysis} onAtomHighlight={p.onAtomHighlight}/></div>}
    {(!p.hideEntries || active==='orbitals') && <div hidden={active !== 'orbitals'} data-analysis-page="orbitals">{p.orbitalControls??<OrbitalControls metadata={null} nativeSessionId={null} sourceResult={p.result} sourceFrameIndex={p.currentIndex} wavefunctionAvailable={false} active={p.active!==false&&active==='orbitals'} onField={()=>{}} onError={()=>{}} onLayerSettings={()=>{}}/>}</div>}
    {(!p.hideEntries || active==='bonds') && <div hidden={active !== 'bonds'} data-analysis-page="bonds"><div hidden={p.wavefunctionAvailable===false}><AnalysisControls kind="bond-orders" ownerId={p.analysisOwnerId} observationStamp={observationStamp} active={p.active!==false&&active==='bonds'&&p.wavefunctionAvailable!==false} cancelOnInactive={p.cancelOnInactive} context={p.analysis} sessionStatus={active==='bonds'?p.analysisSessionStatus:undefined} onColorbarLayoutReady={active==='bonds'?p.onColorbarLayoutReady:undefined} onBondAnalysis={p.onBondAnalysis} onBondHighlight={p.onBondHighlight} onBondsHighlight={p.onBondsHighlight} getBondLength={p.getBondLength}/></div>{p.wavefunctionAvailable===false&&<MissingWavefunction kind="bonds"/>}</div>}
    {(!p.hideEntries || active==='trajectory') && <div hidden={active !== 'trajectory'} data-analysis-page="trajectory">{p.trajectoryControls??<p className="postprocess-note">当前来源没有优化轨迹。</p>}</div>}
    {(!p.hideEntries || active==='excited') && <div hidden={active !== 'excited'} data-analysis-page="excited">{p.excitationControls??(p.result?<TDDFTControls result={p.result} currentIndex={p.currentIndex} decimals={pageDecimals.excited??2} onDecimalsChange={value=>setPagePrecision('excited',value)}/>:empty('当前来源没有激发态数据。'))}</div>}
    {(!p.hideEntries || active==='reactivity') && <div hidden={active !== 'reactivity'} data-analysis-page="reactivity">{p.reactivityControls??empty('当前来源没有可用的反应性分析数据。')}</div>}
    {active==='vibrations'&&<div data-analysis-page="vibrations">{p.result&&p.structure?<VibrationControls result={p.result} structure={p.structure} currentIndex={p.currentIndex} decimals={pageDecimals.vibrations??2} onDecimalsChange={setVibrationPrecision} active={p.active!==false} {...p.vibrationControls}/>:empty('当前来源没有振动模式。')}</div>}
    {(!p.hideEntries || active==='surface') && <div hidden={active !== 'surface'} data-analysis-page="surface">{p.surfaceControls??empty('当前来源没有可用的分子表面数据。')}</div>}
    {(!p.hideEntries || active==='interaction') && <div hidden={active !== 'interaction'} data-analysis-page="interaction">{p.interactionControls??empty('当前来源没有可用的相互作用分析数据。')}</div>}
  </aside>;
}
