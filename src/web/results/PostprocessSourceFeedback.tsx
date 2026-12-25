import {useState} from 'react';
import type {ScientificDiagnostics} from '../../results/scientific-contracts';
import type {ResultDiagnostic,TrajectoryResult} from '../../results/contracts';
import './PostprocessSourceFeedback.css';

export interface SourceReadWarningField {
 field:'route'|'title';
 sourceLine?:number;
 message?:string;
}
const fieldLabels={route:'计算路线（Route）',title:'标题'};

/** Summarize the selected job, not the file's last job or a translated error.
 * Completion, convergence and reader integrity are independent. Never count
 * geometry frames as IRC points (they may include a TS or setup frames). */
export function resultNotice(job:TrajectoryResult|ResultDiagnostic){
 const data=job.scientific,diagnostics=data?.diagnostics,issues:string[]=[];
 const error=job.status==='failed'||diagnostics?.termination.status==='error';
 const omitted=data?.readLimits?.observations?.omitted;
 const irc=data?.tasks.includes('irc');
 if(error)issues.push('计算异常终止');
 const lastStage=new Map<string,ScientificDiagnostics['tasks'][number]>();
 for(const row of diagnostics?.tasks??[])lastStage.set(row.stageId??row.task,row);
 const stages=[...lastStage.values()];
 const stageNames=new Set<string>();
 for(const row of stages){
   const branch=row.stageId==='irc-forward'?'正向 IRC ':row.stageId==='irc-reverse'?'反向 IRC ':'';
   if(row.status==='not-converged')stageNames.add((branch||'有步骤')+'未收敛');
   if(row.status==='incomplete')stageNames.add((branch||'部分阶段')+'未完成');
 }
 issues.push(...stageNames);
 // Read budgets can make an otherwise terminated run "incomplete".
 if(!error&&job.status==='incomplete'&&!omitted&&!stageNames.size)issues.push('结果不完整');
 if(diagnostics?.scf.some(row=>row.status==='not-converged'))issues.push('存在未收敛的 SCF 记录');
 if(diagnostics?.integrity.status==='damaged-tail')issues.push('文件尾部损坏');
 if(diagnostics?.integrity.status==='changed-during-read')issues.push('读取期间源文件发生变化');
 if(omitted)issues.push(`读取受限，${omitted} 条记录未载入`);
 if(!issues.length)return null;
 const frames=job.kind==='diagnostic'?0:job.frames.length;
 const retained=frames?`已读取 ${frames} 帧。`:'';
 return {error,message:issues.join('；')+'。'+retained+(irc?'请先核对 IRC 分支状态，再判断路径是否完整。':'')};
}

/** Only fields with explicit partial-read evidence produce this warning. */
export function scientificReadWarningFields(fields:readonly ScientificDiagnostics['fields'][number][]|undefined):SourceReadWarningField[]{
 return fields?.flatMap(row=>row.status==='partial'&&(row.field==='route'||row.field==='title')
  ?[{field:row.field,sourceLine:row.sourceLine,message:row.message}]:[])??[];
}

/** Closing details changes their presentation and leaves source status intact. */
export function PostprocessSourceFeedback({message,label='来源提示',error=false,fields}: {message:string;label?:string;error?:boolean;fields?:readonly SourceReadWarningField[]}){
 const [expanded,setExpanded]=useState(false);
 return <div className={`postprocess-source-feedback ${error?'is-error':''}`}>
  {error?<p role="alert" className="postprocess-result-notice">{message}</p>:<button type="button" className="postprocess-source-feedback-toggle" aria-label={`查看${label}`} aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)} title={label}>{fields?.length?'⚠':'!'}</button>}
  {!error&&expanded&&<div className="postprocess-source-feedback-detail" role="status">
   <div className="postprocess-source-feedback-body"><p>{message}</p>{!!fields?.length&&<ul aria-label="受影响的来源字段">{fields.map((row,index)=><li key={`${row.field}:${row.sourceLine??''}:${index}`}>
    <strong>{fieldLabels[row.field]}</strong>{row.sourceLine!==undefined&&<span> · 原文第 {row.sourceLine} 行</span>}{row.message&&<p>{row.message}</p>}
   </li>)}</ul>}</div>
   <button type="button" className="postprocess-source-feedback-close" aria-label={`关闭${label}`} onClick={()=>setExpanded(false)}>×</button>
  </div>}
 </div>;
}

export function PostprocessReadWarning({fields,hasStructure=false}:{fields:readonly SourceReadWarningField[];hasStructure?:boolean}){
 if(!fields.length)return null;
 const fieldGroup=fields.some(row=>row.field==='route')?'计算设置':'来源字段';
 return <PostprocessSourceFeedback label="来源字段警告" fields={fields}
  message={`本作业部分${fieldGroup}未能完整读取${hasStructure?'，已有结构保留':''}。`}/>;
}
