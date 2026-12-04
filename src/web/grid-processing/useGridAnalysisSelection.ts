import { useEffect, useMemo, useRef, useState } from 'react';
import type { Structure } from '../../core/types';
import type { AnalysisSelectionIntent, AnalysisSelectionPort } from '../analysis-selection-intent';
import type { OrderedAtomSelection } from '../../modeling/application/region-selection';
import type { GridAnalysisCaptureKey } from './grid-analysis-configuration';
import type { GridViewportMaterialStructure, GridViewportScene } from './grid-view';

type Draft = { id: string; ids: string[]; intent: AnalysisSelectionIntent };
type Options = {
  cardId?: string;
  scope: string;
  key?: GridAnalysisCaptureKey | 'rigid-moving' | 'rigid-reference';
  orderedBounds?: OrderedAtomSelection;
  material?: GridViewportMaterialStructure;
  structure?: Structure;
};

export function useGridAnalysisSelection(options: Options): {
  port?: AnalysisSelectionPort;
  capture?: NonNullable<GridViewportScene['atomCapture']>;
  cancel(): void;
} {
  const {cardId,scope,key,material,structure} = options;
  const minimum = options.orderedBounds?.min ?? (key==='cumulative-direction' ? 2 : undefined);
  const maximum = options.orderedBounds ? options.orderedBounds.max : (key==='cumulative-direction' ? 2 : undefined);
  const latest = useRef(options);
  latest.current = options;
  const current = useRef<Draft | undefined>(undefined);
  const [visible,setVisible] = useState<Draft>();
  function finish(draft:Draft,result:'confirmed'|'cancelled') {
    if (current.current?.id !== draft.id) return;
    current.current = undefined;
    setVisible(previous => previous?.id === draft.id ? undefined : previous);
    draft.intent.onEnd?.(result);
  }
  function cancel() {
    if (current.current) finish(current.current,'cancelled');
  }
  useEffect(() => {
    const draft = current.current;
    if (draft && (draft.intent.contextKey !== scope || draft.intent.owner.id !== cardId)) finish(draft,'cancelled');
  },[cardId,scope,key]);
  useEffect(() => () => {
    const draft = current.current;
    current.current = undefined;
    draft?.intent.onEnd?.('cancelled');
  },[]);

  const port = useMemo<AnalysisSelectionPort | undefined>(() => {
    if (!cardId || !key || !structure?.atoms.length) return;
    const owner = {kind:'analysis' as const,id:cardId};
    const assertCurrent = () => {
      const next = latest.current;
      if (next.scope !== scope || next.cardId !== cardId || next.key !== key || next.structure?.id !== structure.id) {
        throw new Error('原子选择的材料或卡片已变化。');
      }
    };
    const allowed = new Set(structure.atoms.map((atom,index) => atom.id ?? String(index+1)));
    const setIds = (draft:Draft, ids:readonly string[]) => {
      assertCurrent();
      if (current.current?.id !== draft.id) throw new Error('交互式原子选择已结束。');
      if (ids.some(id => !allowed.has(id))) throw new Error('所选原子不属于当前材料。');
      const selected = [...new Set(ids)];
      if (maximum!==undefined && selected.length>maximum) throw Error('请按顺序选择至多 '+maximum+' 个原子。');
      const updated = {...draft,ids:selected};
      current.current = updated;
      setVisible(updated);
      draft.intent.onDraftChange?.(selected);
    };
    return {owner,contextKey:scope,assertCurrent,requestSelection(intent) {
      assertCurrent();
      if (intent.owner.id !== cardId || intent.contextKey !== scope) throw new Error('原子选择必须与当前卡片及材料一致。');
      cancel();
      const draft = {id:crypto.randomUUID(),ids:[],intent};
      current.current = draft;
      try { setIds(draft,intent.initialAtomIds); }
      catch (error) { finish(draft,'cancelled');throw error; }
      const check = () => {
        assertCurrent();
        if (current.current?.id !== draft.id) throw new Error('交互式原子选择已结束。');
        return current.current;
      };
      return {assertCurrent:check,cancel:()=>finish(draft,'cancelled'),setAtomIds:ids=>setIds(check(),ids),confirm() {
        const selected = check();
        if (minimum!==undefined && selected.ids.length<minimum) throw Error('请按顺序选择至少 '+minimum+' 个原子。');
        if (key === 'region-centers' && !selected.ids.length) throw new Error('请至少选择一个区域中心原子。');
        if (intent.onConfirm([...selected.ids]) !== false) finish(draft,'confirmed');
      }};
    }};
  },[cardId,scope,key,structure,minimum,maximum]);

  const ready = visible && visible.intent.contextKey === scope && visible.intent.owner.id === cardId && material && key;
  const setDraft = (ids: string[]) => {
    const draft = current.current;
    if (!ready || !draft || draft.id !== visible?.id) return;
    const allowed = new Set(structure?.atoms.map((atom,index)=>atom.id ?? String(index+1)));
    const next = {...draft,ids:[...new Set(ids.filter(id=>allowed.has(id)))]};
    current.current = next;
    setVisible(next);
    draft.intent.onDraftChange?.([...next.ids]);
  };
  const capture: NonNullable<GridViewportScene['atomCapture']> | undefined = ready && visible && material ? {
    requestId:visible.id,atomIds:visible.ids,materialId:material.materialId,sourceRevision:material.sourceRevision,frameIndex:material.frameIndex,
    onPick(id) {
      const ids = current.current?.ids ?? [];
      if (ids.includes(id)) setDraft(ids.filter(value=>value !== id));
      else setDraft(maximum!==undefined && ids.length===maximum ? [id] : [...ids,id]);
    },
    onBox: maximum!==undefined ? undefined : (ids, action) => {
      const selected = current.current?.ids ?? [];
      if (action === 'add') setDraft([...selected,...ids]);
      else setDraft(selected.filter(id=>!ids.includes(id)));
    }, onCancel:cancel,
  } : undefined;
  if (capture) capture.onMaterialPick = identity => capture.onPick(identity.atomId);
  return {port,capture,cancel};
}
