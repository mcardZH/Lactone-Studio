import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Structure, Vector3 } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { getAnalysisProjectGeneration, subscribeAnalysisProjectState } from '../../projects/analysis-state';
import type { ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { borrowProjectCubeMaterial, setProjectCubeMaterialReferences, type ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import { gridRecipeAttachmentId, type GridFunctionRequest, type GridGenerationGrid } from '../../results/grid-processing/generation-contracts';
import { gridGenerationCatalogue, gridNativeDualFunctions } from '../../results/grid-processing/grid-generation-catalogue';
import type { MultiwfnProgressSnapshot } from '../../results/multiwfn-progress';
import type { PostprocessDocument } from '../../results/postprocess-document';
import type { SurfaceContext } from '../../results/surface-contracts';
import { InputSettingsField, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox } from '../InputSettingsLayout';
import { DismissibleNotice } from '../DismissibleNotice';
import MultiwfnProgress from '../results/MultiwfnProgress';
import { gxtbRunBlocked, useGxtbBackend } from '../results/GxtbPathControl';
import type { ElectronicStateEditField } from '../../core/base-electronic-state';
import { baseElectronicStateError } from '../../core/base-electronic-state';
import { advancedElectronicTextValues } from '../advanced/electronic-state-sync';
import { compileAdvancedSinglepointOptions, initialAdvancedMethod } from '../advanced/AdvancedMethodControls';
import { conformerSolvationDraftIssue } from '../advanced/conformer-solvation-draft';
import {
  readGridGenerationAttempt, readGridGenerationCardRun, runGridGenerationCard, stopGridGenerationCard,
  subscribeGridGenerationCardRuns, type GridGenerationAttempt, type GridGenerationCardRequest,
} from './grid-generation-card';
import {
  defaultGridGenerationDraft, gridGenerationDraftMaterialOwner, loadGridGenerationDraft, saveGridGenerationDraft, type GridGenerationDraft,
} from './grid-generation-draft';
import GridRecipeAttachmentFields from './GridRecipeAttachmentFields';
import GuidedGridRecipe, {compileGuidedGridRecipe,defaultGuidedGridRecipe} from './GuidedGridRecipe';
import GridGenerationCataloguePicker, { GridGenerationNativeRoutes, isMain5GridQuantity } from './GridGenerationCataloguePicker';
import GridGenerationGridFields from './GridGenerationGridFields';
import GridGenerationXtbSettings, {gridPositiveInteger} from './GridGenerationXtbSettings';
import {editGridElectronicDraft,gridElectronicDraft,gridElectronicSourceKey,pairGridElectronicCharge} from './grid-generation-electronic-state';
import './grid-generation-layout.css';

export interface GridProjectQuickSource {
  id: string;
  label: string;
  kind: 'structure' | 'wavefunction';
}

export interface GridGenerationProps {
  desktop?: DesktopBridge;
  document?: PostprocessDocument | null;
  sourceContext?: SurfaceContext | null;
  structure?: Structure | null;
  active?: boolean;
  documentId?: string;
  runtimeDocumentId?: string;
  geometryRevision?: number;
  cardId?: string;
  fields?: readonly ProjectCubeFieldEntry[];
  materials?: readonly ProjectCubeMaterialEntry[];
  projectCandidates?: readonly GridProjectQuickSource[];
  onSelectProjectCandidate?(candidateId: string): Promise<string | undefined>;
  onImportLocalFile?(): void;
  runCard?: (request: GridGenerationCardRequest) => ReturnType<typeof runGridGenerationCard>;
  onRegistered?: (entry: ProjectCubeFieldEntry) => void;
}

function triple(value: string): Vector3 {
  const parts = value.trim().split(/[\s,，]+/);
  if (parts.length !== 3 || parts.some(part => !part || !Number.isFinite(Number(part)))) throw Error('请输入三项数值。');
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

export function GridGeneration({
  desktop, active = true, documentId, runtimeDocumentId, geometryRevision, cardId, fields = [], materials = [],
  projectCandidates = [], onSelectProjectCandidate, onImportLocalFile, runCard, onRegistered,
}: GridGenerationProps) {
  const project = useSyncExternalStore(subscribeAnalysisProjectState, getAnalysisProjectGeneration, getAnalysisProjectGeneration);
  const owner = JSON.stringify([project,cardId]);
  const [saved, setSaved] = useState<{owner: string; draft: GridGenerationDraft}|null>(null);
  const draftRef = useRef<GridGenerationDraft>(defaultGridGenerationDraft);
  const ready = !cardId || saved?.owner === owner;
  const draft = saved?.owner === owner ? saved.draft : defaultGridGenerationDraft;
  const { selected, mode, reference, dimensions, spacing, orbital, orbitals, fragments, point, sourceFunctionMode,
    length, expansion, probe, userFunction, customLabel, customUnit, beforeGrid, afterGrid, customOutputs,
    customUsesGrid, customFullGrid } = draft;
  const [localBusy, setBusy] = useState(false);
  const [progress, setProgress] = useState<MultiwfnProgressSnapshot|null>(null);
  const [notice, setNotice] = useState('');
  const [status, setStatus] = useState('');
  const [expandedRecipe,setExpandedRecipe] = useState<string>();
  const [attempt,setAttempt] = useState<GridGenerationAttempt|undefined>();
  const [materialGeometry,setMaterialGeometry] = useState<{key:string;structure:Structure}|undefined>();
  const gxtbBackend=useGxtbBackend();
  const run = useRef<AbortController|null>(null);
  const running = useRef<{sessionId:string; runId:string}|null>(null);
  const cardRun = useSyncExternalStore(subscribeGridGenerationCardRuns,
    () => cardId ? readGridGenerationCardRun(cardId) : null, () => null);
  const shared = Boolean(cardId && runCard);
  const busy = localBusy || cardRun !== null;

  useEffect(() => {
    let live = true;
    if (cardId) void loadGridGenerationDraft(cardId).then(loaded => {
      if (!live || getAnalysisProjectGeneration() !== project) return;
      draftRef.current = loaded; setSaved({owner,draft:loaded});
    }, error => { if (live) setNotice(error instanceof Error ? error.message : String(error)); });
    return () => { live = false; };
  }, [cardId, owner, project]);
  useEffect(() => () => { if (!shared) run.current?.abort(); }, [shared]);
  useEffect(() => desktop?.onMultiwfnProgress?.(snapshot => {
    const id = cardId ? readGridGenerationCardRun(cardId) : running.current;
    if (id?.sessionId === snapshot.identity.sessionId && id.runId === snapshot.identity.runId)
      setProgress(snapshot);
  }), [cardId, desktop]);

  const sourceChoice=draft.source;
  const materialId=sourceChoice?.kind==='material'?sourceChoice.materialId:undefined;
  const candidates=materials.filter(material=>!material.recycledAt &&
    (material.kind==='wavefunction' && material.original || material.kind==='structure' && material.hasStructure));
  const selectedMaterial=candidates.find(material=>material.id===materialId);
  const materialKey=selectedMaterial?gridElectronicSourceKey(selectedMaterial):undefined;
  const structure=materialGeometry && materialGeometry.key===materialKey ? materialGeometry.structure : undefined;
  const knownPeriodic=structure?.cell?.pbc.some(Boolean) || !!structure?.periodicSource;
  const viaXtb=selectedMaterial?.kind==='structure' && draft.route==='xtb';
  const electronic=viaXtb&&selectedMaterial&&structure?gridElectronicDraft(draft,selectedMaterial,structure):undefined;
  const solvation={solvationModel:draft.xtbSolvent?'alpb' as const:'none' as const,solvent:draft.xtbSolvent};
  const solvationIssue=viaXtb?conformerSolvationDraftIssue(draft.xtbMethod,solvation):undefined;
  const scc=gridPositiveInteger(draft.xtbScc);
  const threadOverride=draft.xtbThreads.trim()?gridPositiveInteger(draft.xtbThreads):undefined;
  const xtbReady=Boolean(electronic?.confirmed&&!knownPeriodic&&!solvationIssue&&scc&&
    (!draft.xtbThreads.trim()||threadOverride)&&!gxtbRunBlocked(gxtbBackend,draft.xtbMethod));
  const showWavefunction=selectedMaterial?.kind==='wavefunction' || viaXtb;
  const savedRevision=sourceChoice?.kind==='file'?sourceChoice.identity.revision:sourceChoice?.kind==='wavefunction'?sourceChoice.revision:undefined;
  const matchedLegacy=savedRevision?candidates.find(material=>material.original?.sha256===savedRevision || material.source.revision===savedRevision):undefined;
  const available=gridGenerationCatalogue.filter(item=>showWavefunction||item.source!=='wavefunction'&&item.source!=='wavefunction-and-output');
  const leased=selected.filter(id=>available.some(item=>item.id===id));
  const unavailableSelections=selected.filter(id=>!leased.includes(id));
  const canRetry=Boolean(attempt?.materialId && !busy && attempt.status!=='completed');
  useEffect(()=>{
    let live=true;
    if (cardId && !busy) void readGridGenerationAttempt(cardId).then(value=>{if(live)setAttempt(value);},
      error=>{if(live)setNotice(error instanceof Error?error.message:String(error));});
    return()=>{live=false;};
  },[cardId,project,busy]);
  useEffect(()=>{
    let live=true;
    setMaterialGeometry(undefined);
    if (materialId && materialKey && selectedMaterial?.hasStructure) void borrowProjectCubeMaterial(materialId,{original:false}).then(lease=>{
      try { if(live && lease.structure && gridElectronicSourceKey(lease.entry)===materialKey)setMaterialGeometry({key:materialKey,structure:lease.structure}); }
      finally { lease.release(); }
    },error=>{if(live)setNotice(error instanceof Error?error.message:String(error));});
    return()=>{live=false;};
  },[materialId,materialKey,selectedMaterial?.hasStructure,project]);
  function update<K extends keyof GridGenerationDraft>(key: K, value: GridGenerationDraft[K]) {
    if (!ready || getAnalysisProjectGeneration() !== project) return;
    const previous = saved?.owner === owner ? draftRef.current : draft;
    const next = { ...previous, [key]: value };
    draftRef.current = next;
    if (cardId) saveGridGenerationDraft(cardId,next);
    if (cardId && ['source','attachmentIds','recipes','reference','mode'].includes(key)) {
      const ids=[next.source?.kind==='material'?next.source.materialId:undefined,...next.attachmentIds.map(gridRecipeAttachmentId),
        ...(next.mode==='reference'?[next.reference]:[]),...Object.values(next.recipes).flatMap(recipe=>recipe.attachmentIds.map(gridRecipeAttachmentId))].filter((id):id is string=>!!id);
      void setProjectCubeMaterialReferences(gridGenerationDraftMaterialOwner(cardId),ids).catch(error=>{
        if (project===getAnalysisProjectGeneration()) setNotice(error instanceof Error?error.message:String(error));
      });
    }
    setSaved({owner,draft:next});
  }
  function changeElectronic(field:ElectronicStateEditField,text:string,commit=false) {
    if(!selectedMaterial||!structure||!active||busy)return;
    const current=draftRef.current;
    const state=gridElectronicDraft(current,selectedMaterial,structure);
    const raw=editGridElectronicDraft(state.value,field,text);
    const next=commit&&field==='charge'?pairGridElectronicCharge(structure,raw):raw;
    if(next!==state.value)update('xtbElectronicStates',{...current.xtbElectronicStates,[state.key]:next});
  }
  function confirmElectronic() {
    if(!selectedMaterial||!structure||!active||knownPeriodic||busy)return;
    const current=draftRef.current;
    const state=gridElectronicDraft(current,selectedMaterial,structure);
    const draft=pairGridElectronicCharge(structure,state.value);
    const values=advancedElectronicTextValues(draft);
    if(!values||baseElectronicStateError(structure,values))return;
    update('xtbElectronicStates',{...current.xtbElectronicStates,[state.key]:{...draft,confirmed:values}});
  }
  function check(key: string) {
    const chosen = selected.includes(key);
    update('selected', chosen ? selected.filter(value => value !== key) : [...selected, key]);
    const item = gridGenerationCatalogue.find(row=>row.id===key);
    if (!chosen && item && (item.execution==='native-prompts'||item.execution==='dedicated-workflow')) setExpandedRecipe(key);
    if (chosen && expandedRecipe===key) setExpandedRecipe(undefined);
  }
  const has = (...keys: string[]) => keys.some(key => leased.includes(key));

  function spec(key: string): GridFunctionRequest {
    const item=gridGenerationCatalogue.find(item=>item.id===key);
    if (item && (item.execution==='native-prompts'||item.execution==='dedicated-workflow'))
      return compileGuidedGridRecipe(item,draft.recipes[key]??defaultGuidedGridRecipe(item));
    if (key === 'nci' || key === 'promol' || key === 'iri' || key === 'dori')
      return {route:'interaction', function:{nci:1, promol:2, iri:4, dori:5}[key] as 1|2|4|5};
    if (key === 'igm' || key === 'migm' || key === 'igmh') {
      const groups = fragments.trim().split(/\r?\n/).map(line => line.trim().split(/[\s,，]+/).map(Number));
      if (groups.length < 2 || groups.some(group => group.some(index => !Number.isSafeInteger(index) || index < 1)))
        throw Error('请输入至少两个片段，每行填一组从 1 开始的原子序号。');
      return {route:'interaction', function:{igm:10, migm:-10, igmh:11}[key] as 10|-10|11, options:{fragments:groups}};
    }
    if (key === 'orbitals') return {route:'orbitals', options:{orbitals:orbitals.trim(),output:draft.orbitalOutput}};
    if (key === 'dual-function') return {route:'native',recipe:key,options:{
      firstFunction:Number(draft.firstFunction),secondFunction:Number(draft.secondFunction),
      ...(draft.firstFunction==='4'?{firstOrbital:Number(draft.firstOrbital)}:{}),
      ...(draft.secondFunction==='4'?{secondOrbital:Number(draft.secondOrbital)}:{}),
    }};
    if (key === 'surface-grid') return {route:'native',recipe:key,options:{
      isovalue:Number(draft.surfaceIsovalue),spacingBohr:Number(draft.surfaceSpacing),mapping:draft.surfaceMapping,
    }};
    if (key === 'ow-fukui') return {route:'native',recipe:key,options:{deltaHartree:Number(draft.deltaHartree)}};
    if (key === 'vdw-components') return {route:'native',recipe:key,options:{probeAtomicNumber:Number(probe)}};
    if (key === 'free-volume') return {route:'native',recipe:key,options:{
      originAngstrom:triple(draft.volumeOrigin),lengthsAngstrom:triple(draft.volumeLengths),spacingAngstrom:Number(draft.volumeSpacing),
      ...(draft.volumeRadiusScale.trim()?{radiusScale:Number(draft.volumeRadiusScale)}:{}),
      smooth:draft.volumeSmooth,closeBoundary:draft.volumeCloseBoundary,
    }};
    if (key === 'custom') {
      if (!customLabel.trim()) throw Error('请为自定义格点函数填写名称。');
      return {route:'custom', label:customLabel.trim(), valueUnit:customUnit, useGrid:customUsesGrid, fullGrid:customFullGrid,
        beforeGrid:beforeGrid.trim().split(/\r?\n/), afterGrid:afterGrid.trim().split(/\r?\n/),
        outputs:customOutputs.split(/[\s,，]+/).filter(Boolean)};
    }
    const number = Number(key);
    const options = number === 4 || number === 44 ? {orbital:orbital.trim()}
      : number === 17 ? {referenceBohr:triple(point)}
      : number === 19 ? {referenceBohr:triple(point),sourceMode:sourceFunctionMode}
      : number === 20 ? {lengthBohr:Number(length)}
      : number === 21 && expansion.trim() ? {edrExpansion:triple(expansion)}
      : number === 25 ? {probeAtomicNumber:Number(probe)}
      : number === 100 ? {userFunction:Number(userFunction)} : undefined;
    return {route:'main5', function:number, options};
  }

  async function launch(retry = false) {
    if (!desktop || !cardId || busy || run.current || !active || !ready || (!retry && !selectedMaterial)) return;
    setBusy(true); setNotice(''); setStatus('正在准备来源'); setProgress(null);
    const controller = new AbortController(); run.current = controller;
    try {
      const request:GridGenerationCardRequest={
        desktop,signal:controller.signal,runtimeDocumentId:runtimeDocumentId??documentId,runtimeRevision:geometryRevision,
        onSession(sessionId, runId) { running.current = {sessionId, runId}; },
        onRegistered,
        onCleanupError(error) { setNotice(previous => [previous, String(error)].filter(Boolean).join('\n')); },
        retry,
      };
      if (!retry) {
        const grid: GridGenerationGrid = mode === 'reference' ? {mode, fieldId:reference}
          : mode === 'periodic-cell' ? {mode, spacingBohr:Number(spacing),...(draft.origin.trim()?{originBohr:triple(draft.origin)}:{})}
          : mode === 'spacing' ? {mode, spacingBohr:Number(spacing)}
          : mode === 'dimensions' ? {mode, dimensions:triple(dimensions)}
          : mode === 'box' ? {mode,originBohr:triple(draft.origin),spacingBohr:triple(draft.spacingAxes),dimensions:triple(dimensions)}
          : {mode};
        request.parameters={grid,functions:leased.map(spec)};
        request.materialId=materialId;
        request.resultName=draft.resultName;
        if (leased.includes('custom')) request.attachmentIds=draft.attachmentIds;
        request.recipeAttachments=Object.fromEntries(Object.entries(draft.recipes).filter(([key])=>leased.includes(key))
          .map(([key,value])=>[key,value.attachmentIds]));
        if (viaXtb) {
          if(!xtbReady||!electronic?.values||!scc)throw Error('请先确认本材料的电子态和 xTB 计算参数。');
          const snapshot=threadOverride===undefined?await desktop.readComputeResources?.():undefined;
          const threads=threadOverride??snapshot?.effective.xtbSingleTaskThreads??snapshot?.effective.threads;
          if(!threads||snapshot?.error)throw Error(snapshot?.error??'无法读取全局 xTB 计算资源。');
          const options=compileAdvancedSinglepointOptions({...initialAdvancedMethod,...solvation,method:draft.xtbMethod,threads,sccIterationLimit:scc});
          request.xtb={method:draft.xtbMethod,charge:electronic.values.charge,multiplicity:electronic.values.multiplicity,
            threads:options.threads,maxSccIterations:options.maxSccIterations,
            ...(options.solvation?.model==='alpb'?{solvation:{model:'alpb',solvent:options.solvation.solvent}}:{})};
        }
      }
      const result = await (runCard ? runCard(request) : runGridGenerationCard({...request,cardId}));
      setAttempt(result.attempt);
      setStatus('');
      if (result.errors.length) setNotice(result.errors.join('\n'));
    } catch (error) {
      const stopped=controller.signal.aborted||error instanceof DOMException&&error.name==='AbortError';
      setStatus(stopped ? '已停止' : '');
      if (!stopped) setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      running.current = null; run.current = null; setBusy(false); setProgress(null);
    }
  }

  function stop() {
    if (cardId && stopGridGenerationCard(cardId)) return;
    run.current?.abort();
  }

  const supported = Boolean(desktop?.openGridGeneration && desktop.generateGridCubes);
  const runningProgress = busy && progress?.identity.runId === (cardRun?.runId ?? running.current?.runId) ? progress : null;
  const matchedReference=fields.find(field=>field.id===reference);
  const activeRecipes=available.filter(item=>leased.includes(item.id)&&(item.execution==='native-prompts'||item.execution==='dedicated-workflow'));
  const recipeEditors = (main5: boolean) => activeRecipes.filter(item=>isMain5GridQuantity(item)===main5).map(item=>
    <GuidedGridRecipe key={item.id} item={item} materials={materials}
      open={expandedRecipe===item.id} onOpenChange={open=>setExpandedRecipe(current=>open?item.id:current===item.id?undefined:current)}
      value={draft.recipes[item.id]??defaultGuidedGridRecipe(item)}
      onChange={value=>update('recipes',{...draftRef.current.recipes,[item.id]:value})}/>);
  const editing=active&&!busy&&ready;
  const nativeProbe=has('vdw-components')&&!has('25');
  const gridPickerProps={selected,available,disabled:!editing,canSelect:Boolean(selectedMaterial),onToggle:check};
  const canLaunch=editing&&supported&&selectedMaterial&&leased.length&&!unavailableSelections.length&&
    (!viaXtb||xtbReady)&&(mode!=='reference'||matchedReference);
  const lastResultFields=attempt && attempt.materialId===selectedMaterial?.id
    ? attempt.outputs.flatMap(output=>fields.find(field=>field.id===output.fieldId)??[]) : [];
  const availableProjectSources = projectCandidates.filter(candidate =>
    !candidates.some(material => material.name === candidate.label && material.kind === candidate.kind)
  );
  const hasActiveRouteParams = activeRecipes.some(item => !isMain5GridQuantity(item)) ||
    has('orbitals', 'igm', 'migm', 'igmh', 'ow-fukui', 'dual-function', 'surface-grid', 'free-volume', 'custom') ||
    nativeProbe;

  async function handleSourceSelect(value: string) {
    if (value === '__import__') {
      onImportLocalFile?.();
      return;
    }
    if (value.startsWith('project:')) {
      const candidateId = value.slice('project:'.length);
      if (!onSelectProjectCandidate) return;
      try {
        const createdId = await onSelectProjectCandidate(candidateId);
        if (createdId) update('source', { kind: 'material', materialId: createdId });
      } catch (error) {
        setNotice(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    update('source', value ? { kind: 'material', materialId: value } : undefined);
  }

  return <section className="grid-generation grid-generation-layout" aria-label="生成格点">
    <InputSettingsRow className="grid-generation-pair grid-generation-source">
      <InputSettingsField label="来源材料" controlWidth="select">
        <select aria-label="来源材料" disabled={!editing} value={selectedMaterial?.id??''} onChange={event=>
          void handleSourceSelect(event.target.value)}>
          <option value="">选择来源材料</option>
          {candidates.length > 0 && <optgroup label="已加载材料">
            {candidates.map(material=><option key={material.id} value={material.id}>{material.name}</option>)}
          </optgroup>}
          {availableProjectSources.length > 0 && <optgroup label="当前项目可用">
            {availableProjectSources.map(item=><option key={'project:' + item.id} value={'project:' + item.id}>{item.label}</option>)}
          </optgroup>}
          {onImportLocalFile && <option value="__import__">+ 导入本地文件…</option>}
        </select>
      </InputSettingsField>
      {selectedMaterial?.kind==='structure' && <InputSettingsField label="计算方式" controlWidth="select">
        <select aria-label="计算方式" disabled={!editing} value={draft.route} onChange={event=>update('route',event.target.value as 'native'|'xtb')}>
          <option value="native">结构直接计算 · Multiwfn</option><option value="xtb" disabled={knownPeriodic}>xTB 波函数 → Multiwfn</option>
        </select>
      </InputSettingsField>}
      {selectedMaterial?.kind==='wavefunction' && <InputSettingsField label="计算方式" controlWidth="text">
        <output className="grid-generation-static">Multiwfn</output>
      </InputSettingsField>}
    </InputSettingsRow>
    {savedRevision && !selectedMaterial && <div className="grid-generation-inline-status">
      <span>原来源需先加入材料库。</span>
      {matchedLegacy && <InputSettingsAction disabled={!editing}
        onClick={()=>update('source',{kind:'material',materialId:matchedLegacy.id})}>使用同内容材料</InputSettingsAction>}
    </div>}
    {ready && materialId && !selectedMaterial && <p className="grid-generation-note grid-generation-muted" role="status">
      原材料当前不可用于生成。请从材料库恢复，或选择另一来源。
    </p>}
    <fieldset className="grid-generation-draft" disabled={!editing||!selectedMaterial} aria-label="科学设置">
      {viaXtb && <GridGenerationXtbSettings draft={draft} electronic={electronic} backend={gxtbBackend}
        solvationIssue={solvationIssue} knownPeriodic={knownPeriodic} update={update} onEdit={changeElectronic}
        onCommit={(field,text)=>changeElectronic(field,text,true)} onConfirm={confirmElectronic}/>}
    </fieldset>
    <GridGenerationCataloguePicker {...gridPickerProps}/>
    <fieldset className="grid-generation-draft" disabled={!editing||!selectedMaterial} aria-label="生成格点">
      {recipeEditors(true)}
      {has('4','44','17','19','20','21','25','100') && <InputSettingsRow className="grid-generation-pair grid-generation-options">
        {has('4','44') && <InputSettingsField label="轨道"><input aria-label="轨道" value={orbital} onChange={event=>update('orbital',event.target.value)}/></InputSettingsField>}
        {has('17','19') && <InputSettingsField label="参考点（Bohr）"><input aria-label="参考点（Bohr）" value={point} onChange={event=>update('point',event.target.value)}/></InputSettingsField>}
        {has('19') && <InputSettingsField label="源函数模式"><select aria-label="源函数模式" value={sourceFunctionMode}
          onChange={event=>update('sourceFunctionMode',Number(event.target.value) as 1|2)}><option value={1}>1</option><option value={2}>2</option></select></InputSettingsField>}
        {has('20') && <InputSettingsField label="EDR 长度（Bohr）"><input aria-label="EDR 长度（Bohr）" value={length} onChange={event=>update('length',event.target.value)}/></InputSettingsField>}
        {has('21') && <InputSettingsField label="D(r) 指数展开"><input aria-label="D(r) 指数展开" value={expansion} placeholder="20,2.50,1.50"
          onChange={event=>update('expansion',event.target.value)}/></InputSettingsField>}
        {has('25') && <InputSettingsField label="探针原子序数"><input aria-label="探针原子序数" inputMode="numeric" value={probe}
          onChange={event=>update('probe',event.target.value)}/></InputSettingsField>}
        {has('100') && <InputSettingsField label="iuserfunc"><input aria-label="iuserfunc" inputMode="numeric" value={userFunction}
          onChange={event=>update('userFunction',event.target.value)}/></InputSettingsField>}
      </InputSettingsRow>}
      {hasActiveRouteParams && <GridGenerationNativeRoutes {...gridPickerProps}>
        {recipeEditors(false)}
        {(has('orbitals','igm','migm','igmh','ow-fukui')||nativeProbe) && <InputSettingsRow className="grid-generation-pair grid-generation-options">
          {has('orbitals') && <>
            <InputSettingsField label="轨道列表"><input aria-label="轨道列表" value={orbitals} onChange={event=>update('orbitals',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="轨道文件" controlWidth="select"><select aria-label="轨道文件" value={draft.orbitalOutput}
              onChange={event=>update('orbitalOutput',event.target.value as 'separate'|'combined')}>
              <option value="separate">独立 CUBE</option><option value="combined">合并为多数据集 CUBE</option>
            </select></InputSettingsField>
          </>}
          {has('igm','migm','igmh') && <InputSettingsField label="片段原子序号（每行一组）" className="grid-generation-full">
            <textarea aria-label="片段原子序号（每行一组）" rows={2} value={fragments} onChange={event=>update('fragments',event.target.value)}/>
          </InputSettingsField>}
          {nativeProbe && <InputSettingsField label="探针原子序数"><input aria-label="探针原子序数"
            inputMode="numeric" value={probe} onChange={event=>update('probe',event.target.value)}/></InputSettingsField>}
          {has('ow-fukui') && <InputSettingsField label="轨道加权宽度（hartree）"><input aria-label="轨道加权宽度（hartree）" value={draft.deltaHartree}
            onChange={event=>update('deltaHartree',event.target.value)}/></InputSettingsField>}
        </InputSettingsRow>}
        {has('dual-function') && <section className="grid-generation-options" aria-label="双实空间函数">
          <div className="grid-generation-label">双实空间函数</div>
          <div className="grid-generation-pair">
            {(['first','second'] as const).map((side,index)=>{
              const setting=`${side}Function` as const, orbitalKey=`${side}Orbital` as const;
              const items=gridNativeDualFunctions.filter(item=>showWavefunction||item.structure);
              const label=index===0?'第一函数':'第二函数';
              return <InputSettingsStack key={side}>
                <InputSettingsField label={label}><select aria-label={label} value={draft[setting]} onChange={event=>update(setting,event.target.value)}>
                  {!items.some(item=>String(item.number)===draft[setting])&&<option disabled value={draft[setting]}>请选择适用函数</option>}
                  {items.map(item=><option key={item.number} value={item.number}>{item.label}</option>)}
                </select></InputSettingsField>
                {draft[setting]==='4'&&<InputSettingsField label="轨道序号"><input aria-label="轨道序号" value={draft[orbitalKey]}
                  onChange={event=>update(orbitalKey,event.target.value)}/></InputSettingsField>}
              </InputSettingsStack>;
            })}
          </div>
        </section>}
        {has('surface-grid') && <section className="grid-generation-options" aria-label="定量表面原生网格">
          <div className="grid-generation-label">定量表面原生网格</div>
          <InputSettingsRow className="grid-generation-pair">
            <InputSettingsField label="密度等值（e/bohr³）"><input aria-label="密度等值（e/bohr³）" value={draft.surfaceIsovalue}
              onChange={event=>update('surfaceIsovalue',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="表面格距（Bohr）"><input aria-label="表面格距（Bohr）" value={draft.surfaceSpacing}
              onChange={event=>update('surfaceSpacing',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="映射"><select aria-label="映射" value={draft.surfaceMapping}
              onChange={event=>update('surfaceMapping',event.target.value as 'none'|'esp'|'alie')}>
              <option value="none">无</option><option value="esp">ESP</option><option value="alie">ALIE</option>
            </select></InputSettingsField>
          </InputSettingsRow>
        </section>}
        {has('free-volume') && <section className="grid-generation-options" aria-label="自由体积原生网格">
          <div className="grid-generation-label">自由体积原生网格</div>
          <InputSettingsRow className="grid-generation-pair">
            <InputSettingsField label="原点（Å）"><input aria-label="原点（Å）" value={draft.volumeOrigin} onChange={event=>update('volumeOrigin',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="盒长（Å）"><input aria-label="盒长（Å）" value={draft.volumeLengths} onChange={event=>update('volumeLengths',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="格距（Å）"><input aria-label="格距（Å）" value={draft.volumeSpacing} onChange={event=>update('volumeSpacing',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="半径比例"><input aria-label="半径比例" value={draft.volumeRadiusScale} onChange={event=>update('volumeRadiusScale',event.target.value)}/></InputSettingsField>
          </InputSettingsRow>
          <InputSettingsRow>
            <InputSettingsCheckbox label="输出平滑体积" checked={draft.volumeSmooth} onChange={value=>update('volumeSmooth',value)}/>
            <InputSettingsCheckbox label="封闭盒边界" checked={draft.volumeCloseBoundary} onChange={value=>update('volumeCloseBoundary',value)}/>
          </InputSettingsRow>
        </section>}
        {has('custom') && <details className="grid-generation-disclosure grid-generation-options" open>
          <summary>自定义菜单参数</summary>
          <InputSettingsRow className="grid-generation-pair">
            <InputSettingsField label="函数名"><input aria-label="函数名" value={customLabel} onChange={event=>update('customLabel',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="取值单位"><input aria-label="取值单位" value={customUnit} onChange={event=>update('customUnit',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="前置菜单（每行一个回复）"><textarea aria-label="前置菜单（每行一个回复）" rows={3} value={beforeGrid}
              onChange={event=>update('beforeGrid',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="后续菜单（每行一个回复）"><textarea aria-label="后续菜单（每行一个回复）" rows={3} value={afterGrid}
              onChange={event=>update('afterGrid',event.target.value)}/></InputSettingsField>
            <InputSettingsField label="输出 Cube 文件名" className="grid-generation-full">
              <input aria-label="输出 Cube 文件名" value={customOutputs} onChange={event=>update('customOutputs',event.target.value)}/>
            </InputSettingsField>
          </InputSettingsRow>
          <GridRecipeAttachmentFields materials={materials} selections={draft.attachmentIds} onChange={value=>update('attachmentIds',value)}/>
          <InputSettingsRow>
            <InputSettingsCheckbox label="使用下方格点设置" checked={customUsesGrid} onChange={value=>update('customUsesGrid',value)}/>
            <InputSettingsCheckbox label="确认整张格点均为有效样值" checked={customFullGrid} onChange={value=>update('customFullGrid',value)}/>
          </InputSettingsRow>
        </details>}
      </GridGenerationNativeRoutes>}
      <GridGenerationGridFields key={owner} draft={draft} fields={fields} lastResultFields={lastResultFields}
        knownPeriodic={knownPeriodic} allowPeriodicCell={showWavefunction||knownPeriodic} onChange={update}/>
    </fieldset>
    {selectedMaterial && !!unavailableSelections.length && <p className="grid-generation-note" role="status">当前计算方式有不适用的已选计算量。</p>}
    <div className="grid-generation-submit">
      <InputSettingsField label="输出名称" controlWidth="text"><input aria-label="输出名称" value={draft.resultName}
        disabled={!editing||!selectedMaterial} onChange={event=>update('resultName',event.target.value)} placeholder="物理量 · 来源材料名"/></InputSettingsField>
      <InputSettingsAction variant="primary" disabled={!canLaunch} onClick={()=>void launch()}>生成并加入 CUB</InputSettingsAction>
    </div>
    {(canRetry||busy&&(!runningProgress||runningProgress.phase==='failed'))&&<InputSettingsRow variant="actions" className="grid-generation-actions">
      {canRetry&&<InputSettingsAction disabled={!active||!supported} onClick={()=>void launch(true)}>重试上次未完成项</InputSettingsAction>}
      {busy&&(!runningProgress||runningProgress.phase==='failed')&&<InputSettingsAction
        disabled={cardRun?.status==='stopping'} onClick={stop}>停止</InputSettingsAction>}
    </InputSettingsRow>}
    {busy&&cardRun?.message&&!runningProgress&&<p className="grid-generation-note" role="status">{cardRun.message}</p>}
    {busy&&cardRun?.total!==undefined&&<output className="grid-generation-note">已完成 {cardRun.completed??0} / {cardRun.total}，已入册 {cardRun.registered}{cardRun.failed? `，失败 ${cardRun.failed}`:''}</output>}
    <MultiwfnProgress progress={runningProgress} operationLabel="生成格点" onStop={stop} showFailureReason={false}/>
    {!supported && <p className="grid-generation-note grid-generation-muted">当前环境缺少 Multiwfn 格点生成入口。</p>}
    {status && !runningProgress && <p className="grid-generation-note" role="status">{status}</p>}
    {notice && <DismissibleNotice identity={notice}>{notice}</DismissibleNotice>}
  </section>;
}

export default GridGeneration;
