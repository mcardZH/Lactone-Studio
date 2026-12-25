import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';

export interface AnalysisDrawerProps {
  /** Drawer heading displayed on the collapsible strip. */
  title: string;
  /** Optional concise badge/count shown next to the title (e.g. `12 行` / `PDOS 参数`). */
  summary?: string;
  /** Controlled open state. */
  open?: boolean;
  /** Default open state when uncontrolled (defaults to false so plots keep vertical room). */
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
  /** Preserves the ES native `↗` detach window button right beside the drawer toggle. */
  onDetach?(): void;
  detachLabel?: string;
  detachDisabled?: boolean;
  /** Optional extra inline actions on the drawer header. */
  headerActions?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}

/**
 * Unified ES secondary analysis drawer (DEC-35 / J-14 F2).
 *
 * Tucks secondary plot controls, projection editors, or companion data tables cleanly beside/below
 * `<ScientificPlot>` while preserving the authentic ES `↗` detach trigger and zero-clutter layout.
 */
export function AnalysisDrawer({
  title,
  summary,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  onDetach,
  detachLabel = '独立窗口打开',
  detachDisabled = false,
  headerActions,
  children,
  className,
  testId,
}: AnalysisDrawerProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const bodyId = useId();

  const toggle = () => {
    const next = !open;
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <section
      className={`es-analysis-drawer${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId ?? 'es-analysis-drawer'}
      data-open={open ? 'true' : 'false'}
      aria-label={title}
    >
      <header className="es-analysis-drawer-header">
        <button
          type="button"
          className="es-analysis-drawer-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={toggle}
        >
          <span className="es-analysis-drawer-chevron" aria-hidden="true">
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <span className="es-analysis-drawer-title">{title}</span>
          {summary && <span className="es-analysis-drawer-summary">{summary}</span>}
        </button>
        <div className="es-analysis-drawer-actions">
          {headerActions}
          {onDetach && (
            <button
              type="button"
              className="es-analysis-drawer-detach icon-button"
              aria-label={detachLabel}
              title={detachLabel}
              disabled={detachDisabled}
              onClick={onDetach}
            >
              <ExternalLink size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      <div id={bodyId} className="es-analysis-drawer-body" hidden={!open}>
        {open ? children : null}
      </div>
    </section>
  );
}

export default AnalysisDrawer;
