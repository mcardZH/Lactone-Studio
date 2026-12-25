import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { PeriodicCell, Structure, Vector3 } from '../../../core/types';
import type { TaskSelectionHandle, TaskSelectionIntent } from '../../../modeling/contracts';
import type { FingertipRun } from '../../../modeling/fingertip/contracts';
import { fingertipCrystalDirection } from '../../../modeling/fingertip/geometry';
import { formatGeometryDisplay } from '../../geometry-number-format';
import { DismissibleNotice } from '../../DismissibleNotice';
import { formatPesScientificError } from '../../advanced/pes-fields';
import { useOpusComputeBusy } from '../../opus-review-edition';
import { InputSettingsCard, InputSettingsField, InputSettingsNumericControl } from '../../InputSettingsFields';
import InteractiveSelectionField, { SelectionGroupHeader } from '../../InteractiveSelectionField';

export type RequestFingertipSelection = (intent: TaskSelectionIntent & { initialImages?: Vector3[]; orderedAtoms?: boolean }) =>
  (TaskSelectionHandle & { setAtomIds?(ids: readonly string[]): void }) | void;
export type DraftValidity = (id: string, invalid: boolean) => void;
export type DraftSection = 'groups' | 'walls' | 'freeze' | 'md' | 'motion' | 'optimization' | 'grip';

export function useInvalidFields(): readonly [boolean, DraftValidity] {
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(() => new Set());
  const report: DraftValidity = useCallback((id, next) => {
    setInvalid(current => {
      if (current.has(id) === next) return current;
      const values = new Set(current);
      if (next) values.add(id);
      else values.delete(id);
      return values;
    });
  }, []);
  return [invalid.size > 0, report];
}

export function RunStatus({ run, activity }: { run?: FingertipRun; activity?: string }) {
  const busy = Boolean(run && ['starting', 'running', 'stopping'].includes(run.status) && !(run.message && !activity));
  useOpusComputeBusy(busy);
  if (!run) return null;
  const text = activity ?? { starting: '正在准备计算', ready: '等待拖动', running: '正在计算', stopping: '正在停止',
    stopped: '已停止', completed: '已完成', failed: '计算失败' }[run.status];
  if (run.message && !activity) {
    const formatted = run.status === 'failed' ? formatPesScientificError({ message: run.message }) : null;
    return <DismissibleNotice role={run.status === 'failed' ? 'alert' : 'status'} identity={run.id + ':' + run.message}>
      {formatted ? <>
        <strong>{formatted.title}</strong>
        {formatted.hint && <p className="settings-tool-desc">{formatted.hint}</p>}
        {formatted.detail && <details><summary>详情</summary><pre>{formatted.detail}</pre></details>}
      </> : run.message}
    </DismissibleNotice>;
  }
  if (!['starting', 'running', 'stopping'].includes(run.status)) return <small role="status" className="muted-note">{text}</small>;
  return <div className="fingertip-run-status" role="status"><span>{text}</span>
    <progress aria-label={text}/>
  </div>;
}

export function DraftSectionCard({ title, editingTitle, open, onToggle, children, actions, className, style }: {
  title: ReactNode; editingTitle?: ReactNode; open: boolean; onToggle(open: boolean): void; children: ReactNode; actions?: ReactNode; className?: string; style?: CSSProperties;
}) {
  return <InputSettingsCard title={title} editingTitle={editingTitle} level="subcard" stack actions={actions} className={className} style={style}
    disclosure={{ collapsed: !open, onChange: collapsed => onToggle(!collapsed) }}>{children}</InputSettingsCard>;
}

export function ChoiceField<T extends string>({ label, value, options, onChange, disabled, ariaLabel = label }: {
  label: string; value: T; options: Partial<Record<T, string>>; onChange(value: T): void; disabled?: boolean; ariaLabel?: string;
}) {
  return <InputSettingsField label={label} controlWidth="select">
    <select aria-label={ariaLabel} value={value} disabled={disabled} onChange={event => onChange(event.target.value as T)}>
      {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{String(name)}</option>)}
    </select>
  </InputSettingsField>;
}

export function useFieldValidity(invalid: boolean, report?: DraftValidity) {
  const id = useId();
  useEffect(() => () => report?.(id, false), [id, report]);
  useEffect(() => report?.(id, invalid), [id, invalid, report]);
}

export function fingertipFieldNumber(value: number, digits = 4) {
  return formatGeometryDisplay(value, { decimals: digits, zeroEpsilon: 1e-5 });
}

export function NumberField({ label, value, onChange, unit, caption, step = 0.1, min, max, integer, disabled, onInvalid,
  exclusive, exclusiveMaximum = exclusive, previewValue, formatDisplay = fingertipFieldNumber }: {
  label: string; value: number; onChange(value: number): void; unit?: string; caption?: ReactNode; step?: number;
  min?: number; max?: number; integer?: boolean; disabled?: boolean; onInvalid?: DraftValidity; exclusive?: boolean; exclusiveMaximum?: boolean; previewValue?: number;
  formatDisplay?(value: number): string;
}) {
  const [draft, setDraft] = useState({ source: value, value });
  const display = previewValue ?? (Object.is(draft.source, value) ? draft.value : value);
  const stepping = useRef(false);
  const valid = (next: number) => Number.isFinite(next) && (!integer || Number.isSafeInteger(next)) &&
    (min === undefined || (exclusive ? next > min : next >= min)) &&
    (max === undefined || (exclusiveMaximum ? next < max : next <= max));
  useFieldValidity(!valid(display), onInvalid);
  return <div className="fingertip-number" onClickCapture={event => {
    stepping.current = event.target instanceof HTMLElement && event.target.closest('button') !== null;
  }} onClick={() => { stepping.current = false; }} onKeyDown={event => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      event.target.blur();
    }
  }}>
    <InputSettingsField label={label} unit={unit} caption={caption} controlWidth="number">
      <InputSettingsNumericControl value={display} step={step} min={min} max={max} integer={integer} ariaLabel={label} invalid={!valid(display)}
        disabled={disabled || previewValue !== undefined} formatDisplay={integer ? undefined : formatDisplay} onValue={next => {
          setDraft({ source: value, value: next });
          if (stepping.current && valid(next) && next !== value) onChange(next);
        }} onCommit={next => {
          if (valid(next) && next !== value) onChange(next);
        }}/>
    </InputSettingsField>
  </div>;
}

export function SeedField({ value, disabled, onChange, onInvalid }: {
  value?: number; disabled?: boolean; onChange(value?: number): void; onInvalid?: DraftValidity;
}) {
  const [draft, setDraft] = useState({ source: value, text: value === undefined ? '' : String(value) });
  const text = draft.source === value ? draft.text : value === undefined ? '' : String(value);
  const token = text.trim();
  const next = token === '' ? undefined : Number(token);
  const invalid = next !== undefined && (!/^\d+$/.test(token) || !Number.isSafeInteger(next) || next > 0xffffffff);
  useFieldValidity(invalid, onInvalid);
  return <InputSettingsField label="随机种子" controlWidth="long-number">
    <input type="text" inputMode="numeric" placeholder="自动" aria-label="随机种子" aria-invalid={invalid || undefined}
      value={text} disabled={disabled} onChange={event => setDraft({ source: value, text: event.target.value })}
      onBlur={() => { if (!invalid && next !== value) onChange(next); }}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}/>
  </InputSettingsField>;
}

type VectorKind = 'direction' | 'position' | 'image' | 'miller';

function latticeIndices(value: string) {
  const tokens = value.trim().split(/[\s,，]+/);
  if (tokens.length > 1) return tokens;
  return /^([+-]?\d){3}$/.test(value.trim()) ? value.trim().match(/[+-]?\d/g)! : tokens;
}

export function parseFingertipVector(text: string, kind: VectorKind, cell?: PeriodicCell): Vector3 | null {
  const written = text.trim();
  const crystalDirection = kind === 'direction' && /^\[.*\]$/.test(written);
  const crystalPlane = kind === 'miller' && /^\(.*\)$/.test(written);
  if (crystalDirection && !cell) return null;
  const tokens = crystalDirection || crystalPlane ? latticeIndices(written.slice(1, -1)) : written.split(/[\s,，]+/);
  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  if (tokens.length !== 3 || !tokens.every(token => decimal.test(token))) return null;
  const values = tokens.map(Number) as Vector3;
  if (!values.every(crystalDirection || kind === 'image' || kind === 'miller' ? Number.isSafeInteger : Number.isFinite)) return null;
  if (crystalDirection) {
    try { return fingertipCrystalDirection(cell!, values); }
    catch { return null; }
  }
  if (kind === 'image' && cell && values.some((value, index) => value !== 0 && !cell.pbc[index])) return null;
  if (kind === 'image' || kind === 'position') return values;
  const norm = Math.hypot(...values);
  if (!norm || !Number.isFinite(norm)) return null;
  return kind === 'direction' ? [values[0] / norm, values[1] / norm, values[2] / norm] : values;
}

export function VectorField({ label, value, onChange, kind = 'direction', cell, disabled, onInvalid, previewValue }: {
  label: string; value: Vector3; onChange(value: Vector3): void; kind?: VectorKind;
  cell?: PeriodicCell; disabled?: boolean; onInvalid?: DraftValidity; previewValue?: Vector3;
}) {
  const format = (vector: Vector3) => vector.map(axis => fingertipFieldNumber(axis)).join(', ');
  const source = value.join(', '), canonical = format(value);
  const [draft, setDraft] = useState({ source, text: canonical });
  const text = previewValue ? format(previewValue) : draft.source === source ? draft.text : canonical;
  const parsed = parseFingertipVector(text, kind, cell);
  useFieldValidity(!parsed, onInvalid);
  return <InputSettingsField label={label} controlWidth="full"
    caption={kind === 'direction' && cell ? '笛卡尔向量或直接晶向 [uvw]' : kind === 'miller' ? '例如 (001)；斜胞按真实晶面法向' : undefined}>
    <input type="text" aria-label={label} aria-invalid={!parsed || undefined} value={text} disabled={disabled} readOnly={Boolean(previewValue)}
      onChange={event => {
        const next = event.target.value;
        setDraft({ source, text: next });
      }} onBlur={() => {
        if (!previewValue && parsed && text !== canonical) {
          setDraft({ source, text: canonical });
          if (parsed.some((axis, index) => axis !== value[index])) onChange(parsed);
        }
      }} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}/>
  </InputSettingsField>;
}

export function AtomField({ label, owner, field, atomIds, structure, onRequestSelection, onChange, kind = 'atoms', images, disabled, freeze = false, clear = true, showLabel = false, numberPlaceholder, orderedAtoms }: {
  label: string; owner: string; field: string; atomIds: readonly string[]; structure: Structure | null;
  kind?: TaskSelectionIntent['kind']; images?: readonly Vector3[]; disabled?: boolean; freeze?: boolean; clear?: boolean; showLabel?: boolean; numberPlaceholder?: string; orderedAtoms?: boolean;
  onRequestSelection?: RequestFingertipSelection; onChange(ids: string[], images?: Vector3[]): void;
}) {
  const count = kind === 'B' ? 2 : kind === 'A' ? 3 : kind === 'D' ? 4 : undefined;
  const captureKind = count && structure?.cell?.pbc.some(Boolean) ? 'coordinate' : kind;
  const available = freeze ? structure?.atoms.flatMap(atom => atom.id ? [atom.id] : []) : undefined;
  return <InteractiveSelectionField engine="gaussian" purpose={freeze ? 'frozen-atoms' : kind === 'atoms' ? 'fragment' : 'coordinate'}
    rowId={field} taskId={owner} kind={captureKind} atomIds={atomIds} coordinateImages={images} structure={structure} label={label}
    liveNumberDraft disabled={disabled} onRequestSelection={onRequestSelection} numberPlaceholder={numberPlaceholder} orderedAtoms={orderedAtoms}
    renderHeader={showLabel ? () => <SelectionGroupHeader title={label}/> : undefined}
    remainingAtomIds={available?.filter(id => !atomIds.includes(id))}
    draftChoices={freeze && structure ? [...new Set(structure.atoms.map(atom => atom.element))].map(element => ({
      label: '按元素 ' + element, atomIds: structure.atoms.flatMap(atom => atom.element === element && atom.id ? [atom.id] : []),
    })) : undefined}
    onConfirm={(ids, assertCurrent, _overwrite, nextImages) => {
      assertCurrent();
      if (count && ids.length !== count) throw new Error(`请按顺序选择 ${count} 个内坐标原子。`);
      onChange(ids, nextImages);
    }} onClear={clear ? () => onChange([]) : undefined} clearLabel={'清空' + label} clearDisabled={!atomIds.length}/>;
}
