import { ExternalLink } from 'lucide-react';
import { memo } from 'react';
import type { AnalysisWindowBounds } from '../../modeling/contracts';
import { useProjectState } from '../../projects/ui-state';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import { ResultsMcpPlotScope } from '../results/results-mcp-context';
import { useWorkbenchFloat } from '../useWorkbenchFloat';
import GridPlot, { type GridPlotProps } from './GridPlot';
import './grid-plot-host.css';

interface GridPlotHostProps extends GridPlotProps {
  title: string;
  documentId?: string;
  resultId?: string;
}

/** The same mounted figure travels with its canvas, gestures and edit history. */
export const GridPlotHost = memo(function GridPlotHost({ title, documentId, resultId, ...props }: GridPlotHostProps) {
  const [bounds, setBounds] = useProjectState<AnalysisWindowBounds>('grid-plot.window-bounds', undefined, props.plotId);
  const panel = useWorkbenchFloat({ kind: 'grid-plot', title, bounds, onBoundsChange: setBounds });
  const windowAction = panel.available && !panel.floating && (
    <InputSettingsAction ariaLabel="在独立窗口打开当前图" onClick={() => void panel.detach()}>
      <ExternalLink size={14} aria-hidden="true"/> 独立图窗
    </InputSettingsAction>
  );
  return <>
    {panel.floating && <InputSettingsAction onClick={() => panel.dock()}>将图贴回</InputSettingsAction>}
    {panel.error && <DismissibleNotice identity={panel.error} role="alert">{panel.error}</DismissibleNotice>}
    <div ref={panel.slotRef} className="grid-plot-slot"/>
    {panel.render(<div className="grid-plot-window-content ui-control-surface">
      <ResultsMcpPlotScope scope={{
        id: 'grid-plot:' + props.plotId, ownerId: documentId, resultId, reference: props.data.fieldId,
        kind: 'grid-' + props.data.mode, analysisSourceKey: props.data.sourceRevision,
        display: { eligible: true, visible: true, active: true, activate: () => { if (panel.floating) panel.focus(); } },
      }}>
        <GridPlot {...props} windowAction={windowAction}/>
      </ResultsMcpPlotScope>
    </div>)}
  </>;
});
