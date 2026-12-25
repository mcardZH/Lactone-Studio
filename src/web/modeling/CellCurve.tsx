import { useState } from 'react';
import type { PesFrame } from '../../modeling/pes/contracts';
import { InputSettingsAccordionItem } from '../InputSettingsLayout';
import { ScientificDataTable } from '../results/ScientificDataTable';

export const cellMetrics = {
  energyHartree: ['能量', 'Eh'], volumeAng3: ['体积', 'Å³'], pressureGpa: ['压强', 'GPa'],
  smaxGpa: ['最大活动应力', 'GPa'], fmaxEvAng: ['最大受力', 'eV/Å'], enthalpyEv: ['焓', 'eV'],
} as const;
export type CellMetric = keyof typeof cellMetrics;
export type CellSample = Pick<PesFrame, 'step' | 'latticeParams' | CellMetric>;
export interface CellCurveRun {
  frames: readonly CellSample[];
  initial?: CellSample;
  selected?: number;
  onSelect?: (index: number) => void;
}
const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);
const fmt = (n: number | null | undefined, digits = 6) => finite(n) ? String(Number(n.toPrecision(digits))) : '—';
const signed = (n: number, digits: number) => (n > 0 ? '+' : '') + fmt(n, digits);
const axes = ['a','b','c','alpha','beta','gamma'] as const;
const tags = ['a / Å','b / Å','c / Å','α / °','β / °','γ / °'];

export function cellChanges(initial: CellSample, current: CellSample) {
  function row(label: string, before?: number, after?: number) {
    return {key: label, cells:[label,fmt(before),fmt(after),finite(before) && finite(after) ? signed(after-before,4) : '—'],
      cellTitles:[label,fmt(before,12),fmt(after,12),finite(before) && finite(after) ? signed(after-before,10) : '—']};
  }
  return [
    ...axes.map((key,i)=>row(tags[i],initial.latticeParams?.[key],current.latticeParams?.[key])),
    row('体积 / Å³',initial.volumeAng3,current.volumeAng3),
    row('压强 / GPa',initial.pressureGpa,current.pressureGpa)
  ];
}

export function CellChanges({run}:{run:CellCurveRun}) {
  const [open,setOpen]=useState(false);
  const first=run.initial??run.frames[0], current=run.frames[run.selected??run.frames.length-1];
  if (!first || !current) return null;
  return <InputSettingsAccordionItem itemKey="cell-changes" className="xtb-constraint-results cell-changes" title="晶胞变化" open={open} onOpenChange={setOpen}>
    {open&&<ScientificDataTable title="晶胞变化" tableAriaLabel="晶胞变化" hideTitle hideToolbar fillWidth
      projection={{columns:['参数','初始',run.selected===undefined?'当前':'所选','变化量'].map(label=>({key:label,label})),
        rows:cellChanges(first,current)}}/>}
  </InputSettingsAccordionItem>;
}

/** Cell runs have their own full result frames. Never substitute an earlier run or an energy for a missing metric. */
export function cellCurve(run: CellCurveRun, metric: CellMetric, running: boolean, maxSteps: number, status?: string) {
  const {frames}=run, first=run.initial??frames[0], last=frames[frames.length-1];
  const [label,unit]=cellMetrics[metric], energy=metric==='energyHartree';
  const base=first[metric], latest=last[metric];
  const selected=run.selected===undefined?undefined:frames[run.selected];
  const delta=(value?:number|null)=>finite(value)&&finite(base)?(value-base)*(energy?627.509474:1):null;
  const change=delta(latest);
  const values=frames.map(f=>energy&&finite(base)?delta(f.energyHartree):f[metric]);
  let min=Infinity,max=-Infinity;
  for(const n of values) if(finite(n)){min=Math.min(min,n);max=Math.max(max,n);}
  const any=finite(min), span=max-min;
  const monotone=frames.every((f,i)=>!i||f.step>frames[i-1].step);
  const x=(i:number)=>frames.length===1?0.5:monotone?(frames[i].step-frames[0].step)/(last.step-frames[0].step):i/(frames.length-1);
  const pts=values.map((n,i):[number,number]|null=>finite(n)?
    [34+296*x(i),span===0?47:12+(max-n)*70/span]:null);
  const title=running?'优化收敛曲线':'上次优化收敛曲线';
  return {
    title:!running&&status?title+' · '+status:title,pts,tempPts:[] as ([number,number]|null)[],
    yMaxLabel:any?fmt(max,4):'—',yMinLabel:any&&span!==0?fmt(min,4):'',
    kpi1Label:'步数 / 上限',kpi1:last.step+' / '+maxSteps,
    kpi2Label:(running?'当前':'末帧')+label+' ('+unit+')',kpi2:energy&&finite(latest)?latest.toFixed(5):fmt(latest),
    kpi3Label:energy?'ΔE (kcal/mol)':'变化量 ('+unit+')',
    kpi3:!finite(change)?'—':energy?(change>0?'+':'')+change.toFixed(2):signed(change,4),
    indeterminate:running,settledWidth:'0%',
    caption:!any?'暂无'+label+'数据':selected?'回看第 '+selected.step+' 步':
      energy&&finite(base)?'ΔE · kcal/mol':label+' · '+unit,
    scrubText:(i:number)=>'第 '+frames[i].step+' 步 · '+fmt(frames[i][metric],8)+' '+unit,
  };
}
