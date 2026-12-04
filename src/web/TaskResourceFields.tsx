import {NET_GPU_BATCH_LIMITS,isNetGpuBatchLimit,validXtbResourceOverride,type NetGpuBatchLimit} from '../modeling/resource-preferences';
import {InputSettingsField} from './InputSettingsFields';
import NumericInput from './NumericInput';

export function XtbResourceOverrideField({label,ariaLabel=label,value,disabled,onChange}:{
  label:string;ariaLabel?:string;value?:number;disabled?:boolean;onChange(value:number|undefined):void;
}){
  return <InputSettingsField label={label} controlWidth="short"><NumericInput aria-label={ariaLabel}
    aria-invalid={!validXtbResourceOverride(value)||undefined} disabled={disabled} min={1} step={1} stepper
    value={Number.isFinite(value)?value:''} placeholder="沿全局" onChange={event=>{
      const text=event.currentTarget.value;onChange(text.trim()?Number(text):undefined);
    }}/></InputSettingsField>;
}

export function NetGpuBatchLimitField({label='GPU 每批最大构象数',ariaLabel=label,value,disabled,onChange}:{
  label?:string;ariaLabel?:string;value?:NetGpuBatchLimit;disabled?:boolean;onChange(value:NetGpuBatchLimit):void;
}){
  return <InputSettingsField label={label} controlWidth="select">
    <select aria-label={ariaLabel} disabled={disabled} value={value??'auto'} onChange={event=>{
      const value=event.currentTarget.value,limit=value==='auto'?'auto':Number(value);
      if(isNetGpuBatchLimit(limit))onChange(limit);
    }}>{NET_GPU_BATCH_LIMITS.map(limit=><option key={limit} value={limit}>{limit==='auto'?'自动':limit}</option>)}</select>
  </InputSettingsField>;
}
