import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AnalysisWindowLease } from '../../modeling/contracts';
import { bootstrapWindowVisuals } from '../window-visual-bootstrap';
import { reachableAnalysisWindowBounds } from './analysis-workspace';
import './analysis-workspace.css';

interface Popup {
  window: Window;
  release(): void;
  header: HTMLElement;
  content: HTMLElement;
  lease?: AnalysisWindowLease;
}

/** Move the existing React subtree between hosts so its figure and cursor
 * remain shared, including an open source's transient plot controls. */
export default function DetachablePlotSurface({ title, children, onError }: {
  title: string; children: ReactNode; onError(message: string): void;
}) {
  const dock = useRef<HTMLDivElement>(null);
  const active = useRef<Popup | undefined>(undefined);
  const pending = useRef(false);
  const generation = useRef(0);
  const [content, setContent] = useState<HTMLElement>();
  const [popup, setPopup] = useState<Popup>();
  const [opening, setOpening] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  function restore(target: Popup, closed = false) {
    if (active.current !== target) return;
    active.current = undefined;
    dock.current?.appendChild(target.content);
    target.release();
    if (!closed && !target.lease && !target.window.closed) target.window.close();
    setPopup(undefined);
  }

  useLayoutEffect(() => {
    const slot = dock.current!;
    const node = slot.ownerDocument.createElement('div');
    node.className = 'analysis-instance-container';
    slot.appendChild(node);
    setContent(node);
    const bridge = slot.ownerDocument.defaultView?.sciyueDesktop;
    const unsubscribe = bridge?.onAnalysisWindowEvent?.(event => {
      const target = active.current;
      if (target?.lease && target.lease.leaseId === event.leaseId && event.kind === 'closed') restore(target, true);
    });
    return () => {
      generation.current++;
      unsubscribe?.();
      const target = active.current;
      active.current = undefined;
      node.remove();
      target?.release();
      if (target && !target.lease && !target.window.closed) target.window.close();
    };
  }, []);

  async function detach() {
    if (!content || pending.current || active.current) return;
    const owner = dock.current?.ownerDocument.defaultView;
    if (!owner) return;
    const instanceId = `analysis-${crypto.randomUUID()}`;
    const screen = owner.screen as Screen & { availLeft?: number; availTop?: number };
    const bounds = reachableAnalysisWindowBounds(undefined, { x: screen.availLeft ?? 0, y: screen.availTop ?? 0,
      width: screen.availWidth, height: screen.availHeight });
    const serial = generation.current;
    const bridge = owner.sciyueDesktop;
    const windowTitle = title + ' · Ester Studio';
    let lease: AnalysisWindowLease | undefined;
    let child: Window | null = null;
    let disposeVisuals: (() => void) | undefined;
    const release = () => {
      disposeVisuals?.();
      disposeVisuals = undefined;
      if (lease) {
        void bridge?.releaseAnalysisWindow?.({ leaseId: lease.leaseId }).catch(() => child?.close());
        lease = undefined;
      }
    };
    pending.current = true;
    setOpening(true);
    try {
      lease = await bridge?.prepareAnalysisWindow?.({ instanceId, title: windowTitle, bounds });
      if (serial !== generation.current) { release(); return; }
      child = owner.open('about:blank', lease?.target ?? `sciyue-${instanceId}`,
        lease ? '' : `popup,width=${bounds.width},height=${bounds.height},left=${bounds.x},top=${bounds.y}`);
      if (!child) throw Error('独立图窗未能打开。');
      child.document.title = windowTitle;
      disposeVisuals = bootstrapWindowVisuals(owner.document, child.document);
      child.document.body.className = 'analysis-detached-body';
      const shell = child.document.createElement('main');
      shell.className = 'analysis-detached-shell fingertip-plot-detached';
      const header = child.document.createElement('header');
      header.className = 'analysis-detached-header';
      shell.append(header, content);
      child.document.body.appendChild(shell);
      const target = { window: child, lease, header, content, release };
      active.current = target;
      child.addEventListener('beforeunload', () => restore(target, true), { once: true });
      setPopup(target);
      child.focus();
    } catch (error) {
      if (content.parentNode !== dock.current) dock.current?.appendChild(content);
      release();
      child?.close();
      if (serial === generation.current) onErrorRef.current(error instanceof Error ? error.message : String(error));
    } finally {
      if (serial === generation.current) { pending.current = false; setOpening(false); }
    }
  }

  return <div className="analysis-workspace">
    <div className="analysis-workspace-toolbar">
      <button type="button" className="analysis-tile-toggle" disabled={opening || !content}
        aria-label={popup ? '停靠' + title : '弹出' + title + '窗口'}
        onClick={() => popup ? restore(popup) : void detach()}>{popup ? '停靠' : '弹出窗口 ↗'}</button>
    </div>
    <div ref={dock} className="analysis-pane-slot" hidden={Boolean(popup)}/>
    {content && createPortal(children, content)}
    {popup && createPortal(<div><strong>{title}</strong>
      <button type="button" onClick={() => restore(popup)}>停靠</button></div>, popup.header)}
  </div>;
}
