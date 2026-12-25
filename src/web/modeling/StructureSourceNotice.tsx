import type {Structure} from '../../core/types';
import {electronicStateWarningPrefix} from '../../core/modeling/electronic-state-policy';
import {PostprocessSourceFeedback} from '../results/PostprocessSourceFeedback';
import PeriodicCellControls from './PeriodicCellControls';

/** Show coordinate-source decisions beside the model, including in reopened
 * projects where the importer's notes are the available provenance. */
export function StructureSourceNotice({
  structure,
  disabled,
  onConfirmPeriodicAxes,
}:{
  structure: Structure;
  disabled?: boolean;
  onConfirmPeriodicAxes?(pbc: [boolean, boolean, boolean], evidence?: string): void;
}){
  const notices=structure.notes.filter(note=>note.includes('CIF坐标来源说明：') ||
    /^PDB (?:CRYST1不完整|SCALE(?:变换|矩阵))|^PDB来源 .*CRYST1为非晶体单位占位值/.test(note));
  const cellSource=structure.cell?.pbcProvenance?.evidence;
  if(cellSource?.startsWith('PDB晶胞方向及原点按SCALE变换恢复'))notices.push(cellSource);
  const electronic = structure.notes.filter(note => note.startsWith(electronicStateWarningPrefix)).at(-1);
  const message=[...new Set(notices)].join(' ');
  const periodicPrompt = structure.cell?.pbcProvenance?.kind === 'unconfirmed' && onConfirmPeriodicAxes
    ? <PeriodicCellControls structure={structure} disabled={disabled} onConfirm={onConfirmPeriodicAxes} compact/>
    : null;
  const sourceNotice = message ? <PostprocessSourceFeedback key={message} label="结构坐标来源" message={message}/> : null;
  const stateNotice = electronic ? <PostprocessSourceFeedback key={electronic} label="电子态调整" message={electronic.slice(electronicStateWarningPrefix.length)}/> : null;
  if (!periodicPrompt && !sourceNotice && !stateNotice) return null;
  return <>{periodicPrompt}{sourceNotice}{stateNotice}</>;
}
