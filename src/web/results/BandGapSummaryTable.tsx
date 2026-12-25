import { useMemo } from 'react';
import { formatResultValue } from '../../results/numeric-format';
import { ScientificDataTable } from './ScientificDataTable';
import type { ScientificTableFormat, ScientificTableProjection, ScientificTableRow } from './scientific-table';
import type { ScientificBandGapMarker } from './scientific-plot-theme';

export interface BandGapSummaryTableProps {
  bandGap: ScientificBandGapMarker | null | undefined;
  fermiLevel?: number | null;
  fermiUnit?: string;
  decimals?: number;
  title?: string;
  hideTitle?: boolean;
  exportFileName?: string;
  selectionScope?: string;
  format?: ScientificTableFormat;
  className?: string;
}

/**
 * Compact publication-grade band-edge & Eg summary table built strictly on ES native
 * `<ScientificDataTable>` (DEC-35 / J-14 F1 — zero raw `<table>`, zero hardcoded green).
 */
export function BandGapSummaryTable({
  bandGap,
  fermiLevel,
  fermiUnit = 'eV',
  decimals = 3,
  title = '能带带隙与带边摘要',
  hideTitle = false,
  exportFileName = 'Ester-Studio-band-gap.txt',
  selectionScope = 'band-gap-summary',
  format,
  className,
}: BandGapSummaryTableProps) {
  const unit = bandGap?.unit ?? fermiUnit;

  const projection = useMemo<ScientificTableProjection>(() => {
    const rows: ScientificTableRow[] = [];
    if (bandGap) {
      const nature =
        bandGap.direct === true ? '直接带隙' : bandGap.direct === false ? '间接带隙' : '未判定';
      const detail =
        bandGap.vbm?.kLabel && bandGap.cbm?.kLabel
          ? `${bandGap.vbm.kLabel} → ${bandGap.cbm.kLabel}`
          : '—';
      rows.push({
        key: 'eg',
        cells: [
          '带隙 Eg',
          `${formatResultValue(bandGap.value, decimals)} ${unit}`,
          nature,
          detail,
        ],
      });
      if (bandGap.vbm) {
        rows.push({
          key: 'vbm',
          cells: [
            '价带顶 VBM',
            `${formatResultValue(bandGap.vbm.y, decimals)} ${unit}`,
            bandGap.vbm.kLabel ?? formatResultValue(bandGap.vbm.x, 3),
            bandGap.vbm.bandIndex != null ? `Band #${bandGap.vbm.bandIndex}` : '—',
          ],
        });
      }
      if (bandGap.cbm) {
        rows.push({
          key: 'cbm',
          cells: [
            '导带底 CBM',
            `${formatResultValue(bandGap.cbm.y, decimals)} ${unit}`,
            bandGap.cbm.kLabel ?? formatResultValue(bandGap.cbm.x, 3),
            bandGap.cbm.bandIndex != null ? `Band #${bandGap.cbm.bandIndex}` : '—',
          ],
        });
      }
    }
    if (fermiLevel != null && Number.isFinite(fermiLevel)) {
      rows.push({
        key: 'fermi',
        cells: [
          '费米能级 EF',
          `${formatResultValue(fermiLevel, decimals)} ${fermiUnit}`,
          '参考零点',
          '—',
        ],
      });
    }
    return {
      columns: [
        { key: 'metric', label: '物理量' },
        { key: 'value', label: `数值 / ${unit}`, heading: '数值', headerUnit: unit },
        { key: 'location', label: '类型 / k 点' },
        { key: 'note', label: '带边 / 轨道索引' },
      ],
      rows,
    };
  }, [bandGap, fermiLevel, fermiUnit, decimals, unit]);

  if (!projection.rows.length) return null;

  return (
    <div
      className={`analysis-result band-gap-summary-table${className ? ` ${className}` : ''}`}
      data-testid="band-gap-summary-table"
    >
      <ScientificDataTable
        variant="numeric"
        layout="metrics"
        fillWidth
        projection={projection}
        title={title}
        hideTitle={hideTitle}
        selectionScope={selectionScope}
        format={format}
        exportFileName={exportFileName}
      />
    </div>
  );
}

export default BandGapSummaryTable;
