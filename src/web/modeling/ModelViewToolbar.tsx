import { useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PeriodicWrapMode } from '../../core/modeling/periodic-wrap';
import { useTransientLayer } from '../TransientLayer';

export const MODEL_CELL_VIEWS = ['a','a*','b','b*','c','c*'] as const;
export type ModelCellView = typeof MODEL_CELL_VIEWS[number];
export type ModelViewRequest = {kind:'standard'} | {kind:'cell';preset:ModelCellView};
export interface ModelViewToolbarProps {
  showAxes:boolean; hasAtoms:boolean; hasCell:boolean; showCell:boolean;
  periodicWrapMode?: PeriodicWrapMode;
  onPeriodicWrapModeChange?(mode: PeriodicWrapMode): void;
  gridBounds?: {available:boolean; visible:boolean; referenceLabel?:string; onToggle():void};
  onCamera(request:ModelViewRequest):void;
  onReset():void; onFitAllGridRanges?():void; onToggleAxes():void; onToggleCell():void;
}

const PERIODIC_WRAP_OPTIONS: readonly { value: PeriodicWrapMode; label: string; shortLabel: string; badge?: string; detail: string }[] = [
  { value: 'molecule', label: '按分子 (mol)', shortLabel: '折回·分子', badge: '推荐', detail: '保持完整分子在盒内，无限骨架逐原子折回' },
  { value: 'atom', label: '按原子 (atom)', shortLabel: '折回·原子', detail: '所有原子严格折回晶胞 [0, 1)³' },
  { value: 'off', label: '不折回', shortLabel: '不折回', detail: '显示与导出原始连续展开坐标' },
];

function PeriodicWrapMenu({ hasCell, mode, onChange }: { hasCell: boolean; mode: PeriodicWrapMode; onChange(mode: PeriodicWrapMode): void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null);
  useTransientLayer({ open: open && hasCell, triggerRef: trigger, contentRef: popup, onDismiss: () => setOpen(false) });
  const active = PERIODIC_WRAP_OPTIONS.find(option => option.value === mode) ?? PERIODIC_WRAP_OPTIONS[0];
  const title = !hasCell
    ? '仅周期结构可用：按周期边界折回显示与含胞导出（MD 采纳原始科学末帧，不改动原始轨迹）'
    : `${active.label}：${active.detail}（同步用于视图观察与含胞导出；MD 采纳原始科学末帧，不改动原始轨迹）`;
  return <span className="model-periodic-wrap" data-wrap-mode={mode}>
    <button ref={trigger} type="button" className="model-periodic-wrap-trigger" data-testid="model-periodic-wrap"
      disabled={!hasCell} aria-pressed={hasCell && mode !== 'off'} aria-haspopup="menu" aria-expanded={open && hasCell}
      aria-label={`周期边界折回：${active.label}`} title={title}
      onClick={() => setOpen(value => !value)}>
      <span>{hasCell ? active.shortLabel : '折回'}</span>
      {hasCell && <ChevronDown size={11} className="model-periodic-wrap-caret" aria-hidden="true"/>}
    </button>
    {open && hasCell && <div ref={popup} className="model-periodic-wrap-menu" role="menu" aria-label="周期边界折回方式" data-testid="model-periodic-wrap-menu">
      {PERIODIC_WRAP_OPTIONS.map(option => <button key={option.value} type="button" role="menuitemradio"
        className="model-periodic-wrap-option" aria-checked={mode === option.value} data-wrap-option={option.value}
        onClick={() => { setOpen(false); if (option.value !== mode) onChange(option.value); }}>
        <span className="model-periodic-wrap-option-head">
          <strong>{option.label}</strong>
          {option.badge && <span className="model-periodic-wrap-badge">{option.badge}</span>}
        </span>
        <span className="model-periodic-wrap-option-detail">{option.detail}</span>
      </button>)}
      <p className="model-periodic-wrap-note">视图观察与含胞导出联动；MD 采纳原始科学末帧，原始轨迹坐标不变。</p>
    </div>}
  </span>;
}

/** Observation only. The owning workspace retains camera serials, display
 * settings and all model/runtime ownership; no new orientation algorithm. */
export default function ModelViewToolbar(props:ModelViewToolbarProps){
  const grid = props.gridBounds;
  const axisSource = props.hasCell ? '晶胞' : grid?.referenceLabel ? `CUB 盒 · ${grid.referenceLabel}` : undefined;
  return <div className="model-view-toolbar" data-testid="model-view-toolbar" role="toolbar" aria-label="建模观察">
    <button type="button" aria-pressed={props.showAxes} title="显示真实物理坐标轴，不改变坐标" onClick={props.onToggleAxes}>XYZ</button>
    {grid
      ? <button type="button" disabled={!grid.available} aria-pressed={grid.available && grid.visible} title="显示或隐藏已勾选材料的 CUB 盒" onClick={grid.onToggle}>盒子</button>
      : <button type="button" disabled={!props.hasCell} aria-pressed={Boolean(props.hasCell && props.showCell)} title="显示或隐藏当前晶胞" onClick={props.onToggleCell}>盒子</button>}
    {grid && props.hasCell && <button type="button" aria-pressed={props.showCell} title="显示或隐藏当前晶胞" onClick={props.onToggleCell}>晶胞</button>}
    {props.onPeriodicWrapModeChange && <PeriodicWrapMenu hasCell={props.hasCell} mode={props.periodicWrapMode ?? 'molecule'} onChange={props.onPeriodicWrapModeChange}/>}
    <button type="button" disabled={!props.hasAtoms} title="标准观察方向，只改变视角" onClick={()=>props.onCamera({kind:'standard'})}>标准</button>
    <button type="button" data-testid="model-reset-view" title={props.onFitAllGridRanges?'居中当前材料或形状场':'居中当前模型，只改变视角'} onClick={props.onReset}>居中</button>
    {props.onFitAllGridRanges&&<button type="button" title="让所有已显示的格点范围和结构入镜" onClick={props.onFitAllGridRanges}>全部入镜</button>}
    {MODEL_CELL_VIEWS.map(preset=><button key={preset} type="button" className="model-view-axis" data-cell-view={preset} disabled={!axisSource}
      title={axisSource ? `${preset.endsWith('*') ? `沿 ${preset} 观察（垂直于对面）` : `沿 ${preset} 观察`} · ${axisSource}` : undefined}
      onClick={()=>props.onCamera({kind:'cell',preset})}>{preset}</button>)}
  </div>;
}
