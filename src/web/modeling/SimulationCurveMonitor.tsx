import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Activity, ChevronUp, Play, TrendingDown, X } from 'lucide-react';
import type { XtbPreviewFrame } from '../../modeling/xtb/contracts';
import type { DynamicsFrame } from '../../modeling/dynamics/contracts';
import { ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS } from './tool-session';

import { CellChanges, cellCurve, cellMetrics, type CellMetric, type CellCurveRun } from './CellCurve';

const HARTREE_TO_KCAL = 627.509474;

export interface SimulationCurveMonitorProps {
  mode: 'opt' | 'md';
  documentKey: string;
  structureRevision?: number;
  running: boolean;
  maxSteps?: number;
  targetTempK?: number;
  statusText?: string;
  xtbFrame?: XtbPreviewFrame;
  cellRun?: CellCurveRun;
  pesLiveFrame?: { runId: string; step: number; energyHartree?: number | null };
  pesLiveRun?: { runId: string; frames: readonly { step: number; energyHartree?: number | null }[] };
  pesResultFrames?: readonly { step: number; energyHartree?: number | null }[];
  dynamicsFrame?: DynamicsFrame & { physicalTimeFs?: number };
}

interface RealOptPoint {
  step: number;
  energyHartree: number | null;
  deltaKcal: number | null;
}

interface RealMdPoint {
  timePs: number;
  energyValue: number | null;
  energyUnit: 'eV' | 'Eh';
  includesProtection: boolean;
  deltaValue: number | null;
  temperatureK?: number;
}

function buildSegmentedPaths(points: readonly ([number, number] | null)[], baselineY = 84, linear=false): { lineD: string; areaD: string } {
  const segments: [number, number][][] = [];
  let current: [number, number][] = [];
  for (const pt of points) {
    if (pt) {
      current.push(pt);
    } else if (current.length) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length) segments.push(current);

  const lineParts: string[] = [];
  const areaParts: string[] = [];

  for (const seg of segments) {
    if (seg.length === 1) {
      lineParts.push(`M ${seg[0][0].toFixed(1)} ${seg[0][1].toFixed(1)}`);
      continue;
    }
    let d = `M ${seg[0][0].toFixed(1)} ${seg[0][1].toFixed(1)}`;
    if (linear) {
      for(const [x,y] of seg.slice(1)) d+=' L '+x.toFixed(1)+' '+y.toFixed(1);
      lineParts.push(d);
      areaParts.push(d+' L '+seg[seg.length-1][0]+' '+baselineY+' L '+seg[0][0]+' '+baselineY+' Z');
      continue;
    }
    for (let i = 1; i < seg.length; i++) {
      const [x0, y0] = seg[i - 1];
      const [x1, y1] = seg[i];
      d += ` Q ${x0.toFixed(1)} ${y0.toFixed(1)}, ${((x0 + x1) / 2).toFixed(1)} ${((y0 + y1) / 2).toFixed(1)}`;
    }
    const last = seg[seg.length - 1];
    const segLine = `${d} T ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
    lineParts.push(segLine);
    // Close each contiguous valid segment independently so missing-energy gaps NEVER get filled (R02)
    areaParts.push(`${segLine} L ${last[0].toFixed(1)} ${baselineY} L ${seg[0][0].toFixed(1)} ${baselineY} Z`);
  }

  return { lineD: lineParts.join(' '), areaD: areaParts.join(' ') };
}

function extractMdEnergy(frame: DynamicsFrame): { value: number | null; unit: 'eV' | 'Eh'; includesProtection: boolean } {
  if (frame.nativeMD?.energyObservationWarning) {
    return { value: null, unit: 'Eh', includesProtection: Boolean(frame.nativeMD?.rawPotential?.includesProtection) };
  }
  if (typeof frame.aseMD?.physicalEnergyEV === 'number' && Number.isFinite(frame.aseMD.physicalEnergyEV)) {
    return { value: frame.aseMD.physicalEnergyEV, unit: 'eV', includesProtection: false };
  }
  if (typeof frame.energyEV === 'number' && Number.isFinite(frame.energyEV)) {
    return { value: frame.energyEV, unit: 'eV', includesProtection: false };
  }
  if (typeof frame.nativeMD?.rawPotential?.value === 'number' && Number.isFinite(frame.nativeMD.rawPotential.value)) {
    return {
      value: frame.nativeMD.rawPotential.value,
      unit: 'Eh',
      includesProtection: Boolean(frame.nativeMD.rawPotential.includesProtection),
    };
  }
  return { value: null, unit: 'eV', includesProtection: false };
}

/** Scientific real-time energy curve monitor for Pre-Opt and MD.
 * Defaults to a compact collapsed strip when idle; auto-expands on real runs
 * or when the user explicitly toggles the non-scientific style preview.
 * Complies with U04/R02/R04: never fabricates convergence percentages or fills missing energy gaps.
 * Returns null in "original" edition so A21 baseline DOM remains untouched. */
export default function SimulationCurveMonitor({
  mode,
  documentKey,
  structureRevision,
  running,
  maxSteps = ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS,
  targetTempK = 300,
  statusText,
  xtbFrame,
  pesLiveFrame,
  pesLiveRun,
  pesResultFrames,
  dynamicsFrame,
  cellRun,
}: SimulationCurveMonitorProps) {
  const cell=cellRun?.frames.length?cellRun:undefined;
  const [metric,setMetric]=useState<CellMetric>('energyHartree');
  const gradId = useId().replace(/:/g, '');
  const shellRef = useRef<HTMLDivElement>(null);
  const [optHistory, setOptHistory] = useState<RealOptPoint[]>([]);
  const [mdHistory, setMdHistory] = useState<RealMdPoint[]>([]);
  const [demoActive, setDemoActive] = useState(false);
  const [demoStep, setDemoStep] = useState(0);
  const [collapsedManually, setCollapsedManually] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [settledRevision, setSettledRevision] = useState<number | undefined>(undefined);
  const wasRunningRef = useRef(false);

  const optRef = useRef<{ sessionId?: string; baseEnergy?: number; lastSeq?: number }>({});
  const pesRef = useRef<{ runId?: string; baseEnergy?: number; lastStep?: number }>({});
  const mdRef = useRef<{ sessionId?: string; lastSeq?: number; baseEnergy?: number; unit?: 'eV' | 'Eh' }>({});

  useEffect(() => {
    setOptHistory([]);
    setMdHistory([]);
    setHoverIdx(null);
    setSettledRevision(undefined);
    optRef.current = {};
    pesRef.current = {};
    mdRef.current = {};
  }, [documentKey]);

  // Auto-clear visual demo & manual collapse once a real run starts; capture revision on completion
  useEffect(() => {
    if (running) {
      setDemoActive(false);
      setCollapsedManually(false);
      setSettledRevision(undefined);
    } else if (wasRunningRef.current && structureRevision !== undefined) {
      setSettledRevision(structureRevision);
    }
    wasRunningRef.current = running;
  }, [running, structureRevision]);

  // Capture REAL legacy xTB optimization frames
  useEffect(() => {
    if (mode !== 'opt' || !xtbFrame) return;
    if (optRef.current.sessionId !== xtbFrame.sessionId) {
      optRef.current = { sessionId: xtbFrame.sessionId, baseEnergy: xtbFrame.energyHartree, lastSeq: -1 };
      setOptHistory([]);
      setCollapsedManually(false);
    }
    if (xtbFrame.seq === optRef.current.lastSeq) return;
    optRef.current.lastSeq = xtbFrame.seq;
    const valid = typeof xtbFrame.energyHartree === 'number' && Number.isFinite(xtbFrame.energyHartree);
    if (valid && optRef.current.baseEnergy === undefined) optRef.current.baseEnergy = xtbFrame.energyHartree;
    const deltaKcal =
      valid && optRef.current.baseEnergy !== undefined
        ? (xtbFrame.energyHartree! - optRef.current.baseEnergy) * HARTREE_TO_KCAL
        : null;
    setOptHistory((prev) => [
      ...prev.slice(-119),
      { step: xtbFrame.step, energyHartree: valid ? xtbFrame.energyHartree! : null, deltaKcal },
    ]);
  }, [mode, xtbFrame]);

  // Derive live PES / NET / GFN2-xTB optimization curve directly during render (zero extra useEffect commit hop per frame!)
  const livePesHistory = useMemo(() => {
    if (mode !== 'opt' || !pesLiveRun?.frames.length) return null;
    const frames = pesLiveRun.frames;
    const firstValid = frames.find((f) => typeof f.energyHartree === 'number' && Number.isFinite(f.energyHartree));
    const base = typeof firstValid?.energyHartree === 'number' ? firstValid.energyHartree : undefined;
    return frames.slice(-120).map((f) => {
      const valid = typeof f.energyHartree === 'number' && Number.isFinite(f.energyHartree);
      return {
        step: f.step,
        energyHartree: valid ? f.energyHartree! : null,
        deltaKcal: valid && base !== undefined ? (f.energyHartree! - base) * HARTREE_TO_KCAL : null,
      };
    });
  }, [mode, pesLiveRun]);

  useEffect(() => {
    if (mode !== 'opt' || !pesLiveRun?.frames.length) return;
    if (pesRef.current.runId !== pesLiveRun.runId) {
      const firstValid = pesLiveRun.frames.find((f) => typeof f.energyHartree === 'number' && Number.isFinite(f.energyHartree));
      pesRef.current = {
        runId: pesLiveRun.runId,
        baseEnergy: typeof firstValid?.energyHartree === 'number' ? firstValid.energyHartree : undefined,
        lastStep: pesLiveRun.frames[pesLiveRun.frames.length - 1].step,
      };
      setCollapsedManually((prev) => (prev ? false : prev));
    }
    if (!running && livePesHistory) {
      setOptHistory(livePesHistory);
    }
  }, [mode, pesLiveRun?.runId, running, livePesHistory]);

  // Legacy single-frame live feed fallback
  useEffect(() => {
    if (mode !== 'opt' || !pesLiveFrame) return;
    if (pesRef.current.runId !== pesLiveFrame.runId) {
      pesRef.current = {
        runId: pesLiveFrame.runId,
        baseEnergy:
          typeof pesLiveFrame.energyHartree === 'number' && Number.isFinite(pesLiveFrame.energyHartree)
            ? pesLiveFrame.energyHartree
            : undefined,
        lastStep: -1,
      };
      setOptHistory([]);
      setCollapsedManually(false);
    }
    if (pesLiveFrame.step === pesRef.current.lastStep) return;
    pesRef.current.lastStep = pesLiveFrame.step;
    const valid = typeof pesLiveFrame.energyHartree === 'number' && Number.isFinite(pesLiveFrame.energyHartree);
    if (valid && pesRef.current.baseEnergy === undefined) pesRef.current.baseEnergy = pesLiveFrame.energyHartree!;
    const deltaKcal =
      valid && pesRef.current.baseEnergy !== undefined
        ? (pesLiveFrame.energyHartree! - pesRef.current.baseEnergy) * HARTREE_TO_KCAL
        : null;
    setOptHistory((prev) => [
      ...prev.slice(-119),
      { step: pesLiveFrame.step, energyHartree: valid ? pesLiveFrame.energyHartree! : null, deltaKcal },
    ]);
  }, [mode, pesLiveFrame]);

  // Preserve full accumulated multi-step curve once run finishes; NEVER overwrite rich live history with a 1-frame [final] result!
  useEffect(() => {
    if (mode !== 'opt' || running || !pesResultFrames?.length) return;
    const validFrames = pesResultFrames.filter((f) => typeof f.energyHartree === 'number' && Number.isFinite(f.energyHartree));
    if (!validFrames.length) return;
    setOptHistory((prev) => {
      if (pesResultFrames.length > 1 && pesResultFrames.length >= prev.length) {
        const base = validFrames[0].energyHartree!;
        return pesResultFrames.slice(-120).map((f) => {
          const valid = typeof f.energyHartree === 'number' && Number.isFinite(f.energyHartree);
          return {
            step: f.step,
            energyHartree: valid ? f.energyHartree! : null,
            deltaKcal: valid ? (f.energyHartree! - base) * HARTREE_TO_KCAL : null,
          };
        });
      }
      const final = validFrames[validFrames.length - 1];
      if (!prev.length) {
        return [{ step: final.step, energyHartree: final.energyHartree!, deltaKcal: 0 }];
      }
      const prevLast = prev[prev.length - 1];
      if (prevLast.step === final.step) return prev;
      const base = prev.find((p) => p.energyHartree !== null)?.energyHartree ?? final.energyHartree!;
      return [
        ...prev.slice(-119),
        {
          step: final.step,
          energyHartree: final.energyHartree!,
          deltaKcal: (final.energyHartree! - base) * HARTREE_TO_KCAL,
        },
      ];
    });
  }, [mode, running, pesResultFrames]);

  // Capture REAL MD frames (ASE MD eV, generic energyEV, or xTB nativeMD rawPotential Eh)
  useEffect(() => {
    if (mode !== 'md' || !dynamicsFrame) return;
    if (mdRef.current.sessionId !== dynamicsFrame.sessionId) {
      mdRef.current = { sessionId: dynamicsFrame.sessionId, lastSeq: -1 };
      setMdHistory([]);
      setCollapsedManually(false);
    }
    const seq = dynamicsFrame.seq ?? dynamicsFrame.step;
    if (seq === mdRef.current.lastSeq) return;
    mdRef.current.lastSeq = seq;
    const rawFs = dynamicsFrame.physicalTimeFs ?? dynamicsFrame.timeFs;
    const timePs = typeof rawFs === 'number' && Number.isFinite(rawFs) ? rawFs / 1000 : 0;
    const extracted = extractMdEnergy(dynamicsFrame);
    if (extracted.value !== null && mdRef.current.baseEnergy === undefined) {
      mdRef.current.baseEnergy = extracted.value;
      mdRef.current.unit = extracted.unit;
    }
    const deltaValue =
      extracted.value !== null && mdRef.current.baseEnergy !== undefined && mdRef.current.unit === extracted.unit
        ? extracted.value - mdRef.current.baseEnergy
        : null;
    const temperatureK =
      typeof dynamicsFrame.temperatureK === 'number' && Number.isFinite(dynamicsFrame.temperatureK)
        ? dynamicsFrame.temperatureK
        : undefined;
    setMdHistory((prev) => [
      ...prev.slice(-79),
      {
        timePs,
        energyValue: extracted.value,
        energyUnit: extracted.unit,
        includesProtection: extracted.includesProtection,
        deltaValue,
        temperatureK,
      },
    ]);
  }, [mode, dynamicsFrame]);

  // Visual style-preview driver ONLY when user explicitly clicked "样式预览" and not running
  const demoMaxSteps = 48;
  useEffect(() => {
    if (!demoActive || running) {
      if (running) setDemoStep(0);
      return;
    }
    setDemoStep(14);
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      if (now - last >= 90) {
        last = now;
        setDemoStep((prev) => (mode === 'opt' ? (prev >= demoMaxSteps ? 10 : prev + 1) : prev + 1));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [demoActive, running, mode]);

  const isDemo = demoActive && !running;
  const effectiveOptHistory = livePesHistory && (running || livePesHistory.length >= optHistory.length) ? livePesHistory : optHistory;
  const hasRealPoints = mode === 'opt' ? Boolean(cell) || effectiveOptHistory.length > 0 : mdHistory.length > 0;
  const isExpanded = running || isDemo || (hasRealPoints && !collapsedManually);

  // Ensure expanded curve automatically scrolls into view so it is never cut off at the bottom
  useEffect(() => {
    if (isExpanded && shellRef.current) {
      shellRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [isExpanded]);

  const chart = useMemo(() => {
    if (cell) return cellCurve(cell,metric,running,maxSteps,statusText);
    const W = 296;
    const X0 = 34;
    const Y_TOP = 12;
    const Y_BOT = 82;
    const H = Y_BOT - Y_TOP;

    if (mode === 'opt') {
      if (isDemo && demoStep > 0) {
        const count = Math.min(demoStep, demoMaxSteps);
        const baseEh = -40.47823;
        const raw = Array.from({ length: count }, (_, i) => {
          const step = i + 1;
          const frac = step / demoMaxSteps;
          const deltaKcal = -2.84 * (1 - Math.exp(-frac * 4.2)) - 0.05 * Math.sin(frac * 11) * Math.exp(-frac * 2.5);
          return { step, energyHartree: baseEh + deltaKcal / HARTREE_TO_KCAL, deltaKcal };
        });
        const minD = Math.min(...raw.map((r) => r.deltaKcal));
        const maxD = Math.max(...raw.map((r) => r.deltaKcal), minD + 0.1);
        const span = maxD - minD;
        const pts: [number, number][] = raw.map((r) => [
          X0 + (r.step / demoMaxSteps) * W,
          Y_TOP + ((maxD - r.deltaKcal) / span) * H,
        ]);
        const last = raw[raw.length - 1];
        return {
          title: '演示态 · 非真实计算',
          pts: pts as ([number, number] | null)[],
          tempPts: [] as ([number, number] | null)[],
          yMaxLabel: `${maxD.toFixed(1)}`,
          yMinLabel: `${minD.toFixed(1)}`,
          kpi1Label: '演示步数',
          kpi1: `${count} / ${demoMaxSteps}`,
          kpi2Label: '当前能量 (Eh)',
          kpi2: last.energyHartree.toFixed(5),
          kpi3Label: 'ΔE (kcal/mol)',
          kpi3: `${last.deltaKcal >= 0 ? '+' : ''}${last.deltaKcal.toFixed(2)}`,
          indeterminate: true,
          settledWidth: '0%',
          caption: '样式预览 · 真实优化将按收到的能量帧实时绘制',
          scrubText: (idx: number) => {
            const p = raw[idx];
            return p ? `Step ${p.step} · ΔE ${p.deltaKcal.toFixed(2)} kcal/mol · ${p.energyHartree.toFixed(5)} Eh` : '';
          },
        };
      }

      const validDeltas = effectiveOptHistory.map((p) => p.deltaKcal).filter((v): v is number => v !== null);
      const last = effectiveOptHistory[effectiveOptHistory.length - 1];
      const latestValid = [...effectiveOptHistory].reverse().find((p) => p.energyHartree !== null);
      if (validDeltas.length > 0 && last) {
        const minD = Math.min(...validDeltas);
        const maxD = Math.max(...validDeltas, minD + 0.05);
        const span = maxD - minD;
        const xDenom = Math.max(1, effectiveOptHistory.length - 1);
        const pts: ([number, number] | null)[] = effectiveOptHistory.map((p, idx) => {
          if (p.deltaKcal === null) return null;
          const frac = effectiveOptHistory.length === 1 ? 0.06 : idx / xDenom;
          return [X0 + frac * W, Y_TOP + ((maxD - p.deltaKcal) / span) * H];
        });
        return {
          title: running ? '真实 ΔE 收敛曲线' : `上次优化收敛曲线${statusText ? ` · ${statusText}` : ''}`,
          pts,
          tempPts: [] as ([number, number] | null)[],
          yMaxLabel: `${maxD.toFixed(1)}`,
          yMinLabel: `${minD.toFixed(1)}`,
          kpi1Label: '步数 / 上限',
          kpi1: `${last.step} / ${maxSteps}`,
          kpi2Label: running ? '当前能量 (Eh)' : '末帧能量 (Eh)',
          kpi2: latestValid?.energyHartree !== undefined && latestValid.energyHartree !== null ? latestValid.energyHartree.toFixed(5) : '—',
          kpi3Label: 'ΔE (kcal/mol)',
          kpi3:
            latestValid?.deltaKcal !== undefined && latestValid.deltaKcal !== null
              ? `${latestValid.deltaKcal >= 0 ? '+' : ''}${latestValid.deltaKcal.toFixed(2)}`
              : '—',
          indeterminate: running,
          settledWidth: '0%',
          caption: statusText || (running ? '实时追踪真实优化帧…' : `已记录 ${effectiveOptHistory.length} 步真实能量`),
          scrubText: (idx: number) => {
            const p = effectiveOptHistory[idx];
            if (!p || p.energyHartree === null || p.deltaKcal === null) return '';
            return `Step ${p.step} · ΔE ${p.deltaKcal.toFixed(2)} kcal/mol · ${p.energyHartree.toFixed(5)} Eh`;
          },
        };
      }

      return {
        title: '真实 ΔE 收敛曲线',
        pts: [] as ([number, number] | null)[],
        tempPts: [] as ([number, number] | null)[],
        yMaxLabel: '0.0',
        yMinLabel: '—',
        kpi1Label: '步数 / 上限',
        kpi1: `0 / ${maxSteps}`,
        kpi2Label: '当前能量 (Eh)',
        kpi2: '—',
        kpi3Label: 'ΔE (kcal/mol)',
        kpi3: '—',
        indeterminate: running,
        settledWidth: '0%',
        caption: statusText || '正在等待首个有效能量帧…',
        scrubText: () => '',
      };
    }

    // MD mode
    if (isDemo && demoStep > 0) {
      const len = 36;
      const start = Math.max(0, demoStep - len);
      const raw = Array.from({ length: len }, (_, i) => {
        const k = start + i;
        const timePs = k * 0.015;
        const deltaEv = 0.045 * Math.sin(k * 0.42) + 0.018 * Math.cos(k * 0.91);
        const tempK = targetTempK + Math.sin(k * 0.37) * 18 + Math.cos(k * 0.8) * 9;
        return { timePs, energyEv: -1101.42 + deltaEv, deltaEv, tempK };
      });
      const minD = Math.min(...raw.map((r) => r.deltaEv), -0.06);
      const maxD = Math.max(...raw.map((r) => r.deltaEv), 0.06);
      const span = maxD - minD;
      const pts: [number, number][] = raw.map((r, i) => [
        X0 + (i / (len - 1)) * W,
        Y_TOP + ((maxD - r.deltaEv) / span) * H,
      ]);
      const tempPts: [number, number][] = raw.map((r, i) => [
        X0 + (i / (len - 1)) * W,
        Y_TOP + Math.min(1, Math.max(0, 0.5 - (r.tempK - targetTempK) / 120)) * H,
      ]);
      const last = raw[raw.length - 1];
      return {
        title: '演示态 · 非真实计算',
        pts: pts as ([number, number] | null)[],
        tempPts: tempPts as ([number, number] | null)[],
        yMaxLabel: `+${maxD.toFixed(2)}`,
        yMinLabel: `${minD.toFixed(2)}`,
        kpi1Label: '累计时间',
        kpi1: `${last.timePs.toFixed(3)} ps`,
        kpi2Label: '势能 (eV)',
        kpi2: last.energyEv.toFixed(3),
        kpi3Label: '瞬时温度',
        kpi3: `${Math.round(last.tempK)} K`,
        indeterminate: true,
        settledWidth: '0%',
        caption: `样式预览 · 目标 ${targetTempK} K（非真实计算）`,
        scrubText: (idx: number) => {
          const p = raw[idx];
          return p ? `${p.timePs.toFixed(3)} ps · ${p.energyEv.toFixed(3)} eV · ${Math.round(p.tempK)} K` : '';
        },
      };
    }

    const validE = mdHistory.map((p) => p.deltaValue).filter((v): v is number => v !== null);
    const lastMd = mdHistory[mdHistory.length - 1];
    const latestValidMd = [...mdHistory].reverse().find((p) => p.energyValue !== null);
    const unit = latestValidMd?.energyUnit ?? 'eV';
    const hasProtection = Boolean(latestValidMd?.includesProtection);
    if (validE.length > 0 && lastMd) {
      const minD = Math.min(...validE);
      const maxD = Math.max(...validE, minD + 0.01);
      const span = maxD - minD;
      const pts: ([number, number] | null)[] = mdHistory.map((p, idx) => {
        if (p.deltaValue === null) return null;
        const frac = mdHistory.length === 1 ? 0.06 : idx / Math.max(1, mdHistory.length - 1);
        return [X0 + frac * W, Y_TOP + ((maxD - p.deltaValue) / span) * H];
      });
      const temps = mdHistory.map((p) => p.temperatureK).filter((v): v is number => v !== undefined);
      const tempPts: ([number, number] | null)[] = temps.length
        ? mdHistory.map((p, idx) => {
            if (p.temperatureK === undefined) return null;
            const frac = mdHistory.length === 1 ? 0.06 : idx / Math.max(1, mdHistory.length - 1);
            const norm = Math.min(1, Math.max(0, 0.5 - (p.temperatureK - targetTempK) / Math.max(60, targetTempK * 0.45)));
            return [X0 + frac * W, Y_TOP + norm * H];
          })
        : [];
      const hasTemp = lastMd.temperatureK !== undefined;
      return {
        title: hasProtection ? '原始观测曲线（含保护势）' : '真实 MD 势能曲线',
        pts,
        tempPts,
        yMaxLabel: `${maxD >= 0 ? '+' : ''}${maxD.toFixed(unit === 'Eh' ? 4 : 2)}`,
        yMinLabel: `${minD.toFixed(unit === 'Eh' ? 4 : 2)}`,
        kpi1Label: '累计时间',
        kpi1: `${lastMd.timePs.toFixed(3)} ps`,
        kpi2Label: hasProtection ? `含保护总势能 (${unit})` : `势能 (${unit})`,
        kpi2:
          latestValidMd?.energyValue !== undefined && latestValidMd.energyValue !== null
            ? latestValidMd.energyValue.toFixed(unit === 'Eh' ? 5 : 3)
            : '—',
        kpi3Label: hasTemp ? '瞬时温度' : `ΔE (${unit})`,
        kpi3: hasTemp
          ? `${Math.round(lastMd.temperatureK!)} K`
          : latestValidMd?.deltaValue !== undefined && latestValidMd.deltaValue !== null
            ? `${latestValidMd.deltaValue >= 0 ? '+' : ''}${latestValidMd.deltaValue.toFixed(unit === 'Eh' ? 4 : 3)}`
            : '—',
        indeterminate: running,
        settledWidth: '0%',
        caption: running ? `实时追踪 ${mdHistory.length} 帧真实 MD` : `已记录 ${mdHistory.length} 帧真实轨迹`,
        scrubText: (idx: number) => {
          const p = mdHistory[idx];
          if (!p) return '';
          const eStr =
            p.energyValue !== null
              ? `${p.energyValue.toFixed(p.energyUnit === 'Eh' ? 5 : 3)} ${p.energyUnit}${p.includesProtection ? ' (含保护)' : ''}`
              : '缺失';
          const tStr = p.temperatureK !== undefined ? ` · ${Math.round(p.temperatureK)} K` : '';
          return `${p.timePs.toFixed(3)} ps · ${eStr}${tStr}`;
        },
      };
    }

    return {
      title: '真实 MD 势能曲线',
      pts: [] as ([number, number] | null)[],
      tempPts: [] as ([number, number] | null)[],
      yMaxLabel: '0.0',
      yMinLabel: '—',
      kpi1Label: '累计时间',
      kpi1: lastMd ? `${lastMd.timePs.toFixed(3)} ps` : '—',
      kpi2Label: '势能',
      kpi2: '—',
      kpi3Label: '目标温度',
      kpi3: `${targetTempK} K`,
      indeterminate: running,
      settledWidth: '0%',
      caption: running ? '正在等待首个有效能量帧…' : '本帧未返回能量观测值',
      scrubText: () => '',
    };
  }, [cell, metric, mode, isDemo, demoStep, effectiveOptHistory, mdHistory, maxSteps, targetTempK, running, statusText]);

  const { lineD, areaD, tempD, validPts, lastValid } = useMemo(() => {
    const primary = buildSegmentedPaths(chart.pts, 84, Boolean(cell));
    const temp = buildSegmentedPaths(chart.tempPts, 84);
    const valid = chart.pts
      .map((pt, idx) => (pt ? { pt, idx } : null))
      .filter((entry): entry is { pt: [number, number]; idx: number } => entry !== null);
    return {
      lineD: primary.lineD,
      areaD: primary.areaD,
      tempD: temp.lineD,
      validPts: valid,
      lastValid: valid[valid.length - 1],
    };
  }, [chart.pts, chart.tempPts, cell]);

  const hoveredEntry = hoverIdx !== null && chart.pts[hoverIdx] ? { pt: chart.pts[hoverIdx]!, idx: hoverIdx } : null;

  const nearestPoint = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!validPts.length) return;
    const matrix=event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const svgX = new DOMPoint(event.clientX,event.clientY).matrixTransform(matrix.inverse()).x;
    let nearest = validPts[0];
    let minDist = Math.abs(nearest.pt[0] - svgX);
    for (const item of validPts) {
      const dist = Math.abs(item.pt[0] - svgX);
      if (dist < minDist) {
        minDist = dist;
        nearest = item;
      }
    }
    return nearest.idx;
  };

  const replay=cell?.onSelect;
  const selected=cell?.selected;
  return (<>
    <div
      ref={shellRef}
      className="opus-curve-shell"
      data-testid={`opus-curve-monitor-${mode}`}
      data-expanded={isExpanded}
      data-cell-result={cell&&!running||undefined}
      data-running={running || isDemo}
    >
      {!isExpanded ? (
        <div className="opus-curve-collapsed">
          <span className="opus-curve-collapsed-label">
            {mode === 'opt' ? <TrendingDown size={13} aria-hidden="true" /> : <Activity size={13} aria-hidden="true" />}
            <span>
              {hasRealPoints
                ? (mode === 'opt' ? '上次优化收敛曲线（已收起）' : '上次 MD 势能曲线（已收起）')
                : (mode === 'opt' ? '能量收敛曲线 · 运行时自动展开' : 'MD 势能曲线 · 运行时自动展开')}
            </span>
          </span>
          {hasRealPoints ? (
            <button
              type="button"
              className="opus-curve-preview-btn"
              onClick={() => setCollapsedManually(false)}
              title="重新展开上次记录的真实收敛曲线"
            >
              <span>展开曲线</span>
            </button>
          ) : (
            <button
              type="button"
              className="opus-curve-preview-btn"
              onClick={() => setDemoActive(true)}
              title="仅预览能量曲线视觉与交互效果，不运行真实计算"
            >
              <Play size={10} aria-hidden="true" />
              <span>样式预览</span>
            </button>
          )}
        </div>
      ) : (
        <div className="opus-curve-expanded">
          <div className="opus-curve-topbar">
            <span className={'opus-curve-badge' + (isDemo ? ' is-demo' : '')}>
              <span className="opus-curve-badge-dot" aria-hidden="true" />
              <span>{chart.title}</span>
              {!running && !isDemo && hasRealPoints && settledRevision !== undefined && structureRevision !== undefined && structureRevision !== settledRevision && (
                <span className="opus-curve-stale-pill">结构已改动</span>
              )}
            </span>
            <div className="opus-curve-top-actions">
              {isDemo ? (
                <button
                  type="button"
                  className="opus-curve-preview-btn"
                  onClick={() => setDemoActive(false)}
                  title="退出视觉预览并收起"
                >
                  <X size={10} aria-hidden="true" />
                  <span>退出预览</span>
                </button>
              ) : (
                !running && (
                  <button
                    type="button"
                    className="opus-curve-preview-btn"
                    onClick={() => { if (selected!==undefined) replay?.(cell!.frames.length-1); setCollapsedManually(true); }}
                    title="收起曲线区"
                  >
                    <ChevronUp size={11} aria-hidden="true" />
                    <span>收起</span>
                  </button>
                )
              )}
            </div>
          </div>

          <div className="opus-curve-kpis">
            <div className="opus-curve-kpi">
              <small>{chart.kpi1Label}</small>
              <strong>{chart.kpi1}</strong>
            </div>
            <div className="opus-curve-kpi">
              <small>{chart.kpi2Label}</small>
              <strong>{chart.kpi2}</strong>
            </div>
            <div className="opus-curve-kpi">
              <small>{chart.kpi3Label}</small>
              <strong className="is-delta">{chart.kpi3}</strong>
            </div>
          </div>

          <div className="opus-curve-plot-wrap">
            {/* @es-bloodline-allow raw-data-svg: 建模右侧栏 92px 紧凑实时收敛微曲线（侧栏迷你监控器，非可编辑主 ScientificPlot 图窗） */}
            <svg
              className="opus-curve-svg"
              viewBox="0 0 338 92"
              role="img"
              aria-label={cell?'变晶曲线 · '+cellMetrics[metric][0]:mode === 'opt' ? '预优化实时能量曲线' : '分子动力学实时能量曲线'}
              preserveAspectRatio={cell?'none':undefined}
              onPointerMove={event=>setHoverIdx(nearestPoint(event)??null)}
              onClick={replay?event=>{const idx=nearestPoint(event); if(idx!==undefined)replay(idx);}:undefined}
              onPointerLeave={() => setHoverIdx(null)}
            >
              <defs>
                <linearGradient id={`opusArea-${gradId}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--opus-accent, #1a8372)" stopOpacity="0.24" />
                  <stop offset="100%" stopColor="var(--opus-accent, #1a8372)" stopOpacity="0.01" />
                </linearGradient>
              </defs>
              <line x1="34" y1="14" x2="332" y2="14" className="opus-curve-gridline" />
              <line x1="34" y1="48" x2="332" y2="48" className="opus-curve-gridline" />
              <line x1="34" y1="82" x2="332" y2="82" className="opus-curve-gridline" />
              <text x="30" y="16" textAnchor="end" className="opus-curve-axis-label">{chart.yMaxLabel}</text>
              <text x="30" y="84" textAnchor="end" className="opus-curve-axis-label">{chart.yMinLabel}</text>
              {mode === 'md' && tempD && <line x1="34" y1="48" x2="332" y2="48" className="opus-curve-target-line" />}
              {areaD && <path d={areaD} fill={`url(#opusArea-${gradId})`} />}
              {tempD && <path d={tempD} className="opus-curve-temp-path" />}
              {lineD && <path d={lineD} className="opus-curve-path" />}
              {lastValid && (
                <>
                  <circle cx={lastValid.pt[0]} cy={lastValid.pt[1]} r="5.5" fill="var(--opus-accent, #1a8372)" fillOpacity="0.22" />
                  <circle cx={lastValid.pt[0]} cy={lastValid.pt[1]} r="2.8" fill="var(--opus-accent, #1a8372)" />
                </>
              )}
              {cell && validPts.length<60 && validPts.map(({idx,pt})=>
                <circle key={idx} cx={pt[0]} cy={pt[1]} r={idx===selected?4:2.3} fill="var(--opus-accent)" />)}
              {selected!==undefined&&chart.pts[selected]&&<line className="opus-curve-scrub-line"
                x1={chart.pts[selected]![0]} x2={chart.pts[selected]![0]} y1="10" y2="84"/>}
              {hoveredEntry && (
                <>
                  <line x1={hoveredEntry.pt[0]} y1="10" x2={hoveredEntry.pt[0]} y2="84" className="opus-curve-scrub-line" />
                  <circle
                    cx={hoveredEntry.pt[0]}
                    cy={hoveredEntry.pt[1]}
                    r="4"
                    fill="var(--ui-surface-bg, #ffffff)"
                    stroke="var(--opus-accent, #1a8372)"
                    strokeWidth="2"
                  />
                </>
              )}
            </svg>
            {hoveredEntry && chart.scrubText(hoveredEntry.idx) && (
              <div className="opus-curve-scrub-tip">{chart.scrubText(hoveredEntry.idx)}</div>
            )}
          </div>

          {(running || isDemo) && (
            <div className="opus-curve-progress-track" aria-hidden="true">
              <div
                className={'opus-curve-progress-fill' + (chart.indeterminate ? ' is-indeterminate' : '')}
                style={chart.indeterminate ? undefined : { width: chart.settledWidth }}
              />
            </div>
          )}

          <div className="opus-curve-foot">
            <span>{chart.caption}</span>
            {cell&&<select aria-label="变晶曲线指标" value={metric} onChange={e=>setMetric(e.target.value as CellMetric)}>
              {Object.entries(cellMetrics).map(([key,[name]])=><option key={key} value={key}>{name}</option>)}
            </select>}
          </div>
          {cell&&replay&&cell.frames.length>1&&<div className="cell-curve-replay">
            <input type="range" aria-label="回看变晶帧" min={0} max={cell.frames.length-1}
              value={selected??cell.frames.length-1} onChange={event=>replay(event.target.valueAsNumber)} />
            {selected!==undefined&&<button type="button" className="opus-curve-preview-btn"
              onClick={()=>replay(cell.frames.length-1)}>返回末帧</button>}
          </div>}
        </div>
      )}
    </div>
    {cell&&<CellChanges run={cell}/>}
    </>);
}
