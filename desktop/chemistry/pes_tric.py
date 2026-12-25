"""Translation-rotation internal coordinates for molecular relaxation.

The fragment coordinates follow Wang and Song (JCP 144, 214108, 2016).
This implementation uses a local chart at each accepted Cartesian geometry,
diagonal primitive curvatures, and the common projected L-BFGS line search.
"""

from itertools import combinations

import numpy as np
from scipy import sparse
from scipy.linalg import cho_factor, cho_solve
from scipy.linalg.blas import dsyrk
from scipy.sparse.csgraph import connected_components
from scipy.sparse.linalg import splu
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from pes_core import BOHR_ANGSTROM, HARTREE_EV
from pes_opt import OptimizerMetricError
from pes_scan_ts import bounded_move


# Relative weights in an initial molecular Hessian. Rigid molecular motion is
# much softer than a covalent stretch. These coefficients only propose steps.
_STRETCH, _BEND, _TWIST, _TRANSLATE, _ROTATE = np.sqrt([60., 12., 1.5, 2., 2.])
_DAMPING = .20
_LINEAR_SINE = .02
_RFO_LINEAR_SINE = np.sin(np.deg2rad(5.))
_DENSE_FREE_LIMIT = 360
_DENSE_ELEMENTS_LIMIT = 1_000_000
_GRAM_SCATTER_START = 96
_GRAM_TRIANGLES = {width: np.tril_indices(width) for width in (6, 9, 12)}
# Lindh et al., Chem. Phys. Lett. 241, 423 (1995). Distances are in Bohr.
_LINDH_ALPHA = np.array([[1., .3949, .3949], [.3949, .28, .28], [.3949, .28, .28]])
_LINDH_RADIUS = np.array([[1.35, 2.10, 2.53], [2.10, 2.87, 3.40], [2.53, 3.40, 3.40]])
_LINDH_STRENGTH = (.45 * HARTREE_EV / BOHR_ANGSTROM**2, .15 * HARTREE_EV, .005 * HARTREE_EV)


class TricError(OptimizerMetricError):
    """The current TRIC proposal is unusable; the physical OPT can proceed."""


def _length(vectors):
    return np.sqrt(_dot(vectors, vectors))


def _dot(left, right):
    return np.einsum('...i,...i->...', left, right)


def _cross(left, right):
    x, y, z = left.T
    u, v, w = right.T
    return np.column_stack((y * w - z * v, z * u - x * w, x * v - y * u))


def _unit(vectors):
    length = _length(vectors)
    if not np.isfinite(length).all() or np.any(length < 1e-9):
        raise TricError('Degenerate internal-coordinate bond')
    return vectors / length[:, None], length


def topology(positions, numbers, declared_bonds):
    """Infer molecular fragments only when the source has no bond graph."""
    count = len(positions)
    if declared_bonds:
        bonds = np.asarray(sorted({tuple(sorted((bond['a'], bond['b']))) for bond in declared_bonds
                                   if bond['a'] != bond['b']}), dtype=np.intp).reshape(-1, 2)
    else:
        from ase.data import covalent_radii

        radii = covalent_radii[numbers]
        pairs = cKDTree(positions).query_pairs(2.5 * radii.max(), output_type='ndarray')
        distances = _length(positions[pairs[:, 0]] - positions[pairs[:, 1]])
        bonds = pairs[distances < 1.25 * radii[pairs].sum(axis=1)]

    neighbors = [[] for _ in range(count)]
    for i, j in bonds:
        neighbors[i].append(j)
        neighbors[j].append(i)
    angles = [(i, j, k) for j, neighbors_j in enumerate(neighbors)
              for i, k in combinations(sorted(neighbors_j), 2)]
    dihedrals = [(i, j, k, l) for j, k in bonds for i in neighbors[j] if i != k
                 for l in neighbors[k] if l != j and i != l]
    graph = sparse.coo_matrix((np.ones(len(bonds)), bonds.T), shape=(count, count))
    fragments, labels = connected_components(graph, directed=False)
    groups = tuple(np.flatnonzero(labels == label) for label in range(fragments))
    return (bonds, np.asarray(angles, dtype=np.intp).reshape(-1, 3),
            np.asarray(dihedrals, dtype=np.intp).reshape(-1, 4), groups)


def _smoothstep(fraction):
    t = np.clip(fraction, 0., 1.)
    return t * t * (3. - 2. * t)


class TricTopology:
    """A stable fragment graph with continuously reweighted local coordinates."""

    def __init__(self, positions, numbers, declared_bonds, *, scan=False):
        from ase.data import covalent_radii

        self.primitives = topology(positions, numbers, declared_bonds)
        bonds, angles, torsions, _ = self.primitives
        self.bonds = bonds
        numbers = np.asarray(numbers)
        self.rest_lengths = covalent_radii[numbers[bonds]].sum(axis=1)
        periods = np.searchsorted([2, 10], numbers[bonds]).T
        self.lindh_alpha = _LINDH_ALPHA[tuple(periods)]
        self.lindh_reference = _LINDH_RADIUS[tuple(periods)]
        # The published parameters cover rows 1–3. For heavier pairs retain
        # the last-row decay and use the corresponding covalent distance.
        heavy = np.any(numbers[bonds] > 18, axis=1)
        self.lindh_reference[heavy] = self.rest_lengths[heavy] / BOHR_ANGSTROM
        self.scan_lengths = self.lengths(positions) if scan else None
        edges = {tuple(sorted(row)): index for index, row in enumerate(bonds)}
        self.angle_edges = self._edge_indices(angles, edges)
        self.torsion_edges = self._edge_indices(torsions, edges)

    @staticmethod
    def _edge_indices(primitives, edges):
        width = primitives.shape[1] - 1
        return np.array([[edges[tuple(sorted((a, b)))] for a, b in zip(row[:-1], row[1:])]
                         for row in primitives], dtype=np.intp).reshape(-1, width)

    def lengths(self, positions):
        return _length(positions[self.bonds[:, 1]] - positions[self.bonds[:, 0]])

    def lindh_weights(self, positions):
        lengths = self.lengths(positions) / BOHR_ANGSTROM
        bond = np.exp(self.lindh_alpha * (self.lindh_reference**2 - lengths**2))
        return (bond, np.prod(bond[self.angle_edges], axis=1), np.prod(bond[self.torsion_edges], axis=1))

    def metric(self, positions, fmax):
        length = self.lengths(positions)
        ratio = length / self.rest_lengths
        bond = (1. - .94 * _smoothstep((ratio - 1.18) / .65)) * (1. - .88 * _smoothstep((.82 - ratio) / .37))
        if self.scan_lengths is not None:
            if np.any(self.scan_lengths < 1e-9):
                raise TricError('TRIC scan reference includes a degenerate bond')
            stretch = _smoothstep((length / self.scan_lengths - 1.30) / .65)
            if np.any(stretch == 1.):
                i = int(np.argmax(stretch))
                left, right = self.bonds[i] + 1
                raise TricError(f'TRIC scan stretch metric faded for bond {left}-{right} at {length[i]:.3f} Å')
            bond *= 1. - stretch
        # High forces and extreme bonds temporarily favour the Cartesian
        # inverse on the same tangent and within the same physical step limit.
        geometry = max((.76 - float(ratio.min(initial=1.))) / .22, (float(ratio.max(initial=1.)) - 1.32) / .38)
        distortion = float(_smoothstep(max(geometry, (fmax - .30) / .40)))
        weights = (bond, np.prod(bond[self.angle_edges], axis=1), np.prod(bond[self.torsion_edges], axis=1))
        return weights, distortion


def _angle_vectors(positions, indices):
    points = positions[indices]
    left, lnorm = _unit(points[:, 0] - points[:, 1])
    right, rnorm = _unit(points[:, 2] - points[:, 1])
    return left, right, lnorm, rnorm


def _torsion_vectors(positions, indices):
    i, j, k, l = positions[indices].transpose(1, 0, 2)
    a, b, c = j - i, k - j, l - k
    middle, blength = _unit(b)
    return a, b, c, middle, blength, _cross(a, b), _cross(b, c)


def _rows(indices, derivatives):
    count = len(indices)
    columns = (indices[:, :, None] * 3 + np.arange(3)).reshape(count, indices.shape[1] * 3)
    return columns, derivatives.reshape(columns.shape)


def _local_matrix(blocks, size, dense):
    if dense:
        matrix = np.zeros((sum(len(cols) for cols, _ in blocks), size))
        offset = 0
        for columns, values in blocks:
            matrix[np.arange(offset, offset + len(columns))[:, None], columns] = values
            offset += len(columns)
        return matrix
    rows = [sparse.coo_matrix((values.ravel(), (np.repeat(np.arange(len(columns)), columns.shape[1]),
                                              columns.ravel())), shape=(len(columns), size))
            for columns, values in blocks]
    return sparse.vstack(rows, format='csr')


def _gram_from_rows(blocks, size, free):
    """Accumulate the lower triangle of B.T @ B using each row's support."""
    dimension = len(free)
    mapping = np.full(size, -1, dtype=np.intp)
    mapping[free] = np.arange(dimension)
    addresses, contributions = [], []
    for columns, values in blocks:
        i, j = _GRAM_TRIANGLES[columns.shape[1]]
        a, b = mapping[columns[:, i]], mapping[columns[:, j]]
        active = (a >= 0) & (b >= 0)
        addresses.append((np.maximum(a, b) + dimension * np.minimum(a, b))[active])
        contributions.append((values[:, i] * values[:, j])[active])
    counted = np.bincount(np.concatenate(addresses), weights=np.concatenate(contributions),
                          minlength=dimension * dimension)
    return counted.reshape((dimension, dimension), order='F')


class FragmentPoses:
    """Batched centroids and proper rotations, with sparse collective rows."""

    def __init__(self, positions, groups):
        self.indices = np.concatenate(groups)
        self.counts = np.array([len(group) for group in groups])
        self.starts = np.r_[0, np.cumsum(self.counts)[:-1]]
        self.owner = np.repeat(np.arange(len(groups)), self.counts)
        self.centers = self._centers(positions)
        self.reference = positions[self.indices] - self.centers[self.owner]
        covariance = self._covariance(self.reference)
        inertia, axes = np.linalg.eigh(np.trace(covariance, axis1=1, axis2=2)[:, None, None] * np.eye(3) - covariance)
        self.rotatable = inertia > np.maximum(1e-12, inertia[:, -1, None] * 1e-8)
        self.axes = axes.transpose(0, 2, 1)
        self.radii = np.sqrt(np.maximum(0., inertia))
        rotational_rank = self.rotatable.sum(axis=1)
        self.nonlinear, self.linear = rotational_rank == 3, rotational_rank == 2

        offset = np.r_[0, np.cumsum(3 + rotational_rank)]
        translation_rows = offset[:-1, None] + np.arange(3)
        rotation_rows = offset[:-1, None] + 2 + np.cumsum(self.rotatable, axis=1)
        self.rows = np.concatenate((translation_rows, np.where(self.rotatable, rotation_rows, -1)), axis=1)
        self.row_count = int(offset[-1])

    def _centers(self, positions):
        return np.add.reduceat(positions[self.indices], self.starts, axis=0) / self.counts[:, None]

    def _covariance(self, current):
        return np.add.reduceat(self.reference[:, :, None] * current[:, None, :], self.starts, axis=0)

    def matrix(self, size, dense):
        owner = self.owner
        translations = (_TRANSLATE / np.sqrt(self.counts[owner]))[:, None, None] * np.eye(3)
        safe_radius = np.where(self.rotatable, self.radii, 1.)
        rotations = np.cross(self.axes[owner], self.reference[:, None, :]) * (_ROTATE / safe_radius[owner, :, None])
        derivatives = np.concatenate((translations, rotations), axis=1)
        rows = self.rows[owner]
        present = rows >= 0
        columns = self.indices[:, None] * 3 + np.arange(3)
        columns = np.broadcast_to(columns[:, None, :], derivatives.shape)[present]
        row_ids = np.repeat(rows[present], 3)
        values = derivatives[present].ravel()
        if dense:
            matrix = np.zeros((self.row_count, size))
            matrix[row_ids, columns.ravel()] = values
            return matrix
        return sparse.csr_matrix((values, (row_ids, columns.ravel())), shape=(self.row_count, size))

    def values(self, positions):
        centers = self._centers(positions)
        translation = (centers - self.centers) * (_TRANSLATE * np.sqrt(self.counts))[:, None]
        covariance = self._covariance(positions[self.indices] - centers[self.owner])
        rotation = np.zeros_like(centers)
        if np.any(self.linear):
            axis = self.axes[self.linear, 0]
            target = np.einsum('nji,nj->ni', covariance[self.linear], axis)
            target, _ = _unit(target)
            normal = np.cross(axis, target)
            sine = _length(normal)
            angle = np.arctan2(sine, _dot(axis, target))
            rotation[self.linear] = normal * (angle / np.where(sine > 1e-12, sine, 1.))[:, None]
        if np.any(self.nonlinear):
            left, _, right = np.linalg.svd(covariance[self.nonlinear])
            left[:, :, -1] *= np.linalg.det(left @ right)[:, None]
            rotation[self.nonlinear] = Rotation.from_matrix((left @ right).transpose(0, 2, 1)).as_rotvec()
        angles = _ROTATE * self.radii * _dot(self.axes, rotation[:, None, :])
        return np.concatenate((translation, angles), axis=1)[self.rows >= 0]


    def transpose(self, positions, weights):
        """Gradient of the weighted fragment pose in the reference chart."""
        coefficients = np.zeros(self.rows.shape)
        coefficients[self.rows >= 0] = weights
        result = coefficients[self.owner, :3] * (_TRANSLATE / np.sqrt(self.counts[self.owner]))[:, None]
        centered = positions[self.indices] - self._centers(positions)[self.owner]
        rotvec = np.zeros_like(self.centers)
        covariance = self._covariance(centered)
        if np.any(self.linear):
            axis = self.axes[self.linear, 0]
            target, _ = _unit(np.einsum('nji,nj->ni', covariance[self.linear], axis))
            normal = np.cross(axis, target)
            sine = _length(normal)
            angle = np.arctan2(sine, _dot(axis, target))
            rotvec[self.linear] = normal * (angle / np.where(sine > 1e-12, sine, 1.))[:, None]
        if np.any(self.nonlinear):
            left, _, right = np.linalg.svd(covariance[self.nonlinear])
            left[:, :, -1] *= np.linalg.det(left @ right)[:, None]
            rotvec[self.nonlinear] = Rotation.from_matrix((left @ right).transpose(0, 2, 1)).as_rotvec()
        rotation = Rotation.from_rotvec(rotvec)
        fitted = rotation[self.owner].apply(self.reference)
        outer = np.add.reduceat(fitted[:, :, None] * centered[:, None, :], self.starts, axis=0)
        stiffness = np.trace(outer, axis1=1, axis2=2)[:, None, None] * np.eye(3) - outer
        weight = _ROTATE * np.einsum('ij,ij,ijk->ik', coefficients[:, 3:], self.radii, self.axes)
        cross = np.cross(rotvec, weight)
        theta = np.linalg.norm(rotvec, axis=1)
        coefficient = np.full_like(theta, 1./12.)
        active = theta > 1.e-4
        coefficient[active] = (1.-.5*theta[active]/np.tan(.5*theta[active])) / theta[active]**2
        weight += .5*cross + coefficient[:, None]*np.cross(rotvec, cross)
        response = (np.linalg.pinv(stiffness.transpose(0, 2, 1), rcond=1.e-9) @ weight[:, :, None])[:, :, 0]
        result += np.cross(response[self.owner], fitted)
        gradient = np.zeros_like(positions)
        gradient[self.indices] = result
        return gradient


class TricChart:
    """Wilson rows and an SPD metric at the accepted geometry."""

    def __init__(self, positions, primitives, free, weights=None, damping=_DAMPING, *, lindh=False):
        bonds, angles, torsions, groups = primitives
        self.reference = positions.copy()
        self.bonds, self.free = bonds, free
        self.fragments = len(groups)
        self.pose = FragmentPoses(positions, groups) if len(groups) > 1 else None
        self.damping = damping
        size = positions.size
        dense = (len(free) <= _DENSE_FREE_LIMIT
                 and size * (len(bonds) + 2 * len(angles) + len(torsions) + 6 * len(groups)) <= _DENSE_ELEMENTS_LIMIT)
        bond_weight, angle_weight, twist_weight = weights if weights is not None else (1., 1., 1.)
        stretch, bend, twist = np.sqrt(_LINDH_STRENGTH) if lindh else (_STRETCH, _BEND, _TWIST)
        self.stretch = np.broadcast_to(stretch * np.sqrt(bond_weight), len(bonds))
        bend = np.broadcast_to(bend * np.sqrt(angle_weight), len(angles))
        twist = np.broadcast_to(twist * np.sqrt(twist_weight), len(torsions))

        direction, radii = _unit(positions[bonds[:, 0]] - positions[bonds[:, 1]])
        self.linear_step = min(.040, .035 * float(radii.min(initial=1.2)))
        blocks = [_rows(bonds, self.stretch[:, None, None] * np.stack((direction, -direction), axis=1))]
        left, right, lnorm, rnorm = _angle_vectors(positions, angles)
        sine = _length(_cross(left, right))
        # In a Lindh RFO chart the torsion derivatives grow as 1/sin(angle).
        # Use the two transverse bend components before a nearly straight
        # bond makes its torsion plane ill-conditioned.
        linear_sine = _RFO_LINEAR_SINE if lindh else _LINEAR_SINE
        active = sine > linear_sine
        self.angles, self.linear_angles = angles[active], angles[~active]
        cosine = _dot(left, right)
        dl = (cosine[active, None] * left[active] - right[active]) / (sine[active] * lnorm[active])[:, None]
        dr = (cosine[active, None] * right[active] - left[active]) / (sine[active] * rnorm[active])[:, None]
        self.bend, self.linear_bend = bend[active], np.repeat(bend[~active], 2)
        blocks.append(_rows(self.angles, self.bend[:, None, None] * np.stack((dl, -(dl + dr), dr), axis=1)))

        # Two linear bends remain differentiable at 180 degrees. Their
        # transverse axes stay fixed through this chart's back-transform.
        linear_left, linear_right = left[~active], right[~active]
        base = np.eye(3)[np.abs(linear_left).argmin(axis=1)]
        left_axis, _ = _unit(_cross(linear_left, base))
        self.bend_axes = np.stack((left_axis, _cross(linear_left, left_axis)), axis=1)
        self.bend_sign = np.where(cosine[~active] < 0., 1., -1.)
        dl = self._linear_component(linear_left) / lnorm[~active, None, None]
        dr = self._linear_component(linear_right) * (self.bend_sign / rnorm[~active])[:, None, None]
        derivatives = np.stack((dl, -(dl + dr), dr), axis=2).reshape(-1, 3, 3)
        blocks.append(_rows(np.repeat(self.linear_angles, 2, axis=0), self.linear_bend[:, None, None] * derivatives))

        a, b, c, middle, length, left_cross, right_cross = _torsion_vectors(positions, torsions)
        area_left, area_right = _length(left_cross), _length(right_cross)
        keep = ((area_left > linear_sine * length * _length(a))
                & (area_right > linear_sine * length * _length(c)))
        self.torsions = torsions[keep]
        d0 = -left_cross[keep] * (length[keep] / area_left[keep]**2)[:, None]
        d3 = right_cross[keep] * (length[keep] / area_right[keep]**2)[:, None]
        ab = _dot(a[keep], b[keep]) / length[keep]**2
        bc = _dot(b[keep], c[keep]) / length[keep]**2
        d1 = -(1. + ab[:, None]) * d0 + bc[:, None] * d3
        d2 = -(d0 + d1 + d3)
        self.twist = twist[keep]
        blocks.append(_rows(self.torsions, self.twist[:, None, None] * np.stack((d0, d1, d2, d3), axis=1)))
        local = _local_matrix(blocks, size, dense)
        rigid = (self.pose.matrix(size, dense) if self.pose is not None
                 else np.empty((0, size)) if dense else sparse.csr_matrix((0, size)))
        self.local, self.rigid = (local, rigid) if len(free) == size else (local[:, free], rigid[:, free])
        linear = self._linear_values(linear_left, linear_right)
        self.origin = (np.concatenate((self.stretch * radii, self.bend * np.arctan2(sine[active], cosine[active]),
                                       linear, self._twist_values(middle[keep], left_cross[keep], right_cross[keep]))),
                       np.zeros(rigid.shape[0]))
        self.solver = 'sparse'
        if dense:
            # Only the lower triangle is consumed by Cholesky. DSYRK forms the
            # symmetric Gram matrix directly without sparse conversions.
            gram = (_gram_from_rows(blocks, size, free) if len(free) >= _GRAM_SCATTER_START
                    else dsyrk(1., self.local.T, lower=1))
            if self.rigid.shape[0]:
                gram = dsyrk(1., self.rigid.T, beta=1., c=gram, lower=1, overwrite_c=1)
            gram.flat[::len(free) + 1] += damping
            try:
                self.factor = cho_factor(gram, lower=True, overwrite_a=True, check_finite=False)
            except np.linalg.LinAlgError:
                pass
            else:
                self.solver = 'dense'
                return
        self.local, self.rigid = sparse.csr_matrix(self.local), sparse.csr_matrix(self.rigid)
        self.local.eliminate_zeros()
        self.rigid.eliminate_zeros()
        # Avoid forming the dense R^T R blocks of distant atoms in large fragments.
        local_metric = self.local.T @ self.local + damping * sparse.eye(len(free), format='csc')
        system = sparse.bmat(((local_metric, self.rigid.T),
                              (self.rigid, -sparse.eye(self.rigid.shape[0]))), format='csc')
        try:
            self.factor = splu(system, permc_spec='MMD_AT_PLUS_A')
        except RuntimeError as error:
            raise TricError('Singular sparse TRIC metric') from error

    def _linear_component(self, unit):
        return self.bend_axes - _dot(self.bend_axes, unit[:, None, :])[:, :, None] * unit[:, None, :]

    def _linear_values(self, left, right):
        return self.linear_bend * _dot(self.bend_axes, (left + self.bend_sign[:, None] * right)[:, None, :]).ravel()

    def _twist_values(self, middle, left, right):
        return self.twist * np.arctan2(_dot(_cross(left, right), middle), _dot(left, right))

    def values(self, positions):
        bonds = self.bonds
        length = _length(positions[bonds[:, 0]] - positions[bonds[:, 1]])
        left, right, _, _ = _angle_vectors(positions, self.angles)
        angles = np.arctan2(_length(_cross(left, right)), _dot(left, right))
        left, right, _, _ = _angle_vectors(positions, self.linear_angles)
        _, _, _, middle, _, nleft, nright = _torsion_vectors(positions, self.torsions)
        return (np.concatenate((self.stretch * length, self.bend * angles, self._linear_values(left, right),
                                self._twist_values(middle, nleft, nright))),
                self.pose.values(positions) if self.pose is not None else self.origin[1])

    def wilson_transpose(self, positions, coefficients):
        """Contract fixed-chart primitive derivatives without refactoring the metric."""
        bonds = self.bonds
        direction, _ = _unit(positions[bonds[:, 0]] - positions[bonds[:, 1]])
        blocks = [(bonds, self.stretch[:, None, None] * np.stack((direction, -direction), axis=1))]

        left, right, lnorm, rnorm = _angle_vectors(positions, self.angles)
        sine = _length(_cross(left, right))
        cosine = _dot(left, right)
        dl = (cosine[:, None] * left - right) / (sine * lnorm)[:, None]
        dr = (cosine[:, None] * right - left) / (sine * rnorm)[:, None]
        blocks.append((self.angles, self.bend[:, None, None] * np.stack((dl, -(dl + dr), dr), axis=1)))

        left, right, lnorm, rnorm = _angle_vectors(positions, self.linear_angles)
        dl = self._linear_component(left) / lnorm[:, None, None]
        dr = self._linear_component(right) * (self.bend_sign / rnorm)[:, None, None]
        derivatives = np.stack((dl, -(dl + dr), dr), axis=2).reshape(-1, 3, 3)
        blocks.append((np.repeat(self.linear_angles, 2, axis=0), self.linear_bend[:, None, None] * derivatives))

        a, b, c, _, length, left_cross, right_cross = _torsion_vectors(positions, self.torsions)
        d0 = -left_cross * (length / _length(left_cross)**2)[:, None]
        d3 = right_cross * (length / _length(right_cross)**2)[:, None]
        d1 = -(1. + (_dot(a, b) / length**2)[:, None]) * d0 + (_dot(b, c) / length**2)[:, None] * d3
        d2 = -(d0 + d1 + d3)
        blocks.append((self.torsions, self.twist[:, None, None] * np.stack((d0, d1, d2, d3), axis=1)))

        gradient = np.zeros_like(positions)
        offset = 0
        for atoms, derivatives in blocks:
            end = offset + len(atoms)
            np.add.at(gradient, atoms, coefficients[offset:end, None, None] * derivatives)
            offset = end
        if self.pose is not None:
            gradient += self.pose.transpose(positions, coefficients[offset:])
        return gradient.ravel()[self.free]

    def solve(self, rhs):
        if self.solver == 'dense':
            result = cho_solve(self.factor, rhs, check_finite=False)
        else:
            extended = np.concatenate((rhs, np.zeros(self.rigid.shape[0]))) if self.rigid.shape[0] else rhs
            result = self.factor.solve(extended)[:len(self.free)]
        if not np.isfinite(result).all():
            raise TricError('Nonfinite TRIC displacement')
        return result

    def multiply(self, vector):
        return (self.local.T @ (self.local @ vector) + self.rigid.T @ (self.rigid @ vector)
                + self.damping * vector)

    def residual(self, cartesian, goal_local, goal_rigid):
        local, rigid = self.values(cartesian)
        residual = goal_local - (local - self.origin[0])
        if len(self.torsions):
            tail = residual[-len(self.torsions):] / self.twist
            residual[-len(self.torsions):] = self.twist * ((tail + np.pi) % (2. * np.pi) - np.pi)
        return residual, goal_rigid - (rigid - self.origin[1])


class SparseTric:
    def __init__(self, topology, space):
        self.space = space
        self.topology = topology
        self.chart = None
        self.bond_weights = None
        self.reused = False
        self.fmax = 0.
        self.cartesian_scale = HARTREE_EV / (70. * BOHR_ANGSTROM)
        self.chart_builds = self.chart_reuses = self.cartesian_steps = 0

    def prepare(self, gradient, cartesian_scale):
        self.fmax = float(_length(gradient).max())
        self.cartesian_scale = cartesian_scale

    def inverse(self, positions, gradient):
        weights, distortion = self.topology.metric(positions, self.fmax)
        self.reused = False
        if distortion == 1.:
            self.chart = None
            self.cartesian_steps += 1
            return self.cartesian_scale * gradient
        damping = _DAMPING + 35. * distortion
        chart = self.chart
        # This is a local inverse used to seed the Cartesian secants. Keep it
        # only inside the small neighbourhood of an exact factorization and
        # rebuild on meaningful changes to bond weights or damping.
        if (chart is not None and chart.solver == 'dense'
                and abs(damping - chart.damping) <= .10 * chart.damping
                and np.max(np.abs(weights[0] - self.bond_weights), initial=0.) <= .025
                and _length(positions - chart.reference).max() <= min(.145, 4. * chart.linear_step)):
            self.reused = True
            self.chart_reuses += 1
        else:
            try:
                chart = self.chart = TricChart(positions, self.topology.primitives, self.space.free, weights, damping)
            except np.linalg.LinAlgError as error:
                raise TricError('TRIC fragment geometry could not be factorized') from error
            self.bond_weights = weights[0]
            self.chart_builds += 1
        result = distortion * self.cartesian_scale * gradient
        rhs = gradient.ravel()[chart.free] * (HARTREE_EV / BOHR_ANGSTROM)
        result.ravel()[chart.free] += (1. - distortion) * chart.solve(rhs)
        return result

    def evidence(self):
        return dict(factorizations=self.chart_builds, reusedFactorizations=self.chart_reuses,
                    protectedCartesianSteps=self.cartesian_steps)

    def retract(self, space, before, proposal, maximum):
        try:
            return self._retract(space, before, proposal, maximum)
        except np.linalg.LinAlgError as error:
            raise TricError('TRIC fragment rotation could not be evaluated') from error

    def _retract(self, space, before, proposal, maximum):
        chart = self.chart
        trial = bounded_move(space, before, proposal, maximum)
        move = trial - before
        if chart is None or self.reused or _length(move).max() <= chart.linear_step:
            return trial
        target = move.ravel()[chart.free]
        goal_local = chart.local @ target
        goal_rigid = chart.rigid @ target
        residual, pose_residual = chart.residual(trial, goal_local, goal_rigid)
        error = np.linalg.norm(residual) + np.linalg.norm(pose_residual)
        tolerance = .025 * (np.linalg.norm(goal_local) + np.linalg.norm(goal_rigid)) + 1e-7
        for _ in range(2):
            if error <= tolerance:
                break
            rhs = chart.local.T @ residual + chart.rigid.T @ pose_residual
            rhs += chart.damping * (target - (trial - before).ravel()[chart.free])
            correction = chart.solve(rhs)
            if np.max(np.abs(correction), initial=0.) < 1e-7:
                break
            displacement = np.zeros_like(trial)
            displacement.ravel()[chart.free] = correction
            updated = bounded_move(space, before, trial + space.project_vector(trial, displacement), maximum)
            new_residual, new_pose_residual = chart.residual(updated, goal_local, goal_rigid)
            new_error = np.linalg.norm(new_residual) + np.linalg.norm(new_pose_residual)
            if new_error >= error:
                break
            trial, error = updated, new_error
            residual, pose_residual = new_residual, new_pose_residual
        return trial
