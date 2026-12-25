import type {Structure} from '../../core/types';
import {inferBuilderBonds} from '../../core/builder-geometry';

export function mobileAtomCount(structure?: Structure, frozenAtomIds: readonly string[] = []): number {
  const frozen = new Set(frozenAtomIds);
  return structure?.atoms.filter(atom => !atom.id || !frozen.has(atom.id)).length ?? 0;
}

/** Resolve a new request from its actual geometry. Explicit choices are stored separately. */
export function defaultGeometryOptimizer(periodic: boolean, structure?: Structure, mobile = structure?.atoms.length ?? 0): 'tric'|'tric-rfo'|'sqnm'|'bfgs' {
  const n = structure?.atoms.length ?? 0;
  if (periodic) return mobile <= 500 ? 'bfgs' : 'sqnm';
  if (n > 500) return 'sqnm';
  if (structure && n >= 20) {
    const parent = Array.from({length:n}, (_,i)=>i);
    const root = (i:number):number => {
      while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
      return i;
    };
    let fragments = n;
    const bonds = structure.bonds?.length ? structure.bonds : inferBuilderBonds({...structure,bonds:undefined}).bonds;
    for (const bond of bonds ?? []) {
      const a=root(bond.a), b=root(bond.b);
      if (a !== b) { parent[a]=b; fragments--; }
    }
    if (fragments >= 20) return 'sqnm';
  }
  return n <= 250 ? 'tric-rfo' : 'tric';
}

export function defaultGeometrySteps(atoms: number) { return Math.max(500, 2*atoms); }
