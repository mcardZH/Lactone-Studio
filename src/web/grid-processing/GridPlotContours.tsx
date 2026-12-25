import {useRef,useState} from 'react';
import {exportGridContours,parseGridContourLevels,type GridContourOptions,type GridContourPath} from '../../results/grid-processing/contour';
import type {GridMapSampleResult} from '../../results/grid-processing/sampling';
import {plotDashArray} from '../../results/scientific-plot-editing';
import {InputSettingsAction,InputSettingsCheckbox} from '../InputSettingsLayout';
import {PlotNumber} from '../results/ScientificPlotEditor';
import type {PlotGeometry} from '../results/ScientificPlotDrawing';
import {exportBlob} from '../results/export-image';

export interface GridPlotProjectedAtom {
  id:string;
  x:number;
  y:number;
  element:string;
  label?:string;
}

export interface GridPlotProjectedPath {
  id:string;
  points:readonly {x:number;y:number}[];
  color?:string;
}

function thresholdText(value:number) {
  return String(Number(value.toPrecision(7)));
}

function labelPositions(paths:readonly GridContourPath[],geometry:PlotGeometry) {
  const preferred=new Map<number,{x:number;y:number;distance:number}>();
  const centerX=(geometry.left+geometry.right)/2,centerY=(geometry.bottom+geometry.top)/2;
  for(const {level,points} of paths){
    if(points.length<2)continue;
    for(let i=0;i<points.length;i++){
      const next=points[i+1];
      const px=next?(points[i][0]+next[0])/2:points[i][0],py=next?(points[i][1]+next[1])/2:points[i][1];
      const x=geometry.x(px),y=geometry.y(py);
      const marginX=thresholdText(level).length*2.3+4;
      if(x<geometry.left+marginX||x>geometry.right-marginX||y<geometry.top+6||y>geometry.bottom-6)continue;
      const distance=Math.hypot(x-centerX,y-centerY);
      const old=preferred.get(level);
      if(!old||distance<old.distance)preferred.set(level,{x,y,distance});
    }
  }
  const labels:{level:number;x:number;y:number}[]=[];
  for(const [level,{x,y}] of preferred){
    if(labels.some(other=>Math.abs(x-other.x)<(thresholdText(level).length+thresholdText(other.level).length)*2.3
      && Math.abs(y-other.y)<10))continue;
    labels.push({level,x,y});
  }
  return labels;
}

export function GridContourLayer({paths,atoms,projectedPaths,options,geometry}:{paths:readonly GridContourPath[];
  atoms:readonly GridPlotProjectedAtom[];projectedPaths?:readonly GridPlotProjectedPath[];options:GridContourOptions;geometry:PlotGeometry}) {
  const width=options.width*4/3;
  const style={fill:'none',strokeWidth:width,strokeDasharray:plotDashArray(options.dash,width),
    strokeLinejoin:'round' as const,strokeLinecap:'round' as const};
  const shapes=new Map<number,string[]>();
  for(const {level,points,closed} of paths){
    const d=points.map(([x,y],i)=>(i?'L':'M')+geometry.x(x)+' '+geometry.y(y)).join(' ')+(closed?' Z':'');
    const known=shapes.get(level);
    if(known)known.push(d);else shapes.set(level,[d]);
  }
  const levels=Array.from(shapes,([level,parts])=>({level,d:parts.join(' ')}));
  return <g pointerEvents="none" data-grid-contour-layer="">
    {options.mode==='overlay'&&levels.map(({level,d})=><path key={level} {...style} d={d}
      stroke="#fff" strokeOpacity=".82" strokeWidth={width+.7}/>)}
    {levels.map(({level,d})=><path key={level} {...style} d={d} stroke="#171b20" data-grid-contour-level={level}/>)}
    {options.labels&&labelPositions(paths,geometry).map(({level,x,y})=>
      <text key={level} x={x} y={y} textAnchor="middle" dominantBaseline="central" fontFamily="Arial" fontSize="8"
        fill="#171b20" stroke="#fff" strokeWidth="2" strokeLinejoin="round" paintOrder="stroke"
        data-grid-contour-label={level}>{thresholdText(level)}</text>)}
    {projectedPaths?.map(path=>{
      if(path.points.length<2||path.points.some(point=>!Number.isFinite(point.x)||!Number.isFinite(point.y)))return null;
      const d=path.points.map(({x,y},i)=>(i?'L':'M')+geometry.x(x)+' '+geometry.y(y)).join(' ');
      const ink=path.color&&/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(path.color) ? path.color : '#a35419';
      return <g key={path.id} data-grid-topology-path={path.id} fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={d} stroke="#fff" strokeOpacity=".85" strokeWidth="2.4"/>
        <path d={d} stroke={ink} strokeWidth="1.3"/>
      </g>;
    })}
    {options.atoms&&atoms.filter(atom=>Number.isFinite(atom.x)&&Number.isFinite(atom.y)).map(atom=>
      <g key={atom.id} data-grid-projected-atom={atom.id} data-x={atom.x} data-y={atom.y} aria-label={atom.label??atom.element}>
        <title>{atom.label??atom.element}</title>
        <circle cx={geometry.x(atom.x)} cy={geometry.y(atom.y)} r="2.75" fill="#fff" stroke="#171b20" strokeWidth=".8"/>
        <text x={geometry.x(atom.x)+5} y={geometry.y(atom.y)-4} fontFamily="Arial" fontSize="8" fill="#171b20"
          stroke="#fff" strokeWidth="2" paintOrder="stroke">{atom.label??atom.element}</text>
      </g>)}
  </g>;
}

export function GridContourControls({options,patch,paths,atoms,data,name,pending,error}:{options:GridContourOptions;
  patch(delta:Partial<GridContourOptions>):void;paths:readonly GridContourPath[];atoms:boolean;data:GridMapSampleResult;
  name:string;pending:boolean;error?:string}) {
  const rootRef=useRef<HTMLDivElement>(null);
  const stored=options.levels.join(', ');
  const [draft,setDraft]=useState<{from:string;text:string}>();
  if(draft&&draft.from!==stored)setDraft(undefined);
  const text=draft?.from===stored ? draft.text : stored;
  const levels=parseGridContourLevels(text),isInvalid=!!text.trim()&&!levels;
  const applyLevels=()=>{if(levels){patch({levels});setDraft(undefined);}};
  const save=(format:'csv'|'tsv',doc:Document)=>{
    const content=exportGridContours(paths,data,format);
    const payload=format==='csv'&&content&&!content.startsWith('\uFEFF')?'\uFEFF'+content:content;
    const blob=new Blob([payload],{type:format==='csv'?'text/csv;charset=utf-8':'text/tab-separated-values;charset=utf-8'});
    exportBlob(blob,name+'-contours.'+format,doc);
  };
  return <div ref={rootRef} className="grid-contour-settings">
    <div className="grid-plot-toolbar">
      <label>显示方式 <select aria-label="切片显示方式" value={options.mode}
        onChange={event=>patch({mode:event.currentTarget.value as GridContourOptions['mode']})}>
        <option value="off">热图</option><option value="overlay">热图与等高线</option><option value="lines">仅等高线</option>
      </select></label>
      <InputSettingsCheckbox label="原子投影" checked={options.atoms} disabled={!atoms} onChange={value=>patch({atoms:value})}/>
    </div>
    {options.mode!=='off'&&<>
      <div className="grid-plot-toolbar">
        <label>阈值 <select aria-label="等高线级别方式" value={options.levelMode}
          onChange={event=>patch({levelMode:event.currentTarget.value as GridContourOptions['levelMode']})}>
          <option value="auto">自动级数</option><option value="manual">手动阈值</option>
        </select></label>
        {options.levelMode==='auto'&&<PlotNumber label="等高线级数" value={options.count} min={1} max={0xffffffff} step={1}
          onChange={count=>{if(Number.isSafeInteger(count))patch({count});}}/>}
      </div>
      {options.levelMode==='manual'&&<div className="grid-plot-toolbar grid-contour-thresholds">
        <label>阈值{data.valueUnit&&data.valueUnit!=='1'?' ('+data.valueUnit+')':''}
          <input aria-label="等高线阈值" value={text} placeholder="0.1, 0.25, 0.5" aria-invalid={isInvalid||undefined}
            onChange={event=>setDraft({from:stored,text:event.currentTarget.value})}
            onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();applyLevels();}}}/>
        </label>
        <InputSettingsAction onClick={applyLevels} disabled={!levels||text===stored}>应用阈值</InputSettingsAction>
        {isInvalid&&<small role="alert">请输入有限数值，用逗号或空格分隔。</small>}
      </div>}
      <div className="grid-plot-toolbar">
        <PlotNumber label="等高线宽度 / pt" value={options.width} min={Number.MIN_VALUE} step={.1} onChange={width=>patch({width})}/>
        <label>线型 <select aria-label="等高线线型" value={options.dash}
          onChange={event=>patch({dash:event.currentTarget.value as GridContourOptions['dash']})}>
          <option value="solid">实线</option><option value="dash">虚线</option><option value="dot">点线</option>
        </select></label>
        <InputSettingsCheckbox label="标注阈值" checked={options.labels} onChange={labels=>patch({labels})}/>
      </div>
      <div className="grid-plot-toolbar">
        <InputSettingsAction disabled={pending||!!error}
          onClick={()=>save('csv',rootRef.current?.ownerDocument??document)}>等高线 CSV</InputSettingsAction>
        <InputSettingsAction disabled={pending||!!error}
          onClick={()=>save('tsv',rootRef.current?.ownerDocument??document)}>等高线 TSV</InputSettingsAction>
        {pending&&<small role="status">正在计算等高线…</small>}
        {!pending&&!error&&!paths.length&&<small role="status">当前阈值与有效取样格点没有形成等高线。</small>}
      </div>
    </>}
  </div>;
}
