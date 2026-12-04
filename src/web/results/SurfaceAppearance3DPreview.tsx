import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { RotateCcw } from 'lucide-react';
import type { Structure, Vector3 } from '../../core/types';
import { DEFAULT_DISPLAY, type DisplaySettings, type ModelDocument } from '../../modeling/contracts';
import type { MeshAppearanceSnapshot, SurfaceDisplayFamily } from '../../results/platform/surface-display-preferences';
import type { OrbitalField, ViewportOrbitalLayer } from '../../results/orbital-contracts';
import type { SurfaceFieldPair, SurfaceGrid, SurfaceScalarField } from '../../results/surface-contracts';
import { DismissibleNotice } from '../DismissibleNotice';
import {
  FRAGMENT_PREVIEW_CAMERA,
  fitFragmentPreview,
  fragmentPreviewDisplay,
  fragmentPreviewDocument,
} from '../modeling/Fragment3DPreview';
import { createRenderAdapter, type RenderAdapter } from '../modeling/render/adapter';
import type { ViewportSurfaceLayer } from '../modeling/render/surface-layer';
import { observeCanvasBackground, workspaceDefaultBackgroundColor } from '../modeling/render/viewport-background';
import { createLatestMoveScheduler } from '../modeling/viewport-move-scheduler';

const PREVIEW_HIDDEN_GRACE_MS = 500;

export type MeshPreviewFamily = Exclude<SurfaceDisplayFamily, 'vibration'>;

const BOHR_PER_ANGSTROM = 1 / 0.529177210903;
const ATOMIC_NUMBER: Record<string, number> = { H: 1, C: 6, N: 7, O: 8 };

interface OrbitalPreviewScene {
  kind: 'orbital';
  key: string;
  caption: string;
  structure: Structure;
  field: OrbitalField;
  isovalue: number;
  tilt: [number, number];
  zoomOut: number;
}

interface SurfacePreviewScene {
  kind: 'surface';
  key: string;
  caption: string;
  structure: Structure;
  pair: SurfaceFieldPair;
  colorMin: number;
  colorMax: number;
  zeroCentered: boolean;
  tilt: [number, number];
  zoomOut: number;
}

type PreviewScene = OrbitalPreviewScene | SurfacePreviewScene;

function makeGrid(
  origin: Vector3,
  span: Vector3,
  dimensions: [number, number, number],
): SurfaceGrid & { coordinateUnit: 'bohr' } {
  const axes: [Vector3, Vector3, Vector3] = [
    [span[0] / (dimensions[0] - 1), 0, 0],
    [0, span[1] / (dimensions[1] - 1), 0],
    [0, 0, span[2] / (dimensions[2] - 1)],
  ];
  return { coordinateUnit: 'bohr', ordering: 'z-fastest', origin, axes, dimensions };
}

function sampleGrid(
  grid: SurfaceGrid,
  evaluate: (x: number, y: number, z: number) => number,
): Float64Array {
  const [nx, ny, nz] = grid.dimensions;
  const [ox, oy, oz] = grid.origin;
  const dx = grid.axes[0][0];
  const dy = grid.axes[1][1];
  const dz = grid.axes[2][2];
  const values = new Float64Array(nx * ny * nz);
  let cursor = 0;
  for (let ix = 0; ix < nx; ix++) {
    const x = ox + ix * dx;
    for (let iy = 0; iy < ny; iy++) {
      const y = oy + iy * dy;
      for (let iz = 0; iz < nz; iz++) {
        values[cursor++] = evaluate(x, y, oz + iz * dz);
      }
    }
  }
  return values;
}

function makeSurfaceScalarField(
  contextId: string,
  fieldId: string,
  fn: 'electron-density' | 'esp',
  valueUnit: 'e/bohr^3' | 'a.u.',
  structure: Structure,
  grid: SurfaceGrid,
  values: Float64Array,
): SurfaceScalarField {
  const atoms = structure.atoms.map((atom, index) => {
    const z = ATOMIC_NUMBER[atom.element] ?? 6;
    return {
      sourceIndex: index + 1,
      atomicNumber: z,
      nuclearCharge: z,
      position: [
        atom.x * BOHR_PER_ANGSTROM,
        atom.y * BOHR_PER_ANGSTROM,
        atom.z * BOHR_PER_ANGSTROM,
      ] as Vector3,
    };
  });
  return {
    id: fieldId,
    function: fn,
    functionLabel: fn === 'electron-density' ? 'Electron Density' : 'Electrostatic Potential',
    valueUnit,
    definitionEvidence: { kind: 'native-output', description: 'appearance-preview-demo' },
    context: {
      sourceId: contextId,
      sourceRevision: 'demo-v1',
      jobIndex: 0,
      sourceFrameIndex: 0,
      generation: 0,
    },
    source: {
      id: contextId,
      name: contextId,
      revision: 'demo-v1',
      kind: 'generated-cube',
      producer: 'unknown',
    },
    grid,
    atoms,
    precision: {
      origin: [0, 0, 0],
      axes: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
      atomCoordinates: atoms.map(() => [0, 0, 0] as Vector3),
      nuclearCharges: atoms.map(() => 0),
    },
    validDomain: { kind: 'full-grid', evidence: 'appearance-preview-demo' },
    values,
  };
}

function buildEthyleneOrbitalScene(): OrbitalPreviewScene {
  // Planar ethylene in XZ plane so 2p_y pi* antibonding lobes stand vertically (+/-Y)
  // in an unobstructed 4-lobe cloverleaf profile around the C=C bond.
  const structure: Structure = {
    id: 'surface-preview-ethylene',
    name: '乙烯 π* 示意',
    format: 'demo',
    charge: 0,
    multiplicity: 1,
    notes: [],
    atoms: [
      { id: 'c1', element: 'C', x: -0.67, y: 0, z: 0 },
      { id: 'c2', element: 'C', x: 0.67, y: 0, z: 0 },
      { id: 'h1', element: 'H', x: -1.24, y: 0, z: 0.93 },
      { id: 'h2', element: 'H', x: -1.24, y: 0, z: -0.93 },
      { id: 'h3', element: 'H', x: 1.24, y: 0, z: 0.93 },
      { id: 'h4', element: 'H', x: 1.24, y: 0, z: -0.93 },
    ],
    bonds: [
      { a: 0, b: 1, order: 2 },
      { a: 0, b: 2, order: 1 },
      { a: 0, b: 3, order: 1 },
      { a: 1, b: 4, order: 1 },
      { a: 1, b: 5, order: 1 },
    ],
  };
  const x1 = -0.67 * BOHR_PER_ANGSTROM;
  const x2 = 0.67 * BOHR_PER_ANGSTROM;
  const grid = makeGrid([-4.8, -4.4, -4.0], [9.6, 8.8, 8.0], [28, 28, 24]);
  const values = sampleGrid(grid, (x, y, z) => {
    const r1 = (x - x1) * (x - x1) + y * y + z * z;
    const r2 = (x - x2) * (x - x2) + y * y + z * z;
    return y * Math.exp(-0.32 * r1) - y * Math.exp(-0.32 * r2);
  });
  return {
    kind: 'orbital',
    key: 'preview-orbital-c2h4-xz',
    caption: '乙烯 C₂H₄ · π* 轨道',
    structure,
    field: {
      sessionId: 'appearance-preview',
      sourceRevision: 'demo-v2',
      gridKey: 'c2h4-pi-star-xz',
      orbitalKey: 'lumo',
      grid,
      valueUnit: 'bohr^-3/2',
      values,
    },
    isovalue: 0.24,
    tilt: [22, -26],
    zoomOut: 145,
  };
}

function buildFormaldehydeStructure(id: string, name: string, plane: 'xy' | 'xz' = 'xy'): Structure {
  return {
    id,
    name,
    format: 'demo',
    charge: 0,
    multiplicity: 1,
    notes: [],
    atoms: plane === 'xz'
      ? [
          { id: 'c1', element: 'C', x: -0.42, y: 0, z: 0 },
          { id: 'o1', element: 'O', x: 0.79, y: 0, z: 0 },
          { id: 'h1', element: 'H', x: -1.02, y: 0, z: 0.94 },
          { id: 'h2', element: 'H', x: -1.02, y: 0, z: -0.94 },
        ]
      : [
          { id: 'c1', element: 'C', x: -0.52, y: 0, z: 0 },
          { id: 'o1', element: 'O', x: 0.69, y: 0, z: 0 },
          { id: 'h1', element: 'H', x: -1.12, y: 0.94, z: 0 },
          { id: 'h2', element: 'H', x: -1.12, y: -0.94, z: 0 },
        ],
    bonds: [
      { a: 0, b: 1, order: 2 },
      { a: 0, b: 2, order: 1 },
      { a: 0, b: 3, order: 1 },
    ],
  };
}

function buildElectronHoleScene(): OrbitalPreviewScene {
  // Centered H2CO in XY plane: oxygen in-plane n lone-pair hole expands vertically (+/-Y)
  // with clean y=0 node revealing the red O atom & C=O bond; out-of-plane antibonding pi*
  // electron lobes extend along +/-Z with a clean C-O nodal plane.
  const structure: Structure = {
    id: 'surface-preview-eh-xy',
    name: '甲醛空穴电子示意',
    format: 'demo',
    charge: 0,
    multiplicity: 1,
    notes: [],
    atoms: [
      { id: 'c1', element: 'C', x: -0.56, y: 0, z: 0 },
      { id: 'o1', element: 'O', x: 0.65, y: 0, z: 0 },
      { id: 'h1', element: 'H', x: -1.16, y: 0.94, z: 0 },
      { id: 'h2', element: 'H', x: -1.16, y: -0.94, z: 0 },
    ],
    bonds: [
      { a: 0, b: 1, order: 2 },
      { a: 0, b: 2, order: 1 },
      { a: 0, b: 3, order: 1 },
    ],
  };
  const xC = -0.56 * BOHR_PER_ANGSTROM;
  const xO = 0.65 * BOHR_PER_ANGSTROM;
  const grid = makeGrid([-4.4, -4.4, -4.4], [8.8, 8.8, 8.8], [28, 28, 28]);
  const values = sampleGrid(grid, (x, y, z) => {
    const rO = (x - xO) * (x - xO) + y * y + z * z;
    const rC = (x - xC) * (x - xC) + y * y + z * z;
    const hole = 1.35 * y * y * Math.exp(-0.78 * rO);
    const psiPiStar = 1.22 * z * Math.exp(-0.42 * rC) - 0.78 * z * Math.exp(-0.48 * rO);
    const electron = psiPiStar * psiPiStar;
    return hole - electron;
  });
  return {
    kind: 'orbital',
    key: 'preview-eh-h2co-v3',
    caption: '甲醛 H₂CO · 空穴/电子',
    structure,
    field: {
      sessionId: 'appearance-preview',
      sourceRevision: 'demo-v3',
      gridKey: 'h2co-eh-v3',
      orbitalKey: 's1',
      grid,
      valueUnit: 'bohr^-3/2',
      values,
    },
    isovalue: 0.18,
    tilt: [34, -34],
    zoomOut: 150,
  };
}

function buildMolecularSurfaceScene(caption: string): SurfacePreviewScene {
  const structure = buildFormaldehydeStructure('surface-preview-esp', caption);
  const centers = structure.atoms.map(atom => ({
    x: atom.x * BOHR_PER_ANGSTROM,
    y: atom.y * BOHR_PER_ANGSTROM,
    z: atom.z * BOHR_PER_ANGSTROM,
    w: atom.element === 'O' ? 1.05 : atom.element === 'C' ? 1.0 : 0.62,
    alpha: atom.element === 'O' ? 0.38 : atom.element === 'C' ? 0.34 : 0.48,
    q: atom.element === 'O' ? -0.44 : atom.element === 'C' ? 0.12 : 0.16,
  }));
  const grid = makeGrid([-5.4, -5.0, -4.2], [10.6, 10.0, 8.4], [28, 26, 24]);
  const densityValues = sampleGrid(grid, (x, y, z) => {
    let rho = 0;
    for (const c of centers) {
      const r2 = (x - c.x) * (x - c.x) + (y - c.y) * (y - c.y) + (z - c.z) * (z - c.z);
      rho += c.w * Math.exp(-c.alpha * r2);
    }
    return rho;
  });
  const espValues = sampleGrid(grid, (x, y, z) => {
    let potential = 0;
    for (const c of centers) {
      const r2 = (x - c.x) * (x - c.x) + (y - c.y) * (y - c.y) + (z - c.z) * (z - c.z);
      potential += c.q / Math.sqrt(r2 + 1.15);
    }
    return potential;
  });
  const ctxId = 'appearance-preview-h2co-surface';
  const shape = makeSurfaceScalarField(ctxId, `${ctxId}:shape`, 'electron-density', 'e/bohr^3', structure, grid, densityValues);
  const mapping = makeSurfaceScalarField(ctxId, `${ctxId}:esp`, 'esp', 'a.u.', structure, grid, espValues);
  return {
    kind: 'surface',
    key: 'preview-surface-h2co',
    caption,
    structure,
    pair: { shape, mapping, isovalue: 0.08 },
    colorMin: -0.068,
    colorMax: 0.056,
    zeroCentered: true,
    tilt: [34, -28],
    zoomOut: 225,
  };
}

function buildInteractionScene(caption: string): SurfacePreviewScene {
  // Cis-malonaldehyde (C3H4O2): canonical textbook molecule showing H-bond (blue),
  // vdW transition (green), and 6-ring steric center (red) simultaneously.
  const structure: Structure = {
    id: 'surface-preview-malonaldehyde',
    name: caption,
    format: 'demo',
    charge: 0,
    multiplicity: 1,
    notes: [],
    atoms: [
      { id: 'c2', element: 'C', x: 0.0, y: -1.25, z: 0 },
      { id: 'c1', element: 'C', x: -1.21, y: -0.53, z: 0 },
      { id: 'c3', element: 'C', x: 1.21, y: -0.53, z: 0 },
      { id: 'o1', element: 'O', x: -1.26, y: 0.81, z: 0 },
      { id: 'o2', element: 'O', x: 1.26, y: 0.76, z: 0 },
      { id: 'h0', element: 'H', x: -0.27, y: 1.05, z: 0 },
      { id: 'h2', element: 'H', x: 0.0, y: -2.33, z: 0 },
      { id: 'h1', element: 'H', x: -2.15, y: -1.07, z: 0 },
      { id: 'h3', element: 'H', x: 2.15, y: -1.07, z: 0 },
    ],
    bonds: [
      { a: 0, b: 1, order: 2 },
      { a: 0, b: 2, order: 1 },
      { a: 1, b: 3, order: 1 },
      { a: 2, b: 4, order: 2 },
      { a: 3, b: 5, order: 1 },
      { a: 0, b: 6, order: 1 },
      { a: 1, b: 7, order: 1 },
      { a: 2, b: 8, order: 1 },
    ],
  };
  const grid = makeGrid([-4.4, -4.4, -3.2], [8.8, 8.6, 6.4], [28, 28, 22]);
  const shapeValues = new Float64Array(28 * 28 * 22);
  const mapValues = new Float64Array(28 * 28 * 22);
  const [nx, ny, nz] = grid.dimensions;
  const [ox, oy, oz] = grid.origin;
  const dx = grid.axes[0][0];
  const dy = grid.axes[1][1];
  const dz = grid.axes[2][2];
  let cursor = 0;
  for (let ix = 0; ix < nx; ix++) {
    const x = ox + ix * dx;
    for (let iy = 0; iy < ny; iy++) {
      const y = oy + iy * dy;
      for (let iz = 0; iz < nz; iz++) {
        const z = oz + iz * dz;
        // 1. Intramolecular O-H...O hydrogen-bond pancake (deep blue core -> cyan-green outer rim)
        const dxh = x - 0.94;
        const dyh = y - 1.78;
        const uh = (dxh * 0.982 - dyh * 0.186) / 0.28;
        const vh = (dxh * 0.186 + dyh * 0.982) / 0.92;
        const wh = z / 0.92;
        const gHb = Math.exp(-(uh * uh + vh * vh + wh * wh));
        const hbSign = -0.035 * Math.exp(-1.4 * (vh * vh + wh * wh));

        // 2. 6-ring interior almond spindle: red ring-strain core at bottom -> vivid emerald vdW top
        const us = x / 0.68;
        const vs = (y + 0.18) / 1.16;
        const ws = z / 1.22;
        const gSteric = Math.exp(-(us * us + vs * vs + ws * ws));
        const tRing = Math.max(0, Math.min(1, (y + 0.35) / 0.95));
        const stericSign = 0.030 * (1 - tRing) - 0.003 * tRing;

        const total = Math.max(gHb, gSteric);
        shapeValues[cursor] = total;
        mapValues[cursor] = (hbSign * gHb + stericSign * gSteric) / (gHb + gSteric + 0.02);
        cursor++;
      }
    }
  }
  const ctxId = 'appearance-preview-malonaldehyde-nci-v3';
  const shape = makeSurfaceScalarField(ctxId, `${ctxId}:shape`, 'electron-density', 'e/bohr^3', structure, grid, shapeValues);
  const mapping = makeSurfaceScalarField(ctxId, `${ctxId}:sign`, 'esp', 'a.u.', structure, grid, mapValues);
  return {
    kind: 'surface',
    key: 'preview-interaction-nci-v3',
    caption,
    structure,
    pair: { shape, mapping, isovalue: 0.42 },
    colorMin: -0.036,
    colorMax: 0.032,
    zeroCentered: true,
    tilt: [18, -24],
    zoomOut: 28,
  };
}

const sceneCache = new Map<string, PreviewScene>();

function getPreviewScene(family: MeshPreviewFamily): PreviewScene {
  const bucket = family === 'orbital'
    ? 'orbital'
    : family === 'electron-hole'
      ? 'electron-hole'
      : family.startsWith('surface:')
        ? family
        : 'interaction';
  const cached = sceneCache.get(bucket);
  if (cached) return cached;
  let built: PreviewScene;
  if (bucket === 'orbital') {
    built = buildEthyleneOrbitalScene();
  } else if (bucket === 'electron-hole') {
    built = buildElectronHoleScene();
  } else if (bucket === 'surface:esp') {
    built = buildMolecularSurfaceScene('甲醛 H₂CO · 静电势');
  } else if (bucket === 'surface:alie') {
    built = buildMolecularSurfaceScene('甲醛 H₂CO · 局域电离能');
  } else if (bucket === 'surface:hirshfeld') {
    built = buildMolecularSurfaceScene('甲醛 H₂CO · Hirshfeld');
  } else {
    built = buildInteractionScene('顺式丙二醛 · 弱相互作用');
  }
  sceneCache.set(bucket, built);
  return built;
}

export interface SurfaceAppearance3DPreviewProps {
  family: MeshPreviewFamily;
  appearance: MeshAppearanceSnapshot;
  colorLabels: readonly string[];
  active?: boolean;
  ownerDocument?: Document;
}

export default function SurfaceAppearance3DPreview({
  family,
  appearance,
  colorLabels,
  active = true,
  ownerDocument,
}: SurfaceAppearance3DPreviewProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<RenderAdapter | null>(null);
  const framedKeyRef = useRef<string>('');
  const drawnBaseRef = useRef<{ doc: ModelDocument; displaySettings: DisplaySettings; sceneKey: string } | null>(null);
  const savedCameraRef = useRef<{ sceneKey: string; view: number[] } | null>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; view: number[] } | null>(null);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState('');
  const [activated, setActivated] = useState(active);
  const [canvasBg, setCanvasBg] = useState<string | undefined>(undefined);
  const [moveScheduler] = useState(() => createLatestMoveScheduler<{ dx: number; dy: number; view: number[] }>(
    cb => (canvasRef.current?.ownerDocument.defaultView ?? window).requestAnimationFrame(cb),
    id => (canvasRef.current?.ownerDocument.defaultView ?? window).cancelAnimationFrame(id),
    sample => { adapterRef.current?.camera(sample.view, sample.dx, sample.dy, 'rotate'); },
  ));

  useEffect(() => {
    if (active) {
      setActivated(true);
      return;
    }
    if (!activated) return;
    const win = canvasRef.current?.ownerDocument.defaultView ?? window;
    const timer = win.setTimeout(() => {
      if (adapterRef.current && framedKeyRef.current) {
        try { savedCameraRef.current = { sceneKey: framedKeyRef.current, view: adapterRef.current.getView() }; }
        catch { /* ignore disposed view */ }
      }
      setActivated(false);
    }, PREVIEW_HIDDEN_GRACE_MS);
    return () => win.clearTimeout(timer);
  }, [active, activated]);

  useEffect(() => {
    const owner = ownerDocument ?? canvasRef.current?.ownerDocument;
    if (!owner) return;
    const syncBg = () => {
      const ds = owner.documentElement?.dataset;
      const dark = ds?.interfaceParadigm === 'dark-studio' || ds?.viewportBackdrop === 'dark';
      setCanvasBg(dark ? workspaceDefaultBackgroundColor(owner) : '#f8fafb');
    };
    syncBg();
    return observeCanvasBackground(owner, syncBg);
  }, [ownerDocument]);

  const scene = useMemo(() => getPreviewScene(family), [family]);
  const doc = useMemo(
    () => fragmentPreviewDocument(scene.structure, scene.key, [], 'appearance'),
    [scene],
  );

  const displaySettings = useMemo<DisplaySettings>(
    () => fragmentPreviewDisplay(
      { ...DEFAULT_DISPLAY, backgroundColor: canvasBg ?? '#f8fafb', cell: false },
      'appearance',
      canvasBg,
    ),
    [canvasBg],
  );

  const applyCameraFraming = (instance: RenderAdapter, currentScene: PreviewScene, settings: DisplaySettings) => {
    const node = canvasRef.current;
    if (!node) return;
    const { width, height } = node.getBoundingClientRect();
    if (width < 32 || height < 32) return;
    instance.resetView();
    const baseView = instance.getView();
    instance.camera(baseView, currentScene.tilt[0], currentScene.tilt[1], 'rotate');
    fitFragmentPreview(instance, currentScene.structure, width, height, settings);
    if (currentScene.zoomOut > 0) instance.zoom(currentScene.zoomOut);
  };

  const latestRef = useRef({ scene, doc, appearance, displaySettings, active });
  latestRef.current = { scene, doc, appearance, displaySettings, active };

  const syncScene = (forceReframe = false) => {
    const instance = adapterRef.current;
    const { scene: s, doc: d, appearance: a, displaySettings: ds, active: isVisible } = latestRef.current;
    if (!instance || !isVisible) return;
    try {
      const prevBase = drawnBaseRef.current;
      const baseChanged = forceReframe || !prevBase || prevBase.doc !== d || prevBase.displaySettings !== ds || prevBase.sceneKey !== s.key;
      if (baseChanged) {
        instance.draw(d, ds);
        drawnBaseRef.current = { doc: d, displaySettings: ds, sceneKey: s.key };
      }
      const sceneChanged = framedKeyRef.current !== s.key;
      if (sceneChanged || forceReframe) {
        if (savedCameraRef.current?.sceneKey === s.key) {
          instance.setView(savedCameraRef.current.view);
          savedCameraRef.current = null;
        } else {
          applyCameraFraming(instance, s, ds);
        }
        framedKeyRef.current = s.key;
      }
      const rawOpacity = a.opacity ?? 0.85;
      const opacity = Number.isFinite(rawOpacity) ? Math.max(0, Math.min(1, rawOpacity)) : 0.85;
      if (s.kind === 'orbital') {
        instance.setSurfaceLayer(null);
        const layer: ViewportOrbitalLayer = {
          field: s.field,
          documentId: d.id,
          geometryRevision: d.revision,
          visible: true,
          isovalue: s.isovalue,
          positiveColor: a.colors[0] ?? '#2c77d0',
          negativeColor: a.colors[1] ?? '#d95843',
          opacity,
          finish: a.finish,
          phase: 'both',
        };
        instance.setOrbitalLayer(layer);
      } else {
        instance.setOrbitalLayer(null);
        const solidOnly = a.colors.length <= 1;
        const layer: ViewportSurfaceLayer = {
          pair: s.pair,
          documentId: d.id,
          geometryRevision: d.revision,
          visible: true,
          opacity,
          finish: a.finish,
          solidColor: a.colors[0] ?? '#7aa5b5',
          color: solidOnly
            ? undefined
            : {
                min: s.colorMin,
                max: s.colorMax,
                colors: a.colors,
                zeroCentered: s.zeroCentered,
              },
        };
        instance.setSurfaceLayer(layer);
      }
      setFailure('');
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    if (!activated || !canvasRef.current) return;
    let cancelled = false;
    let resizeObserver: ResizeObserver | undefined;
    const node = canvasRef.current;
    const target = surfaceRef.current;
    const win = node.ownerDocument.defaultView;
    const clearDrag = () => {
      moveScheduler.cancel();
      const own = dragRef.current;
      dragRef.current = null;
      if (own && target?.hasPointerCapture(own.pointerId)) target.releasePointerCapture(own.pointerId);
    };

    setReady(false);
    setFailure('');
    void createRenderAdapter(node, { ...FRAGMENT_PREVIEW_CAMERA, asyncMeshes: true })
      .then(instance => {
        if (cancelled) {
          instance.dispose();
          return;
        }
        adapterRef.current = instance;
        framedKeyRef.current = '';
        drawnBaseRef.current = null;
        syncScene(true);
        setReady(true);
        resizeObserver = new ResizeObserver(() => {
          const { width, height } = node.getBoundingClientRect();
          if (width <= 0 || height <= 0) return;
          clearDrag();
          instance.resize();
          if (!framedKeyRef.current) syncScene(true);
        });
        resizeObserver.observe(node);
      })
      .catch(error => {
        if (!cancelled) setFailure(error instanceof Error ? error.message : String(error));
      });

    const onWheel = (event: WheelEvent) => {
      if (!event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!dragRef.current && adapterRef.current) adapterRef.current.zoom(event.deltaY);
    };
    win?.addEventListener('blur', clearDrag);
    target?.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      cancelled = true;
      clearDrag();
      win?.removeEventListener('blur', clearDrag);
      target?.removeEventListener('wheel', onWheel);
      resizeObserver?.disconnect();
      adapterRef.current?.dispose();
      adapterRef.current = null;
      framedKeyRef.current = '';
      drawnBaseRef.current = null;
    };
  }, [activated, moveScheduler]);

  useEffect(() => {
    if (ready && active) syncScene(false);
  }, [ready, active, scene, doc, appearance, displaySettings]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (!adapterRef.current || event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      view: adapterRef.current.getView(),
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    const own = dragRef.current;
    if (!own || own.pointerId !== event.pointerId || !adapterRef.current) return;
    moveScheduler.schedule({ dx: event.clientX - own.x, dy: event.clientY - own.y, view: own.view });
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    const own = dragRef.current;
    if (!own || own.pointerId !== event.pointerId) return;
    moveScheduler.flush();
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(own.pointerId)) {
      event.currentTarget.releasePointerCapture(own.pointerId);
    }
  }

  const isDiscreteDual = family === 'orbital' || family === 'electron-hole';
  const gradientCss = appearance.colors.length >= 2
    ? `linear-gradient(90deg, ${appearance.colors.join(', ')})`
    : appearance.colors[0] ?? '#7aa5b5';

  return (
    <div
      className="plot-surface-3d-preview"
      data-testid="surface-appearance-3d-preview"
      data-surface-family={family}
      data-ready={ready}
    >
      <div className="plot-surface-3d-header">
        <span className="plot-surface-3d-caption">{scene.caption}</span>
        <div className="plot-surface-3d-meta">
          <span className="plot-surface-3d-hint" title="示意模型：鼠标拖拽可 3D 旋转，按住 Alt 滚轮缩放">拖拽旋转</span>
          <button
            type="button"
            className="plot-surface-3d-reset"
            title="重置示意模型视角"
            aria-label="重置等值面预览视角"
            onClick={() => syncScene(true)}
          >
            <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="plot-surface-3d-stage">
        <div ref={canvasRef} className="plot-surface-3d-canvas" />
        <div
          ref={surfaceRef}
          data-no-reorder
          className="plot-surface-3d-hit"
          tabIndex={0}
          aria-label="拖动或按方向键旋转等值面示意模型，按住 Alt 滚轮缩放"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
          onKeyDown={event => {
            if (event.key === '+' || event.key === '=' || event.key === '-') {
              event.preventDefault();
              event.stopPropagation();
              adapterRef.current?.zoom(event.key === '-' ? 80 : -80);
            } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
              event.preventDefault();
              event.stopPropagation();
              const dir = ({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' } as const)[
                event.key as 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'
              ];
              adapterRef.current?.step(dir);
            }
          }}
        />
      </div>

      {failure && <DismissibleNotice role="alert">{failure}</DismissibleNotice>}

      {isDiscreteDual ? (
        <div className="plot-surface-phase-legend" aria-label="当前配色">
          {appearance.colors.map((color, index) => (
            <span key={index} className="plot-surface-phase-chip">
              <i className="plot-surface-phase-dot" style={{ backgroundColor: color }} aria-hidden="true" />
              <span className="plot-surface-phase-name">{colorLabels[index] ?? `相位 ${index + 1}`}</span>
              <code className="plot-surface-phase-hex">{color.toUpperCase()}</code>
            </span>
          ))}
        </div>
      ) : (
        <div className="plot-surface-colorbar-legend" aria-label="当前配色">
          <div className="plot-surface-colorbar-track" style={{ background: gradientCss }} />
          <div className="plot-surface-colorbar-ticks">
            {colorLabels.map((label, index) => (
              <span key={index}>{label}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
