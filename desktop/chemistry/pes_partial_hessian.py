"""Finite-difference Cartesian Hessian blocks for TS initialization."""

from dataclasses import dataclass

import numpy as np
from ase.data import covalent_radii

from pes_core import BOHR_ANGSTROM, atom_numbers, require


@dataclass
class ActiveHessianBlock:
    indices: np.ndarray
    atoms: tuple
    matrix: np.ndarray
    evaluations: int

    def embed(self, prior):
        result = prior.copy()
        result[np.ix_(self.indices, self.indices)] = self.matrix
        return (result + result.T) * 0.5


def selected_atoms(ctx, xyz, gradient, bonds, count):
    mobile = np.unique(ctx.constraints.free // 3)
    force = np.linalg.norm(gradient.reshape(-1, 3), axis=1)
    force_order = sorted(map(int, mobile), key=lambda i: (-force[i], i))
    mobile_set = set(force_order)
    radii = covalent_radii[atom_numbers(ctx.request)]
    anchors = list(dict.fromkeys(int(i) for a, b, *_ in bonds for i in (a,b) if int(i) in mobile_set))
    if not anchors:
        anchors = force_order[:max(1, count // 2)]
    neighbors = set()
    for atom in anchors:
        delta = xyz - xyz[atom]
        if ctx.geometry is not None:
            delta = ctx.geometry.minimum_image(delta)[0]
        distance = np.linalg.norm(delta, axis=1)
        neighbors.update(int(i) for i in mobile if i != atom and distance[i] <= 1.25 * (radii[i] + radii[atom]))
    ordered = dict.fromkeys((*anchors, *(i for i in force_order if i in neighbors), *force_order))
    return tuple(list(ordered)[:count])


def measure_block(ctx, point, xyz, gradient, bonds, count):
    require(6 <= count <= 12, 'Partial Hessian atom count must be 6–12')
    atoms = selected_atoms(ctx, xyz, gradient, bonds, count)
    free = ctx.constraints.free
    indices = np.flatnonzero(np.isin(free // 3, atoms))
    axes = free[indices]
    matrix = np.empty((len(axes), len(axes)))
    delta = float(ctx.request['parameters'].get('hessianStepBohr', .01))
    require(np.isfinite(delta) and delta > 0., 'Invalid Hessian displacement')
    plus, minus = point.displacement_slots()
    for j, axis in enumerate(axes):
        ctx.check_cancelled()
        probe_plus, probe_minus = xyz.copy(), xyz.copy()
        probe_plus.flat[axis] += delta * BOHR_ANGSTROM
        probe_minus.flat[axis] -= delta * BOHR_ANGSTROM
        ctx.fork_displacement_seed(xyz, point.node_id, plus, minus)
        left, right = ctx.evaluate_many([(plus, probe_plus), (minus, probe_minus)])
        for result in (left, right):
            if isinstance(result, Exception):
                raise result
        difference = left['gradientHartreePerBohr'] - right['gradientHartreePerBohr']
        matrix[:, j] = difference.ravel()[axes] / (2. * delta)
    return ActiveHessianBlock(indices, atoms, (matrix + matrix.T) * .5, 2 * len(axes))
