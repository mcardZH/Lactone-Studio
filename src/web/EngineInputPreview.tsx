import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Code2, ChevronDown, Copy, Check, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { buildOrcaCommon, getOrcaCommonCompatibility, type OrcaJobRequest } from '../core/orca';
import { useWorkbenchLayout } from './modeling/WorkbenchLayout';
import { foldInputCoordinates } from './input-preview';
import { clampWorkbenchPaneSize, WORKBENCH_PANE_LIMITS } from '../modeling/workbench-layout';
import type { JobRequest } from '../core/types';
import { gaussianDraftInputPreview, orcaDraftInputPreview } from './draft-input-preview';
import { buildGaussian, validateJob } from '../core/gaussian';
import { InputSettingsCheckbox } from './InputSettingsLayout';
import {
  notifyOpusInputEditPulse,
  registerDockedInputPreview,
  setOpusFiberBeamEnabled,
  useOpusFiberBeamEnabled,
} from './opus-review-edition';
import {
  computeChangedTokens,
  focusLeftInputCard,
  getSectionGhostPreview,
  inferSectionFromLine,
  inferSectionFromToken,
  INPUT_SECTION_LABELS,
  matchInputLinesForSection,
  setActiveInputSection,
  tokenBelongsToSection,
  tokenizeInputLine,
  useActiveInputSection,
} from './input-preview-linkage';
import './native-input-preview.css';

interface Props {
  engine: 'gaussian'|'orca';
  exportPage?: boolean;
  text?: string;
  atomCount?: number;
  issues?: string[];
  orcaRequest?: OrcaJobRequest;
  gaussianRequest?: JobRequest;
  foldCoordinates: boolean;
  onFoldCoordinates: (fold: boolean) => void;
  manualText?: boolean;
  snapshotFiles?:readonly {name:string;text:string}[];
  minimumVersionLabel?:string;
  capabilityError?: string | null;
  dockHost?: HTMLElement | null;
  dockActive?: boolean;
  parameterStep?: boolean;
}

export default function EngineInputPreview({
  engine,
  exportPage=false,
  text='',
  atomCount=0,
  issues=[],
  orcaRequest,
  gaussianRequest,
  foldCoordinates,
  onFoldCoordinates,
  manualText=false,
  capabilityError,
  snapshotFiles,
  minimumVersionLabel,
  dockHost=null,
  dockActive=false,
  parameterStep=true,
}:Props) {
  const workbench=useWorkbenchLayout();
  const activeSection=useActiveInputSection();
  const fiberEnabled=useOpusFiberBeamEnabled();
  const [dockCollapsed, setDockCollapsed] = useState(false);
  // Never duplicate read-only preview alongside Step 4 GeneratedInputEditor (!exportPage)
  const shouldDockRight = !exportPage && Boolean(dockHost) && dockActive && !dockCollapsed;
  const canShowRestoreDock = !exportPage && Boolean(dockHost) && dockActive && dockCollapsed;
  const foldKey=exportPage?'input.preview.export':'input.preview';
  const open=!(workbench.layout.folds[foldKey]??exportPage);
  const setOpen=(value:boolean)=>workbench.updateLayout(current=>({...current,folds:{...current.folds,[foldKey]:!value}}));
  const [index,setIndex] = useState(0);
  const [copied,setCopied] = useState(false);
  const [diffState,setDiffState] = useState<{changedTokens:Map<number, Set<number>>;serial:number}>({changedTokens:new Map(),serial:0});
  const prevLinesRef=useRef<string[]>([]);
  const lastDiffSerialRef=useRef<number>(0);
  const codeScrollerRef=useRef<HTMLDivElement|null>(null);
  const resizeStart=useRef<{y:number;height:number}|null>(null);
  const savedPreviewHeight=workbench.layout.paneSizes.previewHeight;
  const resize=(value:number)=>workbench.updateLayout(current=>({...current,folds:{...current.folds,'input.preview.height-custom':true},paneSizes:{...current.paneSizes,previewHeight:clampWorkbenchPaneSize('previewHeight',value)}}));
  const result = useMemo(()=>orcaRequest&&!capabilityError?buildOrcaCommon(orcaRequest):null,[orcaRequest,capabilityError]);
  const gaussian = useMemo(()=>{
    if (!gaussianRequest || capabilityError) return null;
    const errors=validateJob(gaussianRequest);
    return {errors,text:errors.length?'':buildGaussian(gaussianRequest)};
  },[gaussianRequest,capabilityError]);
  const compatibility=useMemo(()=>orcaRequest?getOrcaCommonCompatibility(orcaRequest):null,[orcaRequest]);
  const minimum=minimumVersionLabel??(compatibility?(compatibility.minimumVersion==='5'?'5.0.3+':'≥'+compatibility.minimumVersion):'');
  const files = snapshotFiles??result?.files ?? [], file = files[index<files.length?index:0];
  const messages = capabilityError ? [capabilityError] : engine==='orca' ? result?.issues.filter(issue=>issue.severity==='error').map(issue=>issue.message) ?? [] : issues.length?issues:gaussian?.errors??[];
  const finalText = engine==='orca' ? file?.text ?? '' : gaussian?.text ?? text;
  const draft = !capabilityError && (messages.length>0 || !finalText) && (engine==='orca' ? !!orcaRequest : !!gaussianRequest);
  const current = capabilityError ? '' : draft ? engine==='orca' ? orcaDraftInputPreview(orcaRequest!) : gaussianDraftInputPreview(gaussianRequest!) : finalText;
  // Show the entire native header through its electronic-state declaration on
  // first use. Once resized, the user's actual height remains authoritative.
  const headerLines=current.split('\n'),stateLine=headerLines.findIndex(line=>engine==='gaussian'?/^\s*-?\d+\s+\d+\s*$/.test(line):/^\s*\*\s*xyz(?:file)?\s+/i.test(line));
  const headerHeight=Math.min(560,Math.max(300,(stateLine>=0?stateLine+1:Math.min(headerLines.length,12))*21+104));
  const previewHeight=workbench.layout.folds['input.preview.height-custom']||savedPreviewHeight!==220?savedPreviewHeight:headerHeight;
  const preview = foldCoordinates ? foldInputCoordinates(current,atomCount) : current;
  const previewLines = useMemo(() => (preview ? preview.split('\n') : []), [preview]);

  const prevScopeKeyRef = useRef<string>('');
  const scopeKey = `${engine}:${exportPage ? 1 : 0}:${parameterStep ? 1 : 0}:${dockActive ? 1 : 0}`;

  useEffect(() => {
    setActiveInputSection(null);
    setDiffState((s) => (s.changedTokens.size > 0 ? { changedTokens: new Map(), serial: s.serial } : s));
  }, [engine, exportPage, parameterStep, dockActive]);

  useEffect(() => {
    if (!shouldDockRight) return;
    return registerDockedInputPreview();
  }, [shouldDockRight]);

  useEffect(() => {
    if (!shouldDockRight || prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      prevLinesRef.current = previewLines;
      return;
    }
    const prev = prevLinesRef.current;
    prevLinesRef.current = previewLines;
    if (!prev.length) return;
    const changedTokens = computeChangedTokens(prev, previewLines, engine);
    if (changedTokens.size > 0) {
      setDiffState((s) => ({ changedTokens, serial: s.serial + 1 }));
      notifyOpusInputEditPulse();
    }
  }, [previewLines, shouldDockRight, engine, scopeKey]);

  // Auto-clear edit highlight once the readable refresh animation finishes,
  // so steady-state preview stays crisp with ONLY the hovered card emphasized!
  useEffect(() => {
    if (diffState.changedTokens.size === 0) return;
    const timer = window.setTimeout(() => {
      setDiffState((s) => (s.changedTokens.size > 0 ? { changedTokens: new Map(), serial: s.serial } : s));
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [diffState.serial, diffState.changedTokens.size]);

  const focusedLines = useMemo(
    () => (shouldDockRight && parameterStep ? matchInputLinesForSection(previewLines, engine, activeSection) : new Set<number>()),
    [shouldDockRight, parameterStep, previewLines, engine, activeSection]
  );

  const ghostPreview = useMemo(
    () => (shouldDockRight && parameterStep && activeSection && focusedLines.size === 0
      ? getSectionGhostPreview(previewLines, engine, activeSection)
      : null),
    [shouldDockRight, parameterStep, activeSection, focusedLines.size, previewLines, engine]
  );

  useEffect(() => {
    if (!shouldDockRight || !codeScrollerRef.current) return;
    if (diffState.serial !== lastDiffSerialRef.current) {
      lastDiffSerialRef.current = diffState.serial;
      if (diffState.changedTokens.size > 0) {
        const firstChanged = Math.min(...diffState.changedTokens.keys());
        const row = codeScrollerRef.current.querySelector<HTMLElement>(`[data-ln="${firstChanged + 1}"]`);
        row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
    }
    if (focusedLines.size > 0) {
      const firstFocused = Math.min(...focusedLines);
      const row = codeScrollerRef.current.querySelector<HTMLElement>(`[data-ln="${firstFocused + 1}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (ghostPreview) {
      const ghostEl = codeScrollerRef.current.querySelector<HTMLElement>('.opus-ghost-inline, .opus-ghost-code-line');
      ghostEl?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [diffState.serial, activeSection, shouldDockRight, focusedLines, ghostPreview]);

  if (canShowRestoreDock) {
    return (
      <div className="opus-dock-collapsed-bar">
        <button
          type="button"
          className="opus-dock-restore-btn"
          onClick={() => setDockCollapsed(false)}
          title="恢复实时联动输入预览"
        >
          <PanelLeftOpen size={14} aria-hidden="true" />
          <span>展开实时输入预览</span>
        </button>
      </div>
    );
  }

  // Enhanced Mode: Dedicated Right Vertical Preview Rail with Syntax + Live Diff + Card Linkage
  if (shouldDockRight && dockHost) {
    const matchedSorted = [...focusedLines].sort((a, b) => a - b);
    const sectionLabel = parameterStep && activeSection ? (INPUT_SECTION_LABELS[activeSection] ?? activeSection) : null;
    const lineRangeText = matchedSorted.length === 1
      ? `L${matchedSorted[0] + 1}`
      : matchedSorted.length > 1
        ? `L${matchedSorted[0] + 1}–L${matchedSorted[matchedSorted.length - 1] + 1}`
        : '';

    const handleCopy = () => {
      const fullText = current || preview;
      if (!fullText) return;
      void navigator.clipboard?.writeText(fullText).catch(() => {});
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    };

    return createPortal(
      <section
        className="engine-input-preview native-input-preview input-settings-layout opus-docked-preview"
        data-engine-summary={engine}
        data-testid="engine-input-preview"
        data-preview-state={capabilityError ? 'blocked' : draft ? 'draft' : finalText ? 'ready' : 'empty'}
        data-open="true"
        data-opus-docked="adjacent"
        data-opus-active-section={activeSection ?? undefined}
        tabIndex={-1}
        aria-label={engine === 'orca' ? 'ORCA动态输入预览' : 'Gaussian动态输入预览'}
      >
        <div className="opus-docked-preview-hd">
          <div className="opus-docked-preview-top">
            <span className="opus-docked-preview-title">
              <Code2 size={14} />
              <span>{engine === 'orca' ? (file?.name || 'ORCA 输入预览') : 'Gaussian 输入预览'}</span>
              {diffState.changedTokens.size > 0 && (
                <span className="opus-diff-pill" key={diffState.serial}>已刷新 {diffState.changedTokens.size} 处</span>
              )}
            </span>
            <div className="opus-docked-preview-actions">
              {minimum && <span data-testid="orca-common-minimum" title={compatibility?.reasons.join(' ')} style={{ fontSize: 11, opacity: 0.78 }}>{minimum}</span>}
              <button type="button" className={'opus-copy-btn'+(copied?' is-copied':'')} onClick={handleCopy} disabled={!current && !preview} title="复制完整输入文本（含完整坐标）">
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
              <button type="button" className="opus-copy-btn opus-dock-hide-btn" onClick={() => setDockCollapsed(true)} aria-label="收起输入预览" title="暂时收起实时输入预览以放大 3D 视口">
                <PanelLeftClose size={13} />
              </button>
            </div>
          </div>
          <div className="opus-docked-preview-meta">
            <div className="opus-docked-preview-meta-checks">
              <InputSettingsCheckbox ariaLabel="折叠预览坐标" label="折叠坐标" checked={foldCoordinates} onChange={onFoldCoordinates} />
              <InputSettingsCheckbox ariaLabel="开启跨缝联动光束" label="联动光束" checked={fiberEnabled} onChange={setOpusFiberBeamEnabled} />
            </div>
            {engine === 'orca' && files.length > 1 && (
              <select aria-label="ORCA预览文件" value={index < files.length ? index : 0} onChange={(event) => setIndex(Number(event.target.value))}>
                {files.map((entry, i) => <option key={entry.name} value={i}>{entry.name}</option>)}
              </select>
            )}
          </div>
          {parameterStep && previewLines.length > 0 && (
            <div className="opus-preview-anchors" role="group" aria-label="快速定位区块">
              {([
                ['level', engine === 'orca' ? '关键词 !' : '路线 #p'],
                ['electronic-state', '电子态'],
                ['solvent', '溶剂'],
                ['freeze', '冻结'],
                ['naming-resources', '资源'],
              ] as const)
                .filter(([sec]) => matchInputLinesForSection(previewLines, engine, sec).size > 0)
                .map(([sec, label]) => (
                  <button
                    key={sec}
                    type="button"
                    className={'opus-preview-anchor-btn' + (activeSection === sec ? ' is-active' : '')}
                    onClick={() => {
                      setActiveInputSection(sec);
                      focusLeftInputCard(sec);
                    }}
                  >
                    {label}
                  </button>
                ))}
            </div>
          )}
        </div>

        <div className="opus-link-strip" role="status" key={activeSection ?? 'idle'}>
          <span>
            <span className="opus-link-dot" aria-hidden="true" />
            {!parameterStep
              ? '选择左侧任务，此处实时更新对应输入语句'
              : sectionLabel
                ? (matchedSorted.length > 0
                    ? `预览「${sectionLabel}」对应关键词`
                    : ghostPreview
                      ? `悬停预览「${sectionLabel}」启用后将加入的语句`
                      : `已定位「${sectionLabel}」`)
                : '悬停卡片轻预览关键词，实际修改参数时对应词段缓慢扫光刷新'}
          </span>
          {lineRangeText && <span style={{ fontFamily: 'var(--opus-code-font)' }}>{lineRangeText}</span>}
        </div>

        <div ref={codeScrollerRef} className="opus-code-scroller" aria-label={engine === 'orca' ? '完整ORCA输入预览' : '完整Gaussian输入预览'}>
          {previewLines.length > 0 ? (
            <>
              {ghostPreview?.mode === 'ghost-lines' && ghostPreview.insertAfterIndex === -1 && ghostPreview.ghostLines?.map((gLine, gi) => (
                <div key={`ghost-top-${gi}`} className="opus-ghost-code-line" aria-hidden="true">
                  <span className="opus-ln opus-ghost-ln">+</span>
                  <span className="opus-code-text">{gLine}</span>
                </div>
              ))}
              {previewLines.map((line, idx) => {
                const isFocused = focusedLines.has(idx);
                const changedSet = diffState.changedTokens.get(idx);
                const isChangedLine = Boolean(changedSet && changedSet.size > 0);
                const isRoute = engine === 'gaussian' ? /^\s*#[pnstPNST]?\s/.test(line) : /^\s*!/.test(line);
                const tokens = tokenizeInputLine(line, engine);
                const hasSpecificTokenFocus =
                  isFocused &&
                  isRoute &&
                  Boolean(activeSection) &&
                  tokens.some((tok) => tokenBelongsToSection(line, tok.text, engine, activeSection));
                const showInlineGhost = ghostPreview?.mode === 'inline-route' && ghostPreview.lineIndex === idx && Boolean(ghostPreview.ghostText);

                return (
                  <div key={idx}>
                    <div
                      data-ln={idx + 1}
                      data-focused-sec={isFocused ? activeSection ?? '' : undefined}
                      className={
                        'opus-code-line' +
                        (isFocused && !hasSpecificTokenFocus ? ' is-section-focus' : '') +
                        (isFocused && hasSpecificTokenFocus ? ' is-route-linked' : '') +
                        (isChangedLine ? ' is-changed' : '')
                      }
                      onClick={parameterStep ? () => focusLeftInputCard(inferSectionFromLine(line, engine)) : undefined}
                      title={parameterStep ? '点击关键词可精准反查左侧对应参数卡片' : undefined}
                    >
                      <span className="opus-ln">
                        <span className="opus-ln-dot" aria-hidden="true" />
                        <span>{idx + 1}</span>
                      </span>
                      <span className="opus-code-text">
                        {tokens.map((tok, ti) => {
                          const isTokChanged = Boolean(changedSet?.has(ti));
                          const isTokFocused = hasSpecificTokenFocus && tokenBelongsToSection(line, tok.text, engine, activeSection);
                          const cls =
                            (tok.kind === 'plain' ? '' : `opus-tok-${tok.kind}`) +
                            (isTokFocused ? ' opus-tok-focus' : '') +
                            (isTokChanged ? ' opus-tok-changed' : '');
                          return (
                            <span
                              key={isTokChanged ? `${ti}-s${diffState.serial}` : ti}
                              className={cls.trim() || undefined}
                              onClick={
                                parameterStep && tok.text.trim()
                                  ? (event) => {
                                      event.stopPropagation();
                                      focusLeftInputCard(inferSectionFromToken(line, tok.text, engine) ?? inferSectionFromLine(line, engine));
                                    }
                                  : undefined
                              }
                            >
                              {tok.text}
                            </span>
                          );
                        })}
                        {showInlineGhost && (
                          <span className="opus-ghost-inline" aria-hidden="true">
                            {' '}{ghostPreview.ghostText}
                          </span>
                        )}
                      </span>
                    </div>
                    {ghostPreview?.mode === 'ghost-lines' && ghostPreview.insertAfterIndex === idx && ghostPreview.ghostLines?.map((gLine, gi) => (
                      <div key={`ghost-after-${idx}-${gi}`} className="opus-ghost-code-line" aria-hidden="true">
                        <span className="opus-ln opus-ghost-ln">+</span>
                        <span className="opus-code-text">{gLine}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </>
          ) : (
            <div style={{ padding: '12px 14px', opacity: 0.72 }}>
              {capabilityError ? '当前设置不可生成输入，请处理上述问题。' : '补齐参数后显示完整输入'}
            </div>
          )}
        </div>

        <div className="opus-docked-preview-ft">
          <span>
            {manualText
              ? '已手工编辑导出文本'
              : draft
                ? '草稿预览 · 补齐后即可导出'
                : parameterStep
                  ? '与生成输入一致 · 点击代码行可定位左栏卡片'
                  : '与生成输入一致'}
          </span>
          <span style={{ fontFamily: 'var(--opus-code-font)' }}>{previewLines.length} 行</span>
        </div>
      </section>,
      dockHost
    );
  }

  // Original ES 2.2.2 A21 r02 Mode (100.0% pixel-identical unmodified markup)
  return <section className="engine-input-preview native-input-preview input-settings-layout" style={{'--input-preview-height':`${previewHeight}px`} as CSSProperties} data-engine-summary={engine} data-testid="engine-input-preview" data-preview-state={capabilityError?'blocked':draft?'draft':finalText?'ready':'empty'} data-open={open} tabIndex={-1} aria-label={engine==='orca'?'ORCA动态输入预览':'Gaussian动态输入预览'}>
    {open&&<div className="input-preview-resize" role="separator" tabIndex={0} aria-label="调整输入预览高度" title="拖动调整输入预览高度" aria-orientation="horizontal" aria-valuemin={WORKBENCH_PANE_LIMITS.previewHeight.min} aria-valuemax={WORKBENCH_PANE_LIMITS.previewHeight.max} aria-valuenow={previewHeight}
      onPointerDown={event=>{event.preventDefault();resizeStart.current={y:event.clientY,height:previewHeight};event.currentTarget.setPointerCapture(event.pointerId);}}
      onPointerMove={event=>{if(event.currentTarget.hasPointerCapture(event.pointerId)&&resizeStart.current)resize(resizeStart.current.height+resizeStart.current.y-event.clientY);}}
      onPointerUp={event=>{resizeStart.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}}
      onPointerCancel={event=>{resizeStart.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}}
      onKeyDown={event=>{if(event.key==='ArrowUp'||event.key==='ArrowDown'){event.preventDefault();resize(previewHeight+(event.key==='ArrowUp'?20:-20));}}}/>}
    <header className="shared-input-card-header"><button type="button" className="text-button input-preview-toggle shared-input-action" aria-expanded={open} onClick={()=>setOpen(!open)}><Code2 size={14}/><span>输入预览</span><ChevronDown size={13}/></button>{minimum&&<span data-testid="orca-common-minimum" title={compatibility?.reasons.join(' ')}>{minimum}</span>}</header>
    {open&&<><div className="input-preview-controls"><InputSettingsCheckbox ariaLabel="折叠预览坐标" label="折叠坐标" checked={foldCoordinates} onChange={onFoldCoordinates}/>{engine==='orca'&&files.length>1&&<select aria-label="ORCA预览文件" value={index<files.length?index:0} onChange={event=>setIndex(Number(event.target.value))}>{files.map((entry,i)=><option key={entry.name} value={i}>{entry.name}</option>)}</select>}</div>
      <code className="route-preview full-input-preview" aria-label={engine==='orca'?'完整ORCA输入预览':'完整Gaussian输入预览'}>{preview||(capabilityError?'当前设置不可生成输入，请处理上述问题。':'补齐参数后显示完整输入')}</code>
    </>}
  </section>;
}
