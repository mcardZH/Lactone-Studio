"""Coordinate-only inference adapted from Orb Models 0.7.

Upstream copyright 2024 Orbital Materials, Inc. (Apache-2.0).
See licenses/NET-RUNTIME-NOTICE.md for the bundled license and source.
"""

from contextlib import contextmanager
from importlib.metadata import version
import math
from pes_net_cuda_failure import WarpCudaUnavailable, is_cuda_context_lost


@contextmanager
def deterministic_reductions(torch):
    """Keep the optional OrbMol energy/force path reproducible on its worker."""
    enabled = torch.are_deterministic_algorithms_enabled()
    warn_only = torch.is_deterministic_algorithms_warn_only_enabled()
    torch.use_deterministic_algorithms(True)
    try:
        yield
    finally:
        torch.use_deterministic_algorithms(enabled, warn_only=warn_only)


@contextmanager
def replace_attributes(replacements):
    """Scope vendor hooks to the broker's exclusive evaluation call."""
    previous = []
    try:
        for owner, name, value in replacements:
            previous.append((owner, name, name in vars(owner), getattr(owner, name)))
            setattr(owner, name, value)
        yield
    finally:
        for owner, name, had_attribute, value in reversed(previous):
            if had_attribute:
                setattr(owner, name, value)
            else:
                delattr(owner, name)


def gpu_neighbor_jit_unavailable(error):
    message = str(error).lower()
    if 'out of memory' in message or is_cuda_context_lost(error):
        return False
    return (isinstance(error, WarpCudaUnavailable) or type(error).__module__ == 'warp._src.codegen'
            or message.startswith('cuda kernel build failed with error code ')
            or 'no kernel image is available' in message
            or 'unsupported toolchain' in message)


def with_orb_neighbor_fallback(calc, run):
    """Retry only the neighbor implementation, keeping the model and device fixed."""
    try:
        return run()
    except Exception as error:
        if (not str(calc.device).startswith('cuda') or calc.edge_method == 'knn_brute_force'
                or not gpu_neighbor_jit_unavailable(error)):
            raise
        calc.edge_method = 'knn_brute_force'
        calc.reset()
        return run()


def orb_neighbor_options(device, emulated=False):
    if emulated:
        return dict(edge_method='knn_brute_force')
    if str(device).startswith('cuda'):
        from pes_net_cuda_failure import require_warp_cuda

        try:
            require_warp_cuda(device)
        except WarpCudaUnavailable:
            return dict(edge_method='knn_brute_force')
    return {}


def predict_orb_batch(calc, structures, model, torch, *, gradient=True, details=None):
    """Build one ORB-v3 GPU graph batch and retain the vendor's conservative E/G."""
    import numpy as np
    from orb_models.forcefield.forcefield_adapter import ForcefieldAtomsAdapter
    from orb_models.forcefield.models.conservative_regressor import ConservativeForcefieldRegressor
    from pes_net_periodic import orb_precision

    if (not gradient or model != 'orb-v3-omat' or len(structures) < 2
            or version('orb-models') != '0.7.0' or torch.device(calc.device).type != 'cuda'
            or type(calc.adapter) is not ForcefieldAtomsAdapter or calc.edge_method not in (None, 'knn_alchemi')
            or type(calc.model) is not ConservativeForcefieldRegressor or calc.model.training
            or calc.model.has_stress or calc.model.coulomb_module is not None):
        raise NotImplementedError('This ORB configuration uses the existing individual or batched E/G.')
    from pes_net_cuda_failure import require_warp_cuda
    require_warp_cuda(calc.device)
    first = structures[0]
    if not len(first) or any(
        not np.array_equal(first.numbers, atoms.numbers) or not atoms.pbc.all() for atoms in structures
    ):
        raise NotImplementedError('ORB batches require the same atoms and valid model periodicity.')

    with orb_precision(), torch.enable_grad():
        try:
            batch = calc.adapter.from_ase_atoms_list(
                structures, max_num_neighbors=calc.max_num_neighbors,
                edge_method='knn_alchemi', device=calc.device,
                output_dtype=torch.float32, graph_construction_dtype=torch.float32,
            )
        except Exception as exc:
            if not gpu_neighbor_jit_unavailable(exc):
                raise
            raise NotImplementedError('The original ORB evaluator owns this GPU graph fallback.') from exc
        neighbor_cap = calc.max_num_neighbors or calc.adapter.max_num_neighbors
        if neighbor_cap > 0 and torch.any(torch.bincount(batch.senders) >= neighbor_cap).item():
            # At the cap, tied distances can select a different image when the
            # neighbor slots were generated in parallel rather than per graph.
            raise NotImplementedError('Use the original ORB graph at its neighbor cap.')
        prediction = calc.model.predict(batch)
    energies = prediction[calc.model.energy_name].detach().cpu().numpy().astype(float).reshape(len(structures))
    gradients = -prediction[calc.model.grad_forces_name].detach().cpu().numpy().astype(float)
    if details is not None:
        details.update(netModelBatchRows=len(structures), netNeighborMode='orb-cuda-batch', precision='float32-highest')
    return zip(energies, gradients.reshape(len(structures), len(first), 3))


class OrbEnergyForce:
    def __init__(self, torch, calc, model, atom_count):
        from pes_net_cuda_failure import require_warp_cuda
        if torch.device(calc.device).type == 'cuda' and not (
                model == 'orbmol-v2' and calc.edge_method == 'knn_brute_force'):
            require_warp_cuda(calc.device)
        from orb_models.common.atoms.batch.graph_batch import AtomGraphs
        from orb_models.common.models import nn_util, segment_ops
        from orb_models.forcefield.models import coulomb_module, forcefield_heads

        self.torch = torch
        self.calc = calc
        self.graph_type = AtomGraphs
        self.charge_energy_type = forcefield_heads.ChargeConditionedEnergyHead
        self.molecular = model == 'orbmol-v2'
        self.pairs = None
        self.atom_count = atom_count
        self.pair_source = coulomb_module._fully_connected_senders_receivers
        self.segment_ops = segment_ops
        self.replacements = [(segment_ops, 'aggregate_nodes', self.aggregate_nodes)]
        if self.molecular:
            self.replacements += [
                (nn_util.ChargeSpinConditioner, 'forward', self.condition),
                (forcefield_heads.LatentChargeHead, 'forward', self.charges),
                (forcefield_heads.LatentSpinHead, 'forward', self.spins),
            ]

    def prepare(self, atoms):
        calc = self.calc
        batch = calc.adapter.from_ase_atoms(
            atoms=atoms, max_num_neighbors=calc.max_num_neighbors,
            edge_method=calc.edge_method, half_supercell=calc.half_supercell,
            device=calc.device,
        ).to(calc.device)
        # The brute-force adapter already emits stable, distance-ordered
        # molecular edges. Reordering them changes the vendor's FP32 sum.
        if (self.molecular and not atoms.pbc.any() and calc.edge_method != 'knn_brute_force'
                and self.torch.are_deterministic_algorithms_enabled()):
            self._order_molecular_edges(batch)
        return vars(batch)

    def _order_molecular_edges(self, batch):
        # The CUDA neighbor builder can return the same edges in a different
        # order. Fix their order before deterministic Torch reductions.
        order = (batch.senders * self.atom_count + batch.receivers).argsort()
        batch.senders = batch.senders[order]
        batch.receivers = batch.receivers[order]
        batch.edge_features = {key: value[order] for key, value in batch.edge_features.items()}
        batch.edge_targets = {key: value[order] for key, value in batch.edge_targets.items()}

    def aggregate_nodes(self, tensor, n_node, reduction='mean'):
        ops = self.segment_ops
        count = len(n_node)
        segments = self.torch.arange(count, device=tensor.device).repeat_interleave(
            n_node, output_size=tensor.shape[0])
        if reduction == 'sum':
            return ops.segment_sum(tensor, segments, count)
        if reduction == 'mean':
            return ops.scatter_mean(tensor, segments, n_node, dim=0, dim_size=count)
        if reduction == 'max':
            return ops.segment_max(tensor, segments, count)
        raise ValueError(f'Unsupported ORB reduction {reduction!r}')

    @staticmethod
    def condition(head, batch):
        import torch

        features = batch.system_features
        combined = torch.cat((head.charge_embedding(features['total_charge']),
                              head.spin_embedding(features['spin_multiplicity'])), dim=-1)
        nodes = combined[batch.node_batch_index] if head.emits_node_embs else None
        edges = combined[batch._get_per_edge_graph_indices()] if head.emits_edge_embs else None
        return nodes, edges

    @staticmethod
    def _balance(values, total, batch):
        from orb_models.common.models.segment_ops import aggregate_nodes

        graph_indices = batch.node_batch_index
        values = values - aggregate_nodes(values, batch.n_node, reduction='mean')[graph_indices]
        if total is not None:
            shift = total.to(dtype=values.dtype) / batch.n_node.to(dtype=values.dtype)
            values = values + shift.unsqueeze(-1)[graph_indices]
        return values

    @staticmethod
    def charges(head, node_features, batch):
        values = head.mlp(node_features)
        if head.enforce_total_charge:
            values = OrbEnergyForce._balance(values, batch.system_features.get('total_charge'), batch)
        return values * head.charge_scale

    @staticmethod
    def spins(head, node_features, batch):
        values = head.mlp(node_features)
        if head.enforce_spin_constraint:
            mult = batch.system_features.get('spin_multiplicity')
            values = OrbEnergyForce._balance(values, None if mult is None else mult - 1, batch)
        return values

    def molecular_coulomb(self, module, charges, batch):
        """The vendor's ordered direct sum with only its atom-pair indices cached."""
        torch = self.torch
        positions = batch.node_features['positions']
        senders, receivers = self.pairs
        distance = torch.norm(positions[senders] - positions[receivers], dim=-1)
        charges = charges.squeeze(-1)
        energy = charges[senders] * charges[receivers]
        sigma = module.direct_coulomb_erf_damping_sigma
        if sigma is not None:
            energy = energy * torch.special.erf(distance / (sigma * math.sqrt(2.0)))
        energy = energy / distance
        # Ordered senders already are the per-atom segment indices.
        per_atom = self.segment_ops.segment_sum(energy, senders, self.atom_count)
        per_system = self.segment_ops.segment_sum(per_atom, batch.node_batch_index, 1)
        return 0.5 * module.coulomb_constant * per_system

    def __call__(self, features):
        return self._forward(features, energy_only=False)

    def energy(self, features):
        return self._forward(features, energy_only=True)

    def _batch(self, features):
        batch = object.__new__(self.graph_type)
        vars(batch).update(features)
        batch.edge_features = dict(batch.edge_features)
        batch.system_features = dict(batch.system_features)
        return batch

    def reference(self, features, *, energy_only):
        # Use the vendor's complete inference on the same physical edges.
        # Rebuilding neighbors here can change summation order independently.
        model = self.calc.model
        with self.torch.enable_grad():
            result = model.predict(self._batch(features))
        energy = result[model.energy_name].detach()
        if energy_only:
            return energy
        return energy, result[model.grad_forces_name].detach()

    def _forward(self, features, *, energy_only):
        torch = self.torch
        model = self.calc.model
        batch = self._batch(features)
        if model.coulomb_module is not None and self.pairs is None:
            count = torch.tensor([self.atom_count], device=self.calc.device)
            self.pairs = self.pair_source(count, count.device)

        with torch.set_grad_enabled(not energy_only), replace_attributes(self.replacements):
            vectors, _, _ = batch.compute_differentiable_edge_vectors(
                use_stress_displacement=False, use_rotation=False)
            batch.edge_features['vectors'] = vectors
            nodes = model.model(batch)['node_features']
            charges = model.heads['latent_charges'](nodes, batch) if 'latent_charges' in model.heads else None
            spins = model.heads['latent_spins'](nodes, batch) if 'latent_spins' in model.heads else None
            energy_head = model.heads[model.energy_name]
            if isinstance(energy_head, self.charge_energy_type):
                energy = energy_head(nodes, batch, per_atom_charges=charges, per_atom_spins=spins)
            else:
                energy = energy_head(nodes, batch)
            if model.pair_repulsion:
                energy = energy + model.pair_repulsion_fn(batch)['energy']
            if model.coulomb_module is not None:
                energy = energy + self.molecular_coulomb(model.coulomb_module, charges, batch)

            if not energy_only:
                gradient, = torch.autograd.grad(energy, batch.node_features['positions'],
                                                grad_outputs=torch.ones_like(energy))
            energy = energy_head.absolute_energy(energy, batch, fp64=True)
        if energy_only:
            return energy.detach()
        return energy.detach(), -gradient.detach()
