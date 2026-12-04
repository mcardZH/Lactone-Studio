export interface SupercellMiniPreviewProps {
  repeatText: string;
  baseAtomCount: number;
}

/**
 * Compact 2D isometric matrix preview for Supercell expansion (pure 2D SVG).
 */
export default function SupercellMiniPreview({ repeatText, baseAtomCount }: SupercellMiniPreviewProps) {

  const nums = repeatText.trim().split(/[\s,，;；]+/).map(Number);
  const valid = nums.length === 3 && nums.every((n) => Number.isSafeInteger(n) && n >= 1);
  const [na, nb, nc] = valid ? nums : [1, 1, 1];
  const totalCells = na * nb * nc;
  const estAtoms = baseAtomCount * totalCells;

  // Visually show up to 4x4x4 cells cleanly
  const va = Math.min(4, na);
  const vb = Math.min(4, nb);
  const vc = Math.min(4, nc);
  const dx = 18;
  const dy = 9;
  const dz = 16;
  const cells: Array<{ key: string; x: number; y: number; origin: boolean }> = [];
  for (let k = 0; k < vc; k += 1) {
    for (let j = vb - 1; j >= 0; j -= 1) {
      for (let i = 0; i < va; i += 1) {
        const x = (i - j) * (dx * 0.72);
        const y = (i + j) * (dy * 0.55) - k * (dz * 0.65);
        cells.push({ key: `${i}-${j}-${k}`, x, y, origin: i === 0 && j === 0 && k === 0 });
      }
    }
  }
  const minX = Math.min(...cells.map((c) => c.x - 13));
  const maxX = Math.max(...cells.map((c) => c.x + 13));
  const minY = Math.min(...cells.map((c) => c.y - 11));
  const maxY = Math.max(...cells.map((c) => c.y + 13));
  const padX = 10;
  const padY = 6;
  const rawW = maxX - minX + padX * 2;
  const rawH = maxY - minY + padY * 2;
  const vbW = Math.max(64, rawW);
  const vbH = Math.max(36, rawH);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const viewBox = `${(cx - vbW * 0.5).toFixed(1)} ${(cy - vbH * 0.5).toFixed(1)} ${vbW.toFixed(1)} ${vbH.toFixed(1)}`;

  return (
    <div className="opus-supercell-viz" data-testid="opus-supercell-preview">
      <svg viewBox={viewBox} className="opus-supercell-svg" aria-hidden="true">
        {cells.map((c) => (
          <g key={c.key} transform={`translate(${c.x} ${c.y})`} className={c.origin ? 'opus-sc-cell is-origin' : 'opus-sc-cell'}>
            <polygon points="0,-10 12,-4 0,2 -12,-4" className="opus-sc-top" />
            <polygon points="-12,-4 0,2 0,12 -12,6" className="opus-sc-left" />
            <polygon points="12,-4 0,2 0,12 12,6" className="opus-sc-right" />
          </g>
        ))}
      </svg>
      <div className="opus-supercell-meta">
        <strong>
          {na} × {nb} × {nc}
          <span>（共 {totalCells} 晶胞）</span>
        </strong>
        <span className="opus-supercell-atoms">
          预计 {estAtoms} 原子{na > 4 || nb > 4 || nc > 4 ? ' · 示意简绘' : ''}
        </span>
      </div>
    </div>
  );
}
