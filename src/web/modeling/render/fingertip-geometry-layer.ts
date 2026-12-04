import type { Atom, Structure, Vector3 } from '../../../core/types';
import {
  canvasResolveMembers,
  canvasUnit,
  canvasWallAxes,
  fingertipObjectColor,
  resolveArrowGeometry,
  type CanvasObjectPreview,
  type FingertipCanvasOptions,
} from '../fingertip/CanvasGeometry';
import { transformPoint, type RigidTransform } from './alignment';
import { includeRenderPoint, type RenderBounds } from './depth-envelope';
import { add, point, scale, subtract } from './geometry';
import { createShapeLayer } from './shape-layer';

export interface FingertipRenderSphere {
  id: string;
  center: Vector3;
  radius: number;
  color: string;
  selected?: boolean;
}

export interface FingertipRenderPlane {
  id: string;
  center: Vector3;
  normal: Vector3;
  u: Vector3;
  v: Vector3;
  halfSpan: number;
  color: string;
  selected?: boolean;
  showNormal?: boolean;
}

export interface FingertipRenderCylinder {
  id: string;
  start: Vector3;
  end: Vector3;
  radius: number;
  color: string;
  selected?: boolean;
}

export interface FingertipRenderArrow {
  id: string;
  start: Vector3;
  end: Vector3;
  color: string;
  selected?: boolean;
}

export interface FingertipRenderScene {
  spheres: readonly FingertipRenderSphere[];
  planes: readonly FingertipRenderPlane[];
  cylinders: readonly FingertipRenderCylinder[];
  arrows: readonly FingertipRenderArrow[];
}

function structureExtent(atoms: readonly Atom[]): number {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const atom of atoms) {
    minX = Math.min(minX, atom.x); minY = Math.min(minY, atom.y); minZ = Math.min(minZ, atom.z);
    maxX = Math.max(maxX, atom.x); maxY = Math.max(maxY, atom.y); maxZ = Math.max(maxZ, atom.z);
  }
  return atoms.length ? Math.max(1.5, 0.55 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)) : 1.5;
}

export function buildFingertipRenderScene(
  options: FingertipCanvasOptions | undefined,
  structure: Structure,
  livePreview?: CanvasObjectPreview,
  arrowVisualLengths?: ReadonlyMap<string, number>,
): FingertipRenderScene | undefined {
  if (!options) return undefined;
  if (options.observedAtoms && options.observedAtoms !== structure.atoms) return undefined;
  const walls = options.walls ?? [];
  const arrowsIn = options.arrows ?? [];
  if (!walls.length && !arrowsIn.length) return undefined;

  const span = structureExtent(structure.atoms);
  const halfSpan = span * 0.62;
  const spheres: FingertipRenderSphere[] = [];
  const planes: FingertipRenderPlane[] = [];
  const cylinders: FingertipRenderCylinder[] = [];
  const arrows: FingertipRenderArrow[] = [];

  for (const wall of walls) {
    const wallEdit = wall.scene !== 'frame' && livePreview?.ref.kind === 'wall' && livePreview.ref.id === wall.id
      ? livePreview.value : undefined;
    const center = wallEdit?.center ?? wall.center;
    const normal = canvasUnit(wallEdit?.direction ?? wall.direction);
    if (!normal) continue;
    const color = fingertipObjectColor(wall.id, wall.color);
    const selected = options.selectedObject?.kind === 'wall' && options.selectedObject.id === wall.id;
    const radius = wallEdit?.radiusAngstrom ?? wall.radiusAngstrom;
    if (wall.shape === 'sphere') {
      if (radius !== undefined && radius > 0 && Number.isFinite(radius)) {
        spheres.push({ id: wall.id, center, radius, color, selected });
      }
    } else if (wall.shape === 'plane') {
      const [u, v] = canvasWallAxes(normal);
      planes.push({
        id: wall.id,
        center,
        normal,
        u,
        v,
        halfSpan,
        color,
        selected,
        showNormal: true,
      });
    } else if (wall.shape === 'cylinder') {
      if (radius !== undefined && radius > 0 && Number.isFinite(radius)) {
        const halfLen = wall.halfLengthAngstrom ?? halfSpan;
        cylinders.push({
          id: wall.id,
          start: add(center, scale(normal, -halfLen)),
          end: add(center, scale(normal, halfLen)),
          radius,
          color,
          selected,
        });
      }
    }
  }

  const groupCenters = new Map<string, Vector3>();
  for (const group of options.groups ?? []) {
    if (group.centroid) {
      groupCenters.set(group.id, group.centroid);
    } else {
      try {
        const resolved = canvasResolveMembers(structure, group);
        if (resolved?.centroid) groupCenters.set(group.id, resolved.centroid);
      } catch {
        // Ignore unresolvable group while switching frames
      }
    }
  }

  for (const arrow of arrowsIn) {
    const origin = arrow.centroid ?? groupCenters.get(arrow.groupId);
    if (!origin) continue;
    const arrowEdit = livePreview?.ref.kind === 'arrow' && livePreview.ref.id === arrow.id
      ? livePreview.value : undefined;
    const resolved = resolveArrowGeometry(arrow, origin, span, arrowEdit, arrowVisualLengths?.get(arrow.id));
    if (!resolved) continue;
    const color = fingertipObjectColor(arrow.id, arrow.color);
    const selected = options.selectedObject?.kind === 'arrow' && options.selectedObject.id === arrow.id;
    arrows.push({ id: arrow.id, start: origin, end: resolved.end, color, selected });
  }

  if (!spheres.length && !planes.length && !cylinders.length && !arrows.length) return undefined;
  return { spheres, planes, cylinders, arrows };
}

/** Owned 3Dmol WebGL auxiliary geometry layer for Fingertip Modeling (spheres,
 * translucent grid planes, cylinders & 3D pulling arrows). Shares the exact
 * wireframe sphere aesthetic as Conformer Search without modifying any
 * molecule/atom/bond/isosurface shader code. */
export function createFingertipGeometryLayer(viewer: any) {
  const owned = createShapeLayer(viewer);
  let lastSignature = '';
  let bounds: RenderBounds | null = null;

  const clear = () => {
    owned.clear();
    lastSignature = '';
    bounds = null;
  };

  return {
    sync(scene: FingertipRenderScene | undefined, transform: RigidTransform): boolean {
      if (!scene) {
        if (!lastSignature) return false;
        clear();
        return true;
      }

      const transformed = {
        spheres: scene.spheres.map(s => ({
          ...s,
          center: transformPoint(transform, s.center),
        })),
        planes: scene.planes.map(p => {
          const center = transformPoint(transform, p.center);
          const uTip = transformPoint(transform, add(p.center, p.u));
          const vTip = transformPoint(transform, add(p.center, p.v));
          const nTip = transformPoint(transform, add(p.center, p.normal));
          return {
            ...p,
            center,
            u: subtract(uTip, center),
            v: subtract(vTip, center),
            normal: subtract(nTip, center),
          };
        }),
        cylinders: scene.cylinders.map(c => ({
          ...c,
          start: transformPoint(transform, c.start),
          end: transformPoint(transform, c.end),
        })),
        arrows: scene.arrows.map(a => ({
          ...a,
          start: transformPoint(transform, a.start),
          end: transformPoint(transform, a.end),
        })),
      };

      const signature = JSON.stringify(transformed);
      if (signature === lastSignature) return false;
      clear();
      lastSignature = signature;

      // 1. Geodesic 3D wireframe spheres (identical refinement to Conformer sampling sphere!)
      for (const s of transformed.spheres) {
        if (typeof viewer.addSphere === 'function') {
          owned.keep(viewer.addSphere({
            center: point(s.center),
            radius: s.radius,
            color: s.color,
            wireframe: true,
            linewidth: s.selected ? 1.45 : 1.1,
            opacity: s.selected ? 0.88 : 0.72,
            clickable: false,
            hoverable: false,
          }));
        }
        bounds = includeRenderPoint(bounds, s.center, s.radius);
      }

      // 2. Translucent acrylic planes with fine 4x4 3D grid + 3D normal arrow
      for (const p of transformed.planes) {
        const hs = p.halfSpan;
        const corner = (su: number, sv: number): Vector3 =>
          add(p.center, add(scale(p.u, su * hs), scale(p.v, sv * hs)));
        const c00 = corner(-1, -1), c10 = corner(1, -1), c11 = corner(1, 1), c01 = corner(-1, 1);

        if (typeof viewer.addCustom === 'function') {
          try {
            owned.keep(viewer.addCustom({
              vertexArr: [point(c00), point(c10), point(c11), point(c01)],
              normalArr: [point(p.normal), point(p.normal), point(p.normal), point(p.normal)],
              faceArr: [0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2],
              color: p.color,
              alpha: p.selected ? 0.22 : 0.13,
              clickable: false,
              hoverable: false,
            }));
          } catch {
            // Fallback cleanly to wireframe grid if viewer mock lacks addCustom geometry support
          }
        }

        if (typeof viewer.addLine === 'function') {
          const steps = 4;
          for (let i = 0; i <= steps; i++) {
            const t = -1 + (2 * i) / steps;
            const isBorder = i === 0 || i === steps;
            const lineOpts = {
              color: p.color,
              opacity: isBorder ? (p.selected ? 0.9 : 0.68) : (p.selected ? 0.44 : 0.3),
              linewidth: isBorder ? 1.8 : 1.0,
              clickable: false,
              hoverable: false,
            };
            owned.keep(viewer.addLine({ start: point(corner(t, -1)), end: point(corner(t, 1)), ...lineOpts }));
            owned.keep(viewer.addLine({ start: point(corner(-1, t)), end: point(corner(1, t)), ...lineOpts }));
          }
        }

        if (p.showNormal && typeof viewer.addArrow === 'function') {
          const shaft = Math.max(0.8, hs * 0.5);
          const end = add(p.center, scale(p.normal, shaft));
          owned.keep(viewer.addArrow({
            start: point(p.center),
            end: point(end),
            radius: p.selected ? 0.052 : 0.042,
            radiusRatio: 2.3,
            mid: 0.72,
            color: p.color,
            opacity: p.selected ? 0.94 : 0.78,
            clickable: false,
            hoverable: false,
          }));
          bounds = includeRenderPoint(bounds, end, 0.2);
        }
        bounds = includeRenderPoint(bounds, c00, 0.1);
        bounds = includeRenderPoint(bounds, c11, 0.1);
      }

      // 3. Wireframe cylinders
      for (const c of transformed.cylinders) {
        if (typeof viewer.addCylinder === 'function') {
          owned.keep(viewer.addCylinder({
            start: point(c.start),
            end: point(c.end),
            radius: c.radius,
            color: c.color,
            wireframe: true,
            opacity: c.selected ? 0.82 : 0.6,
            clickable: false,
            hoverable: false,
          }));
        }
        bounds = includeRenderPoint(bounds, c.start, c.radius);
        bounds = includeRenderPoint(bounds, c.end, c.radius);
      }

      // 4. True 3D lit pulling force/displacement arrows
      for (const a of transformed.arrows) {
        if (typeof viewer.addArrow === 'function') {
          owned.keep(viewer.addArrow({
            start: point(a.start),
            end: point(a.end),
            radius: a.selected ? 0.072 : 0.056,
            radiusRatio: 2.4,
            mid: 0.72,
            color: a.color,
            opacity: a.selected ? 0.96 : 0.88,
            clickable: false,
            hoverable: false,
          }));
        }
        bounds = includeRenderPoint(bounds, a.start, 0.2);
        bounds = includeRenderPoint(bounds, a.end, 0.25);
      }

      return true;
    },
    clear,
    bounds: () => bounds,
  };
}
