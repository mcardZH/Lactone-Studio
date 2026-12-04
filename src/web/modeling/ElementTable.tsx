import { useState } from 'react';
import { ELEMENTS } from '../../core/elements';
import { elementColor } from './render/element-colors';

const rows: (string | null)[][] = [
  ['H', ...Array(16).fill(null), 'He'],
  ['Li', 'Be', ...Array(10).fill(null), 'B', 'C', 'N', 'O', 'F', 'Ne'],
  ['Na', 'Mg', ...Array(10).fill(null), 'Al', 'Si', 'P', 'S', 'Cl', 'Ar'],
  'K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr'.split(' '),
  'Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe'.split(' '),
  'Cs Ba La Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn'.split(' '),
  'Fr Ra Ac Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og'.split(' '),
  [null, null, null, ...'Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu'.split(' ')],
  [null, null, null, ...'Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr'.split(' ')],
];

type ElementFamily =
  | 'nonmetal'
  | 'noble'
  | 'alkali'
  | 'alkaline'
  | 'metalloid'
  | 'halogen'
  | 'transition'
  | 'post-transition'
  | 'lanthanide'
  | 'actinide';

const FAMILY_LABELS: Record<ElementFamily, string> = {
  nonmetal: '非金属',
  noble: '稀有气体',
  alkali: '碱金属',
  alkaline: '碱土金属',
  metalloid: '类金属',
  halogen: '卤素',
  transition: '过渡金属',
  'post-transition': '主族金属',
  lanthanide: '镧系',
  actinide: '锕系',
};

const ALKALI = new Set(['Li', 'Na', 'K', 'Rb', 'Cs', 'Fr']);
const ALKALINE = new Set(['Be', 'Mg', 'Ca', 'Sr', 'Ba', 'Ra']);
const NOBLE = new Set(['He', 'Ne', 'Ar', 'Kr', 'Xe', 'Rn', 'Og']);
const HALOGEN = new Set(['F', 'Cl', 'Br', 'I', 'At', 'Ts']);
const METALLOID = new Set(['B', 'Si', 'Ge', 'As', 'Sb', 'Te', 'Po']);
const NONMETAL = new Set(['H', 'C', 'N', 'O', 'P', 'S', 'Se']);
const POST_TRANSITION = new Set(['Al', 'Ga', 'In', 'Sn', 'Tl', 'Pb', 'Bi', 'Nh', 'Fl', 'Mc', 'Lv']);
const LANTHANIDE = new Set(['La', 'Ce', 'Pr', 'Nd', 'Pm', 'Sm', 'Eu', 'Gd', 'Tb', 'Dy', 'Ho', 'Er', 'Tm', 'Yb', 'Lu']);
const ACTINIDE = new Set(['Ac', 'Th', 'Pa', 'U', 'Np', 'Pu', 'Am', 'Cm', 'Bk', 'Cf', 'Es', 'Fm', 'Md', 'No', 'Lr']);

function elementFamily(symbol: string): ElementFamily {
  if (NONMETAL.has(symbol)) return 'nonmetal';
  if (NOBLE.has(symbol)) return 'noble';
  if (ALKALI.has(symbol)) return 'alkali';
  if (ALKALINE.has(symbol)) return 'alkaline';
  if (HALOGEN.has(symbol)) return 'halogen';
  if (METALLOID.has(symbol)) return 'metalloid';
  if (POST_TRANSITION.has(symbol)) return 'post-transition';
  if (LANTHANIDE.has(symbol)) return 'lanthanide';
  if (ACTINIDE.has(symbol)) return 'actinide';
  return 'transition';
}

export default function ElementTable({ onSelect, selectedElement, colors, presentElements }: {
  onSelect(element: string): void; selectedElement?: string; colors?: Record<string, string>; presentElements?: ReadonlySet<string>;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const inspected = hovered ?? selectedElement ?? null;
  const inspectedZ = inspected ? ELEMENTS.indexOf(inspected) + 1 : 0;
  const inspectedFamily = inspected ? elementFamily(inspected) : null;

  return <div className="model-periodic-table-scroll">
    <div className="opus-ptable-bar" aria-live="polite">
      <span className="opus-ptable-title">元素周期表 · 全 18 族</span>
      {inspected && inspectedZ > 0 && inspectedFamily ? (
        <span className="opus-ptable-readout" data-family={inspectedFamily}>
          <strong>{inspected}</strong>
          <span>Z = {inspectedZ}</span>
          <span>{FAMILY_LABELS[inspectedFamily]}</span>
        </span>
      ) : (
        <span className="opus-ptable-hint">悬停预览分区 · 点击快速选用</span>
      )}
    </div>
    <div className="model-periodic-table" aria-label="元素周期表">{rows.flatMap((row, r) => row.flatMap((element, c) => element ? <button type="button" key={element} title={String(ELEMENTS.indexOf(element) + 1)} aria-label={colors ? `${element}元素配色` : undefined} aria-pressed={selectedElement ? selectedElement===element : undefined} data-present={presentElements ? presentElements.has(element) : undefined} data-family={elementFamily(element)} style={{ gridRow: r + 1, gridColumn: c + 1 }} onMouseEnter={() => setHovered(element)} onMouseLeave={() => setHovered(null)} onClick={() => onSelect(element)}><small>{ELEMENTS.indexOf(element) + 1}</small>{element}{colors && <i className="model-element-color-swatch" style={{ backgroundColor: elementColor(element, colors) }} />}</button> : []))}</div>
  </div>;
}
