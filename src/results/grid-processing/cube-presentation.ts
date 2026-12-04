import { ELEMENTS, molecularFormula } from '../../core/elements';
import type { CubeAtom, ScalarFieldFunction } from '../surface-contracts';

export function cubeMolecularFormula(atoms: readonly CubeAtom[]): string | undefined {
  if (!atoms.length || atoms.some(atom => !Number.isSafeInteger(atom.atomicNumber) || atom.atomicNumber < 0 || atom.atomicNumber > ELEMENTS.length))
    return undefined;
  // Element zero denotes a ghost/dummy point, outside molecular stoichiometry.
  const realAtoms = atoms.flatMap(atom => {
    const element = ELEMENTS[atom.atomicNumber - 1];
    const [x,y,z] = atom.position;
    return element ? [{ element,x,y,z }] : [];
  });
  return molecularFormula(realAtoms) || undefined;
}

const symbols: Partial<Record<ScalarFieldFunction,string>> = {
  'electron-density':'ρ', esp:'ESP', alie:'ALIE', iri:'IRI', rdg:'RDG',
  'delta-g':'δg', 'delta-g-inter':'δgᵢₙₜₑᵣ', 'delta-g-intra':'δgᵢₙₜᵣₐ',
  'sign-lambda2-rho':'sign(λ₂)ρ', 'hirshfeld-weight':'wᴴ', dnorm:'dₙₒᵣₘ',
};
const densitySymbols: ReadonlyArray<readonly [RegExp,string]> = [
  [/差分|difference\s+density/i,'Δρ'], [/自旋密度|spin[ -]?density/i,'ρspin'],
  [/梯度模|density gradient/i,'|∇ρ|'], [/Laplacian|拉普拉斯/i,'∇²ρ'],
  [/电子密度|electron[ -]?density/i,'ρ'],
];
const mainFieldSymbols: ReadonlyArray<readonly [RegExp,string]> = [
  [/轨道概率密度|\|ψ\|²/i,'|ψ|²'], [/K\(r\)/,'K(r)'], [/G\(r\)/,'G(r)'],
  [/核电荷静电势/i,'ESPₙᵤc'], [/局域信息熵/i,'S(r)'], [/电子相关空穴/i,'hxc'],
  [/轨道重叠距离函数|D\(r\)/i,'D(r)'], [/范德华势/i,'VDW'],
];

export function cubeFieldSymbol(kind: ScalarFieldFunction, label: string): string | undefined {
  const density = densitySymbols.find(([expression])=>expression.test(label))?.[1];
  if (kind === 'electron-density') return density ?? 'ρ';
  return symbols[kind] ?? density ?? mainFieldSymbols.find(([expression])=>expression.test(label))?.[1]
    ?? label.match(/\b(?:ESP|ALIE|ELF|LOL|RDG|IRI|DORI|EDR|IGM[H]?|NCI|STM)\b/i)?.[0].toUpperCase()
    ?? (label.includes('ψ') || /轨道波函数|orbital wavefunction/i.test(label) ? 'ψ' : undefined);
}
