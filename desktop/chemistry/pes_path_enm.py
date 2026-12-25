"""Flat-bottom pair networks for geometric path initialization."""

import numpy as np
from ase.data import covalent_radii

from pes_coordinates import CoordinateError


def pair_vectors(space, positions, left, right):
    vectors = positions[left] - positions[right]
    return vectors if space.geometry is None else space.geometry.minimum_image(vectors)[0]


def _pair_direction(vectors, distances, fallback):
    return np.divide(vectors, distances[:, None], out=fallback.copy(),
                     where=distances[:, None] > 1e-12)


def _two_loop(gradient, history):
    direction = gradient.ravel().copy()
    coefficients = []
    for s, y, sy in reversed(history):
        coefficient = float(s @ direction) / sy
        coefficients.append(coefficient)
        direction -= coefficient * y
    if history:
        _, y, sy = history[-1]
        direction *= np.clip(sy / (y @ y), .02, 2.)
    for (s, y, sy), coefficient in zip(history, reversed(coefficients)):
        direction += s * (coefficient - float(y @ direction) / sy)
    return -direction.reshape(gradient.shape)


def _relax(space, start, objective, iterations, check):
    x = space.project(start)
    value, g = objective(x)
    history = []
    for iteration in range(iterations):
        check()
        if np.max(np.abs(g)) <= 0.002:
            return x, iteration
        proposal = space.project_vector(x, _two_loop(g, history))
        length = np.max(np.linalg.norm(proposal, axis=1))
        if not length:
            break
        proposal *= min(1., .15 / length)
        for trial in range(12):
            try:
                y = space.project(x + proposal * (.5 ** trial))
            except CoordinateError:
                continue
            delta = y - x
            descent = np.vdot(g, delta)
            if descent >= 0:
                continue
            energy, gradient = objective(y)
            if energy <= value + 1e-4 * descent:
                break
        else:
            break
        s = space.project_vector(y, delta).ravel()
        dy = (gradient - space.project_vector(y, g)).ravel()
        sy = float(s @ dy)
        if sy > 1e-12 * np.linalg.norm(s) * np.linalg.norm(dy):
            history = (history + [(s, dy, sy)])[-6:]
        x, value, g = y, energy, gradient
    return x, iteration + 1


def build_elastic_path(first, last, count, space, numbers, *, correlated=True,
                       max_iterations=45, check_cancelled=lambda: None):
    """Build a projected fixed-cell path without asking for a physical energy."""
    if count < 2 or max_iterations < 1:
        raise ValueError('Invalid elastic path bead or iteration count')
    first, last = np.asarray(first), np.asarray(last)
    left, right = np.triu_indices(len(first), 1)
    mobile = ~(space.frozen[left] & space.frozen[right])
    left, right = left[mobile], right[mobile]
    ref0, ref1 = (pair_vectors(space, xyz, left, right) for xyz in (first, last))
    d0, d1 = np.linalg.norm(ref0, axis=1), np.linalg.norm(ref1, axis=1)
    middle = np.linalg.norm(pair_vectors(space, .5 * (first + last), left, right), axis=1)
    # Nearby pairs at either anchor or along their linear approach define the
    # network. A distant unchanged spectator cannot influence the local path.
    run = np.array([pair_vectors(space, (1-t)*first+t*last, left, right) for t in (.25,.75)])
    near = np.minimum.reduce((d0, d1, middle, *np.linalg.norm(run, axis=-1))) <= 4.5
    left, right, ref0, ref1, d0, d1 = (item[near] for item in (left, right, ref0, ref1, d0, d1))
    radii = covalent_radii[numbers[left]] + covalent_radii[numbers[right]]
    inner, outer = np.minimum(d0, d1), np.maximum(d0, d1)
    cut = 1.22 * radii
    repulsion = .72 * radii
    breaking = (d0 < cut) & (d1 > cut) & (d1-d0>.12)
    forming = (d1 < cut) & (d0 > cut) & (d0-d1>.12)
    reacting = forming | breaking
    stiffness = np.where(inner < cut, 1., .18)
    change = d1 - d0
    ref = np.where((d0 > 1e-12)[:,None], ref0, ref1)
    refnorm = np.linalg.norm(ref, axis=1)
    fallback = np.column_stack((np.ones(len(left)), np.zeros((len(left), 2))))
    fallback = _pair_direction(ref, refnorm, fallback)
    images, work, collision_beads = [first.copy()], 0, 0

    for progress in np.linspace(0., 1., count)[1:-1]:
        def objective(x):
            vectors = pair_vectors(space, x, left, right)
            length = np.linalg.norm(vectors, axis=1)
            flat = length - np.clip(length, inner, outer)
            compressed = np.minimum(length-repulsion, 0.)
            value = .5 * np.sum(stiffness * flat**2 + 4. * compressed**2)
            derivative = stiffness * flat + 4. * compressed
            if correlated and breaking.any() and forming.any():
                fraction = (length[reacting] - d0[reacting]) / change[reacting]
                labels = breaking[reacting]
                imbalance = float(np.mean(fraction[labels]) - np.mean(fraction[~labels]))
                weights = np.where(labels, 1. / np.count_nonzero(labels), -1. / np.count_nonzero(~labels))
                value += .5 * imbalance**2 + .02 * np.mean((fraction-progress)**2)
                derivative[reacting] += (imbalance * weights + .04 * (fraction-progress)/len(fraction)) / change[reacting]
            forces = _pair_direction(vectors, length, fallback) * derivative[:,None]
            gradient = np.column_stack([
                np.bincount(left, weights=axis, minlength=len(x)) -
                np.bincount(right, weights=axis, minlength=len(x)) for axis in forces.T
            ])
            return float(value), space.project_vector(x, gradient)

        image, iterations = _relax(space, (1-progress)*first+progress*last, objective,
                                   max_iterations, check_cancelled)
        images.append(image)
        work += iterations
        lengths = np.linalg.norm(pair_vectors(space, image, left, right), axis=1)
        collision_beads += int(np.any(lengths < repulsion - 1e-6))
    images.append(last.copy())
    return images, dict(geometryIterations=work, breakingPairs=int(breaking.sum()),
                        formingPairs=int(forming.sum()), compressedInteriorBeads=collision_beads,
                        physicalEvaluations=0, networkPairs=len(left))
