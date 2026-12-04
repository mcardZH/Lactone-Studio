import type { ReactNode } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import { InputSettingsCard, InputSettingsRow, InputSettingsStack, inputSettingsCardClass, type InputSettingsCardProps } from './InputSettingsFields';
import { InputSectionIcon } from './InputSectionIcons';

/** Shared presentation only. Callers keep engine-specific state and writer rules. */
export function InputSettingsLayout({ children, className='', variant='standard' }: { children:ReactNode; className?:string; variant?:'standard'|'legacy' }) {
  return <div className={'input-settings-layout input-settings-surface '+className} data-input-layout={variant==='standard'?variant:undefined}>{children}</div>;
}
export function InputSettingsSection({ collapsible=false, defaultOpen=false, ...props }: InputSettingsCardProps & { collapsible?:boolean; defaultOpen?:boolean }) {
  if(!collapsible)return <InputSettingsCard {...props}/>;
  return <details className={inputSettingsCardClass(props.level,'shared-input-section '+(props.className??''))} data-input-section={props.sectionKey} aria-label={props.ariaLabel} data-state={props.status} data-testid={props.testId} data-field={props.field} tabIndex={props.tabIndex} open={defaultOpen||undefined}>
    <summary className={props.stack?'shared-input-section-toggle':'shared-input-card-title'} data-input-section-actions={props.actions?true:undefined}><span className="shared-input-section-label"><InputSectionIcon sectionKey={props.sectionKey}/>{props.title}</span>{props.actions&&<span className="shared-input-card-actions" onClick={event=>{event.preventDefault();event.stopPropagation();}} onKeyDown={event=>event.stopPropagation()}>{props.actions}</span>}</summary>
    {props.stack?<InputSettingsStack>{props.children}</InputSettingsStack>:props.children}
  </details>;
}
export function InputSettingsAction({ children, onClick, disabled=false, ariaLabel, reset=false, variant, className='', danger=false }: { children:ReactNode; onClick():void; disabled?:boolean; ariaLabel?:string; reset?:boolean; variant?:'primary'|'surface'; className?:string; danger?:boolean }) {
  return <button type="button" className={['shared-input-action', variant==='primary'?'button button-primary':'', danger?'opus-danger-action':'', className].filter(Boolean).join(' ')} data-input-action="true" data-input-reset={reset||undefined} data-input-variant={variant} data-danger={danger||undefined} title={reset?ariaLabel??'恢复默认':undefined} aria-label={ariaLabel} disabled={disabled} onClick={event=>{if(reset){event.preventDefault();event.stopPropagation();}onClick();}}>{reset&&<RotateCcw size={14}/>}<span>{children}</span></button>;
}
/** Controlled enablement: callers own effective settings and retained drafts. */
export function InputSettingsEnableCard({ enabled, onEnabledChange, disabled=false, switchLabel, children, title, className='', actions, summary, ...props }: InputSettingsCardProps & { enabled:boolean; onEnabledChange(enabled:boolean):void; disabled?:boolean; switchLabel?:string }) {
  const isFreeze = props.sectionKey === 'freeze' || className.includes('freeze');
  const isSolvent = props.sectionKey === 'solvent' || className.includes('solvent');
  const effectiveKey = props.sectionKey ?? (isSolvent ? 'solvent' : isFreeze ? 'freeze' : undefined);
  const showAutoPill = Boolean(summary || effectiveKey);
  const autoPill = showAutoPill
    ? (summary ?? (
        <span className={'opus-card-pill' + (enabled ? (isFreeze ? ' is-freeze' : '') : ' is-muted')} aria-hidden="true">
          {enabled ? '已启用' : isSolvent ? '气相' : '未启用'}
        </span>
      ))
    : null;
  return <section className={inputSettingsCardClass(props.level,'shared-input-enable-card '+className)} data-input-section={props.sectionKey} aria-label={props.ariaLabel} data-testid={props.testId} data-field={props.field} tabIndex={props.tabIndex} data-enabled={enabled}>
    <header className="shared-input-card-header"><button type="button" className="shared-input-enable-toggle" role="switch" aria-label={switchLabel} aria-checked={enabled} disabled={disabled} onClick={()=>onEnabledChange(!enabled)}><span className="shared-input-switch-track" aria-hidden="true"><span/></span><span className="shared-input-card-title">{!isFreeze&&<InputSectionIcon sectionKey={effectiveKey}/>}{title}</span></button>{autoPill}{actions&&<div className="shared-input-card-actions">{actions}</div>}</header>
    {enabled&&<div className="shared-input-enable-content">{props.stack?<InputSettingsStack>{children}</InputSettingsStack>:children}</div>}
  </section>;
}
export function InputSettingsReferenceRow({children}:{children:ReactNode}) {
  return <InputSettingsRow className="shared-reference-row">{children}</InputSettingsRow>;
}
export function InputSettingsCheckbox({label,checked,onChange,disabled=false,ariaLabel,className=''}:{label:ReactNode;checked:boolean;onChange(checked:boolean):void;disabled?:boolean;ariaLabel?:string;className?:string}) {
  return <label className={'shared-input-checkbox check-line '+className}><input type="checkbox" aria-label={ariaLabel} checked={checked} disabled={disabled} onChange={event=>onChange(event.target.checked)}/><span>{label}</span></label>;
}
export function InputTaskChoice({label,code,icon,selected,onSelect,disabled=false,title,testId}:{label:string;code:string;icon:ReactNode;selected:boolean;onSelect():void;disabled?:boolean;title?:string;testId?:string}) {
  return <button type="button" className={'task-card shared-task-choice'+(selected?' selected':'')} aria-pressed={selected} disabled={disabled} title={title} data-testid={testId} onClick={()=>{if(!disabled)onSelect();}}><span className="task-top"><span className="task-icon" aria-hidden="true">{icon}</span><strong className="task-title">{label}</strong><span className="task-code">{code}</span><span className="task-check" aria-hidden="true">{selected&&<Check size={12}/>}</span></span></button>;
}
