import {PesDetails} from './pes-fields';

type RelayLeg = {
  index: number;
  algorithm: string;
  strategy?: string;
  kind?: string;
  stop?: string;
  seconds?: number;
  physicalEG?: number;
};

type RelayEvidence = {
  winningAlgorithm?: string;
  winningStrategy?: string;
  winningLegIndex?: number;
  physicalEvaluations?: number;
  legs?: RelayLeg[];
};

const labels:Record<string,string>={prfo:'Sella RS-P-RFO','tric-prfo':'TRIC-P-RFO','exp-prfo':'Exp-P-RFO',
  'lanczos-minmode':'Lanczos 最低模','tric-rfo':'TRIC-RFO',bfgs:'BFGS / Exp',fire2:'FIRE2'};
const label=(algorithm:string)=>labels[algorithm]??algorithm;

export function PesRelayDetails({relay,runId}:{relay:unknown;runId:string}){
  if(!relay||typeof relay!=='object')return null;
  const evidence=relay as RelayEvidence;
  return <PesDetails title="自适应接力详情" sectionKey={`${runId}:relay`}>
    {evidence.winningAlgorithm&&<p>最终算法 {label(evidence.winningAlgorithm)}
      {evidence.winningStrategy&&` · ${evidence.winningStrategy}`}
      {evidence.winningLegIndex!=null&&` · 第 ${evidence.winningLegIndex} 棒`}</p>}
    {typeof evidence.physicalEvaluations==='number'&&<p>物理 E/G {evidence.physicalEvaluations}</p>}
    {Array.isArray(evidence.legs)&&evidence.legs.map((leg,index)=><p key={index}>
      {leg.kind==='bonus'?'加赛':`第 ${leg.index} 棒`} · {label(leg.algorithm)}
      {typeof leg.seconds==='number'&&` · ${leg.seconds.toFixed(2)} s`}
      {typeof leg.physicalEG==='number'&&` · E/G ${leg.physicalEG}`}
      {leg.stop&&` · ${leg.stop}`}</p>)}
  </PesDetails>;
}
