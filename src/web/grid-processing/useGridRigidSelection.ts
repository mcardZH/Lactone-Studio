import type { Structure } from '../../core/types';
import type { AnalysisSelectionPort } from '../analysis-selection-intent';
import type { GridViewportMaterialStructure, GridViewportScene } from './grid-view';
import { useGridAnalysisSelection } from './useGridAnalysisSelection';

export interface GridRigidAtomSource {
  structure: Structure;
  port: AnalysisSelectionPort;
}

export function useGridRigidSelection({scope,cardId,moving,reference}: {
  scope: string;
  cardId?: string;
  moving?: GridViewportMaterialStructure;
  reference?: GridViewportMaterialStructure;
}): {movingAtoms?:GridRigidAtomSource;referenceAtoms?:GridRigidAtomSource;capture?:NonNullable<GridViewportScene['atomCapture']>} {
  const signature = (material:GridViewportMaterialStructure|undefined) =>
    JSON.stringify([scope,material?.materialId,material?.sourceRevision,material?.frameIndex]);
  const movingStructure=moving?.sourceStructure??moving?.structure;
  const referenceStructure=reference?.sourceStructure??reference?.structure;
  const left=useGridAnalysisSelection({cardId,scope:signature(moving),key:'rigid-moving',material:moving,structure:movingStructure});
  const right=useGridAnalysisSelection({cardId,scope:signature(reference),key:'rigid-reference',material:reference,structure:referenceStructure});
  const source=(structure:Structure|undefined, port:AnalysisSelectionPort|undefined, cancelOther:()=>void):GridRigidAtomSource|undefined => {
    if (!structure || !port) return;
    return {structure,port:{...port,requestSelection(intent) {
      port.assertCurrent();
      cancelOther();
      return port.requestSelection(intent);
    }}};
  };
  return {movingAtoms:source(movingStructure,left.port,right.cancel),referenceAtoms:source(referenceStructure,right.port,left.cancel),
    capture:left.capture??right.capture};
}
