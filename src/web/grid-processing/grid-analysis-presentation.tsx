import { fullPrecisionValue } from '../../results/numeric-format';
import type { PlotTextExport } from '../results/ScientificPlot';
import { scientificTableText, type ScientificTableColumn, type ScientificTableProjection } from '../results/scientific-table';

export function gridAnalysisNumber(value:number|null|undefined) {
  return value==null || !Number.isFinite(value) ? '—' : fullPrecisionValue(value);
}
const number = gridAnalysisNumber;
export function gridAnalysisColumn(key:string,label:string,unit?:string|null):ScientificTableColumn {
  return {key,label:unit&&unit!=='1' ? label+' / '+unit : label,
    heading:unit&&unit!=='1'?label:undefined,headerUnit:unit&&unit!=='1'?unit:undefined};
}
export function gridAnalysisAxis(label:string,unit?:string|null) {
  return unit && unit!=='1' ? label+' / '+unit : label;
}
function csvCell(value:string) {return /[,\r\n"]/u.test(value) ? '"'+value.replace(/"/g,'""')+'"' : value;}
export function gridAnalysisExports(table:ScientificTableProjection,name:string) {
  const tsv=()=>scientificTableText(table);
  return {
    txt:{fileName:name+'.txt',text:tsv},
    tsv:{fileName:name+'.tsv',text:tsv},
    csv:{fileName:name+'.csv',text:()=>'\uFEFF'+[table.columns.map(header=>header.label),...table.rows.map(row=>row.cells)].map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n'},
  } satisfies Record<string,PlotTextExport>;
}

export function GridAnalysisReadout({metrics}: {metrics:readonly {label:string;value:number|null|undefined;unit?:string|null}[]}) {
  return <dl className="grid-analysis-readout">
    {metrics.map(metric=><div key={metric.label}><dt>{metric.label}</dt>
      <dd>{number(metric.value)}{metric.value!=null&&metric.unit&&metric.unit!=='1'?' '+metric.unit:''}</dd></div>)}
  </dl>;
}
