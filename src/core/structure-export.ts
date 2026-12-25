import type { Atom, PeriodicCell, Structure, Vector3 } from './types';
import { cellInverse, cellParameters, cross3, dot3 } from './periodic';
import { periodicAxesAudit, validatePeriodicSourceMetadata } from './periodic-parsers';
import { atomicNumber } from './elements';
import { automaticStem } from './naming';
import { wrapPeriodicStructure, type PeriodicWrapMode } from './modeling/periodic-wrap';

const f=(n:number):string=>{if(!Number.isFinite(n))throw new Error('不能导出非有限坐标。');return Object.is(n,-0)?'0':Number(n.toPrecision(15)).toString();};

export function validateGeometryAtoms(atoms: Structure['atoms']): void {
  if (!atoms.length) throw new Error('没有可导出的原子。');
  for (const atom of atoms) {
    atomicNumber(atom.element);
    if (![atom.x, atom.y, atom.z].every(Number.isFinite)) throw new Error('不能导出非有限坐标。');
  }
}

export function validateGeometryAtomIdentity(atoms: Structure['atoms'], fallbackId: (index: number) => string): void {
  const ids = new Set<string>();
  atoms.forEach((atom, index) => {
    const id = atom.id ?? fallbackId(index);
    if (typeof id !== 'string' || !id || ids.has(id)) throw new Error('导出文件的原子ID缺失或重复。');
    if (atom.sourceIndex !== undefined && !Number.isSafeInteger(atom.sourceIndex)) throw new Error('导出文件的来源原子序号必须为整数。');
    ids.add(id);
  });
}

export function validateGeometryCell(cell: NonNullable<Structure['cell']>): void {
  if (!Array.isArray(cell.vectors) || cell.vectors.length !== 3 || cell.vectors.some(vector => !Array.isArray(vector) || vector.length !== 3)
    || !Array.isArray(cell.pbc) || cell.pbc.length !== 3 || cell.pbc.some(axis => typeof axis !== 'boolean')
    || cell.origin !== undefined && (!Array.isArray(cell.origin) || cell.origin.length !== 3 || !cell.origin.every(Number.isFinite))) throw new Error('导出晶胞的向量、原点或周期轴无效。');
  cellInverse(cell);
}

/** These are the only period fields exported by the geometry writers. */
function validatedGeometryPeriodicity(s: Structure, withCell: boolean): Pick<Structure, 'cell' | 'periodicSource' | 'periodicWorkingSource'> {
  const cell = withCell ? s.cell : undefined;
  const periodicSource = s.cell ? undefined : s.periodicSource;
  if (cell) validateGeometryCell(cell);
  const source = cell ? s.periodicWorkingSource : undefined;
  const fields = { cell, periodicSource, periodicWorkingSource: source };
  validatePeriodicSourceMetadata({ ...s, ...fields });
  return fields;
}
export function geometryPeriodicity(s: Structure, withCell: boolean): Pick<Structure, 'cell' | 'periodicSource' | 'periodicWorkingSource'> {
  const fields = validatedGeometryPeriodicity(s, withCell), source = fields.periodicWorkingSource;
  if (!source) return fields;
  const { structureId, name, format, coordinateUnit } = source;
  return { ...fields, periodicWorkingSource: { structureId, name, format, coordinateUnit, cell: source.cell,
    atoms: source.atoms.map(({ element, id, sourceIndex, x, y, z }) => ({ element, id, sourceIndex, x, y, z })) } };
}

export function validateXyzGeometry(s: Structure, withCell: boolean): void {
  validateGeometryAtoms(s.atoms);
  if (withCell && s.cell) validateGeometryCell(s.cell);
}

function xyzCoordinate(value: number): string {
  if (!Number.isFinite(value)) throw new Error('不能导出非有限坐标。');
  return String(value);
}

/** The comment extension is supplied by the trajectory owner before the first atom. */
export function* exportXyzChunks(s: Structure, format: 'xyz' | 'extxyz', withCell: boolean, commentExtension = ''): Generator<string> {
  validateXyzGeometry(s, withCell);
  const cell = withCell ? s.cell : undefined;
  const name=automaticStem(s.name),electronic=`${Number.isSafeInteger(s.charge)?` charge=${s.charge}`:''}${Number.isSafeInteger(s.multiplicity)&&s.multiplicity!>0?` multiplicity=${s.multiplicity}`:''}`;
  const lattice = cell ? ` Lattice="${cell.vectors.flat().map(xyzCoordinate).join(' ')}" pbc="${cell.pbc.map(value => value ? 'T' : 'F').join(' ')}"` : '';
  const origin = format === 'extxyz' && cell?.origin ? ` Origin="${cell.origin.map(xyzCoordinate).join(' ')}"` : '';
  const header = format === 'xyz' ? name : `name="${name}" Properties=species:S:1:pos:R:3`;
  yield `${s.atoms.length}\n`;
  yield `${header}${electronic}${lattice}${origin}${s.cell && !withCell ? ' cell_omitted=true' : ''}${commentExtension}\n`;
  for (const atom of s.atoms) {
    yield `${atom.element} ${[atom.x, atom.y, atom.z].map(xyzCoordinate).join(' ')}\n`;
  }
}

function exportCell(cell: PeriodicCell, format: 'cif' | 'poscar'): PeriodicCell {
  validateGeometryCell(cell);
  const [a, b, c] = cell.vectors;
  if (dot3(a, cross3(b, c)) > 0) return cell;
  // A basis change leaves Cartesian geometry untouched. Preserve Direct
  // constraint axes in POSCAR and fractional images in the CIF unit cell.
  if (format === 'poscar') return { ...cell, vectors: [a, b, c.map(x => -x) as Vector3] };
  const [pbcA, pbcB, pbcC] = cell.pbc;
  return { ...cell, vectors: [b, a, c], pbc: [pbcB, pbcA, pbcC] };
}

function coordinateWriter(cell?: PeriodicCell): (atom: Atom) => string {
  if (!cell) return atom => [atom.x, atom.y, atom.z].map(f).join(' ');
  const inverse = cellInverse(cell);
  const [x, y, z] = cell.origin ?? [0, 0, 0];
  return atom => {
    const relative: Vector3 = [atom.x - x, atom.y - y, atom.z - z];
    return inverse.map(row => f(dot3(row, relative))).join(' ');
  };
}

function exportCif(s: Structure, cell?: PeriodicCell): string {
  const name = automaticStem(s.name);
  const lines = [`data_${name}`, "_space_group_name_H-M_alt 'P 1'", '_space_group_IT_number 1',
    'loop_', '_space_group_symop_operation_xyz', "'x, y, z'"];
  const counts = new Map<string, number>();
  s.atoms.forEach(atom => counts.set(atom.element, (counts.get(atom.element) ?? 0) + 1));
  const composition = [...counts].map(([element, count]) => `${element}${count}`);
  const formula = `_chemical_formula_sum '${composition.join(' ')}'`;
  if (formula.length <= 160) lines.push(formula);
  else lines.push('_chemical_formula_sum', ';', ...composition, ';');
  if (cell) {
    const audit = periodicAxesAudit(cell);
    if (audit) lines.push("_audit_creation_method", ';', audit, ';');
    const params = cellParameters(cell);
    ['length_a', 'length_b', 'length_c', 'angle_alpha', 'angle_beta', 'angle_gamma']
      .forEach((key, index) => lines.push(`_cell_${key} ${f(params[index])}`));
  }
  const axes = cell ? 'fract' : 'Cartn';
  lines.push('loop_', '_atom_site_label', '_atom_site_type_symbol',
    ...['x', 'y', 'z'].map(axis => `_atom_site_${axes}_${axis}`), '_atom_site_occupancy');
  const coordinates = coordinateWriter(cell);
  counts.clear();
  for (const atom of s.atoms) {
    const index = (counts.get(atom.element) ?? 0) + 1;
    counts.set(atom.element, index);
    lines.push(`${atom.element}${index} ${atom.element} ${coordinates(atom)} 1`);
  }
  return lines.join('\n') + '\n';
}

function exportPoscar(s: Structure, cell: PeriodicCell, frozenAtomIds?: readonly string[]): string {
  const groups = new Map<string, Atom[]>();
  for (const atom of s.atoms) {
    const group = groups.get(atom.element);
    if (group) group.push(atom);
    else groups.set(atom.element, [atom]);
  }
  const frozen = new Set(frozenAtomIds);
  const isFrozen = (atom: Atom) => atom.id !== undefined && frozen.has(atom.id);
  const selective = s.atoms.some(atom => isFrozen(atom) || atom.selectiveDynamics !== undefined);
  const title = automaticStem(s.name).slice(0, 40), audit = periodicAxesAudit(cell);
  const lines = [audit ? `${title} ${audit}` : title, '1', ...cell.vectors.map(v => v.map(f).join(' ')),
    [...groups.keys()].join(' '), [...groups.values()].map(group => group.length).join(' ')];
  if (selective) lines.push('Selective dynamics');
  lines.push('Direct');
  const coordinates = coordinateWriter(cell);
  for (const group of groups.values()) {
    for (const atom of group) {
      const sourceMobility = atom.selectiveDynamics;
      // The document owns whole-atom freezing once supplied. Keep the source
      // flags for partial constraints and for standalone structure exports.
      const sourceApplies = sourceMobility && (frozenAtomIds === undefined || sourceMobility.some(Boolean));
      const mobility = isFrozen(atom) ? [false, false, false] : sourceApplies ? sourceMobility : [true, true, true];
      const flags = selective ? ` ${mobility.map(axis => axis ? 'T' : 'F').join(' ')}` : '';
      lines.push(coordinates(atom) + flags);
    }
  }
  return lines.join('\n') + '\n';
}

/** Structure-only export. POSCAR requires a real cell; no artificial bounding box is ever created. */
export function exportStructure(s: Structure, format: 'xyz' | 'extxyz' | 'cif' | 'poscar', withCell: boolean,
  options: { frozenAtomIds?: readonly string[]; periodicWrapMode?: PeriodicWrapMode } = {}): string {
  const mode = options.periodicWrapMode ?? 'off';
  if (format === 'xyz' || format === 'extxyz') {
    const geometry = withCell && mode !== 'off' ? wrapPeriodicStructure(s, mode).structure : s;
    return [...exportXyzChunks(geometry, format, withCell)].join('');
  }
  validateGeometryAtoms(s.atoms);
  const cell = withCell && s.cell ? exportCell(s.cell, format) : undefined;
  if (cell && mode !== 'off') {
    if (cell !== s.cell) {
      const bonds = s.bonds?.map(bond => {
        if (!bond.image) return bond;
        const [a, b, c] = bond.image;
        const image: Vector3 = format === 'poscar' ? [a, b, -c || 0] : [b, a, c];
        return { ...bond, image };
      });
      // Export uses the normalized basis. Issue labels stay with the source.
      s = { ...s, cell, bonds, bondPerceptionIssues: undefined };
    }
    s = wrapPeriodicStructure(s, mode).structure;
  }
  if (format === 'cif') return exportCif(s, cell);
  if (!cell) throw new Error('POSCAR必须保留真实晶胞；无晶胞或关闭晶胞时请导出XYZ/CIF。');
  return exportPoscar(s, cell, options.frozenAtomIds);
}
