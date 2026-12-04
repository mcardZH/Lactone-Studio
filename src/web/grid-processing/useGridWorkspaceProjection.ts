import {useCallback, useMemo, useRef, useLayoutEffect, useSyncExternalStore} from 'react';
import type {WorkspaceDocumentEntry} from '../../modeling/workspace-registry';
import type {AnalysisCanvas} from '../results/analysis-canvas';
import {postprocessWavefunctionFrame, type PostprocessDocument} from '../../results/postprocess-document';
import type {SurfaceContext} from '../../results/surface-contracts';
import {composeGridViewportStructure, gridSceneCurrent, type GridViewportMaterialStructure, type GridViewportScene} from './grid-view';
import type { Structure } from '../../core/types';
import {gridMaterialBondDocument, gridMaterialBondIdentity, gridMaterialDisplayBonds} from './grid-material-frame-bonds';
import {applyFrameBondOverride} from '../../core/modeling/frame-bond-overrides';

import {createGridSceneChannel} from './grid-scene-channel';

interface GridWorkspaceInput {
  active: boolean;
  projectEpoch: number;
  entry?: WorkspaceDocumentEntry;
  source?: PostprocessDocument;
  analysis?: AnalysisCanvas;
}

const noSubscription = () => () => {};
const noSnapshot = () => undefined;

export function useGridWorkspaceProjection(input: GridWorkspaceInput) {
  const {entry, active, source, analysis} = input;
  const snapshot = useSyncExternalStore(entry?.store.subscribe??noSubscription,entry?.store.getSnapshot??noSnapshot,noSnapshot);
  const frame = source && analysis?.result === source.result ? analysis : undefined;
  const document = frame?.scientificDocument ?? frame?.staticDocument ?? snapshot;
  const owner = JSON.stringify([input.projectEpoch, entry?.id, entry?.epoch]);
  const showFieldAtoms = document?.draft.structure.atoms.length === 0;
  const channel = useMemo(() => createGridSceneChannel(showFieldAtoms),
    [owner, active, document?.id, document?.revision, showFieldAtoms]);
  const currentChannel = useRef(channel);
  const composition = useRef<{rows: readonly GridViewportMaterialStructure[]; preferred?: string; structure: Structure | undefined} | undefined>(undefined);
  currentChannel.current = channel;
  useLayoutEffect(() => () => channel.publish(undefined), [channel]);
  const publish = useCallback((scene: GridViewportScene | undefined) => {
    if (currentChannel.current !== channel || (scene && (!active || !gridSceneCurrent(scene, document ?? null)))) return;
    if (scene?.structures) {
      const rows=scene.structures, prior=composition.current?.rows;
      const preferred=scene.atomCapture?.materialId ?? scene.bondMaterialId ?? scene.focusedMaterialId;
      if (composition.current?.preferred!==preferred || !prior || prior.length!==rows.length || rows.some((row,index)=>{
        const old=prior[index];
        return old.structure!==row.structure || old.materialId!==row.materialId || old.name!==row.name
          || old.sourceRevision!==row.sourceRevision || old.frameIndex!==row.frameIndex;
      })) {
        const next=composeGridViewportStructure(rows,preferred);
        const priorStructure=composition.current?.structure;
        // Changing the target only alters a projection when coincident geometry
        // hands over to another material.
        const structure=rows===prior&&next?.id===priorStructure?.id?priorStructure:next;
        composition.current={rows,preferred,structure};
      }
      channel.publish({...scene,structure:composition.current?.structure});
      return;
    }
    composition.current=undefined;
    channel.publish(scene);
  }, [channel, active, document?.id, document?.revision]);
  const fieldStructure = useSyncExternalStore(channel.subscribeGeometry, channel.getGeometry, channel.getGeometry);
  const bondMaterial = useSyncExternalStore(channel.subscribe,()=>{
    const scene=channel.getSnapshot();
    return scene?.structures?.find(row=>row.materialId===(scene.bondMaterialId??scene.focusedMaterialId));
  },noSnapshot);
  const frameBondIdentity=useMemo(()=>bondMaterial&&gridMaterialBondIdentity(bondMaterial),[bondMaterial]);
  const frameBondDocument=useMemo(()=>snapshot&&bondMaterial?gridMaterialBondDocument(snapshot,bondMaterial):undefined,[snapshot,bondMaterial]);
  const snapshotRef=useRef(snapshot);
  snapshotRef.current=snapshot;
  const displayMaterial=useCallback((material:GridViewportMaterialStructure)=>snapshotRef.current
    ? gridMaterialDisplayBonds(snapshotRef.current,material) : material,[snapshot?.frameBondOverrides]);
  const renderable = useSyncExternalStore(channel.subscribe, ()=>{
    const value=channel.getSnapshot();
    return Boolean(value&&(value.structure?.atoms.length||value.fields?.length||value.surfaces?.length
      ||value.plane||value.line||value.layerCorners));
  },()=>false);
  const canvas = useMemo<AnalysisCanvas | undefined>(() => {
    if (!active || !document) return;
    const structure = document.draft.structure.atoms.length ? document.draft.structure : fieldStructure ?? document.draft.structure;
    let view = structure === document.draft.structure ? document : {...document, draft:{...document.draft, structure}};
    if (snapshot && frameBondDocument && frameBondIdentity) {
      const display=applyFrameBondOverride(snapshot,frameBondDocument,frameBondIdentity);
      if(display!==frameBondDocument)view={...view,auxiliaryRelations:display.auxiliaryRelations,deletedBonds:display.deletedBonds,
        attachmentPorts:display.attachmentPorts};
    }
    return {document:view, staticDocument:view, displayOnlySourcePreview:true,
      measurementOwnerKey:owner, modelEditingBlocked:true, bondEditingBlocked:!frameBondDocument, frameBondDocument, frameBondIdentity,
      frameIndex:bondMaterial?.frameIndex??undefined,
      viewport:{gridSceneChannel:channel}, onViewReady:()=>{},
      onExport:()=>{}, useWorkspaceImageExport:true, exportAvailable:!!structure.atoms.length||renderable, exporting:false};
  }, [active, document, channel, fieldStructure, owner, renderable, snapshot, frameBondDocument, frameBondIdentity, bondMaterial?.frameIndex]);
  const waveFrame = source ? postprocessWavefunctionFrame(source) : null;
  const index = frame?.frameIndex ?? waveFrame;
  const sourceContext = useMemo<SurfaceContext | undefined>(() => {
    if (!source || !document || index == null || waveFrame !== index) return;
    const result = source.result, selected = result.frames[index];
    if (!selected) return;
    return {sourceId:result.source.id, sourceRevision:source.wavefunction?.source.metadata?.sourceRevision ?? result.source.id,
      jobIndex:result.jobIndex, sourceFrameIndex:selected.sourceFrameIndex ?? index, generation:0,
      documentId:document.id, documentRevision:document.revision};
  }, [source, document, index, waveFrame]);
  const focusedMaterial = () => {
    const scene=channel.getSnapshot();
    const material=scene?.structures?.find(row=>row.materialId===scene.focusedMaterialId);
    return material?.sourceStructure?{...material,structure:material.sourceStructure}:material;
  };
  return {owner, document, canvas, publish, focusedMaterial, displayMaterial, source:sourceContext ? source : undefined, sourceContext};
}
