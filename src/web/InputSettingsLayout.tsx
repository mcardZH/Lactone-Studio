import { createContext, useContext, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { Check, ChevronRight, RotateCcw } from 'lucide-react';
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
export function InputSettingsAction({ children, onClick, disabled=false, ariaLabel, title, reset=false, variant, className='', danger=false }: { children:ReactNode; onClick():void; disabled?:boolean; ariaLabel?:string; title?:string; reset?:boolean; variant?:'primary'|'surface'; className?:string; danger?:boolean }) {
  return <button type="button" className={['shared-input-action', variant==='primary'?'button button-primary':'', danger?'opus-danger-action':'', className].filter(Boolean).join(' ')} data-input-action="true" data-input-reset={reset||undefined} data-input-variant={variant} data-danger={danger||undefined} title={title??(reset?ariaLabel??'恢复默认':undefined)} aria-label={ariaLabel} disabled={disabled} onClick={event=>{if(reset){event.preventDefault();event.stopPropagation();}onClick();}}>{reset&&<RotateCcw size={14}/>}<span>{children}</span></button>;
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

interface AccordionContextValue {
  isOpen(itemKey: string, fallback: boolean): boolean;
  toggle(itemKey: string): void;
}
const AccordionContext = createContext<AccordionContextValue | null>(null);

export interface InputSettingsAccordionProps {
  children?: ReactNode;
  /** When true, expanding one item automatically collapses sibling items. */
  single?: boolean;
  /** Controlled open item key (when `single` is true) or keys. */
  openKey?: string | null;
  defaultOpenKey?: string | null;
  onOpenKeyChange?(key: string | null): void;
  className?: string;
  ariaLabel?: string;
  testId?: string;
}

/**
 * Shared ES native full-row collapsible accordion (DEC-34 / J-13 FOUND-05).
 * Replaces raw `<details>` stacks across multi-model, multi-stage, and object lists.
 */
export function InputSettingsAccordion({
  children,
  single = false,
  openKey,
  defaultOpenKey = null,
  onOpenKeyChange,
  className = '',
  ariaLabel,
  testId,
}: InputSettingsAccordionProps) {
  const [localSingle, setLocalSingle] = useState<string | null>(defaultOpenKey);
  const [localMulti, setLocalMulti] = useState<Record<string, boolean>>(() =>
    defaultOpenKey ? { [defaultOpenKey]: true } : {},
  );
  const controlled = openKey !== undefined;
  const ctx: AccordionContextValue = {
    isOpen(itemKey, fallback) {
      if (controlled) return openKey === itemKey;
      if (single) return localSingle === itemKey;
      return localMulti[itemKey] ?? fallback;
    },
    toggle(itemKey) {
      if (controlled) {
        onOpenKeyChange?.(openKey === itemKey ? null : itemKey);
        return;
      }
      if (single) {
        const next = localSingle === itemKey ? null : itemKey;
        setLocalSingle(next);
        onOpenKeyChange?.(next);
        return;
      }
      setLocalMulti((prev) => ({ ...prev, [itemKey]: !(prev[itemKey] ?? false) }));
    },
  };
  return (
    <AccordionContext.Provider value={ctx}>
      <div
        className={`opus-accordion ${className}`.trim()}
        aria-label={ariaLabel}
        data-testid={testId}
      >
        {children}
      </div>
    </AccordionContext.Provider>
  );
}

export interface InputSettingsAccordionItemProps {
  itemKey: string;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  selected?: boolean;
  disabled?: boolean;
  /** Optional 3px matched left accent bar ONLY for 3D-paired object cards. */
  accentColor?: string;
  /** Optional 4-state compute relay indicator. */
  computeState?: 'queued' | 'running' | 'completed' | 'failed';
  className?: string;
  testId?: string;
}

export function InputSettingsAccordionItem({
  itemKey,
  title,
  subtitle,
  badge,
  actions,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  selected = false,
  disabled = false,
  accentColor,
  computeState,
  className = '',
  testId,
}: InputSettingsAccordionItemProps) {
  const ctx = useContext(AccordionContext);
  const [standaloneOpen, setStandaloneOpen] = useState(defaultOpen);
  const panelId = useId();
  const isOpen =
    controlledOpen !== undefined
      ? controlledOpen
      : ctx
        ? ctx.isOpen(itemKey, defaultOpen)
        : standaloneOpen;

  const handleToggle = () => {
    if (disabled) return;
    if (controlledOpen !== undefined) {
      onOpenChange?.(!controlledOpen);
    } else if (ctx) {
      ctx.toggle(itemKey);
      onOpenChange?.(!isOpen);
    } else {
      setStandaloneOpen((prev) => {
        onOpenChange?.(!prev);
        return !prev;
      });
    }
  };

  const style = accentColor
    ? ({ '--opus-object-accent': accentColor } as CSSProperties)
    : undefined;

  return (
    <section
      className={`opus-accordion-item ${className}`.trim()}
      style={style}
      data-open={isOpen ? 'true' : 'false'}
      data-selected={selected ? 'true' : undefined}
      data-object-accent={accentColor ? 'true' : undefined}
      data-compute-state={computeState}
      data-testid={testId}
    >
      <div className="opus-accordion-header">
        <button
          type="button"
          className="opus-accordion-toggle"
          aria-expanded={isOpen}
          aria-controls={panelId}
          disabled={disabled}
          onClick={handleToggle}
        >
          <ChevronRight size={14} className="opus-accordion-chevron" aria-hidden="true" />
          <span className="opus-accordion-main">
            <span className="opus-accordion-title-line">
              <strong className="opus-accordion-title">{title}</strong>
              {badge && <span className="opus-accordion-badge">{badge}</span>}
            </span>
            {subtitle && <span className="opus-accordion-subtitle">{subtitle}</span>}
          </span>
        </button>
        {actions && (
          <div
            className="opus-accordion-actions"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {actions}
          </div>
        )}
      </div>
      <div className="opus-accordion-body" id={panelId} hidden={!isOpen}>
        {children}
      </div>
    </section>
  );
}
