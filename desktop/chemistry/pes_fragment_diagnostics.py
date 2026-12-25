"""Nonperiodic OPT endpoint geometry evidence, independent of the solver."""

import numpy as np


# Screening distances in Å, not bond or binding-energy criteria. A group
# initially in contact must be isolated even at twice the contact radius.
_CONTACT = 4.0
_ISOLATION = 8.0
_MAX_PAIRS = 1_000_000


def _pairs(xyz, cutoff):
    from scipy.spatial import cKDTree

    tree = cKDTree(xyz)
    # Bound optional workspace even for collapsed geometries.
    if (len(xyz) * (len(xyz) - 1) // 2 > _MAX_PAIRS
            and tree.count_neighbors(tree, cutoff) > len(xyz) + 2 * _MAX_PAIRS):
        return None
    return tree.query_pairs(cutoff, output_type='ndarray')


def _separation(atoms, before, after):
    from ase.data import atomic_numbers, covalent_radii
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree

    n = len(atoms)
    pairs = _pairs(after, _ISOLATION)
    if pairs is None:
        return None
    graph = coo_matrix((np.ones(len(pairs), dtype=bool), pairs.T), shape=(n, n))
    components, labels = connected_components(graph, directed=False)
    if components < 2:
        return None
    contacts = _pairs(before, _CONTACT)
    if contacts is None:
        return None
    # Compare the same partition at both endpoints, including all atoms on
    # either side. A distant COM or change of nearest partner is not evidence.
    cross = contacts[labels[contacts[:, 0]] != labels[contacts[:, 1]]]
    if not len(cross):
        return None
    gaps = np.linalg.norm(before[cross[:, 0]] - before[cross[:, 1]], axis=1)
    a, b = labels[cross[gaps.argmin()]]
    sizes = np.bincount(labels)
    group = labels == (a if sizes[a] <= sizes[b] else b)
    final_gap = cKDTree(after[~group]).query(after[group])[0].min()
    # Same radii convention as TRIC's inferred geometric graph; neither
    # geometry nor the optional preview bonds prove a chemical bond order.
    radii = covalent_radii[[atomic_numbers[atom['element']] for atom in atoms]]
    boundary = group[cross[:, 0]] != group[cross[:, 1]]
    lost = np.any(gaps[boundary] < 1.25 * radii[cross[boundary]].sum(axis=1))
    first = int(np.flatnonzero(group)[0])
    return dict(kind='lost-connectivity' if lost else 'separated-fragments',
                initialGapAngstrom=float(gaps.min()), finalGapAngstrom=float(final_gap),
                representativeAtomId=atoms[first]['id'], fragmentAtomCount=int(group.sum()))


def annotate_separation(request, result):
    """Inspect the retained OPT series once, after any relay rollback/merge."""
    frames = result.get('frames') or ()
    if (request.get('operation') != 'opt' or result.get('status') != 'completed'
            or request.get('parameters', {}).get('batchFinalOnly') or len(frames) < 2
            or not frames[-1].get('converged') or not frames[-1].get('id')):
        return result
    structure = request['structure']
    atoms = structure['atoms']
    if len(atoms) < 2 or any((structure.get('cell') or {}).get('pbc', ())):
        return result
    try:
        before = np.asarray(frames[0]['positions'], dtype=float)
        after = np.asarray(frames[-1]['positions'], dtype=float)
        if (before.shape != (len(atoms), 3) or after.shape != before.shape
                or not np.isfinite(before).all() or not np.isfinite(after).all()):
            return result
        # If all displacements are small after removing translation, no pair
        # can cross the gap. Skip both neighbor searches in the common case.
        shift = after - before
        shift -= shift.mean(axis=0)
        if np.max(np.einsum('ij,ij->i', shift, shift)) <= ((_ISOLATION - _CONTACT) / 2) ** 2:
            return result
        ids = [atom['id'] for atom in atoms]
        if not all(isinstance(i, str) and i for i in ids) or len(set(ids)) != len(ids):
            return result
        evidence = _separation(atoms, before, after)
    except (KeyError, ValueError, TypeError, OverflowError, MemoryError):
        # Optional geometry metadata must not invalidate an accepted result.
        return result
    if evidence:
        result['provenance']['fragmentSeparation'] = dict(frameId=frames[-1]['id'], **evidence)
    return result
