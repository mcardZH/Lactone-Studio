import type { Structure, Vector3 } from '../../../core/types';
import type { ModelCoordinateObject } from '../../../modeling/contracts';
import { molecularMass } from '../../../core/molecular-mass';
import { builderCoordinateValue } from '../../../core/builder-geometry';
import { fingertipImageMap, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import type { FingertipFrame } from '../../../modeling/fingertip/contracts';

export type MeasureCoordinate = Pick<ModelCoordinateObject, 'type' | 'atomIds' | 'images'>;
export interface AtomScope {
	atomIds: string[];
	images?: Vector3[];
}
export interface Gyration {
	total: number;
	x: number;
	y: number;
	z: number;
}

export function gyrationReader(structure: Structure, scope?: AtomScope) {
	const ids = scope?.atomIds;
	const members = resolveFingertipAtoms(structure, ids, ids && fingertipImageMap(ids, scope?.images));
	if (!members.length || (!ids && members.some((member) => member.periodicNetwork))) return () => null;
	const entries = members.map(({ index, position }) => {
		const atom = structure.atoms[index];
		return {
			index,
			mass: molecularMass([atom]).value,
			offset: [position[0] - atom.x, position[1] - atom.y, position[2] - atom.z],
		};
	});
	const cache = new WeakMap<FingertipFrame, Gyration>();
	return (frame: FingertipFrame): Gyration | null => {
		const previous = cache.get(frame);
		if (previous) return previous;
		const mean = [0, 0, 0],
			moment = [0, 0, 0];
		let totalMass = 0;
		for (const { index, mass, offset } of entries) {
			const coordinates = frame.coordinates[index];
			if (!coordinates || !mass) return null;
			totalMass += mass;
			for (let axis = 0; axis < 3; axis++) {
				const position = coordinates[axis] + offset[axis];
				const delta = position - mean[axis];
				mean[axis] += (delta * mass) / totalMass;
				moment[axis] += mass * delta * (position - mean[axis]);
			}
		}
		const [x, y, z] = moment.map((value) => Math.sqrt(Math.max(0, value / totalMass)));
		const result = { x, y, z, total: Math.hypot(x, y, z) };
		cache.set(frame, result);
		return result;
	};
}

/** Resolve the image chart against the input once, then use native continuous coordinates. */
export function coordinateReader(structure: Structure, coordinate: MeasureCoordinate) {
	const { type, atomIds, images } = coordinate;
	const indices = atomIds.map((id) => structure.atoms.findIndex((atom) => atom.id === id));
	if (indices.some((index) => index < 0)) return () => null;
	if (!images && new Set(atomIds).size !== atomIds.length) return () => null;
	const sourceImages = images ?? resolveFingertipAtoms(structure, atomIds).map((member) => member.image);
	if (sourceImages.length !== atomIds.length || !sourceImages.length) return () => null;
	const reference = sourceImages[0];
	const selectedImages = sourceImages.map((image) => image.map((value, axis) => value - reference[axis]) as Vector3);
	if (new Set(atomIds.map((id, i) => JSON.stringify([id, selectedImages[i]]))).size !== atomIds.length)
		return () => null;
	const atoms = indices.map((index) => structure.atoms[index]);
	const cache = new WeakMap<FingertipFrame, number | null>();
	return (frame: FingertipFrame) => {
		if (cache.has(frame)) return cache.get(frame)!;
		let result: number | null = null;
		try {
			const reduced = {
				...structure,
				atoms: atoms.map((atom, i) => {
					const [x, y, z] = frame.coordinates[indices[i]];
					return { ...atom, id: 'm' + i, x, y, z };
				}),
				bonds: [],
			};
			result = builderCoordinateValue(
				reduced,
				type,
				reduced.atoms.map((atom) => atom.id),
				selectedImages
			);
		} catch {
			/* A collinear torsion or an unavailable coordinate produces a gap. */
		}
		cache.set(frame, result);
		return result;
	};
}

export function unwrapDegrees(value: number, previous: number | null) {
	return previous === null ? value : value + 360 * Math.round((previous - value) / 360);
}
