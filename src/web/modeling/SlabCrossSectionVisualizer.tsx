import { useRef, useState } from 'react';

export type SlabFocusField = 'miller' | 'thickness' | 'start' | 'vacuum' | 'position' | null;

export interface SlabCrossSectionVisualizerProps {
  miller: string;
  spacing?: number;
  levels?: readonly number[];
  actualThickness?: number;
  lowerVacuum?: number;
  upperVacuum?: number;
  vacuumTotal: number;
  center: boolean;
  position: number;
  focusedField: SlabFocusField;
  disabled?: boolean;
  onSelectMiller(miller: string): void;
  onPositionChange(position: number, center: boolean): void;
}

const COMMON_MILLERS = [
  { label: '(0 0 1)', value: '0 0 1' },
  { label: '(1 0 0)', value: '1 0 0' },
  { label: '(1 1 0)', value: '1 1 0' },
  { label: '(1 1 1)', value: '1 1 1' },
] as const;

/**
 * Pure 2D interactive SVG cross-section ruler for Slab & Vacuum modeling.
 * Consumes real slabLayerGeometry / preview details only — zero 3D render/ edits.
 */
export default function SlabCrossSectionVisualizer(p: SlabCrossSectionVisualizerProps) {
  const trackRef = useRef<SVGSVGElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const thickness = Number.isFinite(p.actualThickness) && (p.actualThickness ?? 0) > 0
    ? p.actualThickness!
    : Math.max(2, (p.spacing ?? 2.5) * 2);
  const totalVac = Math.max(0, Number.isFinite(p.vacuumTotal) ? p.vacuumTotal : 15);
  const lowVac = Number.isFinite(p.lowerVacuum)
    ? Math.max(0, p.lowerVacuum!)
    : p.center
      ? totalVac / 2
      : Math.min(totalVac, Math.max(0, Number.isFinite(p.position) ? p.position : totalVac / 2));
  const upVac = Number.isFinite(p.upperVacuum)
    ? Math.max(0, p.upperVacuum!)
    : Math.max(0, totalVac - lowVac);
  const totalBox = Math.max(1, thickness + lowVac + upVac);

  // Proportional SVG geometry inside viewBox 0 0 300 124 (box spans y = 10..112 -> 102px)
  const boxTop = 10;
  const boxHeight = 102;
  const upH = Math.max(upVac > 0 ? 12 : 0, (upVac / totalBox) * boxHeight);
  const lowH = Math.max(lowVac > 0 ? 12 : 0, (lowVac / totalBox) * boxHeight);
  const slabH = Math.max(20, boxHeight - upH - lowH);
  const scale = boxHeight / (upH + slabH + lowH);
  const yUpH = upH * scale;
  const ySlabH = slabH * scale;
  const yLowH = lowH * scale;
  const slabTop = boxTop + yUpH;
  const slabBottom = slabTop + ySlabH;

  // Atomic layer horizontal markers inside slab
  const layerCount = Math.min(8, Math.max(2, p.levels?.length ? Math.round((thickness / (p.spacing || 2)) * p.levels.length) : 4));
  const layerYs = Array.from({ length: layerCount }, (_, idx) => {
    const frac = layerCount === 1 ? 0.5 : (idx + 0.5) / layerCount;
    return slabBottom - frac * (ySlabH - 6) - 3;
  });

  const handlePointer = (clientY: number) => {
    if (p.disabled || !trackRef.current || totalVac <= 0) return;
    const rect = trackRef.current.getBoundingClientRect();
    const relY = ((clientY - rect.top) / Math.max(1, rect.height)) * 124;
    const clampedFromBottom = Math.max(0, Math.min(boxHeight - ySlabH, boxTop + boxHeight - relY - ySlabH * 0.5));
    const maxSpan = Math.max(1, boxHeight - ySlabH);
    const nextPos = Number(((clampedFromBottom / maxSpan) * totalVac).toFixed(2));
    p.onPositionChange(nextPos, false);
  };

  const normalizedMiller = p.miller.trim().replace(/[\s,，;；]+/g, ' ');

  return (
    <div className="opus-slab-viz" data-testid="opus-slab-cross-section">
      <div className="opus-slab-viz-hd">
        <span className="opus-slab-viz-title">
          切面剖面示意 · <strong>({normalizedMiller || 'h k l'})</strong>
        </span>
        <div className="opus-slab-miller-chips" role="group" aria-label="常用晶面快填">
          {COMMON_MILLERS.map((item) => (
            <button
              key={item.value}
              type="button"
              disabled={p.disabled}
              className={'opus-slab-chip' + (normalizedMiller === item.value ? ' is-active' : '')}
              onClick={() => p.onSelectMiller(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <svg
        ref={trackRef}
        className={'opus-slab-svg' + (dragging ? ' is-dragging' : '')}
        viewBox="0 0 300 124"
        role="img"
        aria-label={`切面与真空剖面示意：表面厚度 ${thickness.toFixed(2)} Å，下方真空 ${lowVac.toFixed(2)} Å，上方真空 ${upVac.toFixed(2)} Å`}
        onPointerMove={(e) => {
          if (dragging) handlePointer(e.clientY);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
      >
        <defs>
          <pattern id="opusVacHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">
            <line x1="0" y1="0" x2="0" y2="8" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1.5" />
          </pattern>
        </defs>

        {/* Outer simulation cell frame */}
        <rect x="44" y={boxTop} width="160" height={boxHeight} rx="5" className="opus-slab-cell-frame" />

        {/* Upper vacuum band */}
        {yUpH > 1 && (
          <rect
            x="45"
            y={boxTop + 1}
            width="158"
            height={Math.max(0, yUpH - 1)}
            className={'opus-slab-vac' + (p.focusedField === 'vacuum' ? ' is-lit' : '')}
            fill="url(#opusVacHatch)"
          />
        )}

        {/* Lower vacuum band */}
        {yLowH > 1 && (
          <rect
            x="45"
            y={slabBottom}
            width="158"
            height={Math.max(0, yLowH - 1)}
            className={'opus-slab-vac' + (p.focusedField === 'vacuum' || p.focusedField === 'position' ? ' is-lit' : '')}
            fill="url(#opusVacHatch)"
          />
        )}

        {/* Interactive Crystal Slab Block */}
        <g
          className={'opus-slab-block' + (p.focusedField === 'thickness' || p.focusedField === 'miller' ? ' is-lit' : '')}
          style={{ cursor: p.disabled || totalVac <= 0 ? 'default' : 'ns-resize' }}
          onPointerDown={(e) => {
            if (p.disabled || totalVac <= 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDragging(true);
            handlePointer(e.clientY);
          }}
        >
          <rect x="46" y={slabTop} width="156" height={ySlabH} rx="3" className="opus-slab-fill" />
          {layerYs.map((ly, idx) => (
            <g key={idx} className="opus-slab-layer">
              <line x1="54" y1={ly} x2="194" y2={ly} />
              {[66, 94, 122, 150, 178].map((cx) => (
                <circle key={cx} cx={cx + (idx % 2 === 0 ? 0 : 6)} cy={ly} r="2.2" />
              ))}
            </g>
          ))}
          {/* Start cut-plane dashed indicator at slab bottom */}
          <line
            x1="40"
            y1={slabBottom}
            x2="208"
            y2={slabBottom}
            className={'opus-slab-cut-line' + (p.focusedField === 'start' || p.focusedField === 'position' ? ' is-lit' : '')}
          />
        </g>

        {/* Left thickness & position callouts */}
        <text x="36" y={slabTop + ySlabH * 0.5 + 3} textAnchor="end" className="opus-slab-lbl is-strong">
          {thickness.toFixed(1)} Å
        </text>
        {yUpH >= 14 && (
          <text x="124" y={boxTop + yUpH * 0.5 + 3} textAnchor="middle" className="opus-slab-lbl is-vac">
            上真空 {upVac.toFixed(1)} Å
          </text>
        )}
        {yLowH >= 14 && (
          <text x="124" y={slabBottom + yLowH * 0.5 + 3} textAnchor="middle" className="opus-slab-lbl is-vac">
            下真空 {lowVac.toFixed(1)} Å
          </text>
        )}

        {/* Right vertical total-c ruler */}
        <g className="opus-slab-ruler">
          <line x1="216" y1={boxTop} x2="216" y2={boxTop + boxHeight} />
          <line x1="212" y1={boxTop} x2="220" y2={boxTop} />
          <line x1="212" y1={boxTop + boxHeight} x2="220" y2={boxTop + boxHeight} />
          <text x="224" y={boxTop + boxHeight * 0.5 - 3} className="opus-slab-lbl">
            总高 c
          </text>
          <text x="224" y={boxTop + boxHeight * 0.5 + 10} className="opus-slab-lbl is-strong">
            {totalBox.toFixed(2)} Å
          </text>
        </g>
      </svg>

      <div className="opus-slab-viz-ft">
        <span>上下拖拽薄片可实时调层距 · {p.center ? '当前居中' : `距底 ${lowVac.toFixed(2)} Å`}</span>
        {!p.center && !p.disabled && (
          <button type="button" className="opus-slab-chip" onClick={() => p.onPositionChange(totalVac / 2, true)}>
            一键居中
          </button>
        )}
      </div>
    </div>
  );
}
