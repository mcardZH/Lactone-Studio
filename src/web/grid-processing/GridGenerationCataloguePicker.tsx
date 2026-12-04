import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ListChecks, Search, X } from 'lucide-react';
import {
  gridGenerationCatalogue, gridGenerationGroups, type GridCatalogueItem,
} from '../../results/grid-processing/grid-generation-catalogue';
import DialogShell from '../DialogShell';
import { InputSettingsField } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox } from '../InputSettingsLayout';
import '../results/Postprocess.css';

type Category = keyof typeof gridGenerationGroups;
const displayCategoryLabel = (id: Category, fallback: string) =>
  id === 'advanced' ? '拓展与特殊分析' : fallback;
const categories = (Object.entries(gridGenerationGroups) as [Category, string][]).map(
  ([id, label]): [Category, string] => [id, displayCategoryLabel(id, label)],
);
const byId = new Map(gridGenerationCatalogue.map(item => [item.id, item]));
export const isMain5GridQuantity = (item: GridCatalogueItem) => item.menu.startsWith('5 → ');

// 8 high-frequency quick chips (2 neat rows), including IGMH
const presets = [
  ['1', '电子密度'],
  ['5', '自旋密度'],
  ['12', 'ESP'],
  ['9', 'ELF'],
  ['10', 'LOL'],
  ['4', '轨道波函数'],
  ['13', 'RDG'],
  ['igmh', 'IGMH'],
] as const;

const functionNames: Record<string, string> = {
  nci: '非共价相互作用',
  promol: '预分子非共价相互作用',
  iri: '相互作用区域指标',
  dori: '密度重叠区域指标',
  igm: '独立梯度模型',
  migm: '改进独立梯度模型',
  igmh: '基于 Hirshfeld 分区的独立梯度模型',
};

const configurationRequired = (item: GridCatalogueItem) =>
  item.execution === 'native-prompts' || item.execution === 'dedicated-workflow';

function itemDescription(item: GridCatalogueItem) {
  if (item.id === 'excitation-fields') return '激发态的其他跃迁分量';
  return Object.hasOwn(functionNames, item.id) ? functionNames[item.id] + ' · ' + item.label : item.label;
}

const normalizeSearch = (value: string) => value.normalize('NFKC').toLowerCase().replace(/−/g, '-');

interface GridQuantityPickerProps {
  selected: readonly string[];
  available: readonly GridCatalogueItem[];
  disabled: boolean;
  canSelect: boolean;
  onToggle(id: string): void;
}

export default function GridGenerationCataloguePicker({ selected, available, disabled, canSelect, onToggle }: GridQuantityPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category | 'all'>('all');
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const chosen = useMemo(() => new Set(selected), [selected]);
  const capability = useMemo(() => new Set(available.map(item => item.id)), [available]);

  // Unified catalogue combining Multiwfn main 5 and 20/native routes by scientific domain!
  const unifiedItems = useMemo(() =>
    gridGenerationCatalogue.filter(item =>
      isMain5GridQuantity(item) ||
      item.execution !== 'dedicated-workflow' ||
      item.id === 'excitation-fields' ||
      chosen.has(item.id)
    ),
  [chosen]);

  const allSelected = unifiedItems.filter(item => chosen.has(item.id));
  const extraSelected = allSelected.filter(item => !presets.some(([id]) => id === item.id));
  const unknownSelected = selected.filter(id => !byId.has(id));

  const visible = useMemo(() => {
    const tokens = normalizeSearch(query).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return unifiedItems;
    return unifiedItems.filter(item => {
      const search = normalizeSearch([
        itemDescription(item), item.menu, gridGenerationGroups[item.group],
        ...item.outputs, item.requirement,
      ].join(' '));
      return tokens.every(token => search.includes(token));
    });
  }, [query, unifiedItems]);

  const groups = useMemo(() => categories.map(([id, label]) => ({
    id, label, items: visible.filter(item => item.group === id),
  })), [visible]);
  const shown = category === 'all' ? groups.filter(group => group.items.length) : groups.filter(group => group.id === category && group.items.length);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { if (results.current) results.current.scrollTop = 0; }, [category, query]);

  return <section className="grid-generation-quantities" aria-label="计算量">
    <div className="grid-generation-quantities-header">
      <span className="grid-generation-label">计算量</span>
      <button type="button" className="shared-input-action grid-generation-picker-button opus-param-add" aria-label="更多计算量"
        disabled={disabled} onClick={() => { setOpen(true); setQuery(''); setCategory('all'); }}>
        <ListChecks size={14} aria-hidden="true"/><span>更多计算量…</span>
      </button>
    </div>
    <div className="analysis-method-chips" role="group" aria-label="常用计算量">
      {presets.map(([id, label]) => <button key={id} type="button" className="shared-input-action analysis-method-chip"
        role="checkbox" aria-checked={chosen.has(id)} disabled={disabled || !canSelect || !capability.has(id) && !chosen.has(id)}
        onClick={() => onToggle(id)}><span className="analysis-method-check" aria-hidden="true">{chosen.has(id) ? '✓' : ''}</span>{label}</button>)}
    </div>
    {(extraSelected.length > 0 || unknownSelected.length > 0) && <ul className="grid-generation-chips" aria-label="其他已选计算量">
      {extraSelected.map(item =>
        <li className="grid-generation-chip" data-unavailable={canSelect && !capability.has(item.id) || undefined} key={item.id}>
          <span title={itemDescription(item)}>{item.label}</span>
          <button type="button" aria-label={'移除 ' + item.label} disabled={disabled} onClick={() => onToggle(item.id)}><X size={13} aria-hidden="true"/></button>
        </li>
      )}
      {unknownSelected.map(id =>
        <li className="grid-generation-chip" data-unavailable="true" key={id}>
          <span>{id}</span>
          <button type="button" aria-label={'移除 ' + id} disabled={disabled} onClick={() => onToggle(id)}><X size={13} aria-hidden="true"/></button>
        </li>
      )}
    </ul>}
    {open && !disabled && <DialogShell className="grid-generation-catalogue" aria-label="选择计算量"
      onCancel={() => setOpen(false)} initialFocus={() => input.current}>
      <header className="grid-generation-catalogue-header">
        <h2>选择计算量</h2>
        <button type="button" className="grid-generation-close" onClick={() => setOpen(false)} aria-label="关闭计算量目录"><X size={17} aria-hidden="true"/></button>
      </header>
      <div className="grid-generation-catalogue-tools">
        <div className="grid-generation-search">
          <Search size={16} aria-hidden="true"/>
          <input ref={input} type="search" aria-label="搜索计算量" value={query} placeholder="搜索名称、缩写、Multiwfn 编号或类别"
            onChange={event => { setQuery(event.target.value); setCategory('all'); }}/>
        </div>
        <InputSettingsField label="计算量分类" className="grid-generation-category-mobile" controlWidth="select">
          <select aria-label="计算量分类" value={category} onChange={event => setCategory(event.target.value as Category | 'all')}>
            <option value="all">全部 · {visible.length}</option>
            {groups.filter(group => group.items.length).map(group => <option key={group.id} value={group.id}>{group.label} · {group.items.length}</option>)}
          </select>
          <ChevronDown size={15} className="grid-generation-category-arrow" aria-hidden="true"/>
        </InputSettingsField>
      </div>
      <div className="grid-generation-catalogue-body">
        <nav className="grid-generation-catalogue-categories" aria-label="计算量分类">
          <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>全部<span>{visible.length}</span></button>
          {groups.filter(group => group.items.length).map(group => <button type="button" aria-pressed={category === group.id} key={group.id}
            onClick={() => setCategory(group.id)}>{group.label}<span>{group.items.length}</span></button>)}
        </nav>
        <div className="grid-generation-catalogue-results" ref={results} aria-label="计算量目录">
          {!canSelect && <p className="grid-generation-picker-notice" role="status">请先在「生成 CUB」卡片中选择来源材料，即可勾选下列计算量。</p>}
          {shown.map(group => <section key={group.id} aria-label={group.label}>
            <h3>{group.label}</h3>
            {group.items.map(item => {
              const enabled = canSelect && (capability.has(item.id) || chosen.has(item.id));
              const original = item.label + (configurationRequired(item) ? ' · 原生参数' : '');
              return <div className="grid-generation-catalogue-item" key={item.id}
                data-selected={chosen.has(item.id) || undefined} title={item.requirement ?? item.menu}>
                <InputSettingsCheckbox ariaLabel={original} checked={chosen.has(item.id)} disabled={!enabled}
                  onChange={() => onToggle(item.id)} label={<span className="grid-generation-catalogue-description">
                    <strong>{itemDescription(item)}</strong>
                    <small>{item.menu}{configurationRequired(item) ? ' · 原生参数' : ''}
                      {canSelect && !capability.has(item.id) ? ' · 当前来源不可用' : ''}</small>
                  </span>}/>
              </div>;
            })}
          </section>)}
          {!shown.length && <p className="grid-generation-empty">没有匹配的计算量。</p>}
        </div>
      </div>
      <footer className="grid-generation-catalogue-footer">
        <output aria-live="polite">已选 {allSelected.length} 项</output>
        <InputSettingsAction variant="primary" onClick={() => setOpen(false)}>完成</InputSettingsAction>
      </footer>
    </DialogShell>}
  </section>;
}

/** Parameter-only host for selected native routes (the noisy inline route list has been unified into GridGenerationCataloguePicker). */
export function GridGenerationNativeRoutes({ children }: GridQuantityPickerProps & {
  children?: ReactNode;
}) {
  if (!children) return null;
  return <div className="grid-generation-active-route-params">{children}</div>;
}
