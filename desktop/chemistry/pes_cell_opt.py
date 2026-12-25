"""Variable-cell enthalpy optimization with exact lattice and atomic constraints.

Cells have row lattice vectors in Å, forces are eV/Å, and the evaluator returns
Cauchy stress in eV/Å³ (positive in tension). This module owns no model or IO.
"""

from dataclasses import dataclass
from time import monotonic

import numpy as np


GPA_PER_EV_ANG3 = 160.2176634
_SHEAR_AXES = ((1, 2), (0, 2), (0, 1))
_SYMMETRIC_BASIS = np.stack(
    [np.diag(np.eye(3)[k]) for k in range(3)]
    + [(np.outer(np.eye(3)[i], np.eye(3)[j]) + np.outer(np.eye(3)[j], np.eye(3)[i]))
       / np.sqrt(2) for i, j in _SHEAR_AXES]
)


class CellDomainError(ValueError):
    """Trial cell lies outside the admissible strain chart."""


def lattice_parameters(cell):
    """Lengths and angles ordered a, b, c, alpha, beta, gamma."""
    lengths = np.linalg.norm(cell, axis=1)
    directions = cell / lengths[:, None]
    angles = [np.rad2deg(np.arctan2(np.linalg.norm(np.cross(directions[i], directions[j])),
                                   np.dot(directions[i], directions[j]))) for i, j in _SHEAR_AXES]
    return np.array([*lengths, *angles])


def _symmetric_exponential(strain):
    """Fréchet derivative of exp(S) on symmetric directions, including equal eigenvalues."""
    values, vectors = np.linalg.eigh(strain)
    exponential = np.exp(values)
    gap = (values[:, None] - values[None, :]) / 2
    sinhc = np.ones_like(gap)
    np.divide(np.sinh(gap), gap, out=sinhc, where=gap != 0)
    divided = np.exp((values[:, None] + values[None, :]) / 2) * sinhc
    derivative = vectors @ ((vectors.T @ _SYMMETRIC_BASIS @ vectors) * divided) @ vectors.T
    return (vectors * exponential) @ vectors.T, derivative


def _boolean3(values, name):
    if len(values) != 3 or any(not isinstance(value, (bool, np.bool_)) for value in values):
        raise ValueError(f"{name} must contain three boolean flags")
    return np.asarray(values, dtype=bool)


def infer_vacuum_axis(cell, positions=None, pbc=None):
    """Select the declared open direction or the largest empty interplanar gap."""
    if pbc is not None:
        open_axes = np.flatnonzero(~_boolean3(pbc, "pbc"))
        if len(open_axes) == 1:
            return int(open_axes[0])
    inverse = np.linalg.inv(cell)
    heights = 1. / np.linalg.norm(inverse, axis=0)
    if positions is None:
        return int(np.argmax(heights))
    xyz = np.asarray(positions, dtype=float)
    if xyz.ndim != 2 or xyz.shape[1] != 3 or not len(xyz) or not np.isfinite(xyz).all():
        raise ValueError("Vacuum detection requires finite atomic positions")
    fractional = np.sort(np.mod(xyz @ inverse,1.),axis=0)
    gaps = np.diff(np.r_[fractional, fractional[:1]+1.],axis=0)
    return int(np.argmax(np.max(gaps, axis=0) * heights))

class CellChart:
    """Rotation-free lattice chart with exact constraints in lattice parameters."""

    def __init__(self, cell, mode="full", *, fix_axes=(False,)*3, fix_angles=(False,)*3, vacuum_axis=None,
                 positions=None, pbc=None):
        self.reference = np.array(cell, dtype=float, copy=True)
        if self.reference.shape != (3, 3) or not np.isfinite(self.reference).all():
            raise CellDomainError("Invalid reference cell")
        self.volume0 = float(np.linalg.det(self.reference))
        if abs(self.volume0) < 1e-9:
            raise CellDomainError("Singular reference cell")
        self.parameters0 = lattice_parameters(self.reference)
        self.reference_angles = np.deg2rad(self.parameters0[3:])
        self.scale = float(np.sqrt(abs(self.volume0)/5))
        self.mode = mode
        self.vacuum_axis = None
        self.order = [0, 1, 2]
        if mode == "full":
            self.active = np.arange(6)
            return
        if mode == "isotropic":
            self.active = np.array([0])
            return
        axes = _boolean3(fix_axes, "fix_axes")
        angles = _boolean3(fix_angles, "fix_angles")
        if mode == "lengths_only":
            angles[:] = True
        elif mode == "slab_inplane":
            self.vacuum_axis = infer_vacuum_axis(self.reference, positions, pbc) if vacuum_axis is None else vacuum_axis
            if self.vacuum_axis not in (0, 1, 2):
                raise ValueError("Invalid vacuum axis")
            axes[self.vacuum_axis] = True
            angles[:] = [self.vacuum_axis in ij for ij in _SHEAR_AXES]
            self.order = [self.vacuum_axis, *(i for i in range(3) if i != self.vacuum_axis)]
        elif mode != "custom":
            raise ValueError(f"Unknown cell mode {mode}")
        self.active = np.flatnonzero(~np.r_[axes, angles])
        ordered = self.reference[self.order]
        self.orientation = np.linalg.solve(np.linalg.cholesky(ordered @ ordered.T), ordered)

    @property
    def size(self):
        return self.active.size

    def evaluate(self, variables):
        scaled = np.asarray(variables, dtype=float) / self.scale
        if scaled.shape != (self.size,) or not np.isfinite(scaled).all() or np.max(np.abs(scaled), initial=0) > 4.:
            raise CellDomainError("Invalid or excessive cell deformation")
        if self.mode == "full":
            stretch, derivative = _symmetric_exponential(np.tensordot(scaled, _SYMMETRIC_BASIS, axes=1))
            cell, derivatives = self.reference @ stretch, self.reference @ derivative
        elif self.mode == "isotropic":
            cell = np.exp(scaled[0]) * self.reference
            derivatives = cell[None]
        elif self.mode == "lengths_only":
            values = np.zeros(3)
            values[self.active] = scaled
            cell = np.exp(values[:, None]) * self.reference
            derivatives = np.zeros((self.size, 3, 3))
            derivatives[np.arange(self.size), self.active] = cell[self.active]
        else:
            cell, derivatives = self._lattice_chart(scaled)
        volume_ratio = np.linalg.det(cell) / self.volume0
        angles = lattice_parameters(cell)[3:]
        if not .3 <= volume_ratio <= 3. or np.min(angles) < 15. or np.max(angles) > 165.:
            raise CellDomainError("Cell volume or shear outside the protected range")
        if np.linalg.cond(cell) >= 1e4:
            raise CellDomainError("Cell nearly singular")
        return cell, derivatives / self.scale

    def _lattice_chart(self, variables):
        params = np.zeros(6)
        params[self.active] = variables
        lengths = self.parameters0[:3] * np.exp(params[:3])
        angles = self.reference_angles + params[3:]
        if np.min(angles) <= 0 or np.max(angles) >= np.pi:
            raise CellDomainError("Invalid lattice angle")
        gram = np.diag(lengths**2)
        gram_jacobian = np.zeros((6, 3, 3))
        for k, (i, j) in enumerate(_SHEAR_AXES):
            value = lengths[i]*lengths[j]*np.cos(angles[k])
            gram[i,j] = gram[j,i] = value
            derivative = -lengths[i]*lengths[j]*np.sin(angles[k])
            gram_jacobian[3+k,i,j] = gram_jacobian[3+k,j,i] = derivative
        for axis in range(3):
            gram_jacobian[axis,axis,:] += gram[axis,:]
            gram_jacobian[axis,:,axis] += gram[:,axis]
        order = self.order
        inverse_order = np.argsort(order)
        try:
            chol = np.linalg.cholesky(gram[np.ix_(order,order)])
        except np.linalg.LinAlgError as exc:
            raise CellDomainError("Metric lost positive definiteness") from exc
        inverse = np.linalg.inv(chol)
        differential = inverse @ gram_jacobian[self.active][:,order][:,:,order] @ inverse.T
        lower = np.tril(differential,-1) + .5*differential*np.eye(3)
        cell = (chol @ self.orientation)[inverse_order]
        derivatives = (chol @ lower @ self.orientation)[:,inverse_order]
        if self.vacuum_axis is not None:
            cell[self.vacuum_axis] = self.reference[self.vacuum_axis]
            derivatives[:,self.vacuum_axis] = 0.
        return cell, derivatives


@dataclass(frozen=True)
class CellPoint:
    energy_ev: float
    enthalpy_ev: float
    fmax_ev_ang: float
    smax_gpa: float
    pressure_gpa: float
    volume_ang3: float
    cell_vectors: list
    lattice_params: list
    positions_ang: list


class CellProblem:
    """Joint chart in reference-cell Cartesian positions and independent strain coordinates."""

    def __init__(self, positions, chart, evaluate, *, frozen=(), target_pressure_gpa=0., atom_ids=None, frozen_atom_ids=(), origin=None):
        self.origin = np.zeros(3) if origin is None else np.asarray(origin, dtype=float)
        if self.origin.shape != (3,) or not np.isfinite(self.origin).all():
            raise ValueError('Invalid cell origin')
        self.reference = np.array(positions, dtype=float, copy=True) - self.origin
        if self.reference.ndim != 2 or self.reference.shape[1] != 3 or not np.isfinite(self.reference).all():
            raise ValueError("Invalid reference positions")
        self.chart = chart
        self.evaluate = evaluate
        mask = np.ones(len(self.reference), dtype=bool)
        by_id = {}
        if atom_ids is not None:
            ids = tuple(atom_ids)
            if len(ids) != len(mask) or len(set(ids)) != len(ids):
                raise ValueError("Atom IDs must uniquely describe the reference snapshot")
            by_id = {atom_id:index for index,atom_id in enumerate(ids)}
        try:
            frozen_by_id = tuple(by_id[atom_id] for atom_id in frozen_atom_ids)
        except KeyError as exc:
            raise ValueError("Unknown frozen atom ID") from exc
        for index in (*frozen,*frozen_by_id):
            if not isinstance(index, (int, np.integer)) or not 0 <= index < len(mask):
                raise ValueError("Invalid frozen atom index")
            mask[index] = False
        self.mobile = mask
        self.atom_width = 3 * np.count_nonzero(mask)
        self.initial = np.r_[self.reference[mask].ravel(),np.zeros(chart.size)]
        self.inverse0 = np.linalg.inv(chart.reference)
        self.pressure = float(target_pressure_gpa) / GPA_PER_EV_ANG3
        if not np.isfinite(self.pressure):
            raise ValueError("Nonfinite target pressure")

    def __call__(self, coordinates):
        q = self.reference.copy()
        q[self.mobile] = coordinates[:self.atom_width].reshape(-1,3)
        cell, differential = self.chart.evaluate(coordinates[self.atom_width:])
        transform = self.inverse0 @ cell
        positions = q @ transform + self.origin
        energy, force, stress = self.evaluate(positions,cell)
        force, stress = np.asarray(force, dtype=float), np.asarray(stress, dtype=float)
        if not np.isfinite(energy) or force.shape != positions.shape or stress.shape != (3,3) or not (
            np.isfinite(force).all() and np.isfinite(stress).all()
        ):
            raise ValueError("Invalid energy, force or stress from cell evaluator")
        stress = (stress+stress.T)/2
        effective = stress + self.pressure*np.eye(3)
        volume = abs(np.linalg.det(cell))
        tangent = np.linalg.solve(cell,differential)
        tangent = (tangent+tangent.transpose(0,2,1))/2
        grad_cell = volume*np.einsum("ijk,jk->i",tangent,effective)
        basis = tangent.reshape(self.chart.size,9)
        if self.chart.size:
            active = np.linalg.lstsq(basis.T,effective.ravel(),rcond=None)[0] @ basis
        else:
            active = np.zeros(9)
        gradient = np.r_[(-force[self.mobile] @ transform.T).ravel(),grad_cell]
        point = CellPoint(float(energy),float(energy+self.pressure*volume),
            float(np.max(np.linalg.norm(force[self.mobile],axis=1),initial=0.)),
            float(np.max(np.abs(active))*GPA_PER_EV_ANG3),
            float(-np.trace(stress)*GPA_PER_EV_ANG3/3),float(volume),cell.tolist(),
            lattice_parameters(cell).tolist(),positions.tolist())
        return point,gradient


def _inverse_product(gradient, pairs):
    direction=gradient.copy()
    coefficients=[]
    for step, change, rho in reversed(pairs):
        alpha=rho*np.dot(step,direction)
        coefficients.append(alpha)
        direction-=alpha*change
    if pairs:
        step, change, _=pairs[-1]
        direction*=np.clip(np.dot(step,change)/np.dot(change,change), .02, 10.)
    for (step, change, rho),alpha in zip(pairs,reversed(coefficients),strict=True):
        direction+=step*(alpha-rho*np.dot(change,direction))
    return direction


def _limit_step(problem, step):
    atomic = np.linalg.norm(step[:problem.atom_width].reshape(-1,3),axis=1)
    cell = step[problem.atom_width:] / problem.chart.scale
    ratio = max(1., np.max(atomic,initial=0)/.15, np.linalg.norm(cell)/.035)
    return step / ratio


def optimize_cell(problem, algorithm="lbfgs", *, max_steps=250, max_seconds=150.,
                  force_tolerance=.02, stress_tolerance=.05, on_frame=None):
    """Minimize enthalpy with safeguarded BFGS, L-BFGS, FIRE2 or an adaptive relay."""
    if algorithm not in ("lbfgs","bfgs","fire2","relay"):
        raise ValueError(f"Unknown optimizer {algorithm}")
    start=monotonic()
    x=problem.initial.copy()
    p,g=problem(x)
    points=[p]
    if on_frame is not None:
        on_frame(p)
    evaluations=1
    pairs=[]
    hessian_inv=np.eye(len(x)) if algorithm=="bfgs" else None
    velocity=np.zeros_like(x)
    mode="lbfgs" if algorithm=="relay" else algorithm
    relay_events=[]
    dt,alpha,positive=.10,.10,0
    stall=0
    status="step-limit"
    for step in range(max_steps+1):
        if p.fmax_ev_ang<=force_tolerance and p.smax_gpa<=stress_tolerance:
            status="converged"
            break
        if monotonic()-start>=max_seconds:
            status="timeout"
            break
        if step==max_steps or not len(g):
            break
        if algorithm=="relay":
            if mode=="lbfgs" and (stall>=2 or step==0 and p.smax_gpa>15.):
                mode="fire2"
                velocity.fill(0)
                relay_events.append((step,mode))
            elif mode=="fire2" and (positive>=16 or stall>=3):
                mode="lbfgs"
                pairs.clear()
                stall=0
                relay_events.append((step,mode))
        if mode=="fire2":
            if -np.dot(velocity,g)<=0:
                # FIRE 2.0 semi-implicit scheme with a guarded half-step back
                # on negative power (Guénolé et al., 10.1016/j.commatsci.2020.109584).
                if np.any(velocity):
                    correction=_limit_step(problem,-.5*dt*velocity)
                    try:
                        backed,backed_grad=problem(x+correction)
                        evaluations+=1
                    except CellDomainError:
                        backed=None
                    if backed is not None and backed.enthalpy_ev<=p.enthalpy_ev:
                        x,p,g=x+correction,backed,backed_grad
                        points.append(p)
                        if on_frame is not None:
                            on_frame(p)
                if positive:
                    dt=max(.01,dt*.5)
                velocity.fill(0)
                alpha,positive=.10,0
            else:
                positive+=1
                if positive>5:
                    dt=min(.8,dt*1.1)
                    alpha*=.99
            velocity-=dt*g
            velocity=(1-alpha)*velocity-alpha*np.linalg.norm(velocity)*g/max(np.linalg.norm(g),1e-30)
            direction=dt*velocity
        else:
            direction=-(hessian_inv @ g if hessian_inv is not None else _inverse_product(g,pairs))
        if np.dot(direction,g)>=0:
            direction=-g
            pairs.clear()
            if hessian_inv is not None:
                hessian_inv=np.eye(len(x))
        direction=_limit_step(problem,direction)
        trial=None
        for backtrack in range(13):
            if monotonic()-start>=max_seconds:
                break
            move=direction*(.5**backtrack)
            try:
                candidate=problem(x+move)
                evaluations+=1
            except CellDomainError:
                continue
            if candidate[0].enthalpy_ev<=p.enthalpy_ev+1e-4*np.dot(g,move)+2e-8:
                trial=candidate
                break
        if trial is None:
            if monotonic()-start>=max_seconds:
                status="timeout"
                break
            stall+=1
            pairs.clear()
            velocity.fill(0)
            dt=max(.01,dt*.5)
            if hessian_inv is not None:
                hessian_inv=np.eye(len(x))
            if stall>=4 and algorithm!="relay":
                status="line-search-stalled"
                break
            continue
        new,grad=trial
        change=grad-g
        curvature=np.dot(move,change)
        if backtrack>=6 or abs(new.enthalpy_ev-p.enthalpy_ev)<1e-8:
            stall+=1
        else:
            stall=0
        if mode!="fire2":
            if curvature>1e-11*np.linalg.norm(move)*np.linalg.norm(change) and curvature>1e-20:
                rho=1/curvature
                if hessian_inv is None:
                    pairs.append((move,change,rho))
                    del pairs[:-10]
                else:
                    product=hessian_inv @ change
                    hessian_inv+=(rho+rho*rho*np.dot(change,product))*np.outer(move,move)
                    hessian_inv-=rho*(np.outer(product,move)+np.outer(move,product))
            elif hessian_inv is not None:
                hessian_inv=np.eye(len(x))
        elif backtrack:
            velocity*=.5**backtrack
            dt=max(.01,dt*.8)
        x,p,g=x+move,new,grad
        points.append(p)
        if on_frame is not None:
            on_frame(p)
    return dict(status=status,algorithm=algorithm,initial=points[0],final=points[-1],
                frames=points,evaluations=evaluations,elapsed_s=monotonic()-start,relay_events=relay_events)
