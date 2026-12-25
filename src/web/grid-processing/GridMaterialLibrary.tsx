import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Download, FilePlus2, FileText, Info, Pencil, Search, Trash2, X } from 'lucide-react';
import { molecularFormula } from '../../core/elements';
import { borrowProjectCubeMaterial, type ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import { cubeFieldSymbol, cubeMolecularFormula } from '../../results/grid-processing/cube-presentation';
import WorkspaceChoiceDialog from '../WorkspaceChoiceDialog';
import { DismissibleNotice } from '../DismissibleNotice';
import { useTransientLayer } from '../TransientLayer';
import { InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsSection } from '../InputSettingsLayout';

export const materialKindLabel: Record<ProjectCubeMaterialEntry['kind'], string> = {
  structure: '结构', wavefunction: '波函数', cube: 'CUB', file: '其他',
};
const materialKindOrder: readonly ProjectCubeMaterialEntry['kind'][] = ['cube', 'structure', 'wavefunction', 'file'];
const pageSize = 8;

const cubeProducerNames = {
  gaussian: 'Gaussian', orca: 'ORCA', multiwfn: 'Multiwfn', cp2k: 'CP2K',
  'quantum-espresso': 'Quantum ESPRESSO', 'ester-studio': 'Ester Studio', unknown: '',
} as const;

const nativeGridModes: Readonly<Record<string, string>> = {
  low:'粗糙', medium:'中等', high:'精细',
  spacing:'指定间距', dimensions:'指定点数', box:'指定范围', reference:'沿用参考 CUB',
  'periodic-cell':'按周期晶胞',
};

const arithmeticGridModes: Readonly<Record<string, string>> = {
  fine:'取细', coarse:'取粗', 'reference-grid':'沿用参考 CUB',
};

function cubeMaterialMethod(row: ProjectCubeMaterialEntry, sources: ReadonlyMap<string, ProjectCubeMaterialEntry>) {
  const field = row.field!;
  const producer = cubeProducerNames[field.source.producer];
  const parameters = field.provenance?.parameters;
  if (field.source.kind === 'external-cube') return ['外部文件导入', producer].filter(Boolean).join(' · ');
  if (field.source.kind === 'derived-cube') {
    if (typeof parameters?.expression !== 'string') return '派生格点';
    return parameters.resolution === 'reference-grid' && /^CUB[1-9]\d*$/i.test(parameters.expression.trim())
      ? '按参考格点重采样' : '格点运算';
  }
  const sourceMaterial = typeof parameters?.sourceMaterialId === 'string' ? sources.get(parameters.sourceMaterialId) : undefined;
  const program = sourceMaterial?.source.id.startsWith('xtb-molden:') ? sourceMaterial.source.program : undefined;
  const route = parameters?.generationSourceRoute;
  if (program === 'GFN2-xTB' || program === 'g-xTB') return program + ' → Multiwfn 生成';
  if (route === 'xtb-molden-multiwfn') return 'xTB → Multiwfn 生成';
  if (route === 'wavefunction-multiwfn') return '波函数 → Multiwfn 生成';
  if (route === 'structure-multiwfn') return '结构 → Multiwfn 生成';
  return producer ? producer + ' 生成' : '计算生成';
}

function materialDetail(row: ProjectCubeMaterialEntry, sources: ReadonlyMap<string, ProjectCubeMaterialEntry>) {
  const { source, field } = row;
  const traced = row.provenance?.materialOrigin;
  const external = traced === 'external' || source.id.startsWith('material-sha256-');
  const method = field ? cubeMaterialMethod(row, sources) : external ? '外部文件导入'
    : traced === 'project' || source.resultId || source.stageId ? '从本项目加入'
    : source.program && source.program !== 'unknown' ? source.program : undefined;
  const frame = source.frameIndex == null ? undefined : '第 ' + (source.frameIndex + 1) + ' 帧';
  const sourceInput = field?.provenance?.parameters.inputMaterialName;
  const full = [source.name, source.path, typeof sourceInput === 'string' ? sourceInput : undefined, method, frame, source.role, source.resultId,
    source.jobIndex == null ? undefined : '作业 ' + (source.jobIndex + 1),
    field?.functionLabel, field?.valueUnit, field?.validDomainKind, row.original?.sha256 ?? source.revision].filter(Boolean).join(' · ');
  if (!field) return { method, details: [row.format ?? source.format, frame].filter(Boolean).join(' · '), full };
  const { grid, provenance } = field;
  const mode = field.source.kind === 'derived-cube' ? provenance?.parameters.resolution : provenance?.parameters.gridMode;
  const quality = typeof mode === 'string'
    ? (field.source.kind === 'derived-cube' ? arithmeticGridModes : nativeGridModes)[mode] : undefined;
  const steps = grid.axes.map(axis => Math.hypot(...axis));
  const unit = grid.coordinateUnit === 'bohr' ? 'Bohr' : 'Å';
  return { method, full, dimensions: grid.dimensions.join(' × '), quality,
    spacing: steps.map(step => +step.toPrecision(5)).join(' / ') + ' ' + unit,
    spacingTitle: steps.join(' / ') + ' ' + unit,
    details: [field.functionLabel,
      field.valueUnit === '1' ? '无量纲' : field.valueUnit, frame].filter(Boolean).join(' · ') };
}



function MaterialHoverInfo({ row, badge, sources }: {
  row: ProjectCubeMaterialEntry; badge: string; sources: ReadonlyMap<string, ProjectCubeMaterialEntry>;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>();
  const detail = useMemo(() => (open ? materialDetail(row, sources) : undefined), [open, row, sources]);

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, 140);
  };
  useEffect(() => () => cancelClose(), []);

  useTransientLayer({
    open,
    triggerRef,
    contentRef: cardRef,
    peerGroup: 'grid-material-info',
    onDismiss: (reason) => {
      cancelClose();
      setOpen(false);
      if (reason === 'escape') triggerRef.current?.focus();
    },
  });

  const show = () => {
    cancelClose();
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const cardW = 296;
      const left = Math.max(10, Math.min(window.innerWidth - cardW - 10, rect.right - cardW));
      const top = rect.bottom + 8 + 180 > window.innerHeight ? Math.max(10, rect.top - 170) : rect.bottom + 6;
      setPos({ top, left });
    }
    setOpen(true);
  };

  return <span className="grid-material-info-wrap" onMouseEnter={show} onMouseLeave={scheduleClose}>
    <button ref={triggerRef} type="button" className="grid-icon-button" aria-label={badge + ' 详情'} aria-expanded={open}
      onFocus={show} onClick={() => (open ? setOpen(false) : show())}>
      <Info size={14}/>
    </button>
    {open && detail && pos && <div ref={cardRef} className="grid-material-hover-card" role="tooltip"
      onMouseEnter={cancelClose} onMouseLeave={scheduleClose}
      style={{ top: pos.top, left: pos.left }}>
      <strong className="grid-material-hover-title">{row.field ? row.field.alias + ' · ' : ''}{row.name}</strong>
      <dl className="grid-material-details">
        {detail.method && <div><dt>来源</dt><dd>{detail.method}</dd></div>}
        {detail.dimensions && <div><dt>格点尺寸</dt><dd>{detail.dimensions}{detail.quality && <span> · {detail.quality}</span>}</dd></div>}
        {detail.spacing && <div><dt>步长</dt><dd>{detail.spacing}</dd></div>}
        {detail.details && <div><dt>{row.field ? '场' : '格式'}</dt><dd>{detail.details}</dd></div>}
        <div><dt>源名称</dt><dd>{row.source.name}</dd></div>
      </dl>
    </div>}
  </span>;
}

function InlineMaterialRename({ row, onCancel, onRename }: {
  row: ProjectCubeMaterialEntry;
  onCancel(): void;
  onRename(row: ProjectCubeMaterialEntry, name: string): Promise<unknown>;
}) {
  const [draft, setDraft] = useState(row.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const cancelledRef = useRef(false);
  useEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    return () => owner.abort();
  }, []);
  const commit = async () => {
    const owner = lifetime.current;
    if (!owner || pending.current || cancelledRef.current) return;
    const name = draft.trim();
    if (!name || name === row.name) {
      onCancel();
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await onRename(row, name);
      if (!owner.signal.aborted) onCancel();
    } catch (cause) {
      if (!owner.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      if (!owner.signal.aborted) setBusy(false);
    }
  };
  return <div className="grid-material-inline-rename">
    <input
      autoFocus
      type="text"
      className="opus-inline-rename-input"
      aria-label={'重命名 ' + (row.field?.alias ?? row.name)}
      value={draft}
      disabled={busy}
      onClick={event => event.stopPropagation()}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => { void commit(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelledRef.current = true;
          onCancel();
        } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void commit();
        }
      }}
    />
    {error && <small className="grid-material-rename-error" role="alert">{error}</small>}
  </div>;
}

export default function GridMaterialLibrary({ entries, visible, selectedId, saved, showGridBounds, onShowGridBounds, onImport, onClear,
  onFocus, onShow, onSave, onRename, onDelete, onAnnotate, onExport, fieldColor, active, sourceMaterials,
}: {
  entries: readonly ProjectCubeMaterialEntry[];
  sourceMaterials: readonly ProjectCubeMaterialEntry[];
  active: boolean;
  visible: readonly string[];
  selectedId?: string;
  saved: boolean;
  showGridBounds?: boolean;
  onShowGridBounds?(value: boolean): void;
  onImport(): void;
  onProject?(): void;
  onClear(): void;
  onFocus(row: ProjectCubeMaterialEntry): void;
  onShow(row: ProjectCubeMaterialEntry, value: boolean): void;
  onSave(value: boolean, material?:ProjectCubeMaterialEntry): void;
  onRename(row: ProjectCubeMaterialEntry, name: string): Promise<unknown>;
  onDelete(row: ProjectCubeMaterialEntry): void;
  onAnnotate(row: ProjectCubeMaterialEntry): void;
  onExport(row:ProjectCubeMaterialEntry):void;
  fieldColor?: (row: ProjectCubeMaterialEntry) => string | undefined;
}) {
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState<string>();
  const [kindFilter, setKindFilter] = useState<'all' | ProjectCubeMaterialEntry['kind']>('all');
  const [query, setQuery] = useState('');
  const [legacyFormulas, setLegacyFormulas] = useState<ReadonlyMap<string,string | null>>(new Map());
  const formulaCache = useRef(new Map<string,string | null>());
  const sources = useMemo(() => new Map(sourceMaterials.map(row => [row.id, row])), [sourceMaterials]);
  const renameEntry = active ? entries.find(row => row.id === editing) : undefined;
  const focusedEntry = entries.find(row => row.id === selectedId && row.kind !== 'cube');
  const kindCounts = useMemo(() => {
    const counts: Record<ProjectCubeMaterialEntry['kind'], number> = { cube: 0, structure: 0, wavefunction: 0, file: 0 };
    for (const row of entries) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
    return counts;
  }, [entries]);
  const activeKinds = useMemo(() => materialKindOrder.filter(kind => kindCounts[kind] > 0), [kindCounts]);
  useEffect(() => {
    if (kindFilter !== 'all' && !kindCounts[kindFilter]) setKindFilter('all');
  }, [kindFilter, kindCounts]);
  const normalizedQuery = query.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (kindFilter === 'all' && !normalizedQuery) return entries;
    return entries.filter(row => {
      if (kindFilter !== 'all' && row.kind !== kindFilter) return false;
      if (!normalizedQuery) return true;
      const formula = row.formula ?? legacyFormulas.get(row.id) ?? '';
      const symbol = row.field ? cubeFieldSymbol(row.field.function, row.field.functionLabel) ?? '' : '';
      const haystack = [
        row.name, row.field?.alias, row.field?.functionLabel, row.field?.function,
        symbol, formula, row.source.name, materialKindLabel[row.kind],
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [entries, kindFilter, normalizedQuery, legacyFormulas]);
  const isFiltered = kindFilter !== 'all' || normalizedQuery.length > 0;
  const last = Math.max(0, Math.ceil(filteredEntries.length / pageSize) - 1), current = Math.min(page, last);
  const shownRows = useMemo(() => filteredEntries.slice(current * pageSize, (current + 1) * pageSize),[filteredEntries,current]);
  useEffect(() => { setPage(0); }, [kindFilter, normalizedQuery]);
  useEffect(() => { if (current !== page) setPage(current); }, [current, page]);
  useEffect(() => { if (!renameEntry) setEditing(undefined); }, [renameEntry]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    async function readLegacyFormulas() {
      for (const row of shownRows) {
        if (cancelled) return;
        if (row.formula !== undefined || formulaCache.current.has(row.id) || !row.field && !row.hasStructure) continue;
        const lease = await borrowProjectCubeMaterial(row.id,{original:false}).catch(()=>undefined);
        try {
          if (cancelled) return;
          const formula = lease?.field ? cubeMolecularFormula(lease.field.atoms)
            : lease?.structure ? molecularFormula(lease.structure.atoms) : undefined;
          if (lease) {
            formulaCache.current.set(row.id,formula || null);
            setLegacyFormulas(new Map(formulaCache.current));
          }
        } finally { lease?.release(); }
      }
    }
    void readLegacyFormulas();
    return () => { cancelled = true; };
  }, [shownRows,active]);

  const titleCount = isFiltered ? `${filteredEntries.length}/${entries.length}` : String(entries.length);

  return <InputSettingsSection title={`材料清单（${titleCount}）`} className="grid-material-library opus-slim-material-library" stack actions={
    <div className="grid-library-actions">
      <InputSettingsAction className="opus-param-add" onClick={onImport}><span className="grid-library-command"><FilePlus2 size={14} aria-hidden="true"/>导入文件</span></InputSettingsAction>
      {entries.length > 0 && <button type="button" className="grid-icon-button grid-library-clear-btn" aria-label="一键清空" title="一键清空" onClick={onClear}><Trash2 size={14}/></button>}
    </div>
  }>
    {entries.length > 0 && <div className="grid-material-toolbar" role="search" aria-label="按类型筛选与搜索材料">
      <div className="grid-material-kind-tabs" role="group" aria-label="按文件类型筛选">
        <button type="button" className="grid-material-kind-tab" aria-pressed={kindFilter === 'all'}
          onClick={() => setKindFilter('all')}>全部<span className="grid-material-kind-count">{entries.length}</span></button>
        {activeKinds.map(kind => <button key={kind} type="button" className="grid-material-kind-tab" aria-pressed={kindFilter === kind}
          onClick={() => setKindFilter(currentKind => currentKind === kind ? 'all' : kind)}>{materialKindLabel[kind]}<span className="grid-material-kind-count">{kindCounts[kind]}</span></button>)}
      </div>
      <label className="grid-material-search">
        <Search size={12} className="grid-material-search-icon" aria-hidden="true"/>
        <input type="search" className="grid-material-search-input" value={query} aria-label="搜索材料" placeholder="搜索名称 / 场 / 化学式"
          onChange={event => setQuery(event.target.value)}/>
        {query && <button type="button" className="grid-material-search-clear" aria-label="清除搜索" onClick={() => setQuery('')}><X size={11} aria-hidden="true"/></button>}
      </label>
    </div>}
    <div className="grid-material-list opus-responsive-cards" role="group" aria-label="本项目材料">
      {shownRows.map(row => {
        const shown = visible.includes(row.id), focused = row.id === selectedId;
        const badge = row.field?.alias ?? materialKindLabel[row.kind];
        const geometry = row.kind === 'cube' || row.hasStructure;
        const formula = row.formula ?? legacyFormulas.get(row.id);
        const symbol = row.field && cubeFieldSymbol(row.field.function,row.field.functionLabel);
        const isRenaming = active && editing === row.id;
        const meta = <span className="grid-material-meta">
          {row.field && <i className="grid-material-dot" style={{background:fieldColor?.(row)}} aria-hidden="true"/>}
          <span className="grid-material-alias">{badge}</span>
          {row.field && symbol && <span className="grid-material-symbol" title={row.field.functionLabel}>{symbol}</span>}
          {formula && <span className="grid-material-formula" aria-label={'化学式 '+formula}>{formula.split(/(\d+)/).map((part,index)=>/^\d+$/.test(part)?<sub key={index}>{part}</sub>:part)}</span>}
        </span>;
        const summary = <span className="grid-material-row-summary">
          <strong className="grid-field-name" title={row.name} onDoubleClick={event => { event.stopPropagation(); setEditing(row.id); }}>{row.name}</strong>
          {meta}
        </span>;
        return <article key={row.id} className="grid-material-row-tile" data-material-id={row.id} data-cub-id={row.field?.index}
          data-focus={(geometry ? shown : focused) || undefined} data-material-kind={row.kind} aria-label={badge + ' ' + row.name}
          onClick={event => {
            if (isRenaming || (event.target as Element).closest('button,label,input')) return;
            if (geometry) onShow(row,!shown);
            else onFocus(row);
          }}>
          {isRenaming ? <div className="grid-material-title grid-material-title--editing">
            {geometry ? <input type="checkbox" className="grid-material-edit-check" checked={shown}
              aria-label={row.field ? '显示 ' + badge + ' 范围' : '显示 ' + row.name}
              onChange={event => onShow(row, event.currentTarget.checked)}/> : <FileText size={13} aria-hidden="true"/>}
            <div className="grid-material-edit-body">
              <InlineMaterialRename key={row.id} row={row} onCancel={() => setEditing(undefined)} onRename={onRename}/>
              {meta}
            </div>
          </div> : geometry ? <InputSettingsCheckbox className="grid-material-title" label={summary} checked={shown}
            ariaLabel={row.field ? '显示 ' + badge + ' 范围' : '显示 ' + row.name} onChange={value => onShow(row,value)}/>
            : <button type="button" className="grid-material-title grid-material-file" aria-pressed={focused}
              aria-label={row.name} onClick={() => onFocus(row)}><FileText size={13} aria-hidden="true"/>{summary}</button>}
          <div className="grid-material-foot">
            <MaterialHoverInfo row={row} badge={badge} sources={sources}/>
            <button type="button" className="grid-icon-button" aria-label={'编辑 ' + badge + ' 显示名'} title="原位重命名"
              onClick={() => setEditing(currentId => currentId === row.id ? undefined : row.id)}><Pencil size={13}/></button>
            {row.field?.source.kind === 'external-cube' && <button type="button" className="grid-text-button"
              aria-label={'标注 ' + badge} onClick={() => onAnnotate(row)}>标注</button>}
            {row.field && <button type="button" className="grid-icon-button" title="导出此 CUB 数据集"
              aria-label={'导出 ' + badge + ' 数据集'} onClick={() => onExport(row)}><Download size={13}/></button>}
            <button type="button" className="grid-icon-button" aria-label={'删除 ' + row.name} title="永久删除" onClick={() => onDelete(row)}><Trash2 size={13}/></button>
          </div>
        </article>;
      })}
      {!entries.length && <p className="grid-note grid-material-empty-hint">拖入 .cub / .fchk / .molden 文件，或直接从下方卡片「来源材料」下拉选用当前项目结构。</p>}
      {entries.length > 0 && !filteredEntries.length && <p className="grid-note grid-material-filter-empty">未找到匹配材料。<button type="button" className="grid-text-button" onClick={() => { setKindFilter('all'); setQuery(''); }}>清除筛选</button></p>}
    </div>
    <div className="grid-material-page">
      <div className="grid-material-footer-toggles">
        <InputSettingsCheckbox label="随项目保存" checked={focusedEntry?.saved ?? saved} onChange={value => onSave(value,focusedEntry)}/>
        {onShowGridBounds && <InputSettingsCheckbox label="显示 CUB 范围" checked={showGridBounds !== false} onChange={onShowGridBounds}/>}
      </div>
      {last > 0 && <nav aria-label="材料分页">
        <button type="button" className="grid-icon-button" aria-label="上一页材料" disabled={current === 0}
          onClick={() => setPage(current - 1)}><ChevronLeft size={15}/></button>
        <span>{current + 1} / {last + 1}</span>
        <button type="button" className="grid-icon-button" aria-label="下一页材料" disabled={current === last}
          onClick={() => setPage(current + 1)}><ChevronRight size={15}/></button>
      </nav>}
    </div>
  </InputSettingsSection>;
}

export interface GridMaterialDialogItem {
  key: string;
  title: string;
  detail?: string;
  actionLabel: string;
  select(): void;
  disabled?: boolean;
}
export function GridMaterialListDialog({ title, sections, empty, onClose, notice }: {
  title: string;
  sections: readonly {title: string; items: readonly GridMaterialDialogItem[]}[];
  empty: string;
  onClose(): void;
  notice?: ReactNode;
}) {
  const populated = sections.filter(section => section.items.length);
  return <WorkspaceChoiceDialog title={title} className="grid-material-dialog" onCancel={onClose}
    actions={<InputSettingsAction onClick={onClose}>完成</InputSettingsAction>}>
      {notice}
      {populated.length ? <div className="grid-material-dialog-list">
        {populated.map(section => <div key={section.title} role="group" aria-label={section.title}>
          <h3>{section.title}</h3>
          {section.items.map(item => <InputSettingsRow key={item.key} className="grid-borrow-row">
            <span><strong>{item.title}</strong>{item.detail && <small title={item.detail}>{item.detail}</small>}</span>
            <InputSettingsAction disabled={item.disabled} onClick={item.select}>{item.actionLabel}</InputSettingsAction>
          </InputSettingsRow>)}
        </div>)}
      </div> : <p className="grid-note">{empty}</p>}
  </WorkspaceChoiceDialog>;
}

export function GridMaterialDeleteDialog({title='永久删除',question,busy,message,onCancel,onConfirm,error}: {
  title?:string; question:ReactNode; busy:boolean; message:string; onCancel():void; onConfirm():void; error?:string;
}) {
  return <WorkspaceChoiceDialog title={title} onCancel={() => { if (!busy) onCancel(); }} actions={<>
    <InputSettingsAction onClick={onCancel} disabled={busy}>取消</InputSettingsAction>
    <InputSettingsAction variant="primary" danger onClick={onConfirm} disabled={busy}>{busy ? '正在删除…' : title==='一键清空' ? '确认清空' : '确认删除'}</InputSettingsAction>
  </>}>
    <p className="grid-recycle-question">{question}</p>
    <p>{message}</p>
    {error && <DismissibleNotice identity={error}>{error}</DismissibleNotice>}
  </WorkspaceChoiceDialog>;
}
