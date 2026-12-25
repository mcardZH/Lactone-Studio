import { clearBondEvidence } from '../bond-semantics';
import { cellInverse, dot3, periodicBondReach } from '../periodic';
import type { Bond, Structure, Vector3 } from '../types';
import { periodicConnectedComponents } from './periodic-modeling';

export type PeriodicWrapMode = 'off' | 'molecule' | 'atom';
export const DEFAULT_PERIODIC_WRAP_MODE: PeriodicWrapMode = 'molecule';
const AXES = [0, 1, 2] as const;
const ZERO: Vector3 = [0, 0, 0];

/** Project to an equivalent lattice representation. Nothing in the input is
 * mutated. Dynamic grouping checks the actual edge image in the frame, so a
 * separated pair cannot look bonded just because it passes a periodic copy. */
export function wrapPeriodicStructure(structure: Structure, mode: PeriodicWrapMode, options: { dynamicBonds?: boolean } = {}): {
  structure: Structure; shifts: Vector3[];
} {
  const { cell, atoms } = structure;
  if (mode === 'off' || !cell?.pbc.some(Boolean) || structure.periodicSource || cell.pbcProvenance?.kind === 'unconfirmed')
    return { structure, shifts: atoms.map(() => [0, 0, 0]) };

  const inverse = cellInverse(cell), origin = cell.origin ?? ZERO;
  const latticeShift = (image: Vector3): Vector3 => AXES.map(axis =>
    image[0] * cell.vectors[0][axis] + image[1] * cell.vectors[1][axis] + image[2] * cell.vectors[2][axis]) as Vector3;
  const intoCell = (fraction: Vector3): Vector3 => AXES.map(axis => cell.pbc[axis] ? -Math.floor(fraction[axis] + 1e-12) || 0 : 0) as Vector3;
  const fractional = atoms.map(atom => {
    const relative: Vector3 = [atom.x - origin[0], atom.y - origin[1], atom.z - origin[2]];
    return inverse.map(row => dot3(row, relative)) as Vector3;
  });
  const shifts = fractional.map(intoCell);
  const connected = ({ a, b, image }: Bond) => {
    const first = atoms[a], second = atoms[b];
    const max = periodicBondReach(first.element, second.element);
    if (max === undefined) return true;
    const offset = image ? latticeShift(image) : ZERO;
    return Math.hypot(second.x - first.x + offset[0], second.y - first.y + offset[1], second.z - first.z + offset[2]) <= max;
  };
  const bonds = options.dynamicBonds ? structure.bonds?.filter(connected) : structure.bonds;

  if (mode === 'molecule' && bonds?.length) {
    for (const { offsets, infinite } of periodicConnectedComponents({ ...structure, bonds })) {
      if (infinite || offsets.size === 1) continue;
      const center: Vector3 = [0, 0, 0];
      for (const [index, image] of offsets) for (const axis of AXES) {
        center[axis] += (fractional[index][axis] + image[axis]) / offsets.size;
      }
      const translation = intoCell(center);
      for (const [index, image] of offsets)
        shifts[index] = AXES.map(axis => image[axis] + translation[axis] || 0) as Vector3;
    }
  }

  const moved = shifts.some(image => image.some(Boolean));
  if (!moved && bonds?.length === structure.bonds?.length) return { structure, shifts };
  const mappedImage = (a: number, b: number, image: Vector3 = ZERO): Vector3 =>
    AXES.map(axis => image[axis] + shifts[a][axis] - shifts[b][axis] || 0) as Vector3;
  const result: Structure = {
    ...structure,
    atoms: moved ? atoms.map((atom, index) => {
      const [x, y, z] = latticeShift(shifts[index]);
      return shifts[index].some(Boolean) ? { ...atom, x: atom.x + x, y: atom.y + y, z: atom.z + z } : atom;
    }) : atoms,
    bonds: bonds?.map(bond => ({ ...bond, image: mappedImage(bond.a, bond.b, bond.image) })),
  };
  if (moved && structure.bondPerceptionIssues?.length) {
    const index = new Map(atoms.map((atom, i) => [atom.id, i]));
    result.bondPerceptionIssues = structure.bondPerceptionIssues.map(issue => ({
      ...issue, image: mappedImage(index.get(issue.atomIds[0])!, index.get(issue.atomIds[1])!, issue.image),
    }));
  }
  if (moved) delete result.molfile;
  clearBondEvidence(result);
  return { structure: result, shifts };
}
