import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Check, Moon, Palette, Sun, Type } from 'lucide-react';
import {
  readInterfaceParadigm,
  setInterfaceParadigm,
  subscribeInterfaceParadigm,
} from './interface-paradigm-preferences';
import {
  OPUS_VISUAL_EDITIONS,
  setOpusVisualEdition,
  useOpusVisualEdition,
} from './opus-review-edition';
import {
  OPUS_FONT_PRESETS,
  setOpusFontPreset,
  useOpusFontPreset,
} from './opus-font-presets';

/** Minimal topbar appearance quick controls (day/night + 8-skin + 4 offline fonts)
 *  synced live with Settings -> 界面 and detached popouts. */
export default function WorkspaceDayNightToggle() {
  const paradigm = useSyncExternalStore(
    (cb) => subscribeInterfaceParadigm(cb),
    readInterfaceParadigm,
    () => 'studio' as const,
  );
  const edition = useOpusVisualEdition();
  const fontPreset = useOpusFontPreset();
  const isDark = paradigm === 'dark-studio';
  const currentMeta = OPUS_VISUAL_EDITIONS.find((item) => item.id === edition) ?? OPUS_VISUAL_EDITIONS.find((item) => item.id === 'spatial') ?? OPUS_VISUAL_EDITIONS[0];
  const currentFont = OPUS_FONT_PRESETS.find((item) => item.id === fontPreset) ?? OPUS_FONT_PRESETS[0];

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const owner = trigger?.ownerDocument;
    if (!trigger || !owner) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const popWidth = popoverRef.current?.offsetWidth || 312;
      const popHeight = popoverRef.current?.offsetHeight || 340;
      const vw = owner.documentElement.clientWidth;
      const vh = owner.documentElement.clientHeight;
      const left = Math.max(8, Math.min(rect.right - popWidth, vw - popWidth - 8));
      const top = rect.bottom + 6 + popHeight > vh - 8
        ? Math.max(8, rect.top - popHeight - 6)
        : rect.bottom + 6;
      setPos({ top, left });
    };
    place();
    const win = owner.defaultView;
    win?.addEventListener('resize', place);
    return () => win?.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const owner = triggerRef.current?.ownerDocument ?? document;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    owner.addEventListener('pointerdown', onPointerDown, true);
    owner.addEventListener('keydown', onKeyDown, true);
    return () => {
      owner.removeEventListener('pointerdown', onPointerDown, true);
      owner.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const ownerDoc = triggerRef.current?.ownerDocument;

  return (
    <span className="workspace-appearance-quick">
      <button
        type="button"
        className="workspace-daynight-toggle"
        data-testid="workspace-daynight-toggle"
        aria-pressed={isDark}
        aria-label={isDark ? '切换到日间模式' : '切换到夜间模式'}
        title={isDark ? '切换为日间清透模式' : '切换为夜间深色影棚'}
        onClick={() => setInterfaceParadigm(isDark ? 'studio' : 'dark-studio')}
      >
        {isDark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
      </button>
      <button
        ref={triggerRef}
        type="button"
        className="workspace-theme-quick-toggle"
        data-testid="workspace-theme-quick-toggle"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="快速切换界面主题色"
        title={`配色：${currentMeta.short} · 字体：${currentFont.short}（点击快切）`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="workspace-theme-quick-dot" style={{ background: currentMeta.swatch }} aria-hidden="true" />
        <Palette size={13} aria-hidden="true" />
      </button>
      {open && ownerDoc && createPortal(
        <div
          ref={popoverRef}
          className="workspace-theme-quick-popover workspace-appearance-studio-popover"
          data-testid="workspace-theme-quick-popover"
          role="menu"
          aria-label="快速切换界面配色与字体"
          style={pos ? { top: `${pos.top}px`, left: `${pos.left}px` } : { top: '44px', right: '12px' }}
        >
          <div className="workspace-theme-quick-header">
            <span>界面配色（8 套）</span>
            <small>{currentMeta.short}</small>
          </div>
          <div className="workspace-theme-quick-grid">
            {OPUS_VISUAL_EDITIONS.map((item) => {
              const selected = item.id === edition;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="workspace-theme-quick-option"
                  data-selected={selected ? 'true' : undefined}
                  title={item.tag}
                  onClick={() => setOpusVisualEdition(item.id)}
                >
                  <span className="workspace-theme-quick-swatch" style={{ background: item.swatch }} aria-hidden="true" />
                  <span className="workspace-theme-quick-name">{item.short}</span>
                  {selected && <Check size={12} className="workspace-theme-quick-check" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <div className="workspace-theme-quick-divider" />
          <div className="workspace-theme-quick-header">
            <span><Type size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} aria-hidden="true" />界面字体</span>
            <small>{currentFont.short}</small>
          </div>
          <div className="workspace-font-specimen" title={currentFont.note}>
            <span className="workspace-font-specimen-main">构象与轨道 · GFN2-xTB</span>
            <code className="workspace-font-specimen-num">-530.25 kcal·mol⁻¹</code>
          </div>
          <div className="workspace-font-quick-grid" data-testid="workspace-font-quick-grid">
            {OPUS_FONT_PRESETS.map((item) => {
              const selected = item.id === fontPreset;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="workspace-font-quick-option"
                  data-selected={selected ? 'true' : undefined}
                  data-font-id={item.id}
                  title={`${item.pairing} — ${item.note}`}
                  onClick={() => setOpusFontPreset(item.id)}
                >
                  <span className="workspace-font-name" style={{ fontFamily: item.uiFamily }}>{item.short}</span>
                  {selected && <Check size={11} className="workspace-theme-quick-check" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>,
        ownerDoc.body,
      )}
    </span>
  );
}
