import { memo, useMemo } from 'react';

export interface MiniPeriodicElement {
  z: number;
  sym: string;
  row: number;
  col: number;
}

const SYMBOLS = [
  '', 'H', 'He',
  'Li', 'Be', 'B', 'C', 'N', 'O', 'F', 'Ne',
  'Na', 'Mg', 'Al', 'Si', 'P', 'S', 'Cl', 'Ar',
  'K', 'Ca', 'Sc', 'Ti', 'V', 'Cr', 'Mn', 'Fe', 'Co', 'Ni', 'Cu', 'Zn', 'Ga', 'Ge', 'As', 'Se', 'Br', 'Kr',
  'Rb', 'Sr', 'Y', 'Zr', 'Nb', 'Mo', 'Tc', 'Ru', 'Rh', 'Pd', 'Ag', 'Cd', 'In', 'Sn', 'Sb', 'Te', 'I', 'Xe',
  'Cs', 'Ba',
  'La', 'Ce', 'Pr', 'Nd', 'Pm', 'Sm', 'Eu', 'Gd', 'Tb', 'Dy', 'Ho', 'Er', 'Tm', 'Yb', 'Lu',
  'Hf', 'Ta', 'W', 'Re', 'Os', 'Ir', 'Pt', 'Au', 'Hg', 'Tl', 'Pb', 'Bi', 'Po', 'At', 'Rn',
  'Fr', 'Ra',
  'Ac', 'Th', 'Pa', 'U', 'Np', 'Pu', 'Am', 'Cm', 'Bk', 'Cf', 'Es', 'Fm', 'Md', 'No', 'Lr',
  'Rf', 'Db', 'Sg', 'Bh', 'Hs', 'Mt', 'Ds', 'Rg', 'Cn', 'Nh', 'Fl', 'Mc', 'Lv', 'Ts', 'Og',
] as const;

function buildPeriodicCells(): readonly MiniPeriodicElement[] {
  const cells: MiniPeriodicElement[] = [];
  const push = (z: number, row: number, col: number) => {
    cells.push({ z, sym: SYMBOLS[z] ?? String(z), row, col });
  };
  // Period 1
  push(1, 1, 1); push(2, 1, 18);
  // Period 2
  push(3, 2, 1); push(4, 2, 2);
  for (let z = 5; z <= 10; z++) push(z, 2, z + 8);
  // Period 3
  push(11, 3, 1); push(12, 3, 2);
  for (let z = 13; z <= 18; z++) push(z, 3, z);
  // Period 4
  for (let z = 19; z <= 36; z++) push(z, 4, z - 18);
  // Period 5
  for (let z = 37; z <= 54; z++) push(z, 5, z - 36);
  // Period 6 (55-56, gap at col 3 for Ln, 72-86)
  push(55, 6, 1); push(56, 6, 2);
  for (let z = 72; z <= 86; z++) push(z, 6, z - 68);
  // Period 7 (87-88, gap at col 3 for An, 104-118)
  push(87, 7, 1); push(88, 7, 2);
  for (let z = 104; z <= 118; z++) push(z, 7, z - 100);
  // Lanthanides (row 8, cols 4-18)
  for (let z = 57; z <= 71; z++) push(z, 8, z - 53);
  // Actinides (row 9, cols 4-18)
  for (let z = 89; z <= 103; z++) push(z, 9, z - 85);
  return cells;
}

const MINI_PERIODIC_CELLS = buildPeriodicCells();

export function elementRange(start: number, end: number): number[] {
  const out: number[] = [];
  for (let z = start; z <= end; z++) out.push(z);
  return out;
}

export const NET_ELEMENTS_CHNO: readonly number[] = [1, 6, 7, 8];
export const NET_ELEMENTS_AIMNET14: readonly number[] = [1, 5, 6, 7, 8, 9, 14, 15, 16, 17, 33, 34, 35, 53];
export const NET_ELEMENTS_H_TO_BI: readonly number[] = elementRange(1, 83);
export const NET_ELEMENTS_H_TO_RN: readonly number[] = elementRange(1, 86);
export const NET_ELEMENTS_OMAT89: readonly number[] = [...elementRange(1, 83), ...elementRange(89, 94)];
export const NET_ELEMENTS_H_TO_NO: readonly number[] = elementRange(1, 102);

export const NetPeriodicTable = memo(function NetPeriodicTable({
  supported,
  summary,
  compact = false,
}: {
  supported: readonly number[];
  summary?: string;
  compact?: boolean;
}) {
  const set = useMemo(() => new Set(supported), [supported]);
  return (
    <div
      className={compact ? 'net-ptable is-compact' : 'net-ptable'}
      role="img"
      aria-label={`支持元素周期表：${summary ?? `${supported.length} 种元素`}`}
    >
      {summary && (
        <div className="net-ptable-head">
          <span className="net-ptable-title">支持元素</span>
          <span className="net-ptable-summary">{summary}</span>
        </div>
      )}
      <div className="net-ptable-grid">
        {MINI_PERIODIC_CELLS.map((cell) => {
          const lit = set.has(cell.z);
          return (
            <span
              key={cell.z}
              className="net-ptable-cell"
              data-supported={lit ? 'true' : 'false'}
              style={{ gridRow: cell.row, gridColumn: cell.col }}
              title={`${cell.z} ${cell.sym} · ${lit ? '支持' : '暂不支持'}`}
            >
              {cell.sym}
            </span>
          );
        })}
        <span className="net-ptable-marker" style={{ gridRow: 6, gridColumn: 3 }} aria-hidden="true">Ln</span>
        <span className="net-ptable-marker" style={{ gridRow: 7, gridColumn: 3 }} aria-hidden="true">An</span>
        <span className="net-ptable-rowlabel" style={{ gridRow: 8, gridColumn: '1 / 4' }} aria-hidden="true">镧系</span>
        <span className="net-ptable-rowlabel" style={{ gridRow: 9, gridColumn: '1 / 4' }} aria-hidden="true">锕系</span>
      </div>
    </div>
  );
});
