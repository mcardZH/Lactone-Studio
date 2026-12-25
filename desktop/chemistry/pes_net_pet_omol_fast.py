"""Conditioned molecular PET using the existing resident FastPet kernels."""

from types import MethodType
import math

import numpy as np
import torch

from pes_net_cuda_failure import require_warp_cuda, raise_if_cuda_context_lost
from pes_net_pet import PetLayout
from pes_net_pet_fast import (
    FastPet, FastPetGeometry, _with_bindings, _zero_sync_cartesian_forward,
    warp_adaptive_cutoffs_solver,
)


def _conditioned_backend(scripted, energy_key):
    from metatrain.pet.modules.backend import PETBackend
    from metatrain.pet.modules.structures import compute_batch_tensors

    fields = (
        "cutoff", "cutoff_function", "cutoff_width", "num_neighbors_adaptive",
        "adaptive_cutoff_method", "d_pet", "d_node", "d_head", "d_feedforward",
        "num_heads", "num_gnn_layers", "num_attention_layers", "normalization",
        "activation", "attention_temperature", "transformer_type", "featurizer_type",
    )
    condition = scripted.system_conditioning
    if condition is None or scripted.nl_is_strict:
        raise ValueError("The checkpoint does not have the supported conditioned PET layout")
    hypers = {name:getattr(scripted,name) for name in fields}
    hypers.update(long_range={"enable":False}, system_conditioning=True,
                   max_charge=condition.max_charge, max_spin_multiplicity=condition.max_spin_multiplicity)
    species = [i for i,value in enumerate(scripted.species_to_species_index.cpu().tolist()) if value>=0]
    backend = PETBackend(hypers,species)
    state = scripted.state_dict()
    prefix = f"node_last_layers.{energy_key}.0."
    sizes = {key.removeprefix(prefix).removesuffix(".weight"):[weight.shape[0]]
             for key,weight in state.items() if key.startswith(prefix) and key.endswith(".weight")}
    if not sizes:
        raise ValueError("No conservative conditioned PET energy head")
    backend.add_output(energy_key,sizes)
    backend.load_state_dict({key:state[key] for key in backend.state_dict()},strict=True,assign=True)
    backend.eval().requires_grad_(False)
    preprocess = _with_bindings(compute_batch_tensors,get_adaptive_cutoffs_solver=warp_adaptive_cutoffs_solver)
    backend.preprocess = MethodType(_with_bindings(PETBackend.preprocess,compute_batch_tensors=preprocess),backend)
    for layer in backend.gnn_layers:
        layer.forward = MethodType(_zero_sync_cartesian_forward,layer)
    return backend


def electronic_state(atoms):
    """Read the exact keys and defaults used by the upstream ASE evaluator."""
    values=(atoms.info.get("charge",0),atoms.info.get("spin_multiplicity",atoms.info.get("spin",1)))
    if any(not np.isfinite(v) or int(v)!=v for v in values):
        raise ValueError("PET-OMol charge and multiplicity must be integers")
    return tuple(map(int,values))


class PetOmolEvaluator(FastPet):
    """One resident capture pool for one immutable total charge and multiplicity."""

    def __init__(self, calculator, atoms, *, memory_budget=None):
        from metatensor.torch import load_buffer
        from metatrain.composition import CompositionModel

        base=calculator._base_calculator
        self.device,self.dtype=base._device,base._dtype
        if self.device.type!="cuda" or self.dtype!=torch.float32:
            raise ValueError("Conditioned FastPet requires resident CUDA FP32 tensors")
        require_warp_cuda(self.device)
        exported=base._model.module
        self.model=getattr(exported,"model",exported)
        self.energy_key=base._energy_key
        if self.model.long_range or self.model.system_conditioning is None:
            raise ValueError("Conditioned FastPet requires the short-range model")
        self.neighbor_cutoff=float(self.model.requested_neighbor_lists()[0].cutoff)
        scale=load_buffer(self.model.scaler.energy_scaler_buffer.cpu()).block().values
        if scale.numel()!=1 or scale.dtype!=torch.float64:
            raise ValueError("Missing FP64 model scale")
        self.scale=float(scale.item())
        if not math.isfinite(self.scale) or self.scale<=0:
            raise ValueError("Invalid model scale")
        self.composition=tuple(module for module in self.model.additive_models if self.energy_key in module.outputs)
        if any(type(module) is not CompositionModel and getattr(module,"original_name",None)!="CompositionModel"
               for module in self.composition):
            raise ValueError("Cannot cache geometry-dependent additive energies")
        self.backend=_conditioned_backend(self.model.backend,self.energy_key)
        self.state=electronic_state(atoms)
        charge,multiplicity=self.state
        mask=self.backend.system_conditioning
        if abs(charge)>mask.max_charge or not 1<=multiplicity<=mask.max_spin_multiplicity:
            raise ValueError("Electronic state is outside the fitted embedding range")
        self.charge=torch.tensor([charge],dtype=torch.long,device=self.device)
        self.multiplicity=torch.tensor([multiplicity],dtype=torch.long,device=self.device)
        self.memory_budget=memory_budget
        self.graph=None
        self.graph_idle=False
        self.failed_capture=None
        self.graph_captures=0
        self.layout_consumers=0
        self.capture_stream=None
        self.capture_footprint=None

    def geometry(self, atoms):
        if atoms.pbc.any() or electronic_state(atoms)!=self.state:
            raise ValueError("Geometry must remain molecular with its original electronic state")
        return FastPetGeometry(self,atoms)

    def atomic_energies(self, features, cell, systems):
        conditioned = dict(features, charge=self.charge, spin_multiplicity=self.multiplicity, system_indices=systems)
        nodes, edges=self.backend.calculate_features(conditioned)
        atomic,_,_=self.backend.predict(nodes,edges,conditioned,cell,systems,[self.energy_key])
        return atomic[self.energy_key]


class PetOmolLayout(PetLayout):
    """Hold conditioned graph bindings for an individual molecular request."""

    def __init__(self, atoms):
        super().__init__(atoms)
        self.accelerated = None
        self.fallback = None

    def identity(self):
        return {**super().identity(), "electronicStateMode": "charge-multiplicity"}

    def evaluate(self, calculator, positions, gradient):
        if calculator._base_calculator._device.type == "cuda" and self.fallback is None:
            try:
                if self.accelerated is None:
                    self.accelerated = PetOmolEvaluator(calculator, self.atoms,
                        memory_budget=getattr(calculator, "_es_pet_memory_budget", None))
                if self.fast_geometry is None:
                    self.fast_geometry = self.accelerated.geometry(self.atoms)
                energy, derivative, details = self.fast_geometry.evaluate(positions, gradient,
                    use_graph=len(self.atoms) <= 220)
                return energy, derivative, {**self.identity(), **details}
            except (AttributeError, ImportError, KeyError, OverflowError, RuntimeError, TypeError, ValueError) as error:
                raise_if_cuda_context_lost(error)
                self.fallback = type(error).__name__
                self.close()
                self.accelerated = None
        energy, derivative, details = self.evaluate_ase(calculator, positions, gradient)
        return energy, derivative, {**details, **({"petFallback": self.fallback} if self.fallback else {})}
