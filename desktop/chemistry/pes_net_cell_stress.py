"""Cell-aware NET stress calls through the application-owned broker."""

import numpy as np

from pes_net_arena import D3Overlay, PetStress
from pes_net_dispersion import BOHR_ANGSTROM, HARTREE_EV, SimpleDftd3
from pes_net_protocol import CELL_NET, valid_slab_cell


PET = frozenset(('pet-mad-1.6-xs', 'pet-mad-1.6-s'))


class CellStressLayout:
    def __init__(self, broker, calculator, model, cutoffs):
        self.broker = broker
        self.calculator = calculator
        self.pet = PetStress(calculator) if model in PET and broker.device == 'cuda' else None
        self.precision = 'float32' if model in PET else 'float64'
        self.d3 = None
        if cutoffs is not None:
            runtime = broker.dispersion_runtimes.get('cpu')
            if runtime is None:
                runtime = broker.dispersion_runtimes['cpu'] = SimpleDftd3(broker.root, broker.chemistry_root)
            self.d3 = D3Overlay(runtime, cutoffs)

    def close(self):
        if self.pet is not None:
            self.pet.close()
        if self.d3 is not None:
            self.d3.close()

    def evaluate(self, atoms):
        pending = self.broker.dispersion_lane.submit(self.d3.evaluate, atoms, True, True) if self.d3 else None
        try:
            if self.pet is not None:
                energy, force, stress, _ = self.pet.evaluate(atoms, forces=True, stress=True, use_graph=False)
            else:
                from ase.calculators.calculator import all_changes

                keys = ['energy', 'forces', 'stress']
                if self.precision == 'float32':
                    keys.append('energies')
                self.calculator.calculate(atoms, keys, all_changes)
                energy = (np.sum(self.calculator.results['energies'], dtype=np.float64)
                          if self.precision == 'float32' else self.calculator.results['energy'])
                force = self.calculator.results['forces']
                stress = atoms_stress(self.calculator)
        finally:
            correction = pending.result() if pending is not None else None
        correction_data = None
        if correction is not None:
            de, df, ds = correction
            stress = stress + ds
            correction_data = (float(de) / HARTREE_EV, -df * BOHR_ANGSTROM / HARTREE_EV,
                               dict(self.d3.cutoffs.identity(), library=self.d3.api.library,
                                    libraryVersion=self.d3.api.version, device='cpu'))
        return energy, -force, stress, correction_data


def atoms_stress(calculator):
    from ase.stress import voigt_6_to_full_3x3_stress

    stress = np.asarray(calculator.results['stress'])
    return voigt_6_to_full_3x3_stress(stress) if stress.shape == (6,) else stress


def evaluate_cell_stress(broker, session, order, cutoffs, check, mark_start):
    packet = session.packet
    model, atoms, cell = packet['model'], session.atoms, session.cell_stress
    if (order != 1 or model not in CELL_NET or not atoms.pbc.all() or packet.get('solvation')
            or not np.isfinite(cell).all() or np.linalg.slogdet(cell)[0] == 0):
        raise ValueError('变晶优化需要受支持的周期模型与有效晶胞。')
    if not all(packet['cell']['pbc']) and not valid_slab_cell(model, packet['cell'], packet.get('slabCellOpt'), cell):
        raise ValueError('二维变晶候选改变了真空轴或违反面内约束。')
    if session.cell_stress_layout is None:
        calculator = broker.calculator(model, packet['weightSha256'], stress=model not in PET)
        session.cell_stress_layout = CellStressLayout(broker, calculator, model, cutoffs)
    layout = session.cell_stress_layout
    atoms.set_cell(cell, scale_atoms=False)
    if broker.torch.get_num_threads() != packet['threads']:
        broker.torch.set_num_threads(packet['threads'])
    with broker.model_context():
        mark_start()
        energy, gradient, stress, correction = layout.evaluate(atoms)
    check()
    if np.shape(stress) != (3, 3) or not np.isfinite(stress).all():
        raise ValueError('NET 未返回有效的解析应力。')
    return broker.pack_prediction(packet, energy, gradient, None,
                                  dict(precision=layout.precision, stressEvAng3=stress.tolist(),
                                       energyGradientMode='cell-stress'), correction)
