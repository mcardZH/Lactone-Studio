import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import type { AnalysisWindowBounds } from '../../modeling/contracts';
import { useProjectState } from '../../projects/ui-state';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import { ResultsMcpPlotScope } from '../results/results-mcp-context';
import { useWorkbenchFloat } from '../useWorkbenchFloat';
import './grid-plot-host.css';

export interface GridAnalysisFigureIdentity {
  plotId:string;
  documentId?:string;
  resultId?:string;
}

export function GridAnalysisFigure({plotId,documentId,resultId,kind,title,reference,sourceRevision,children}: GridAnalysisFigureIdentity & {
  kind:string; title:string; reference?:string; sourceRevision?:string;
  children(windowAction:ReactNode):ReactNode;
}) {
  const [bounds,setBounds] = useProjectState<AnalysisWindowBounds>('grid-analysis.figure-window-bounds',undefined,plotId);
  const panel = useWorkbenchFloat({kind:'grid-plot',title,bounds,onBoundsChange:setBounds});
  const open = panel.available&&!panel.floating && <InputSettingsAction ariaLabel="在独立窗口打开当前图" onClick={()=>void panel.detach()}>
    <ExternalLink size={14} aria-hidden="true"/> 独立图窗
  </InputSettingsAction>;
  return <>
    {panel.floating && <InputSettingsAction onClick={()=>panel.dock()}>将图贴回</InputSettingsAction>}
    {panel.error&&<DismissibleNotice identity={panel.error} role="alert">{panel.error}</DismissibleNotice>}
    <div ref={panel.slotRef} className="grid-plot-slot"/>
    {panel.render(<div className="grid-plot-window-content ui-control-surface">
      <ResultsMcpPlotScope scope={{
        id:'grid-plot:'+plotId,ownerId:documentId,resultId,reference,kind,analysisSourceKey:sourceRevision,
        display:{eligible:true,visible:true,active:true,activate:()=>{if(panel.floating)panel.focus();}},
      }}>
        {children(open)}
      </ResultsMcpPlotScope>
    </div>)}
  </>;
}
