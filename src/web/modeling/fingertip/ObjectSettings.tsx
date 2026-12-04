import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { builderImageEndpointPositions } from '../../../core/builder-geometry';
import { confirmCoordinateSelection } from '../../../modeling/application/coordinate-selection';
import type { ModelCoordinate } from '../../../modeling/contracts';
import type { FingertipFrame, FingertipRestraint, FingertipSharedConstraints as FingertipSharedConstraintValues, FingertipSpring } from '../../../modeling/fingertip/contracts';
import { fingertipCentroid, fingertipImageMap, fingertipUnit, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import type { Structure, Vector3 } from '../../../core/types';
import { InputSettingsField, InputSettingsRow, InputSettingsStack } from '../../InputSettingsFields';
import { InputSettingsAction } from '../../InputSettingsLayout';
import { SelectionRemoveButton } from '../../InteractiveSelectionField';
import { fingertipObjectColor, type CanvasObjectRef, type FingertipObjectPreviewStore } from './CanvasGeometry';
import { AtomField, ChoiceField, DraftSectionCard, NumberField, VectorField, fingertipFieldNumber, type DraftValidity, type RequestFingertipSelection } from './forms';

export type FingertipObjectRef = CanvasObjectRef;
export type FingertipObjectFocus = FingertipObjectRef & { serial: number };
export interface FingertipSharedConstraints extends FingertipSharedConstraintValues {
  onFrozenAtoms(ids: string[]): void;
  onCoordinate(next: ModelCoordinate | null, previous?: ModelCoordinate): void;
}
export interface ObjectSettingsScope {
  structure: Structure;
  owner: string;
  onRequestSelection: RequestFingertipSelection;
  selectedAtomIds: readonly string[];
  disabled: boolean;
  onInvalid: DraftValidity;
  canvasFocus?: FingertipObjectFocus;
  objectPreview?: FingertipObjectPreviewStore;
  frameObjects?: FingertipFrame['objects'];
  onSelectObject?(object: FingertipObjectRef): void;
}


const subscribeEmpty = () => () => {};
const noObjectPreview = () => undefined;

export function useObjectPreview(scope: ObjectSettingsScope, kind: CanvasObjectRef['kind'], id: string) {
  const store = scope.objectPreview;
  return useSyncExternalStore(store?.subscribe ?? subscribeEmpty, () => {
    const current = store?.get();
    return current?.ref.kind === kind && current.ref.id === id ? current.value : undefined;
  }, noObjectPreview);
}

export function objectVectorReadout(value: Vector3) {
  return value.map(axis => fingertipFieldNumber(axis)).join(', ');
}


export function resolveObjectMembers(structure: Structure, atoms: string[], images?: Vector3[]) {
  if (!structure.cell?.pbc.some(Boolean) || !atoms.length) return { atoms, images: undefined };
  const resolved = resolveFingertipAtoms(structure, atoms, fingertipImageMap(atoms, images));
  return { atoms: resolved.map(member => member.atomId), images: resolved.map(member => member.image) };
}

export function MemberReferenceImage({ scope, atoms, images, onChange }: {
  scope: ObjectSettingsScope; atoms: string[]; images?: Vector3[]; onChange(images: Vector3[]): void;
}) {
  const { structure, disabled, onInvalid } = scope;
  const current = useMemo(() => {
    if (!structure.cell?.pbc.some(Boolean) || !atoms.length) return undefined;
    if (images?.length === atoms.length) return images;
    try { return resolveObjectMembers(structure, atoms, images).images; }
    catch { return undefined; }
  }, [structure, atoms, images]);
  const first = current?.[0];
  if (!current || !first) return null;
  return <InputSettingsRow><VectorField label="首原子参考像 i, j, k" kind="image" value={first} cell={structure.cell}
    disabled={disabled} onInvalid={onInvalid} onChange={image => onChange(
      current.map(previous => previous.map((axis, index) => axis + image[index] - first[index]) as Vector3))}/></InputSettingsRow>;
}

export function nextObjectName(objects: readonly { name?: string }[], stem: string) {
  let number = 1;
  while (objects.some(object => object.name === `${stem} ${number}`)) number++;
  return `${stem} ${number}`;
}

export function newSpring(scope: ObjectSettingsScope, springs: readonly FingertipSpring[]): FingertipSpring {
  const members = resolveObjectMembers(scope.structure, [...scope.selectedAtomIds]);
  return { id: 'spring-' + crypto.randomUUID(), name: nextObjectName(springs, '柔性原子约束'), ...members, mode: 'per-atom', stiffness: 4 };
}

export function directionFromEndpoints(structure: Structure, ids: string[], images?: Vector3[]): Vector3 {
  if (ids.length !== 2) throw new Error('请按 A → B 的顺序选择两个原子。');
  const endpoints = images ? builderImageEndpointPositions(structure, ids, images)
    : resolveFingertipAtoms(structure, ids).map(member => member.position);
  if (endpoints.length !== 2) throw new Error('方向需要两个可区分的端点。');
  return fingertipUnit(endpoints[1].map((value, i) => value - endpoints[0][i]) as Vector3);
}

export function NameField({ name, disabled, onChange, label = '名称' }: {
  name: string; disabled?: boolean; onChange(name: string): void; label?: string;
}) {
  const [draft, setDraft] = useState<{ source: string; text: string }>();
  return <InputSettingsField label={label} controlWidth="full"><input aria-label={label} disabled={disabled}
    value={draft?.source === name ? draft.text : name} onChange={event => setDraft({ source: name, text: event.target.value })}
    onBlur={event => {
      const value = event.currentTarget.value.trim();
      if (value && value !== name) onChange(value);
      setDraft(undefined);
    }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); } }}/></InputSettingsField>;
}

export function ColorField({ id, color, disabled, onChange }: { id: string; color?: string; disabled?: boolean; onChange(color: string): void }) {
  const shown = color && /^#[\da-f]{6}$/i.test(color) ? color : fingertipObjectColor(id);
  return <InputSettingsField label="对象颜色" controlWidth="short">
    <input type="color" className="fingertip-color-input" title={shown} aria-label="对象颜色" value={shown} disabled={disabled}
      onChange={event => onChange(event.target.value)}/>
  </InputSettingsField>;
}

export function ObjectCard({ object, title, color, swatches, focus, requestedOpen, readOnly, onSelect, onRename, onRemove, children }: {
  object: FingertipObjectRef;
  title: string;
  color?: string;
  swatches?: readonly { id: string; color?: string }[];
  focus?: FingertipObjectFocus;
  requestedOpen?: boolean;
  readOnly?: boolean;
  onSelect?(object: FingertipObjectRef): void;
  onRename?(name: string): void;
  onRemove?(): void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(Boolean(requestedOpen));
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(title);
  const highlighted = focus?.kind === object.kind && focus.id === object.id;
  useEffect(() => { if (highlighted) setOpen(true); }, [highlighted, focus?.serial]);
  const entries = swatches?.length ? swatches : [{ id: object.id, color }];
  const primaryColor = fingertipObjectColor(entries[0].id, entries[0].color);
  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== title) onRename?.(trimmed);
    setRenaming(false);
  };
  return <DraftSectionCard
    className="fingertip-object-card"
    style={{ '--opus-obj-color': primaryColor } as CSSProperties}
    title={<span className="fingertip-object-title">
      {entries.map(entry =>
        <i key={entry.id} aria-hidden="true" className="fingertip-object-swatch" style={{ backgroundColor: fingertipObjectColor(entry.id, entry.color) }}/>)}
      {title}
    </span>}
    editingTitle={renaming && onRename && !readOnly ? (
      <span className="fingertip-object-title">
        {entries.map(entry =>
          <i key={entry.id} aria-hidden="true" className="fingertip-object-swatch" style={{ backgroundColor: fingertipObjectColor(entry.id, entry.color) }}/>)}
        <input type="text" className="opus-inline-rename-input fingertip-inline-rename" aria-label="对象名称" autoFocus value={draftName}
          onClick={event => event.stopPropagation()}
          onChange={event => setDraftName(event.target.value)}
          onBlur={commitRename}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) commitRename();
            if (event.key === 'Escape') { setDraftName(title); setRenaming(false); }
          }}/>
      </span>
    ) : undefined}
    open={open}
    onToggle={value => {
      if (renaming) return;
      setOpen(value);
      if (value) onSelect?.(object);
    }}
    actions={<>
      {onRename && !readOnly && !renaming && <button type="button" className="shared-input-action fingertip-rename-btn"
        aria-label={'重命名' + title} title="重命名" onClick={() => { setDraftName(title); setRenaming(true); }}>
        <Pencil size={12} aria-hidden="true"/>
      </button>}
      {onSelect && <InputSettingsAction variant="surface" ariaLabel={'定位' + title} onClick={() => onSelect(object)}>定位</InputSettingsAction>}
      {onRemove && <SelectionRemoveButton label={'删除' + title} disabled={readOnly} onClick={onRemove}/>}
    </>}>
    {children}
  </DraftSectionCard>;
}

export function SpringSettings({ scope, spring, requestedOpen, onChange, onRemove }: {
  scope: ObjectSettingsScope; spring: FingertipSpring; requestedOpen?: boolean;
  onChange(value: FingertipSpring): void; onRemove?(): void;
}) {
  const { disabled, onInvalid, structure } = scope;
  const mode = spring.mode ?? 'centroid';
  function centroid(atoms = spring.atoms, images = spring.images): Vector3 {
    return fingertipCentroid(structure, resolveFingertipAtoms(structure, atoms, fingertipImageMap(atoms, images)));
  }
  function updateMembers(atoms: string[], images?: Vector3[]) {
    const members = resolveObjectMembers(structure, atoms, images);
    const needsAnchor = !spring.atoms.length || !spring.anchor || (!spring.anchorExplicit && spring.anchor.every(value => value === 0));
    const anchor = mode === 'centroid' && members.atoms.length && needsAnchor
      ? centroid(members.atoms, members.images) : spring.anchor;
    onChange({ ...spring, ...members, anchor, anchorExplicit: needsAnchor ? undefined : spring.anchorExplicit, referencePositions: undefined });
  }
  return <ObjectCard object={{ kind: 'spring', id: spring.id }} title={spring.name} color={spring.color} focus={scope.canvasFocus}
    requestedOpen={requestedOpen} readOnly={disabled} onSelect={scope.onSelectObject}
    onRename={name => onChange({ ...spring, name })} onRemove={onRemove}>
    <InputSettingsRow><ChoiceField label="约束模式" value={mode}
      options={{ 'per-atom': '逐原子原位（软冻结）', centroid: '质心锚定（防整体漂移）' }} disabled={disabled}
      onChange={next => onChange(next === 'per-atom'
        ? { ...spring, mode: next, referencePositions: undefined }
        : { ...spring, mode: next, referencePositions: undefined, anchor: spring.anchor &&
            (spring.anchorExplicit || spring.anchor.some(value => value !== 0)) ? spring.anchor : spring.atoms.length ? centroid() : [0, 0, 0] })}/></InputSettingsRow>
    <AtomField {...scope} field={spring.id} label="作用原子" atomIds={spring.atoms} images={spring.images}
      onChange={updateMembers}/>
    {mode === 'per-atom' ? <p>每个原子各自软约束在初始位置。</p> : <>
      <MemberReferenceImage scope={scope} atoms={spring.atoms} images={spring.images}
        onChange={images => updateMembers(spring.atoms, images)}/>
      <InputSettingsRow>
        <VectorField label="质心空间锚点（Å）" kind="position" value={spring.anchor ?? [0, 0, 0]} disabled={disabled} onInvalid={onInvalid}
          onChange={anchor => onChange({ ...spring, anchor, anchorExplicit: true })}/>
        <InputSettingsAction variant="surface" disabled={disabled || !spring.atoms.length}
          onClick={() => onChange({ ...spring, anchor: centroid(), anchorExplicit: undefined })}>对齐当前质心</InputSettingsAction>
      </InputSettingsRow>
    </>}
    <InputSettingsRow>
      <NumberField label="弹簧刚度" value={spring.stiffness} unit="eV/Å²" min={0} disabled={disabled} onInvalid={onInvalid}
        onChange={stiffness => onChange({ ...spring, stiffness })}/>
    </InputSettingsRow>
  </ObjectCard>;
}


export function AtomicRestraintSettings({ scope, springs, onChange }: {
  scope: ObjectSettingsScope; springs: readonly FingertipSpring[]; onChange(value: FingertipSpring[]): void;
}) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState<string>();
  useEffect(() => {
    if (springs.some(spring => spring.id === scope.canvasFocus?.id && scope.canvasFocus.kind === 'spring')) setOpen(true);
  }, [scope.canvasFocus, springs]);
  function add() {
    const spring = newSpring(scope, springs);
    onChange([...springs, spring]);
    setAdded(spring.id);
    setOpen(true);
    scope.onSelectObject?.({ kind: 'spring', id: spring.id });
  }
  return <DraftSectionCard title={'柔性原子约束（' + springs.length + '）'} open={open} onToggle={setOpen}
    actions={<InputSettingsAction variant="surface" className="opus-param-add" ariaLabel="添加柔性原子约束" disabled={scope.disabled} onClick={add}>添加约束</InputSettingsAction>}>
    {springs.map(spring => <SpringSettings key={spring.id} scope={scope} spring={spring} requestedOpen={spring.id === added}
      onChange={next => onChange(springs.map(previous => previous.id === next.id ? next : previous))}
      onRemove={scope.disabled ? undefined : () => onChange(springs.filter(previous => previous.id !== spring.id))}/>)}
  </DraftSectionCard>;
}

export function FrozenAtomSettings({ scope, ids, opening, onChange }: {
  scope: ObjectSettingsScope; ids: readonly string[]; opening?: number; onChange(ids: string[]): void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (opening !== undefined) setOpen(true); }, [opening]);
  return <DraftSectionCard title={`冻结原子（${ids.length}）`} className="fingertip-freeze-subcard" open={open} onToggle={setOpen}>
    <AtomField {...scope} field="shared:frozen-atoms" label="冻结原子" atomIds={ids} freeze onChange={onChange}/>
  </DraftSectionCard>;
}

const coordinateName = { B: '键长', A: '键角', D: '二面角' };

export function CoordinateSettings({ scope, kind, frozen = [], restraints = [], opening, onFrozen, onRestraints }: {
  scope: ObjectSettingsScope; kind: 'freeze' | 'restraint'; frozen?: readonly ModelCoordinate[]; restraints?: readonly FingertipRestraint[];
  opening?: number;
  onFrozen?(next: ModelCoordinate | null, previous?: ModelCoordinate): void;
  onRestraints?(rows: FingertipRestraint[]): void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string>();
  const { structure, disabled, onInvalid } = scope;
  useEffect(() => {
    if (opening === undefined || disabled) return;
    setOpen(true);
    setDraft(previous => previous ?? 'coordinate-' + crypto.randomUUID());
  }, [opening]);
  const rows = kind === 'freeze' ? frozen : restraints;
  const replaceRestraint = (row: FingertipRestraint) => onRestraints?.(
    restraints.map(previous => previous.id === row.id ? row : previous));
  const stem = kind === 'freeze' ? '冻结内坐标' : '柔性内坐标约束';
  function confirm(ids: string[], images?: Vector3[], previous?: ModelCoordinate | FingertipRestraint) {
    const endpoints = images ?? resolveObjectMembers(structure, ids).images;
    const actual = confirmCoordinateSelection(structure, ids, endpoints);
    const definition = { type: actual.type, atomIds: actual.atomIds, images: endpoints, value: actual.value };
    if (kind === 'freeze') {
      onFrozen?.({ ...definition, id: previous?.id ?? draft, action: 'freeze', steps: 1, increment: null },
        previous && 'action' in previous ? previous : undefined);
    } else if (previous && 'stiffness' in previous) replaceRestraint({ ...previous, ...definition });
    else if (draft) onRestraints?.([...restraints, { ...definition, id: draft, stiffness: 4 }]);
    if (!previous) setDraft(undefined);
  }
  return <DraftSectionCard title={`${stem}（${rows.length}）`} className={kind === 'freeze' ? 'fingertip-freeze-subcard' : undefined}
    open={open} onToggle={setOpen} actions={!disabled &&
    <InputSettingsAction variant="surface" className="opus-param-add" ariaLabel="添加内坐标" disabled={Boolean(draft)} onClick={() => {
      setDraft('coordinate-' + crypto.randomUUID()); setOpen(true);
    }}>添加内坐标</InputSettingsAction>}>
    {rows.map((row, index) => <InputSettingsStack key={row.id ?? row.type + ':' + row.atomIds.join(',')}>
      <div className="fingertip-object-row"><strong>{coordinateName[row.type]} {index + 1}</strong>
        {!disabled && <SelectionRemoveButton label={'删除' + stem + ' ' + (index + 1)} onClick={() => {
          if ('action' in row) onFrozen?.(null, row);
          else onRestraints?.(restraints.filter(other => other.id !== row.id));
        }}/>}
      </div>
      <AtomField {...scope} field={row.id ?? stem + ':' + index} label={'有序端点 ' + (index + 1)} kind="coordinate"
        atomIds={row.atomIds} images={row.images} clear={false} onChange={(ids, images) => confirm(ids, images, row)}/>
      <InputSettingsRow>
        {row.value !== undefined && <NumberField label="目标值" value={row.value} unit={row.type === 'B' ? 'Å' : '°'}
          disabled={disabled} onInvalid={onInvalid} min={row.type === 'D' ? undefined : 0} max={row.type === 'A' ? 180 : undefined}
          exclusive={row.type === 'B' || kind === 'freeze'}
          onChange={value => { if ('action' in row) onFrozen?.({ ...row, value }, row); else replaceRestraint({ ...row, value }); }}/>}
        {'stiffness' in row && <NumberField label="约束刚度" value={row.stiffness} unit={row.type === 'B' ? 'eV/Å²' : 'eV/rad²'}
          disabled={disabled} onInvalid={onInvalid} min={0} onChange={stiffness => replaceRestraint({ ...row, stiffness })}/>}
      </InputSettingsRow>
    </InputSettingsStack>)}
    {draft && !disabled && <InputSettingsStack>
      <AtomField {...scope} key={draft} field={draft} label="新内坐标" atomIds={[]} kind="coordinate" clear={false} onChange={confirm}/>
      <InputSettingsAction variant="surface" onClick={() => setDraft(undefined)}>取消添加</InputSettingsAction>
    </InputSettingsStack>}
  </DraftSectionCard>;
}
