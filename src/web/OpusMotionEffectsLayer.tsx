import { useEffect, useRef, useState } from 'react';
import { useActiveInputSection } from './input-preview-linkage';
import {
  useOpusFiberBeamEnabled,
  useOpusInputEditPulse,
  useOpusMotionPack,
} from './opus-review-edition';

interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
  tone: 'accent' | 'select' | 'freeze' | 'danger';
}

interface FiberShot {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Zero-interference pointer-events-none GPU overlay layer powering:
 * 1. P3 Cross-Seam Fiber-Optic Photon Beam (toggleable right beside 折叠坐标!)
 * 2. M09 Liquid Morphing Pill (smooth elastic shared-element glide across left module rail & modeling tools)
 * Renders null when motion === `off`.
 */
export default function OpusMotionEffectsLayer() {
  const motion = useOpusMotionPack();
  const activeSection = useActiveInputSection();
  const fiberEnabled = useOpusFiberBeamEnabled();
  const editPulse = useOpusInputEditPulse();
  const active = motion !== 'off';

  const [shot, setShot] = useState<FiberShot | null>(null);
  const shotSeq = useRef(0);
  const lastEditPulseRef = useRef(editPulse);
  const [railPill, setRailPill] = useState<RectBox | null>(null);
  const [toolPill, setToolPill] = useState<RectBox | null>(null);

  // 1. P3 Cross-Seam Fiber-Optic Chain (persists cleanly while card is hovered/linked,
  //    live-tracking scroll & resize; retracts only when moving away or toggled off!)
  useEffect(() => {
    const isEditTrigger = editPulse !== lastEditPulseRef.current;
    lastEditPulseRef.current = editPulse;
    if (!active || !fiberEnabled || !activeSection) {
      setShot(null);
      return;
    }

    let frame = 0;
    const measureFiber = (bumpId: boolean) => {
      const preview = document.querySelector<HTMLElement>('[data-opus-docked="adjacent"]');
      const panel = document.querySelector<HTMLElement>('.workspace-input-panel:not([hidden])');
      if (!preview || !panel) {
        setShot(null);
        return;
      }
      const card =
        panel.querySelector<HTMLElement>('[data-opus-linked="true"]') ??
        panel.querySelector<HTMLElement>(`[data-input-section="${CSS.escape(activeSection)}"]`);
      const targetLine = isEditTrigger
        ? (preview.querySelector<HTMLElement>('.opus-tok-changed') ??
            preview.querySelector<HTMLElement>('.opus-tok-focus') ??
            preview.querySelector<HTMLElement>('.opus-ghost-inline') ??
            preview.querySelector<HTMLElement>('.opus-ghost-code-line') ??
            preview.querySelector<HTMLElement>('.opus-code-line.is-section-focus') ??
            preview.querySelector<HTMLElement>('.opus-code-line.is-route-linked'))
        : (preview.querySelector<HTMLElement>('.opus-ghost-inline') ??
            preview.querySelector<HTMLElement>('.opus-ghost-code-line') ??
            preview.querySelector<HTMLElement>('.opus-tok-focus') ??
            preview.querySelector<HTMLElement>('.opus-code-line.is-section-focus') ??
            preview.querySelector<HTMLElement>('.opus-code-line.is-route-linked') ??
            preview.querySelector<HTMLElement>('.opus-link-strip'));
      if (!card || !targetLine) {
        setShot(null);
        return;
      }

      const panelRect = panel.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const prevRect = preview.getBoundingClientRect();
      const lineRect = targetLine.getBoundingClientRect();
      if (cardRect.width <= 0 || lineRect.width <= 0) {
        setShot(null);
        return;
      }
      // Hide cleanly if source card scrolled completely out of the left panel viewport
      if (cardRect.bottom < panelRect.top + 8 || cardRect.top > panelRect.bottom - 8) {
        setShot(null);
        return;
      }
      const y1 = Math.max(panelRect.top + 16, Math.min(panelRect.bottom - 16, cardRect.top + Math.min(cardRect.height * 0.42, 34)));
      const y2 = Math.max(prevRect.top + 16, Math.min(prevRect.bottom - 16, lineRect.top + lineRect.height * 0.5));
      const x1 = Math.min(cardRect.right, panelRect.right) - 2;
      const x2 = prevRect.left + 8;
      if (x2 - x1 < -24 || x2 - x1 > 180) {
        setShot(null);
        return;
      }

      if (bumpId) shotSeq.current += 1;
      const id = shotSeq.current;
      setShot((prev) =>
        prev && !bumpId && prev.x1 === x1 && prev.y1 === y1 && prev.x2 === x2 && prev.y2 === y2
          ? prev
          : { id, x1, y1, x2, y2 },
      );
    };

    frame = window.requestAnimationFrame(() => measureFiber(true));
    const onGeometryChange = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => measureFiber(false));
    };

    const panel = document.querySelector<HTMLElement>('.workspace-input-panel');
    const scroller = document.querySelector<HTMLElement>('.opus-code-scroller');
    panel?.addEventListener('scroll', onGeometryChange, { passive: true, capture: true });
    scroller?.addEventListener('scroll', onGeometryChange, { passive: true });
    window.addEventListener('resize', onGeometryChange, { passive: true });

    return () => {
      window.cancelAnimationFrame(frame);
      panel?.removeEventListener('scroll', onGeometryChange, true);
      scroller?.removeEventListener('scroll', onGeometryChange);
      window.removeEventListener('resize', onGeometryChange);
    };
  }, [active, fiberEnabled, activeSection, editPulse]);

  // 2. M09 Liquid Morphing Pill tracking active rail & modeling tool buttons
  //    Scoped strictly to the two rail containers (NOT document.body!) with rAF coalescing & shallow equality
  useEffect(() => {
    if (!active || motion !== 'liquid') {
      setRailPill(null);
      setToolPill(null);
      return;
    }

    const sameBox = (a: RectBox | null, b: RectBox | null) =>
      a === b ||
      (a !== null &&
        b !== null &&
        Math.abs(a.left - b.left) < 0.5 &&
        Math.abs(a.top - b.top) < 0.5 &&
        Math.abs(a.width - b.width) < 0.5 &&
        Math.abs(a.height - b.height) < 0.5 &&
        a.tone === b.tone);

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const railBtn = document.querySelector<HTMLElement>(
        '.workspace-module-rail button:not(.workspace-symbol):is([aria-pressed="true"], [aria-current="page"], .active)',
      );
      let nextRail: RectBox | null = null;
      if (railBtn && railBtn.offsetParent !== null) {
        const r = railBtn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          nextRail = { left: r.left, top: r.top, width: r.width, height: r.height, tone: 'accent' };
        }
      }
      setRailPill((prev) => (sameBox(prev, nextRail) ? prev : nextRail));

      const toolBtn = document.querySelector<HTMLElement>(
        '.model-tool-rail:not([hidden]) .workbench-tool-grid:not(.is-editing) button:is([aria-pressed="true"], [data-hold-active="true"]):not(.element-preset-card):not([data-element])',
      );
      let nextTool: RectBox | null = null;
      if (toolBtn && toolBtn.offsetParent !== null) {
        const railScroll = toolBtn.closest<HTMLElement>('.workspace-common-tools');
        const r = toolBtn.getBoundingClientRect();
        const clip = railScroll?.getBoundingClientRect();
        const visibleInRail = !clip || (r.top >= clip.top - 2 && r.bottom <= clip.bottom + 2);
        if (r.width > 0 && r.height > 0 && visibleInRail) {
          const isSelect = Boolean(toolBtn.closest('[data-action-id^="select."]'));
          const isFreeze = Boolean(toolBtn.closest('.model-freeze-tools'));
          const isDanger = toolBtn.dataset.testid === 'model-tool-delete';
          nextTool = {
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
            tone: isDanger ? 'danger' : isFreeze ? 'freeze' : isSelect ? 'select' : 'accent',
          };
        }
      }
      setToolPill((prev) => (sameBox(prev, nextTool) ? prev : nextTool));
    };

    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();
    const obs = new MutationObserver(schedule);
    const leftRail = document.querySelector('.workspace-module-rail');
    const rightRail = document.querySelector('.model-tool-rail');
    if (leftRail) {
      obs.observe(leftRail, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-current', 'class'] });
    }
    if (rightRail) {
      obs.observe(rightRail, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'data-hold-active', 'hidden'] });
    }
    if (!leftRail && !rightRail) {
      obs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-current', 'data-hold-active'] });
    }
    const toolScroller = rightRail?.closest<HTMLElement>('.workspace-common-tools');
    window.addEventListener('resize', schedule, { passive: true });
    toolScroller?.addEventListener('scroll', schedule, { passive: true });
    return () => {
      obs.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', schedule);
      toolScroller?.removeEventListener('scroll', schedule);
    };
  }, [active, motion]);

  if (!active) return null;

  const dx = shot ? Math.max(36, Math.abs(shot.x2 - shot.x1) * 0.65) : 36;
  const pathD = shot
    ? `M ${shot.x1} ${shot.y1} C ${shot.x1 + dx} ${shot.y1}, ${shot.x2 - dx} ${shot.y2}, ${shot.x2} ${shot.y2}`
    : '';

  return (
    <div className="opus-effects-layer" data-testid="opus-motion-effects-layer" aria-hidden="true">
      {motion === 'liquid' && railPill && (
        <div
          className="opus-liquid-capsule is-rail"
          style={{
            transform: `translate3d(${railPill.left}px, ${railPill.top}px, 0)`,
            width: `${railPill.width}px`,
            height: `${railPill.height}px`,
          }}
        />
      )}
      {motion === 'liquid' && toolPill && (
        <div
          className={`opus-liquid-capsule is-tool tone-${toolPill.tone}`}
          style={{
            transform: `translate3d(${toolPill.left}px, ${toolPill.top}px, 0)`,
            width: `${toolPill.width}px`,
            height: `${toolPill.height}px`,
          }}
        />
      )}
      {shot && (
        <svg className="opus-fiber-svg" key={shot.id}>
          <defs>
            <linearGradient
              id={`opusFiberGrad-${shot.id}`}
              gradientUnits="userSpaceOnUse"
              x1={shot.x1}
              y1={shot.y1}
              x2={shot.x2}
              y2={shot.y2}
            >
              <stop offset="0%" stopColor="var(--opus-flow-deep, var(--opus-accent))" stopOpacity="0.28" />
              <stop offset="52%" stopColor="var(--opus-flow-1, var(--opus-accent))" stopOpacity="0.98" />
              <stop offset="100%" stopColor="var(--opus-flow-2, #ffffff)" stopOpacity="1" />
            </linearGradient>
          </defs>
          <path pathLength={100} className="opus-fiber-glow" d={pathD} stroke={`url(#opusFiberGrad-${shot.id})`} />
          <path pathLength={100} className="opus-fiber-core" d={pathD} stroke={`url(#opusFiberGrad-${shot.id})`} />
          <circle className="opus-fiber-end" cx={shot.x2} cy={shot.y2} r="4.5" />
        </svg>
      )}
    </div>
  );
}
