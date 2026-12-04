export const MODEL_CELL_VIEWS = ['a','a*','b','b*','c','c*'] as const;
export type ModelCellView = typeof MODEL_CELL_VIEWS[number];
export type ModelViewRequest = {kind:'standard'} | {kind:'cell';preset:ModelCellView};
export interface ModelViewToolbarProps {
  showAxes:boolean; hasAtoms:boolean; hasCell:boolean; showCell:boolean;
  gridBounds?: {available:boolean; visible:boolean; referenceLabel?:string; onToggle():void};
  onCamera(request:ModelViewRequest):void;
  onReset():void; onFitAllGridRanges?():void; onToggleAxes():void; onToggleCell():void;
}

/** Observation only. The owning workspace retains camera serials, display
 * settings and all model/runtime ownership; no new orientation algorithm. */
export default function ModelViewToolbar(props:ModelViewToolbarProps){
  const grid = props.gridBounds;
  const axisSource = props.hasCell ? '晶胞' : grid?.referenceLabel ? `CUB 盒 · ${grid.referenceLabel}` : undefined;
  return <div className="model-view-toolbar" data-testid="model-view-toolbar" role="toolbar" aria-label="建模观察">
    <button type="button" aria-pressed={props.showAxes} title="显示真实物理坐标轴，不改变坐标" onClick={props.onToggleAxes}>XYZ</button>
    {grid
      ? <button type="button" disabled={!grid.available} aria-pressed={grid.visible} title="显示或隐藏已勾选材料的 CUB 盒" onClick={grid.onToggle}>盒子</button>
      : <button type="button" disabled={!props.hasCell} aria-pressed={props.showCell} title="显示或隐藏当前晶胞" onClick={props.onToggleCell}>盒子</button>}
    {grid && props.hasCell && <button type="button" aria-pressed={props.showCell} title="显示或隐藏当前晶胞" onClick={props.onToggleCell}>晶胞</button>}
    <button type="button" disabled={!props.hasAtoms} title="标准观察方向，只改变视角" onClick={()=>props.onCamera({kind:'standard'})}>标准</button>
    <button type="button" data-testid="model-reset-view" title={props.onFitAllGridRanges?'居中当前材料或形状场':'居中当前模型，只改变视角'} onClick={props.onReset}>居中</button>
    {props.onFitAllGridRanges&&<button type="button" title="让所有已显示的格点范围和结构入镜" onClick={props.onFitAllGridRanges}>全部入镜</button>}
    {MODEL_CELL_VIEWS.map(preset=><button key={preset} type="button" className="model-view-axis" data-cell-view={preset} disabled={!axisSource}
      title={axisSource ? `${preset.endsWith('*') ? `沿 ${preset} 观察（垂直于对面）` : `沿 ${preset} 观察`} · ${axisSource}` : undefined}
      onClick={()=>props.onCamera({kind:'cell',preset})}>{preset}</button>)}
  </div>;
}
