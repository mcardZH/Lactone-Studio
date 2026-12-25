"""Stable-identity internal coordinates and exact Cartesian constraint spaces."""

import math
import re

import numpy as np


class CoordinateError(ValueError):
    code = 'PES_COORDINATE_INVALID'


def require(condition, message):
    if not condition:
        raise CoordinateError(message)


def wrap_degrees(delta):
    return (delta + 180.0) % 360.0 - 180.0


def _dot3(a, b):
    return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]


def _cross3(a, b):
    return (a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0])


def _local_primitive(kind, points):
    """Wilson row on two to four atoms, before scattering into Cartesian space."""
    first, center = points[:2]
    a = tuple(x-y for x, y in zip(first, center))
    if kind == 'B':
        distance = math.sqrt(_dot3(a, a))
        require(distance > 1e-10, 'Coincident coordinate endpoints')
        left = tuple(x/distance for x in a)
        return distance, (left, tuple(-x for x in left))

    b = tuple(x-y for x, y in zip(points[2], center))
    length = math.sqrt(_dot3(b, b))
    require(length > 1e-10, 'Coincident coordinate endpoints')
    axis = tuple(x/length for x in b)
    if kind == 'A':
        length_a = math.sqrt(_dot3(a, a))
        require(length_a > 1e-10, 'Coincident coordinate endpoints')
        unit = tuple(x/length_a for x in a)
        cosine = _dot3(unit, axis)
        require(abs(cosine) < 1 - 1e-12, 'Linear bond angle has singular derivatives')
        scale = math.degrees(1.) / math.sqrt(1. - cosine*cosine)
        scale_a, scale_b = scale/length_a, scale/length
        left = tuple((cosine*u-v)*scale_a for u, v in zip(unit, axis))
        right = tuple((cosine*v-u)*scale_b for u, v in zip(unit, axis))
        return math.degrees(math.acos(cosine)), (left, tuple(-x-y for x, y in zip(left, right)), right)

    c = tuple(x-y for x, y in zip(points[3], points[2]))
    av, cw = _dot3(a, axis), _dot3(c, axis)
    v = tuple(x-av*u for x, u in zip(a, axis))
    w = tuple(x-cw*u for x, u in zip(c, axis))
    v2, w2 = _dot3(v, v), _dot3(w, w)
    require(v2*w2 > 1e-24, 'Linear or coincident dihedral plane')
    normal = _cross3(axis, v)
    value = math.degrees(math.atan2(_dot3(normal, w), _dot3(v, w)))
    # Central-axis motion contributes its two axial lever arms.
    scale_v, scale_w = -math.degrees(1.)/v2, math.degrees(1.)/w2
    left = tuple(x*scale_v for x in normal)
    right = tuple(x*scale_w for x in _cross3(axis, w))
    arm_v, arm_w = av/length-1., cw/length
    middle = tuple(arm_v*x + arm_w*y for x, y in zip(left, right))
    return value, (left, middle, tuple(-x-y-z for x, y, z in zip(left, middle, right)), right)


def primitive(positions, kind, indices, offsets=None):
    """Return a B/A/D value in Å or degrees and its full Cartesian derivative."""
    points = np.asarray(positions, dtype=float)
    indices = list(indices)
    local = points[indices]
    if offsets is not None:
        local += offsets
    value, rows = _local_primitive(kind, local.tolist())
    gradient = np.zeros_like(points)
    if len(set(indices)) == len(indices):
        gradient[indices] = rows
    else:
        # Different periodic images may name the same physical atom.
        np.add.at(gradient, indices, rows)
    return value, gradient


_NORMALIZE = str.maketrans({'×': '*', '÷': '/', '−': '-', '＋': '+', '（': '(', '）': ')'})
_TOKEN = re.compile(r'\s*(\{[^{}\r\n]+\}|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-]?\d+)?|[^\W\d]\w*|[()+*/-])')
_ARITY = {'B': 2, 'A': 3, 'D': 4}
_DIMENSION = {'B': (1, 0), 'A': (0, 1), 'D': (0, 1)}


def unit_name(dimension):
    units = []
    for symbol, exponent in zip(('angstrom', 'degree'), dimension):
        if exponent:
            units.append(symbol if exponent == 1 else f'{symbol}^{exponent}')
    return '*'.join(units) or 'dimensionless'


class CoordinateSet:
    def __init__(self, atom_ids, definitions=(), *, geometry=None):
        self.indices = {atom_id: index for index, atom_id in enumerate(atom_ids)}
        self.definitions = {}
        self.names = {}
        self.offsets = {}
        self.geometry = geometry
        for row in definitions:
            identity, kind = row.get('id'), row.get('type')
            name = row.get('name', identity)
            require(isinstance(identity, str) and identity, 'Coordinate IDs must be nonempty')
            require(isinstance(name, str) and name, 'Coordinate names must be nonempty')
            indices, offsets = self.resolve_endpoints(row)
            definition = (kind, indices)
            require(identity not in self.definitions or (self.definitions[identity] == definition
                    and np.array_equal(self.offsets.get(identity), offsets)),
                    f'Coordinate ID {identity!r} has conflicting definitions')
            self.definitions[identity] = definition
            if offsets is not None:
                self.offsets[identity] = offsets
            self.names.setdefault(name, set()).add(identity)

    def resolve_endpoints(self, row):
        kind, atoms = row.get('type'), row.get('atomIds')
        require(kind in _ARITY and isinstance(atoms, (list, tuple)) and len(atoms) == _ARITY[kind],
                'The coordinate has the wrong number of ordered atoms')
        require(all(isinstance(atom_id, str) and atom_id in self.indices for atom_id in atoms),
                f'Invalid or missing atom in coordinate {row.get("id", "")}')
        indices = tuple(self.indices[atom_id] for atom_id in atoms)
        images = row.get('images')
        if images is None:
            require(len(set(indices)) == len(indices), 'Repeated atoms require distinct lattice images')
            return indices, None
        try:
            shifts = np.asarray(images)
        except ValueError as error:
            raise CoordinateError('Lattice images must be integer triples') from error
        require(shifts.shape == (len(indices), 3) and shifts.dtype.kind in 'iu',
                'Lattice images must be integer triples')
        endpoints = {(index, *image) for index, image in zip(indices, shifts)}
        require(len(endpoints) == len(indices), 'Duplicate coordinate image endpoint')
        if self.geometry is None:
            require(not np.any(shifts), 'Lattice images require a periodic cell')
            return indices, None
        try:
            return indices, self.geometry.cartesian_offsets(shifts, len(indices))
        except ValueError as error:
            raise CoordinateError(str(error)) from error

    def compile(self, expression, reference=None):
        require(isinstance(expression, str) and bool(expression.strip()), 'Coordinate expression is empty')
        expression = expression.strip()
        # Direct IDs can contain punctuation, and labels can contain spaces.
        if expression in self.definitions or expression in self.names:
            identity = self.resolve_reference(expression)
            compiled = CoordinateExpression(('ref', identity), _DIMENSION[self.definitions[identity][0]],
                                            self.definitions, offsets=self.offsets)
        else:
            compiled = self._parse(expression.translate(_NORMALIZE))
        return compiled.rebase(reference) if reference is not None else compiled

    def resolve_reference(self, token):
        if token.startswith('{') and token.endswith('}'):
            return token[1:-1]
        if token in self.definitions or token not in self.names:
            return token
        identities = self.names[token]
        require(len(identities) == 1, f'Ambiguous coordinate name {token!r}; use its stable ID')
        return next(iter(identities))

    def _parse(self, expression):
        tokens = []
        offset = 0
        while offset < len(expression):
            match = _TOKEN.match(expression, offset)
            require(match is not None, f'Invalid coordinate expression near {expression[offset:offset + 20]!r}')
            tokens.append(match[1])
            offset = match.end()
        tokens = iter(tokens)
        current = next(tokens, None)

        def consume():
            nonlocal current
            token, current = current, next(tokens, None)
            return token

        def operand():
            token = consume()
            require(token is not None, 'Incomplete coordinate expression')
            if token == '(':
                node, dim = binary(0)
                require(consume() == ')', 'Unbalanced coordinate expression parentheses')
                return node, dim
            if token in ('+', '-'):
                node, dim = operand()
                return (('neg', node) if token == '-' else node), dim
            if token[0].isdigit() or token[0] == '.':
                value = float(token)
                require(math.isfinite(value), 'Nonfinite coordinate expression constant')
                return ('number', value), (0, 0)
            identity = self.resolve_reference(token)
            require(identity in self.definitions, f'Missing coordinate reference {token!r}')
            return ('ref', identity), _DIMENSION[self.definitions[identity][0]]

        def binary(minimum_precedence):
            node, dimension = operand()
            precedence = {'+': 0, '-': 0, '*': 1, '/': 1}
            while current in precedence and precedence[current] >= minimum_precedence:
                operator = consume()
                right, other_dimension = binary(precedence[operator] + 1)
                if operator in ('+', '-'):
                    require(dimension == other_dimension, 'Coordinate addition/subtraction requires compatible units')
                else:
                    sign = 1 if operator == '*' else -1
                    dimension = tuple(a + sign * b for a, b in zip(dimension, other_dimension))
                node = (operator, node, right)
            return node, dimension

        try:
            root, dimension = binary(0)
        except RecursionError as error:
            raise CoordinateError('Coordinate expression nesting exceeds available recursion') from error
        require(current is None, 'Unexpected text after coordinate expression')
        return CoordinateExpression(root, dimension, self.definitions, offsets=self.offsets)


class CoordinateExpression:
    def __init__(self, root, dimension, definitions, anchors=None, *, offsets=None):
        self.root, self.dimension, self.definitions = root, dimension, definitions
        self.anchors = anchors or {}
        self.offsets = offsets or {}
        self._sella_adapter = None

    @property
    def unit(self):
        return unit_name(self.dimension)

    @property
    def periodic(self):
        return self.root[0] == 'ref' and self.definitions[self.root[1]][0] == 'D'

    def _evaluate(self, positions):
        observations = {}

        def evaluate(node):
            operation = node[0]
            if operation == 'ref':
                identity = node[1]
                if identity not in observations:
                    kind, indices = self.definitions[identity]
                    value, gradient = primitive(positions, kind, indices, self.offsets.get(identity))
                    if kind == 'D' and identity in self.anchors:
                        anchor = self.anchors[identity]
                        value = anchor + wrap_degrees(value - anchor)
                    observations[identity] = value, gradient
                return observations[identity]
            if operation == 'number':
                return node[1], np.zeros_like(positions, dtype=float)
            left, dl = evaluate(node[1])
            if operation == 'neg':
                return -left, -dl
            right, dr = evaluate(node[2])
            if operation == '+':
                return left + right, dl + dr
            if operation == '-':
                return left - right, dl - dr
            if operation == '*':
                return left * right, right * dl + left * dr
            require(right != 0.0, 'Coordinate expression division by zero')
            return left / right, (dl - (left / right) * dr) / right

        value, gradient = evaluate(self.root)
        require(np.isfinite(value) and np.isfinite(gradient).all(), 'Nonfinite coordinate expression value/derivative')
        return float(value), gradient, observations

    def value_gradient(self, positions):
        return self._evaluate(positions)[:2]

    def value(self, positions):
        return self.value_gradient(positions)[0]

    def gradient(self, positions):
        return self.value_gradient(positions)[1]

    def rebase(self, positions):
        _, _, observations = self._evaluate(positions)
        anchors = {key: value for key, (value, _) in observations.items() if self.definitions[key][0] == 'D'}
        rebased = CoordinateExpression(self.root, self.dimension, self.definitions, anchors, offsets=self.offsets)
        rebased._sella_adapter = self._sella_adapter
        return rebased

    def sella_coordinate(self):
        """A native custom coordinate with exact AD gradient and curvature.

        The function returns the same Å/degree/combined value as this expression.
        Each number is normalized by one of its own source units (not a mixed
        Å/radian sum). Anchors are runtime values, so adjacent points reuse the
        same compiled expression without freezing a previous torsion branch.
        """
        import jax.numpy as jnp
        from sella.internal import make_internal

        if self._sella_adapter is None:
            references = set()

            def collect(node):
                if node[0] == 'ref':
                    references.add(node[1])
                elif node[0] != 'number':
                    collect(node[1])
                    if node[0] != 'neg':
                        collect(node[2])
            collect(self.root)
            indices = sorted({index for identity in references for index in self.definitions[identity][1]})
            local = {index: position for position, index in enumerate(indices)}
            definitions = {identity: (self.definitions[identity][0],
                                      tuple(local[index] for index in self.definitions[identity][1]))
                           for identity in references}
            dihedrals = sorted(identity for identity in references if definitions[identity][0] == 'D')
            anchor_index = {identity: index for index, identity in enumerate(dihedrals)}
            root = self.root

            def value(points, anchors):
                observed = {}

                def evaluate(node):
                    operation = node[0]
                    if operation == 'ref':
                        identity = node[1]
                        if identity not in observed:
                            kind, atoms = definitions[identity]
                            p = points[jnp.array(atoms)]
                            if identity in self.offsets:
                                p += self.offsets[identity]
                            a = p[0] - p[1]
                            if kind == 'B':
                                current = jnp.linalg.norm(a)
                            else:
                                b = p[2] - p[1]
                                axis = b / jnp.linalg.norm(b)
                                if kind == 'A':
                                    current = jnp.arccos(jnp.clip(jnp.dot(a / jnp.linalg.norm(a), axis), -1., 1.)) * 180. / jnp.pi
                                else:
                                    c = p[3] - p[2]
                                    v = a - jnp.dot(a, axis) * axis
                                    w = c - jnp.dot(c, axis) * axis
                                    current = jnp.arctan2(jnp.dot(jnp.cross(axis, v), w), jnp.dot(v, w)) * 180. / jnp.pi
                                    anchor = anchors[anchor_index[identity]]
                                    current = anchor + jnp.mod(current - anchor + 180., 360.) - 180.
                            observed[identity] = current
                        return observed[identity]
                    if operation == 'number':
                        return jnp.asarray(node[1], dtype=jnp.float64)
                    left = evaluate(node[1])
                    if operation == 'neg':
                        return -left
                    right = evaluate(node[2])
                    if operation == '+':
                        return left + right
                    if operation == '-':
                        return left - right
                    if operation == '*':
                        return left * right
                    return left / right
                return evaluate(root)

            native = make_internal('EsCoordinateExpression', value, len(indices))
            self._sella_adapter = native, tuple(indices), tuple(dihedrals)
        native, indices, dihedrals = self._sella_adapter
        result = native(indices)
        result.kwargs['anchors'] = np.array([self.anchors.get(identity, 0.) for identity in dihedrals])
        return result


class ConstraintSpace:
    """Holonomic equalities. Fixed coordinates are eliminated exactly."""

    def __init__(self, reference, atom_ids, definitions=None, *, equations=(), geometry=None):
        self.reference = np.asarray(reference, dtype=float).copy()
        self.atom_ids = tuple(atom_ids)
        definitions = definitions or {}
        self.geometry = geometry
        coordinates = CoordinateSet(atom_ids, geometry=geometry)
        frozen = set(definitions.get('frozenAtomIds', ()))
        require(frozen.issubset(coordinates.indices), 'Frozen atom is missing from the source frame')
        self.frozen = np.array([atom_id in frozen for atom_id in atom_ids], dtype=bool)
        self.free = np.flatnonzero(np.repeat(~self.frozen, 3))
        self.equations = list(equations)
        for row in definitions.get('coordinates', ()):
            kind, identity = row['type'], row['id']
            indices, offsets = coordinates.resolve_endpoints(row)
            expression = CoordinateExpression(('ref', identity), _DIMENSION[kind], {identity: (kind, indices)},
                                              offsets={identity: offsets} if offsets is not None else None)
            target = float(row['value'])
            require(np.isfinite(target), f'Constraint {identity} has a nonfinite target')
            require(kind != 'B' or target > 0, f'Constraint {identity} requires a positive distance')
            require(kind != 'A' or 0 < target < 180, f'Constraint {identity} requires a nonlinear angle')
            self.equations.append((identity, expression, target))
        for row in definitions.get('centroids', ()):
            indices = [coordinates.indices[atom_id] for atom_id in row['atomIds']]
            require(indices and len(set(indices)) == len(indices), 'Centroid requires distinct atoms')
            target = np.asarray(row.get('value', self.reference[indices].mean(axis=0)), dtype=float)
            require(target.shape == (3,) and np.isfinite(target).all(), 'Invalid centroid target')
            for component in range(3):
                expression = CentroidComponent(indices, component)
                self.equations.append((f'{row["id"]}:{component}', expression, float(target[component])))
        self.definition_ids = tuple(row[0] for row in self.equations)

    def with_equations(self, equations, *, reuse_point_geometry=False):
        space = _ScanPointConstraintSpace if reuse_point_geometry else ConstraintSpace
        return space(self.reference, self.atom_ids, {'frozenAtomIds': [
            atom_id for atom_id, fixed in zip(self.atom_ids, self.frozen) if fixed
        ]}, equations=[*self.equations, *equations], geometry=self.geometry)

    def expand(self, free_positions):
        result = self.reference.ravel().copy()
        result[self.free] = free_positions
        return result.reshape(self.reference.shape)

    def equations_at(self, positions):
        residual, derivatives = [], []
        for _, expression, target in self.equations:
            value, gradient = expression.value_gradient(positions)
            delta = value - target
            residual.append(wrap_degrees(delta) if expression.periodic else delta)
            derivatives.append(gradient.ravel())
        return np.array(residual, dtype=float), np.asarray(derivatives, dtype=float).reshape(len(residual), self.reference.size)

    def residuals(self, positions):
        return dict(zip(self.definition_ids, map(float, self.equations_at(positions)[0])))

    def tangent(self, positions):
        """Return Cartesian orthonormal tangent columns, including frozen zeros."""
        _, derivative = self.equations_at(positions)
        jacobian = derivative[:, self.free]
        if jacobian.size:
            _, singular_values, vt = np.linalg.svd(jacobian, full_matrices=True)
            basis = vt[self._rank(jacobian, singular_values):].T
        else:
            basis = np.eye(len(self.free))
        result = np.zeros((self.reference.size, basis.shape[1]))
        result[self.free] = basis
        return result

    @staticmethod
    def _rank(jacobian, singular_values):
        threshold = max(jacobian.shape) * np.finfo(float).eps * max(1., singular_values[0])
        return int(np.count_nonzero(singular_values > threshold))

    def _projection_basis(self, positions):
        return self._row_basis(self.equations_at(positions)[1])

    def _row_basis(self, derivative):
        jacobian = derivative[:, self.free]
        _, singular_values, vt = np.linalg.svd(jacobian, full_matrices=False)
        return vt[:self._rank(jacobian, singular_values)]

    def project_vector(self, positions, vector, *, return_dof=False):
        """Project through the small row space without a dense Cartesian basis."""
        vector = np.asarray(vector, dtype=float)
        projected = vector.ravel()[self.free]
        rank = 0
        if self.equations and len(self.free):
            row_basis = self._projection_basis(positions)
            rank = len(row_basis)
            projected -= row_basis.T @ (row_basis @ projected)
        result = np.zeros(vector.shape, dtype=float)
        result.ravel()[self.free] = projected
        return (result, len(self.free) - rank) if return_dof else result

    def project(self, positions, *, tolerance=1e-8):
        """Retract a trial geometry onto the manifold using damped Newton steps."""
        trial = self.expand(np.asarray(positions, dtype=float).ravel()[self.free])
        if not self.equations:
            return trial
        for _ in range(100):
            residual, derivative = self.equations_at(trial)
            if np.max(np.abs(residual)) <= tolerance:
                return trial
            jacobian = derivative[:, self.free]
            norms = np.linalg.norm(jacobian, axis=1)
            require(not np.any((norms <= 1e-12) & (np.abs(residual) > tolerance)),
                    'A global equality has no movable degree of freedom')
            scale = np.where(norms > 1e-12, norms, 1.)
            correction = np.linalg.lstsq(jacobian / scale[:, None], -residual / scale, rcond=None)[0]
            error = np.linalg.norm(residual / scale)
            for factor in (1., .5, .25, .125, .0625, .03125):
                candidate = self.expand(trial.ravel()[self.free] + factor * correction)
                try:
                    updated, _ = self.equations_at(candidate)
                except CoordinateError:
                    continue
                if np.linalg.norm(updated / scale) < error:
                    trial = candidate
                    break
            else:
                break
        raise CoordinateError(f'Could not satisfy coordinate constraints: {self.residuals(trial)}')

    def require_variable(self, expression, positions):
        gradient = expression.gradient(positions)
        variation = np.linalg.norm(self.project_vector(positions, gradient))
        require(variation > 1e-10 * max(1.0, np.linalg.norm(gradient)),
                f'Coordinate is fixed by frozen atoms or constraints {self.definition_ids}')


class _ScanPointConstraintSpace(ConstraintSpace):
    """Reuse exact equation data and row space for one geometry in one SCAN point."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._point_positions = self._point_equations = self._point_row_basis = None
        self._local_rows = []
        locations = {}
        for _, expression, target in self.equations:
            if (type(expression) is not CoordinateExpression or expression.root[0] != 'ref'
                    or expression.anchors or expression.offsets):
                self._local_rows.clear()
                break
            kind, indices = expression.definitions[expression.root[1]]
            if len(set(indices)) != len(indices):
                self._local_rows.clear()
                break
            local = tuple(locations.setdefault(index, len(locations)) for index in indices)
            self._local_rows.append((kind, list(indices), local, target))
        self._local_sites = np.fromiter(locations, dtype=int)

    def _primitive_equations(self, positions):
        # All these rows are direct, unwrapped atom references. Gather their
        # shared atoms once; scatter each local Wilson row into its own slice.
        points = positions[self._local_sites].tolist()
        residual = np.empty(len(self._local_rows))
        derivative = np.zeros((len(residual), *positions.shape))
        for i, (kind, indices, local, target) in enumerate(self._local_rows):
            value, components = _local_primitive(kind, [points[j] for j in local])
            delta = value-target
            residual[i] = wrap_degrees(delta) if kind == 'D' else delta
            derivative[i, indices] = components
        require(np.isfinite(residual).all() and np.isfinite(derivative).all(),
                'Nonfinite coordinate expression value/derivative')
        return residual, derivative.reshape(len(residual), positions.size)

    def equations_at(self, positions):
        current = np.ascontiguousarray(positions)
        previous = self._point_positions
        if (previous is None or previous.dtype != current.dtype
                or not np.array_equal(previous.view(np.uint8), current.view(np.uint8))):
            equations = self._primitive_equations(current) if self._local_rows else super().equations_at(positions)
            for values in equations:
                values.flags.writeable = False
            self._point_positions = current.copy()
            self._point_equations = equations
            self._point_row_basis = None
        return self._point_equations

    def _projection_basis(self, positions):
        _, derivative = self.equations_at(positions)
        if self._point_row_basis is None:
            self._point_row_basis = self._row_basis(derivative)
        return self._point_row_basis


class CentroidComponent:
    periodic = False

    def __init__(self, indices, component):
        self.indices, self.component = indices, component

    def value_gradient(self, positions):
        gradient = np.zeros_like(positions, dtype=float)
        gradient[self.indices, self.component] = 1 / len(self.indices)
        return float(positions[self.indices, self.component].mean()), gradient
