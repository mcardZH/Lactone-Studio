import { useMemo } from 'react';
import { useProjectState } from '../../projects/ui-state';
import { convertGridPosition } from '../../results/grid-processing/grid-geometry';
import { DEFAULT_RESULT_DECIMALS, formatResultValue, type ResultNumberFormat } from '../../results/numeric-format';
import { convertSurfaceMappingValue, SURFACE_FUNCTIONS } from '../../results/surface-field';
import type { SurfaceLengthUnit, SurfaceScalarField } from '../../results/surface-contracts';
import { InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsSection } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import type { GridSurfaceAnalysis, GridSurfaceExtremum, GridSurfaceInterval, GridSurfaceMarkerScope, GridSurfaceStatistics } from '../modeling/render/grid-surface-statistics';
import ResultNumberFormatFields from '../results/ResultNumberFormatFields';
import { ScientificDataTable } from '../results/ScientificDataTable';
import { surfaceColorbarUnitLabel, surfaceDisplayUnit } from '../results/surface-presentation';
import type { ScientificTableProjection } from '../results/scientific-table';
import { GridChoice } from './GridWorkbenchControls';
import GridSurfaceAreaDistribution from './GridSurfaceAreaDistribution';

interface TableUnit { value: string; label: string; factor: number }

function spatialTableUnits(unit: string): TableUnit[] | undefined {
  const denominator = /^(e|hartree)\/(bohr|Å|angstrom)\^?([2345])$/i.exec(unit.replace('³','3'));
  const length = /^(bohr|Å|angstrom)(\^-([12345])(?:\/(2))?)?$/i.exec(unit);
  const axis = denominator?.[2] ?? length?.[1];
  if (!axis) return;
  const source:SurfaceLengthUnit = axis.toLowerCase()==='bohr' ? 'bohr' : 'angstrom';
  const other:SurfaceLengthUnit = source==='bohr' ? 'angstrom' : 'bohr';
  const power = denominator ? -Number(denominator[3]) : length?.[3] ? -Number(length[3])/Number(length[4]??1) : 1;
  return [source,other].map(value=>{
    const token = value==='bohr' ? 'bohr' : 'Å';
    const label = denominator
      ? denominator[1]+'/'+token+['²','³','⁴','⁵'][Number(denominator[3])-2]
      : token+(length?.[2] ?? '');
    return { value,label,factor:convertGridPosition([1,0,0],source,value)[0]**power };
  });
}

export function gridSurfaceTableUnits(field: Pick<SurfaceScalarField,'function'|'valueUnit'>): TableUnit[] {
  const { valueUnit:unit, function:fn } = field;
  if (!unit) return [{ value:'native', label:'未注明', factor:1 }];
  if (fn === 'esp' || fn === 'alie') {
    const source = fn === 'esp' ? ({ V:'eV','eV/e':'eV','Eh/e':'hartree/e' } as Record<string,string>)[unit] ?? unit : unit;
    try {
      return [...new Set([source,...SURFACE_FUNCTIONS[fn].units])].map(value=>({
        value, label:source===value ? surfaceColorbarUnitLabel(fn,unit) : surfaceColorbarUnitLabel(fn,value),
        factor:convertSurfaceMappingValue(1,fn,source,value),
      }));
    } catch { /* The source unit remains available for unrecognized labels. */ }
  }
  return spatialTableUnits(unit.trim())
    ?? [{ value:'native', label:/^(?:1|dimensionless|unitless|无量纲)$/i.test(unit.trim()) ? '无量纲' : surfaceDisplayUnit(unit), factor:1 }];
}

const areaUnits = [['angstrom','Å²'],['bohr','bohr²']] as const;

export function gridSurfacePropertiesProjection(statistics: GridSurfaceStatistics, unit: TableUnit, areaUnit: SurfaceLengthUnit,
  digits: number, format?: ResultNumberFormat): ScientificTableProjection {
  const number = (value:number|null, factor:number) => value === null ? '—' : formatResultValue(value*factor,digits,format);
  const areaScale = convertGridPosition([1,0,0],'angstrom',areaUnit)[0]**2;
  const areaLabel = areaUnit === 'angstrom' ? 'Å²' : 'bohr²';
  return {
    columns:[{key:'metric',label:'性质'},{key:'value',label:'数值'},{key:'unit',label:'单位'}],
    rows:[
      { key:'min', cells:['取色最小值',number(statistics.min,unit.factor),unit.label] },
      { key:'max', cells:['取色最大值',number(statistics.max,unit.factor),unit.label] },
      { key:'mean', cells:['面积加权平均',number(statistics.mean,unit.factor),unit.label] },
      { key:'deviation', cells:['面积加权标准差',number(statistics.deviation,unit.factor),unit.label] },
      { key:'area', cells:['等值面面积',number(statistics.area,areaScale),areaLabel] },
      { key:'sampledArea', cells:['取色统计覆盖面积',number(statistics.sampledArea,areaScale),areaLabel] },
      ...(statistics.negativeArea!==undefined ? [
        {key:'negativeArea',cells:['负值面积',number(statistics.negativeArea,areaScale),areaLabel]},
        {key:'zeroArea',cells:['零值面积',number(statistics.zeroArea??0,areaScale),areaLabel]},
        {key:'positiveArea',cells:['正值面积',number(statistics.positiveArea??0,areaScale),areaLabel]},
      ] : []),
    ],
  };
}

export default function GridSurfaceProperties({ cardId, resultKey, mapping, statistics, analysis, selectedExtremumId, selectedInterval,
  markerScope='global', onMarkerScopeChange, onSelectExtremum, onSelectBin }: {
  cardId:string; resultKey:string; mapping:SurfaceScalarField; statistics:GridSurfaceStatistics;
  analysis?:GridSurfaceAnalysis; selectedExtremumId?:string; selectedInterval?:GridSurfaceInterval;
  markerScope?:GridSurfaceMarkerScope; onMarkerScopeChange?(scope:GridSurfaceMarkerScope):void;
  onSelectExtremum?(row:GridSurfaceExtremum):void;
  onSelectBin?(interval:GridSurfaceInterval|undefined):void;
}) {
  const [valueUnit,setValueUnit] = useProjectState('grid.surfaceProperties.valueUnit','',JSON.stringify([cardId,mapping.id]));
  const [areaUnit,setAreaUnit] = useProjectState<SurfaceLengthUnit>('grid.surfaceProperties.areaUnit','angstrom',cardId);
  const [digits,setDigits] = useProjectState('grid.surfaceProperties.digits',DEFAULT_RESULT_DECIMALS,cardId);
  const [format,setFormat] = useProjectState<ResultNumberFormat|undefined>('grid.surfaceProperties.format',undefined,cardId);
  const options = gridSurfaceTableUnits(mapping), unit = options.find(item=>item.value===valueUnit) ?? options[0];
  const projection = gridSurfacePropertiesProjection(statistics,unit,areaUnit,digits,format);
  const byExtremum=useMemo(()=>new Map(analysis?.extrema.map(row=>[row.id,row])),[analysis]);
  const extremaProjection=useMemo<ScientificTableProjection|undefined>(()=>analysis&&({
    columns:[{key:'scope',label:'类型'},{key:'value',label:`取色值 / ${unit.label}`},
      {key:'x',label:'X / Å'},{key:'y',label:'Y / Å'},{key:'z',label:'Z / Å'}],
    rows:analysis.extrema.map(row=>({key:row.id,cells:[
      (row.global?'全局':'局部')+(row.kind==='maximum'?'极大':'极小'),
      formatResultValue(row.value*unit.factor,digits,format),
      ...row.position.map(coord=>formatResultValue(coord,digits,format)),
    ]})),
  }),[analysis,unit.label,unit.factor,digits,format]);
  return <>
    <InputSettingsRow>
      {options.length>1 && <GridChoice<string> label="取色单位" value={unit.value} values={options.map(item=>[item.value,item.label])} onChange={setValueUnit}/>}
      <GridChoice<SurfaceLengthUnit> label="面积单位" value={areaUnit} values={areaUnits} onChange={setAreaUnit}/>
      {statistics.sampledArea < statistics.area && <OpusInfoBadge label="面积统计口径说明" items={['面积统计只计入三个顶点均在有效取色域内的三角片。']} />}
    </InputSettingsRow>
    <InputSettingsRow>
      <ResultNumberFormatFields labelPrefix="表面性质" value={format} fallbackDigits={digits}
        onFallbackDigitsChange={setDigits} onChange={setFormat}/>
    </InputSettingsRow>
    <ScientificDataTable hideTitle title="表面性质" layout="metrics" selectionScope={resultKey} projection={projection}
      initialColumnMinWidths={[138,88,52]} numericColumnWidths="content" exportFileName="Ester-Studio-CUB-surface-properties.txt"/>
    {analysis&&statistics.min!==null&&statistics.max!==null&&statistics.sampledArea>0
      ? <GridSurfaceAreaDistribution cardId={cardId} mappingId={mapping.id} mappingLabel={mapping.functionLabel}
        analysis={analysis} areaUnit={areaUnit} valueUnit={unit.label} valueFactor={unit.factor} min={statistics.min}
        max={statistics.max} sampledArea={statistics.sampledArea} digits={digits} selectedInterval={selectedInterval} onSelectBin={onSelectBin}/>
      : statistics.sampledArea>0&&<p role="status" className="grid-note">正在准备表面分布与极值…</p>}
    {!!extremaProjection?.rows.length&&<InputSettingsSection title="表面极值"
      actions={onSelectExtremum ? <OpusInfoBadge label="极值定位说明" items={['选择一行可在视口定位。']} align="right"/> : undefined}>
      {onMarkerScopeChange&&<GridChoice<GridSurfaceMarkerScope> label="视口极值标记" value={markerScope}
        values={ [['global','全局'],['local','局部'],['all','全部'],['none','隐藏']] } onChange={onMarkerScopeChange}/>}
      <ScientificDataTable hideTitle title="表面极值" selectionScope={analysis?.key??resultKey}
        projection={extremaProjection} numericColumnWidths="content" activeRowKey={selectedExtremumId} liveActiveRow
        onRowActivate={onSelectExtremum&& (row=>{const point=byExtremum.get(row.key);if(point)onSelectExtremum(point);})}
        exportFileName="Ester-Studio-CUB-surface-extrema.txt"/>
    </InputSettingsSection>}
  </>;
}
