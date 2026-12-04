import { useId, useMemo, useRef, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import { XTB_ALPB_PRESETS, supportsXtbAlpb } from '../../core/xtb-capabilities';
import { ANYSOLV_EPSILON_INDEX, ANYSOLV_TEMPLATES, anySolvTemplateName, checkedNetSolvation, type NetSolvation, netMethodSupportsSolvation } from '../../modeling/pes/net-solvation';
import { isPesNetMethod } from '../../modeling/pes/contracts';
import DialogShell from '../DialogShell';
import { InputSettingsField, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsLayout, InputSettingsSection } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import '../solvents.css';

type AnySolvCategory = 'all' | 'common' | 'polar-protic' | 'polar-aprotic' | 'nonpolar';

interface AnySolvEntry {
  id: string;
  zh?: string;
  aliases?: string;
  epsilon: number;
  alpha: number;
  common: boolean;
  polarity: Exclude<AnySolvCategory, 'all' | 'common'>;
}

const ANYSOLV_CATEGORY_LABELS: ReadonlyArray<{ id: AnySolvCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'common', label: '常用' },
  { id: 'polar-protic', label: '极性质子' },
  { id: 'polar-aprotic', label: '极性非质子' },
  { id: 'nonpolar', label: '弱极性 / 非极性' },
];

const COMMON_ANYSOLV_META: ReadonlyArray<{ id: string; zh: string; aliases: string }> = [
  { id: 'water', zh: '水', aliases: 'h2o aqua' },
  { id: 'acetonitrile', zh: '乙腈', aliases: 'mecn acn ch3cn' },
  { id: 'methanol', zh: '甲醇', aliases: 'meoh ch3oh' },
  { id: 'ethanol', zh: '乙醇', aliases: 'etoh c2h5oh' },
  { id: 'dimethylsulfoxide', zh: '二甲基亚砜', aliases: 'dmso' },
  { id: 'n,n-dimethylformamide', zh: 'N,N-二甲基甲酰胺', aliases: 'dmf' },
  { id: 'tetrahydrofuran', zh: '四氢呋喃', aliases: 'thf' },
  { id: 'dichloromethane', zh: '二氯甲烷', aliases: 'dcm ch2cl2' },
  { id: 'chloroform', zh: '氯仿', aliases: 'chcl3' },
  { id: 'acetone', zh: '丙酮', aliases: 'me2co' },
  { id: 'ethyl ethanoate', zh: '乙酸乙酯', aliases: 'ea etoac ethyl acetate' },
  { id: 'toluene', zh: '甲苯', aliases: 'phme' },
  { id: 'benzene', zh: '苯', aliases: 'c6h6' },
  { id: 'cyclohexane', zh: '环己烷', aliases: 'c6h12' },
  { id: 'n-hexane', zh: '正己烷', aliases: 'hexane' },
];

const commonAnySolvById = new Map(COMMON_ANYSOLV_META.map((item) => [item.id, item]));
const allAnySolvEntries: readonly AnySolvEntry[] = Object.entries(ANYSOLV_TEMPLATES)
  .map(([id, descriptors]) => {
    const meta = commonAnySolvById.get(id);
    const alpha = descriptors[1];
    const epsilon = descriptors[ANYSOLV_EPSILON_INDEX];
    const polarity: AnySolvEntry['polarity'] =
      alpha >= 0.25 ? 'polar-protic' : epsilon >= 15 ? 'polar-aprotic' : 'nonpolar';
    return {
      id,
      zh: meta?.zh,
      aliases: meta?.aliases,
      epsilon,
      alpha,
      common: Boolean(meta),
      polarity,
    };
  })
  .sort((a, b) => {
    if (a.common !== b.common) return a.common ? -1 : 1;
    if (a.common && b.common) {
      return COMMON_ANYSOLV_META.findIndex((m) => m.id === a.id) - COMMON_ANYSOLV_META.findIndex((m) => m.id === b.id);
    }
    return a.id.localeCompare(b.id);
  });

const commonAnySolvEntries = allAnySolvEntries.filter((entry) => entry.common);
const anyEntryById = new Map(allAnySolvEntries.map((entry) => [entry.id, entry]));

function anySolvLabel(id: string): string {
  const entry = anyEntryById.get(id);
  if (!entry) return id;
  return entry.zh ? `${entry.zh} (${entry.id})` : entry.id;
}

const deltaNames = XTB_ALPB_PRESETS.filter(row => supportsXtbAlpb('gfn2', row.id));
const descriptorLabels = ['折射率 n', '氢键酸性 α', '氢键碱性 β', '表面张力 γ', '相对介电常数 ε', '芳香性 φ', '电负性卤化度 ψ'];

function NetAnySolvLibraryDialog({
  currentId,
  onSelect,
  onClose,
}: {
  currentId: string;
  onSelect(id: string): void;
  onClose(): void;
}) {
  const titleId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<AnySolvCategory>('all');
  const [sort, setSort] = useState<'common' | 'eps-desc' | 'eps-asc' | 'name'>('common');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = allAnySolvEntries.filter((entry) => {
      if (category === 'common' && !entry.common) return false;
      if (category !== 'all' && category !== 'common' && entry.polarity !== category) return false;
      if (!q) return true;
      return entry.id.toLowerCase().includes(q)
        || (entry.zh?.toLowerCase().includes(q) ?? false)
        || (entry.aliases?.includes(q) ?? false);
    });
    const copy = [...filtered];
    if (sort === 'eps-desc') copy.sort((a, b) => b.epsilon - a.epsilon);
    else if (sort === 'eps-asc') copy.sort((a, b) => a.epsilon - b.epsilon);
    else if (sort === 'name') copy.sort((a, b) => a.id.localeCompare(b.id));
    return copy;
  }, [query, category, sort]);

  return (
    <DialogShell
      className="solvent-library-dialog catalog-popup"
      backdropClassName="solvent-library-backdrop"
      aria-labelledby={titleId}
      data-testid="net-anysolv-library"
      onCancel={onClose}
      initialFocus={() => searchRef.current}
      dismissOnBackdrop
      backdropDismissEvent="pointerdown"
    >
      <header className="solvent-library-header">
        <div>
          <h2 id={titleId}>AnySolv SMD 溶剂目录</h2>
          <span>AnySolv Compact · {visible.length}/{allAnySolvEntries.length} 种溶剂</span>
        </div>
        <button type="button" className="solvent-library-close" aria-label="关闭 AnySolv 溶剂目录" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="solvent-library-toolbar">
        <label className="solvent-library-search">
          <Search size={17} aria-hidden="true" />
          <input
            ref={searchRef}
            aria-label="搜索 AnySolv 溶剂"
            value={query}
            placeholder="中文 / English / DMSO / DCM / THF"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          排序
          <select aria-label="AnySolv 溶剂排序" value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
            <option value="common">常用优先</option>
            <option value="eps-desc">ε 由大到小</option>
            <option value="eps-asc">ε 由小到大</option>
            <option value="name">英文名称</option>
          </select>
        </label>
      </div>
      <div className="solvent-library-categories" role="group" aria-label="AnySolv 溶剂分类筛选">
        {ANYSOLV_CATEGORY_LABELS.map((item) => (
          <button
            key={item.id}
            type="button"
            className="solvent-library-category-chip"
            aria-pressed={category === item.id}
            onClick={() => setCategory(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="solvent-library-grid" role="listbox" aria-label="AnySolv 溶剂候选">
        {visible.map((entry) => {
          const selected = entry.id === currentId;
          return (
            <button
              key={entry.id}
              type="button"
              role="option"
              aria-selected={selected}
              className={`solvent-library-card${selected ? ' selected' : ''}`}
              onClick={() => { onSelect(entry.id); onClose(); }}
            >
              <span className="solvent-library-card-heading">
                <strong>{entry.zh ?? entry.id}</strong>
                {selected ? <Check size={16} aria-hidden="true" /> : entry.common ? <small>常用</small> : null}
              </span>
              {entry.zh && <span className="solvent-library-english">{entry.id}</span>}
              <span className="solvent-library-epsilon">ε = {entry.epsilon}</span>
            </button>
          );
        })}
        {!visible.length && <p className="solvent-library-empty">没有匹配的 SMD 溶剂，请尝试中文名、英文名或缩写（如 DMSO、THF）。</p>}
      </div>
      <footer className="solvent-library-footer">
        <span>点击卡片切换溶剂</span>
        <button type="button" className="shared-input-action" onClick={onClose}>取消</button>
      </footer>
    </DialogShell>
  );
}

function AnySolvTemplateFields({ value, onChange, disabled }: {
  value: Extract<NetSolvation, { model: 'anysolv' }>;
  onChange(value: NetSolvation): void;
  disabled?: boolean;
}) {
  const templateName = anySolvTemplateName(value.solvent);
  const template = templateName && ANYSOLV_TEMPLATES[templateName];
  const descriptors = value.descriptors ?? template;
  const originalEpsilon = String(descriptors?.[ANYSOLV_EPSILON_INDEX] ?? '');
  const [draft, setDraft] = useState<{ forEpsilon: string; value: string }>();
  const epsilon = draft?.forEpsilon === originalEpsilon ? draft.value : originalEpsilon;
  if (!template || !descriptors) return null;
  const next = checkedNetSolvation({
    model: 'anysolv',
    solvent: value.solvent,
    descriptors: template.map((raw, index) => index === ANYSOLV_EPSILON_INDEX ? Number(epsilon) : raw),
  });
  const validEpsilon = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(epsilon.trim()) && !!next;
  const templateLabel = templateName ? (anyEntryById.get(templateName)?.zh ?? templateName) : '';
  const custom = descriptors[ANYSOLV_EPSILON_INDEX] !== template[ANYSOLV_EPSILON_INDEX];
  const title = `SMD 描述符${custom ? ` · ε = ${descriptors[ANYSOLV_EPSILON_INDEX]}` : ''}`;
  return <InputSettingsSection title={title} level="subcard" collapsible stack>
    <InputSettingsRow className="shared-input-row-compact opus-anysolv-template-grid">
      {descriptors.map((raw, index) => <InputSettingsField key={descriptorLabels[index]} label={descriptorLabels[index]} controlWidth="number">
        {index === ANYSOLV_EPSILON_INDEX
          ? <input type="text" className="numeric-input-direct" inputMode="decimal" aria-label="相对介电常数 ε" aria-invalid={!validEpsilon || undefined}
              aria-description="须为有限正数" value={epsilon} disabled={disabled}
              onChange={event => setDraft({ forEpsilon: originalEpsilon, value: event.currentTarget.value })}/>
          : <output>{raw}</output>}
      </InputSettingsField>)}
    </InputSettingsRow>
    <InputSettingsRow variant="actions">
      <InputSettingsAction className="opus-param-add" disabled={disabled || !validEpsilon || Number(epsilon) === descriptors[ANYSOLV_EPSILON_INDEX]}
        onClick={() => { if (next) { setDraft(undefined); onChange(next); } }}>应用 ε</InputSettingsAction>
      <InputSettingsAction variant="surface" disabled={disabled || !custom}
        onClick={() => { setDraft(undefined); onChange({ model: 'anysolv', solvent: value.solvent }); }}>恢复{templateLabel}模板</InputSettingsAction>
    </InputSettingsRow>
  </InputSettingsSection>;
}

export function NetSolvationFields({ method, periodic, value, onChange, disabled }: {
  method: string;
  periodic: boolean;
  value?: NetSolvation;
  onChange(value?: NetSolvation): void;
  disabled?: boolean;
}) {
  const [libraryOpen, setLibraryOpen] = useState(false);
  if (periodic && isPesNetMethod(method)) return <InputSettingsRow><InputSettingsField label="溶剂模型" controlWidth="select">
    <select aria-label="NET 溶剂模型" title="固定晶胞计算使用气相" disabled><option>气相</option></select>
  </InputSettingsField></InputSettingsRow>;
  if (!netMethodSupportsSolvation(method, periodic)) return null;
  const isAnySolv = value?.model === 'anysolv';
  const quickOptions = isAnySolv
    ? commonAnySolvEntries.map((entry) => ({ id: entry.id, label: anySolvLabel(entry.id) }))
    : deltaNames;
  return <InputSettingsLayout><InputSettingsStack><InputSettingsRow className="shared-input-row-compact">
    <InputSettingsField label="溶剂模型" controlWidth="select"><select aria-label="NET 溶剂模型"
      value={value?.model ?? 'none'} disabled={disabled} onChange={event => {
        const model = event.currentTarget.value;
        onChange(model === 'anysolv' || model === 'delta-alpb' ? { model, solvent: 'water' } : undefined);
      }}>
      <option value="none">气相</option>
      <option value="anysolv">AnySolv (SMD)</option>
      <option value="delta-alpb">Δ-ALPB (GFN2-xTB)</option>
    </select></InputSettingsField>
    {value && <InputSettingsField label="溶剂" controlWidth="select"><select aria-label="NET 溶剂"
      value={value.solvent} disabled={disabled} onChange={event => onChange({ model: value.model, solvent: event.currentTarget.value })}>
      {!quickOptions.some(name => name.id === value.solvent) && <option value={value.solvent}>{isAnySolv ? anySolvLabel(value.solvent) : value.solvent}</option>}
      {quickOptions.map(name => <option key={name.id} value={name.id}>{name.label}</option>)}
    </select></InputSettingsField>}
    {isAnySolv && <InputSettingsAction variant="surface" disabled={disabled} onClick={() => setLibraryOpen(true)}>
      全部 179 种溶剂…
    </InputSettingsAction>}
    {value && <OpusInfoBadge
      label={value.model === 'anysolv' ? 'AnySolv 溶剂化说明' : 'Δ-ALPB 溶剂化说明'}
      items={[value.model === 'anysolv'
        ? 'Compact 权重给出 SMD 溶剂化增量，覆盖 179 种溶剂。可在全局设置的「工具与文件」安装。'
        : '在 CPU 上计算 GFN2-xTB 溶剂态与气相的差值。主 NET 使用所选设备。']}
      align="center"
    />}
  </InputSettingsRow>
    {value?.model === 'anysolv' && <AnySolvTemplateFields
      key={value.solvent} value={value} onChange={onChange} disabled={disabled}/>}
    {libraryOpen && isAnySolv && !disabled && (
      <NetAnySolvLibraryDialog
        currentId={value.solvent}
        onSelect={(solvent) => onChange({ model: 'anysolv', solvent })}
        onClose={() => setLibraryOpen(false)}
      />
    )}
  </InputSettingsStack></InputSettingsLayout>;
}
