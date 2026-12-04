import { useState } from 'react';
import type { GridWorkbenchResult } from './grid-workbench-actions';
import { ScientificDataTable } from '../results/ScientificDataTable';

const columns = ['场', '总积分', '正积分', '负积分', '单位', '有效点', '积分点'].map(label => ({ key: label, label }));
const number = (value: number | null) => value === null ? '—' : String(value);

export default function GridIntegralSummary({ fieldResult }: { fieldResult: Extract<GridWorkbenchResult, { kind: 'field' }> }) {
  const balance = fieldResult.integrals;
  const [open, setOpen] = useState(false);
  if (!balance) return null;
  const rows = [...balance.operands.map(({ alias, integral }) => ({ label: alias, integral })),
    { label: '结果', integral: balance.result }];
  return <details className="grid-integral-balance" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>积分核对</summary>
    {open && <ScientificDataTable title="有效样点的格点体积积分" selectionScope={fieldResult.fields.join(',')}
      exportFileName="CUBE-integrals.txt" projection={{ columns, rows: rows.map(({ label, integral }) => ({
        key: label, cells: [label, number(integral.total), number(integral.positive), number(integral.negative),
          integral.unit ?? '未知', String(integral.validNodes), String(integral.domainNodes)],
      })) }}/>}
  </details>;
}
