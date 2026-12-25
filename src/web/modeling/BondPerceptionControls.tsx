import { useRef, useState } from 'react';
import { DEFAULT_EMPIRICAL_BOND_PARAMETERS, type EmpiricalBondPerceptionParameters } from '../../core/bond-perception-parameters';
import BondPerceptionParameters from './BondPerceptionParameters';
import {useTransientLayer} from '../TransientLayer';
import ConformerSolventField from '../advanced/ConformerSolventField';
import { ModelingActionIcon } from './ModelingToolIcons';

export type BondPerceptionMethod = 'empirical' | 'gfn2';
export default function BondPerceptionControls({ method, disabled, periodic=false, periodicGfn2Available=false, elements=[], parameters=DEFAULT_EMPIRICAL_BOND_PARAMETERS, solvent='none', onSolventChange, onMethodChange, onPerceive }: {
  method: BondPerceptionMethod; disabled: boolean; periodic?:boolean; periodicGfn2Available?:boolean;
  elements?:string[]; parameters?:EmpiricalBondPerceptionParameters;
  solvent?:string; onSolventChange?(value:string):void;
  onMethodChange(value: BondPerceptionMethod): void; onPerceive(parameters?:EmpiricalBondPerceptionParameters): void;
}) {
  const [open,setOpen]=useState(false),[parameterOpen,setParameterOpen]=useState(false);
  const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  const methodTrigger=useRef<HTMLButtonElement>(null),methodPopup=useRef<HTMLDivElement>(null);
  useTransientLayer({open:open&&!disabled,triggerRef:methodTrigger,contentRef:methodPopup,peerGroup:'modeling-popover',onDismiss:()=>setOpen(false)});
  const effectiveMethod: BondPerceptionMethod = periodic ? 'empirical' : method;
  const label=effectiveMethod==='gfn2'?'GFN2-xTB辅助':'经验判断',unavailable=false;
  return <><div ref={root} className="model-bond-perception-controls" data-testid="bond-perception-controls" onKeyDown={event=>{if(event.key==='Escape'){setOpen(false);setParameterOpen(false);event.stopPropagation();}}}>
    <button ref={trigger} type="button" disabled={disabled||unavailable} title={'判断成键 · '+label} aria-expanded={effectiveMethod==='empirical'?parameterOpen&&!disabled:undefined} onClick={()=>{if(disabled||unavailable)return;setOpen(false);if(effectiveMethod==='empirical')setParameterOpen(!parameterOpen);else onPerceive();}}><ModelingActionIcon name="bond.perceive"/>判断成键</button>
    {!periodic&&<button ref={methodTrigger} type="button" className="model-bond-perception-menu-toggle" disabled={disabled} aria-label="选择成键判断方式" aria-expanded={open&&!disabled} title={'当前：'+label} onClick={()=>{if(!disabled){setParameterOpen(false);setOpen(!open);}}}><svg className="model-bond-perception-chevron" width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg></button>}
    {!periodic&&open&&!disabled&&<div ref={methodPopup} className="model-bond-perception-menu" role="menu" aria-label="成键判断方式">
      {([['empirical','经验判断'],['gfn2','GFN2-xTB辅助']] as const).map(([value,text])=><button type="button" role="menuitemradio" aria-checked={effectiveMethod===value} key={value} onClick={()=>{if(!disabled){onMethodChange(value);setOpen(false);}}}>{text}</button>)}
    </div>}
    {parameterOpen&&!disabled&&effectiveMethod==='empirical'&&<BondPerceptionParameters anchor={trigger} elements={elements} initial={parameters} onCancel={()=>setParameterOpen(false)} onApply={value=>{setParameterOpen(false);onPerceive(value);}}/>}
  </div>{effectiveMethod==='gfn2'&&!periodic&&onSolventChange&&<ConformerSolventField method="gfn2" ariaLabel="辅助成键溶剂" disabled={disabled}
    value={{solvationModel:solvent==='none'?'none':'alpb',solvent:solvent==='none'?'water':solvent}}
    onChange={value=>onSolventChange(value.solvationModel==='none'?'none':value.solvent)}/>}</>;
}
