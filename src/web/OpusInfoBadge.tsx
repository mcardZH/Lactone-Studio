import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface OpusInfoBadgeProps {
  /** Accessible label & tooltip heading shown on hover/click */
  label: string;
  /** One or more static caveat / explanation lines preserved in DOM for a11y & tests */
  items: readonly ReactNode[];
  /** Visual accent tone: 'accent' follows theme primary, 'present' uses emerald, 'neutral' uses slate, 'warning' uses amber */
  tone?: 'accent' | 'present' | 'neutral' | 'warning';
  /** Preferred horizontal popover alignment (auto-clamped inside viewport) */
  align?: 'left' | 'center' | 'right';
  /** Optional id so controls can keep aria-describedby references intact */
  id?: string;
  testId?: string;
  className?: string;
  /** Optional status dot (used for cell-present indicator in Advanced Modeling) */
  dot?: boolean;
  dotPresent?: boolean;
}

interface PopoverCoords {
  top: number;
  left: number;
  placement: 'bottom' | 'top';
}

/**
 * Global compact "!" info capsule for static scientific caveats, usage notes & provenance disclaimers.
 * Renders its popover via React Portal on document.body with automatic viewport edge clamping so
 * ancestor `contain: paint` (running cards) and `overflow: hidden` never clip it.
 * Hover peeks; click pins open; Esc / outside click closes. Full text stays in DOM for SSR/a11y/tests.
 */
export default function OpusInfoBadge({
  label,
  items,
  tone = 'accent',
  align = 'left',
  id,
  testId,
  className = '',
  dot = false,
  dotPresent = false,
}: OpusInfoBadgeProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const noteId = useId();
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const filtered = items.filter((item) => item !== null && item !== undefined && item !== false && item !== '');
  const isOpen = pinned || hoverOpen;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setHoverOpen(false);
      closeTimerRef.current = null;
    }, 120);
  }, [clearCloseTimer]);

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const win = btn.ownerDocument?.defaultView;
    if (!win) return;
    const rect = btn.getBoundingClientRect();
    const popW = popoverRef.current?.offsetWidth || 268;
    const popH = popoverRef.current?.offsetHeight || 96;
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    const margin = 10;

    let left =
      align === 'right'
        ? rect.right - popW
        : align === 'center'
          ? rect.left + rect.width / 2 - popW / 2
          : rect.left;
    left = Math.max(margin, Math.min(left, vw - popW - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const preferTop = spaceBelow < popH + 8 && spaceAbove > spaceBelow;
    const top = preferTop
      ? Math.max(margin, rect.top - popH - 6)
      : Math.min(vh - popH - margin, rect.bottom + 6);

    setCoords({ top, left, placement: preferTop ? 'top' : 'bottom' });
  }, [align]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const win = triggerRef.current?.ownerDocument?.defaultView;
    if (!win) return;
    const raf = win.requestAnimationFrame(updatePosition);
    const onResizeOrScroll = () => updatePosition();
    win.addEventListener('resize', onResizeOrScroll, { passive: true });
    win.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      win.cancelAnimationFrame(raf);
      win.removeEventListener('resize', onResizeOrScroll);
      win.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const doc = triggerRef.current?.ownerDocument;
    if (!doc) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setPinned(false);
      setHoverOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false);
        setHoverOpen(false);
        triggerRef.current?.focus();
      }
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  if (!filtered.length) return null;
  const summaryTitle = filtered.length === 1 && typeof filtered[0] === 'string' ? filtered[0] : label;
  const ownerBody = typeof document !== 'undefined' ? triggerRef.current?.ownerDocument?.body ?? document.body : null;

  const popoverBody = (
    <>
      {dot && <span className={`opus-adv-cell-dot${dotPresent ? ' is-present' : ''}`} aria-hidden="true" />}
      <div className="opus-info-badge-lines">
        {filtered.length > 1 && <strong className="opus-info-badge-heading">{label}</strong>}
        {filtered.map((item, idx) => (
          <p key={idx} className="opus-info-badge-item">{item}</p>
        ))}
      </div>
    </>
  );

  return (
    <span
      id={id}
      className={`opus-info-badge${className ? ` ${className}` : ''}`}
      data-tone={tone}
      data-align={align}
      data-open={isOpen ? 'true' : undefined}
      data-testid={testId}
      onClick={(event) => event.stopPropagation()}
      onPointerEnter={() => {
        clearCloseTimer();
        setHoverOpen(true);
      }}
      onPointerLeave={scheduleHoverClose}
    >
      <button
        ref={triggerRef}
        type="button"
        className="opus-info-badge-trigger"
        aria-label={label}
        aria-expanded={isOpen}
        aria-describedby={noteId}
        title={summaryTitle}
        onClick={(event) => {
          event.stopPropagation();
          setPinned((v) => !v);
        }}
      >
        !
      </button>
      {/* Keep full scientific note mounted in DOM for screen readers, SSR & tests */}
      <span id={noteId} className="opus-info-badge-sr" role="note">
        {popoverBody}
      </span>
      {isOpen && ownerBody && createPortal(
        <div
          ref={popoverRef}
          className="opus-info-badge-popover is-portal"
          data-tone={tone}
          data-placement={coords?.placement ?? 'bottom'}
          role="note"
          style={
            coords
              ? { position: 'fixed', top: `${coords.top}px`, left: `${coords.left}px`, visibility: 'visible' }
              : { position: 'fixed', top: '-9999px', left: '-9999px', visibility: 'hidden' }
          }
          onClick={(event) => event.stopPropagation()}
          onPointerEnter={clearCloseTimer}
          onPointerLeave={scheduleHoverClose}
        >
          {popoverBody}
        </div>,
        ownerBody,
      )}
    </span>
  );
}
