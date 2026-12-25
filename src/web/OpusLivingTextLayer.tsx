import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

interface ScrubHudState {
  x: number;
  y: number;
  label: string;
  value: string;
}

interface CopyToastState {
  id: number;
  x: number;
  y: number;
  text: string;
}

function isScrubbableNumericInput(el: Element | null): el is HTMLInputElement {
  if (!(el instanceof HTMLInputElement)) return false;
  if (el.disabled || el.readOnly) return false;
  if (el.type === 'number') return true;
  if (el.classList.contains('numeric-input-direct')) return true;
  const mode = el.getAttribute('inputmode');
  return mode === 'numeric' || mode === 'decimal';
}

function resolveNumericStep(input: HTMLInputElement, startText: string): { step: number; decimals: number } {
  const attrStep = Number(input.step);
  if (input.step && input.step !== 'any' && Number.isFinite(attrStep) && attrStep > 0) {
    const stepStr = String(attrStep);
    const dot = stepStr.indexOf('.');
    return { step: attrStep, decimals: dot >= 0 ? Math.min(6, stepStr.length - dot - 1) : 0 };
  }
  if (input.getAttribute('inputmode') === 'numeric') {
    return { step: 1, decimals: 0 };
  }
  const trimmed = startText.trim();
  const dot = trimmed.indexOf('.');
  if (dot >= 0 && !/[eE]/.test(trimmed)) {
    const decimals = Math.min(4, Math.max(1, trimmed.length - dot - 1));
    return { step: Number((10 ** -decimals).toFixed(decimals)), decimals };
  }
  return { step: 1, decimals: 0 };
}

function setReactInputValue(input: HTMLInputElement, nextValue: string) {
  const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  proto?.set?.call(input, nextValue);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Global zero-intrusion Living Scientific Text runtime:
 * 1. Scrubbable Numeric Labels: press & drag horizontally (>4px) on any numeric field's label
 *    to smoothly scrub its numeric value (plain clicks still focus the input normally!).
 * 2. Double-click quick copy on scientific readout values (`.postprocess-energy-number`,
 *    `.postprocess-values dd`, `.postprocess-final-energy strong`) with micro `✓ 已复制` pill.
 */
export default function OpusLivingTextLayer() {
  const [scrubHud, setScrubHud] = useState<ScrubHudState | null>(null);
  const [copyToast, setCopyToast] = useState<CopyToastState | null>(null);

  useEffect(() => {
    let activeCleanup: (() => void) | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      // Never hijack direct clicks on interactive controls
      if (target.closest('input, select, textarea, button, a, summary, [role="button"], [role="switch"], [role="slider"]')) {
        return;
      }
      const label = target.closest('label');
      if (!label) return;
      const candidateInputs = [...label.querySelectorAll('input')].filter(isScrubbableNumericInput);
      if (candidateInputs.length !== 1) return;
      const input = candidateInputs[0];
      const startNum = Number(input.value);
      if (!Number.isFinite(startNum) || input.value.trim() === '') return;

      const labelSpan =
        label.querySelector('.shared-input-field-label') ??
        label.firstElementChild;
      const rawLabel = (labelSpan?.textContent || label.textContent || input.getAttribute('aria-label') || '数值')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 18);

      const { step, decimals } = resolveNumericStep(input, input.value);
      const minAttr = input.min !== '' ? Number(input.min) : input.getAttribute('aria-valuemin') != null ? Number(input.getAttribute('aria-valuemin')) : undefined;
      const maxAttr = input.max !== '' ? Number(input.max) : input.getAttribute('aria-valuemax') != null ? Number(input.getAttribute('aria-valuemax')) : undefined;
      const min = minAttr !== undefined && Number.isFinite(minAttr) ? minAttr : undefined;
      const max = maxAttr !== undefined && Number.isFinite(maxAttr) ? maxAttr : undefined;

      const startX = event.clientX;
      const startY = event.clientY;
      let started = false;
      let lastApplied = input.value;

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        if (!started) {
          if (Math.abs(dx) < 5) return;
          started = true;
          document.documentElement.dataset.opusScrubbing = 'true';
        }
        moveEvent.preventDefault();
        const fineFactor = moveEvent.shiftKey ? 0.2 : 1;
        const ticks = Math.round(dx / 6);
        let nextNum = startNum + ticks * step * fineFactor;
        if (min !== undefined) nextNum = Math.max(min, nextNum);
        if (max !== undefined) nextNum = Math.min(max, nextNum);
        const formatted = decimals > 0
          ? Number(nextNum.toFixed(Math.min(6, decimals + (moveEvent.shiftKey ? 1 : 0)))).toString()
          : String(Math.round(nextNum));
        if (formatted !== lastApplied) {
          lastApplied = formatted;
          setReactInputValue(input, formatted);
        }
        setScrubHud({
          x: moveEvent.clientX,
          y: Math.max(28, startY - 12),
          label: rawLabel,
          value: formatted,
        });
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        activeCleanup = null;
        if (started) {
          delete document.documentElement.dataset.opusScrubbing;
          setScrubHud(null);
          // Commit draft on release (triggers onBlur commit handlers cleanly)
          input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
          // Suppress synthetic click that would toggle/focus after drag
          const swallowClick = (clickEvt: MouseEvent) => {
            clickEvt.preventDefault();
            clickEvt.stopPropagation();
          };
          window.addEventListener('click', swallowClick, { capture: true, once: true });
          window.setTimeout(() => window.removeEventListener('click', swallowClick, true), 80);
        }
      };

      activeCleanup?.();
      activeCleanup = finish;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    };

    let toastTimer = 0;
    let toastSeq = 0;
    const onDblClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const readout = target.closest<HTMLElement>(
        '.postprocess-energy-number, .postprocess-values dd, .postprocess-final-energy strong, .opus-copyable-value, .trajectory-energy-copy-value, .trajectory-current-energy, .singlepoint-energy-hero, .singlepoint-breakdown-line',
      );
      if (!readout) return;
      const text = (readout.textContent || '').trim();
      if (!text || text.length > 64) return;
      void navigator.clipboard?.writeText?.(text).catch(() => {});
      const rect = readout.getBoundingClientRect();
      toastSeq += 1;
      setCopyToast({
        id: toastSeq,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.max(24, Math.round(rect.top - 6)),
        text,
      });
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => setCopyToast(null), 1050);
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('dblclick', onDblClick);
    return () => {
      activeCleanup?.();
      window.clearTimeout(toastTimer);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('dblclick', onDblClick);
    };
  }, []);

  if (!scrubHud && !copyToast) return null;

  return createPortal(
    <>
      {scrubHud && (
        <div
          className="opus-scrub-hud"
          style={{ left: `${scrubHud.x}px`, top: `${scrubHud.y}px` }}
          aria-hidden="true"
        >
          <span className="opus-scrub-hud-label">{scrubHud.label}</span>
          <strong className="opus-scrub-hud-val">{scrubHud.value}</strong>
        </div>
      )}
      {copyToast && (
        <div
          key={copyToast.id}
          className="opus-copy-micro-toast"
          style={{ left: `${copyToast.x}px`, top: `${copyToast.y}px` }}
          role="status"
        >
          ✓ 已复制 {copyToast.text}
        </div>
      )}
    </>,
    document.body,
  );
}
