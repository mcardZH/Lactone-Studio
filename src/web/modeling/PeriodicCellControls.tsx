import { useEffect, useState } from 'react';
import type { Structure } from '../../core/types';
import { NetPeriodicityNote } from './NetPeriodicityNote';

export interface PeriodicCellControlsProps {
  structure: Structure;
  disabled?: boolean;
  compact?: boolean;
  showOptimizationScope?: boolean;
  netOptimization?: boolean;
  onConfirm?(pbc: [boolean, boolean, boolean], evidence?: string): void;
}

const formatAxes = (pbc: readonly [boolean, boolean, boolean]) =>
  pbc.map((flag, index) => (flag ? 'XYZ'[index] : '')).join('') || '无周期';

const AXIS_LABELS = ['X', 'Y', 'Z'] as const;

export default function PeriodicCellControls({
  structure,
  disabled = false,
  compact = false,
  showOptimizationScope = false,
  netOptimization = false,
  onConfirm,
}: PeriodicCellControlsProps) {
  const cell = structure.cell;
  const unconfirmed = cell?.pbcProvenance?.kind === 'unconfirmed';
  const [customOpen, setCustomOpen] = useState(false);
  const [draftAxes, setDraftAxes] = useState<[boolean, boolean, boolean]>(() =>
    cell ? [cell.pbc[0], cell.pbc[1], cell.pbc[2]] : [true, true, true],
  );

  useEffect(() => {
    if (!cell) return;
    setDraftAxes([cell.pbc[0], cell.pbc[1], cell.pbc[2]]);
  }, [cell?.pbc[0], cell?.pbc[1], cell?.pbc[2]]);

  if (structure.periodicSource?.completeness === 'partial') {
    return (
      <p className="periodic-cell-controls is-partial" role="status">
        周期矢量不完整：可查看结构，暂不能进行周期整理或优化。
      </p>
    );
  }
  if (!cell) return null;

  if (unconfirmed && onConfirm) {
    const candidate = formatAxes(cell.pbc);
    const submit = (pbc: [boolean, boolean, boolean], label: string) => {
      onConfirm(pbc, `用户在建模界面确认周期方向为 ${label}（${formatAxes(pbc)}）`);
      setCustomOpen(false);
    };
    return (
      <div
        className={`periodic-cell-controls is-unconfirmed${compact ? ' is-compact' : ''}`}
        data-testid="periodic-axes-confirm-banner"
        role="region"
        aria-label="确认周期方向"
      >
        <div className="periodic-cell-confirm-head">
          <strong className="periodic-cell-confirm-title">周期方向未确认（候选 {candidate}）</strong>
          <span className="periodic-cell-confirm-hint">
            请按结构的实际维度确认周期方向。固定晶胞 NET 可按原晶胞 XYZ 周期求解。
          </span>
        </div>
        <div className="periodic-cell-confirm-actions">
          <button
            type="button"
            className="button es-compute-primary-btn"
            data-testid="periodic-axes-confirm-3d"
            disabled={disabled}
            onClick={() => submit([true, true, true], '3D 晶体')}
          >
            确认 3D 晶体 (XYZ)
          </button>
          <button
            type="button"
            className="button"
            data-testid="periodic-axes-confirm-2d"
            disabled={disabled}
            onClick={() => submit([true, true, false], '2D 表面')}
          >
            2D 表面 (XY)
          </button>
          <button
            type="button"
            className="button"
            data-testid="periodic-axes-confirm-1d"
            disabled={disabled}
            onClick={() => submit([false, false, true], '1D 链')}
          >
            1D 链 (Z)
          </button>
          <button
            type="button"
            className="button"
            data-testid="periodic-axes-confirm-0d"
            disabled={disabled}
            onClick={() => submit([false, false, false], '0D 分子')}
          >
            0D 无周期
          </button>
          <button
            type="button"
            className="button"
            data-testid="periodic-axes-custom-toggle"
            aria-expanded={customOpen}
            disabled={disabled}
            onClick={() => setCustomOpen((open) => !open)}
          >
            {customOpen ? '收起自定义' : '自定义轴'}
          </button>
        </div>
        {customOpen && (
          <div className="periodic-cell-confirm-custom" data-testid="periodic-axes-custom-row">
            {AXIS_LABELS.map((axis, idx) => (
              <label key={axis} className="periodic-cell-axis-check">
                <input
                  type="checkbox"
                  checked={draftAxes[idx]}
                  disabled={disabled}
                  onChange={(event) => {
                    const next: [boolean, boolean, boolean] = [...draftAxes];
                    next[idx] = event.target.checked;
                    setDraftAxes(next);
                  }}
                />
                <span>{axis} 轴周期</span>
              </label>
            ))}
            <button
              type="button"
              className="button es-compute-primary-btn"
              data-testid="periodic-axes-confirm-custom"
              disabled={disabled}
              onClick={() => submit(draftAxes, '自定义周期轴')}
            >
              确认 {formatAxes(draftAxes)}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (compact) {
    if (!showOptimizationScope || unconfirmed || !cell.pbc.some(Boolean) || cell.pbc.every(Boolean)) return null;
    if (netOptimization) return <NetPeriodicityNote structure={structure}/>;
    return <p className="periodic-cell-controls" role="status" data-testid="periodic-optimization-scope">
      已确认周期方向为 {formatAxes(cell.pbc)}。xTB 预优化需要 XYZ 周期，可改用周期 NET。
    </p>;
  }

  return (
    <div className="periodic-cell-controls" data-testid="periodic-cell-controls">
      <span>晶胞固定 · 工作周期：{formatAxes(cell.pbc)}</span>
    </div>
  );
}
