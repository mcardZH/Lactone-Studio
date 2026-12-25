import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Check, ChevronRight, Download, Upload, X } from 'lucide-react';
import type { AnalysisWindowLease } from '../../modeling/contracts';
import type { PesNetMethod } from '../../modeling/pes/contracts';
import { netDispersionMethodLabel } from '../../modeling/pes/dispersion';
import type { NetInstallDevice } from '../../modeling/pes/net-install';
import { NET_MODELS_CHANGED, type NetModelSnapshot, type NetModelStatus } from '../../modeling/pes/net-model-settings';
import DialogShell from '../DialogShell';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import { NetInstallDiagnostic } from './net-diagnostic-format';
import { bootstrapWindowVisuals } from '../window-visual-bootstrap';
import NetModelSettings, { netWeightStatusLabel } from './NetModelSettings';
import NetInstallAction, {
  findActiveNetJob,
  findNetJobIssue,
  formatNetJobStatus,
  NetJobProgress,
  netRuntimeReady,
  netWeightReady,
  useNetInstallation,
} from './NetInstallAction';
import { NetPeriodicTable } from './NetPeriodicTable';
import {
  formatShortSourceUrl,
  netModelAssets,
  netModelCards,
  netModelChoiceLabel,
  netModelFamilies,
  netModelMirrorSources,
  netModelPublicationFacts,
  type NetModelDomain,
} from './net-model-picker-data';
import type { SettingsNavigation } from './SettingsPanel';
import './net-model-picker.css';

export const NET_PICKER_OPTION = 'netPicker';
export const NET_PICKER_LABEL = '神经网络势能…';
const pickerTitle = '选择神经网络势能';

interface PickerOptions {
  ownerKey: string;
  periodic: boolean;
  method: string;
  disabled?: boolean;
  allowed: readonly string[];
  multiplicity?: number;
  singlepoint?: boolean;
  device?: NetInstallDevice;
  onApply(method: PesNetMethod): void;
}

interface PickerViewOptions extends Pick<PickerOptions, 'method' | 'allowed' | 'onApply' | 'multiplicity' | 'singlepoint' | 'device'> {
  domain: NetModelDomain;
  ownerWindow: Window;
  onCancel(): void;
  settingsExtra?: ReactNode;
  initialSnapshot?: NetModelSnapshot;
}

const speedTone = (tier?: string) =>
  tier === '极快' ? 'fast' : tier === '快' ? 'quick' : tier === '中' ? 'mid' : 'heavy';

/** The real native selector and its embedded review use the same view. */
export function NetModelPickerView({ domain, method, allowed, multiplicity, singlepoint, device, ownerWindow, onApply, onCancel, settingsExtra, initialSnapshot }: PickerViewOptions) {
  const [group, setGroup] = useState<string>('all');
  const [draft, setDraft] = useState(() => netModelCards.find(card => card.id === method)?.id);
  const [asset, setAsset] = useState<string>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [snapshot, setSnapshot] = useState<NetModelSnapshot | undefined>(initialSnapshot);
  const [issue, setIssue] = useState('');
  const [reading, setReading] = useState(!initialSnapshot);
  const configTrigger = useRef<HTMLElement | null>(null);
  const firstFilterRef = useRef<HTMLButtonElement | null>(null);
  const bridge = ownerWindow.sciyueDesktop;
  const installation = useNetInstallation(ownerWindow, !asset);
  const basePanelId = useId();
  const hasSnapshot = useRef(Boolean(initialSnapshot));
  hasSnapshot.current = Boolean(snapshot);

  useEffect(() => {
    let current = true, request = 0;
    const read = async () => {
      const id = ++request;
      if (!bridge?.readNetModels) {
        if (!hasSnapshot.current) setIssue('当前宿主无法检测神经网络势。');
        setReading(false);
        return;
      }
      if (!hasSnapshot.current) setReading(true);
      setIssue('');
      try {
        const next = await bridge.readNetModels({ verify: false });
        if (current && id === request) setSnapshot(next);
      } catch (error) {
        if (current && id === request) setIssue(error instanceof Error ? error.message : String(error));
      } finally {
        if (current && id === request) setReading(false);
      }
    };
    void read();
    const refresh = () => { void read(); };
    ownerWindow.addEventListener(NET_MODELS_CHANGED, refresh);
    return () => { current = false; ownerWindow.removeEventListener(NET_MODELS_CHANGED, refresh); };
  }, [bridge, ownerWindow]);

  const [locatedAsset, setLocatedAsset] = useState<string>();
  const navigation = useMemo<SettingsNavigation | undefined>(() => asset && asset !== locatedAsset ? ({
    target: { page: 'tools', section: 'net', assetId: asset }, isCurrent: () => true, complete: () => setLocatedAsset(asset),
  }) : undefined, [asset, locatedAsset]);
  const models = snapshot?.models ?? [];
  const activeAsset = (card: (typeof netModelCards)[number]) => (multiplicity ?? 1) > 1 ? card.openShellAssetId ?? card.assetId : card.assetId;
  const modelReady = (weight?: NetModelStatus) => !!weight && netWeightReady(weight) && netRuntimeReady(weight);
  const draftRow = netModelCards.find(card => card.id === draft);
  const canApply = draft && draftRow && allowed.includes(draft) && !reading && !issue && modelReady(models.find(row => row.assetId === activeAsset(draftRow)));
  const settings = !!asset;
  const effectiveDevice: NetInstallDevice = device ?? 'gpu';
  const isLocalPython = snapshot?.environmentMode === 'local-python';

  function goBack() {
    setAsset(undefined);
    setLocatedAsset(undefined);
    const target = configTrigger.current;
    target?.ownerDocument.defaultView?.requestAnimationFrame(() => target.focus());
  }

  const domainCards = useMemo(() => netModelCards.filter(card =>
    card.scope === domain &&
    (singlepoint || card.id !== 'aimnet2-auto' || method === card.id || !allowed.includes('aimnet2-wb97m-d3'))
  ), [allowed, domain, method, singlepoint]);

  const uniqueDomainCards = useMemo(() => {
    const seen = new Set<string>();
    return domainCards.filter(card => {
      if (seen.has(card.id)) return false;
      seen.add(card.id);
      return true;
    });
  }, [domainCards]);

  const visibleCards = useMemo(() => (
    group === 'all' ? uniqueDomainCards : domainCards.filter(card => card.group === group)
  ), [domainCards, group, uniqueDomainCards]);
  const assetOwnerCards = new Map<string, string>();
  for (const card of visibleCards) {
    const assetId = activeAsset(card);
    const previous = assetOwnerCards.get(assetId);
    if (!previous || (expanded[card.id] && !expanded[previous])) assetOwnerCards.set(assetId, card.id);
  }

  return (
    <DialogShell
      portal={false}
      lockScroll={false}
      onCancel={settings ? goBack : onCancel}
      initialFocus={() => firstFilterRef.current}
      backdropClassName="net-picker-backdrop"
      className="net-picker-window"
      aria-label={settings ? '工具与文件 · 获取与配置 NET' : pickerTitle}
    >
      <header className="sy-settings-header net-picker-header">
        <strong>{settings ? '获取与配置神经网络势' : pickerTitle}</strong>
        <span className="sy-settings-target">{settings ? '工具与文件 · NET' : domain === 'periodic' ? '周期体系（固定晶胞）' : '非周期分子体系'}</span>
        <button type="button" onClick={settings ? goBack : onCancel} aria-label={settings ? '返回模型选择' : '关闭模型选择'}>×</button>
      </header>

      <div className="net-picker-body is-accordion-layout" hidden={settings}>
        <div className="net-picker-filter-bar" role="group" aria-label="按计算体系筛选">
          <div className="net-picker-filter-pills">
            <button
              ref={firstFilterRef}
              type="button"
              className="net-picker-filter-pill"
              aria-pressed={group === 'all'}
              onClick={() => setGroup('all')}
            >
              全部<span className="net-picker-filter-count">{uniqueDomainCards.length}</span>
            </button>
            {netModelFamilies[domain].map(([id, label]) => {
              const count = domainCards.filter(card => card.group === id).length;
              if (!count) return null;
              return (
                <button
                  key={id}
                  type="button"
                  className="net-picker-filter-pill"
                  aria-pressed={group === id}
                  onClick={() => setGroup(current => current === id ? 'all' : id)}
                >
                  {label}<span className="net-picker-filter-count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="net-picker-models">
          <DismissibleNotice identity={issue}>{issue}</DismissibleNotice>
          <div className="net-accordion-list" role="list">
            {visibleCards.map(card => {
              const assetKey = activeAsset(card) as NetModelStatus['assetId'];
              const weights = models.find(row => row.assetId === assetKey);
              const available = allowed.includes(card.id);
              const weightReady = !!weights && netWeightReady(weights);
              const selectable = available && modelReady(weights);
              const targetDevice = device;
              const deviceReady = !!weights && netRuntimeReady(weights, targetDevice);
              const definition = netModelAssets[assetKey];
              const external = definition?.distribution === 'user' && !definition.downloadUrl;
              const profile = card.profile;
              const recipe = netDispersionMethodLabel(card.id);
              const activeRun = !isLocalPython && installation.install ? findActiveNetJob(installation, assetKey, effectiveDevice) : undefined;
              const running = Boolean(activeRun);
              const ownsInstallControl = assetOwnerCards.get(assetKey) === card.id;
              const activeJobText = formatNetJobStatus(activeRun?.job);
              const jobIssue = !isLocalPython && !running ? findNetJobIssue(installation.jobs, assetKey, effectiveDevice) : undefined;

              const statusLabel = weights?.status === 'imported' ? '已配置' : weights && netWeightStatusLabel(weights);
              const deviceLabel = targetDevice ? `${targetDevice.toUpperCase()} 未就绪` : '环境未就绪';
              const readyDevice = weights?.runtimeDevices && (weights.runtimeDevices.cpu !== weights.runtimeDevices.gpu)
                ? weights.runtimeDevices.cpu ? 'CPU' : 'GPU' : undefined;
              const label = running
                ? activeJobText ?? '正在下载…'
                : jobIssue ? '安装未完成'
                : reading ? '检测中'
                : !available ? '当前任务不可用'
                : !weights ? '未安装'
                : !weightReady ? (weights.status === 'damaged' ? '文件不匹配' : external ? '需导权重' : '未下载')
                : !deviceReady ? deviceLabel
                : readyDevice ? `已就绪 · ${readyDevice}` : '已就绪';

              const statusState: 'ready' | 'error' | 'partial' | 'unconfigured' =
                running ? 'partial'
                : jobIssue ? 'error'
                : reading || !available || !weights ? 'unconfigured'
                : weights.status === 'damaged' ? 'error'
                : selectable && deviceReady ? 'ready'
                : selectable || weightReady ? 'partial'
                : 'unconfigured';

              const openWeightSettings = (trigger: HTMLElement) => {
                configTrigger.current = trigger;
                if (available && !modelReady(weights)) setDraft(card.id);
                setAsset(weights?.assetId ?? assetKey);
              };

              const importWeightDirect = (trigger: HTMLElement) => {
                if (bridge?.importNetModel && snapshot) {
                  void bridge.importNetModel({ assetId: assetKey, baseVersion: snapshot.version, device: effectiveDevice }).then(next => {
                    if (!next) return;
                    setSnapshot(next);
                    ownerWindow.dispatchEvent(new Event(NET_MODELS_CHANGED));
                    if (available) setDraft(card.id);
                  }).catch(error => setIssue(error instanceof Error ? error.message : String(error)));
                  return;
                }
                openWeightSettings(trigger);
              };

              const detailOpen = expanded[card.id] ?? false;
              const panelId = `${basePanelId}-${card.id}`;
              const isSelected = draft === card.id;
              const canQuickDownload = Boolean(!isLocalPython && installation.install && available && !reading && !issue && !running);

              return (
                <article
                  className="net-accordion-card net-picker-model"
                  key={card.id}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-expanded={detailOpen ? 'true' : 'false'}
                  data-active-job={running ? 'true' : undefined}
                >
                  <div className="net-accordion-header is-picker">
                    <button
                      type="button"
                      className="net-accordion-toggle"
                      aria-expanded={detailOpen}
                      aria-controls={panelId}
                      onClick={() => setExpanded(current => ({ ...current, [card.id]: !detailOpen }))}
                    >
                      <ChevronRight size={15} className="net-accordion-chevron" aria-hidden="true" />
                      <div className="net-accordion-main">
                        <div className="net-accordion-title-line">
                          <strong className="net-accordion-title">{card.label}</strong>
                          {card.head && <span className="net-picker-model-head">{card.head}</span>}
                          {profile && <span className="net-speed-badge" data-speed={speedTone(profile.speedTier)} title={profile.speedHint}>{profile.speedTier}</span>}
                        </div>
                        {profile?.systemTags.length ? (
                          <div className="net-system-tags is-compact" aria-label="适配体系">
                            {profile.systemTags.map(tag => <span className="net-system-tag" key={tag}>{tag}</span>)}
                          </div>
                        ) : (
                          <span className="settings-tool-desc">{card.chemistry}</span>
                        )}
                      </div>
                    </button>

                    <div className="net-accordion-trailing">
                      <output className="settings-tool-status" data-state={statusState}>{label}</output>

                      {running && ownsInstallControl && !detailOpen && (
                        <button
                          type="button"
                          className="shared-input-action net-accordion-quick-btn"
                          data-input-action="true"
                          data-input-variant="surface"
                          aria-label={`取消 ${card.label} 安装`}
                          onClick={event => {
                            event.stopPropagation();
                            void installation.cancel(assetKey, effectiveDevice, activeRun?.part ?? 'weight');
                          }}
                        >
                          <X size={13} aria-hidden="true" />
                          <span>取消</span>
                        </button>
                      )}

                      {canQuickDownload && !weightReady && !external && (
                        <button
                          type="button"
                          className="shared-input-action opus-settings-tonal-btn net-accordion-quick-btn"
                          data-input-action="true"
                          data-input-variant="surface"
                          aria-label={`下载 ${card.label} 权重`}
                          onClick={event => {
                            event.stopPropagation();
                            void installation.start(assetKey, effectiveDevice, 'weight');
                          }}
                        >
                          <Download size={13} aria-hidden="true" />
                          <span>下载</span>
                        </button>
                      )}

                      {!weightReady && available && !reading && !issue && (isLocalPython || (canQuickDownload && external)) && (
                        <button
                          type="button"
                          className="shared-input-action opus-settings-tonal-btn net-accordion-quick-btn"
                          data-input-action="true"
                          data-input-variant="surface"
                          aria-label={`导入 ${card.label} 权重`}
                          onClick={event => {
                            event.stopPropagation();
                            importWeightDirect(event.currentTarget);
                          }}
                        >
                          <Upload size={13} aria-hidden="true" />
                          <span>导入…</span>
                        </button>
                      )}

                      {canQuickDownload && weightReady && !deviceReady && (
                        <button
                          type="button"
                          className="shared-input-action opus-settings-tonal-btn net-accordion-quick-btn"
                          data-input-action="true"
                          data-input-variant="surface"
                          aria-label={`安装 ${card.label} 运行环境`}
                          onClick={event => {
                            event.stopPropagation();
                            void installation.start(assetKey, effectiveDevice, 'environment');
                          }}
                        >
                          <Download size={13} aria-hidden="true" />
                          <span>装环境</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className={`shared-input-action button net-picker-select-btn${isSelected ? ' button-primary is-chosen' : selectable ? ' is-prominent' : ''}`}
                        data-input-action="true"
                        data-input-variant={isSelected ? 'primary' : 'surface'}
                        disabled={reading || !!issue || !selectable}
                        aria-pressed={isSelected}
                        title={selectable ? (isSelected ? '当前已选用此模型' : `选用 ${card.label}`) : isLocalPython ? '请先配置本地 Python 环境并导入权重' : '请先下载权重并就绪运行环境'}
                        onClick={event => {
                          event.stopPropagation();
                          setDraft(card.id);
                        }}
                      >
                        {isSelected && <Check size={13} aria-hidden="true" />}
                        <span>{isSelected ? '已选用' : '选用'}</span>
                      </button>
                    </div>
                  </div>

                  {!detailOpen && running && ownsInstallControl && (
                    <div className="net-accordion-inline-progress">
                      <NetJobProgress job={activeRun?.job} label={card.label}/>
                    </div>
                  )}
                  {!detailOpen && jobIssue && ownsInstallControl && <DismissibleNotice identity={jobIssue}><NetInstallDiagnostic raw={jobIssue}/></DismissibleNotice>}

                  {detailOpen && (
                    <div className="net-accordion-body" id={panelId}>
                      <div className="net-lead-callout">
                        <p className="net-picker-scope-line">{profile?.scopeSummary ?? card.chemistry}</p>
                      </div>

                      {profile && (
                        <div className="net-picker-facts-grid">
                          <div className="net-fact-cell"><span>提出日期</span><strong>{profile.date}</strong></div>
                          <div className="net-fact-cell"><span>尺寸</span><strong>{profile.size}</strong></div>
                          <div className="net-fact-cell"><span>训练集大小</span><strong>{profile.dataset}</strong></div>
                          <div className="net-fact-cell"><span>目标泛函</span><strong>{profile.functional}</strong></div>
                          <div className="net-fact-cell net-fact-flags">
                            <span>电荷与自旋</span>
                            <div className="net-flag-row">
                              <span className="net-cap-pill" data-supported={profile.chargeAccepted ? 'true' : 'false'}>{profile.chargeAccepted ? '✓' : '✗'} {profile.chargeText}</span>
                              <span className="net-cap-pill" data-supported={profile.spinAccepted ? 'true' : 'false'}>{profile.spinAccepted ? '✓' : '✗'} {profile.spinText}</span>
                            </div>
                          </div>
                          {definition?.source && (
                            <div className="net-fact-cell">
                              <span>官方来源</span>
                              <div className="net-flag-row">
                                <button
                                  type="button"
                                  className="net-source-link-btn"
                                  disabled={!bridge?.openNetModelLink}
                                  title={definition.source}
                                  onClick={() => void bridge?.openNetModelLink?.({ assetId: assetKey, kind: 'source' })}
                                >
                                  <span className="net-source-link-text">{formatShortSourceUrl(definition.source)}</span>
                                  <span className="net-source-link-arrow" aria-hidden="true">↗</span>
                                </button>
                                {netModelMirrorSources[assetKey] && (
                                  <button
                                    type="button"
                                    className="net-source-link-btn"
                                    disabled={!bridge?.openNetModelLink}
                                    title={netModelMirrorSources[assetKey]!.pageUrl}
                                    onClick={() => void bridge?.openNetModelLink?.({ assetId: assetKey, kind: 'source', mirror: 'hf-mirror' })}
                                  >
                                    <span className="net-source-link-text">{netModelMirrorSources[assetKey]!.label}</span>
                                    <span className="net-source-link-arrow" aria-hidden="true">↗</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {profile && <NetPeriodicTable supported={profile.elements} summary={profile.elementSummary} compact />}

                      {selectable && readyDevice && targetDevice && !deviceReady && (
                        <p className="pes-method-fact">
                          {`可在任务中将设备改为 ${readyDevice}，或${isLocalPython ? '在下方打开完整权重与环境管理查看本地 Python 配置' : `点击下方配置 ${targetDevice.toUpperCase()} 环境`}。`}
                        </p>
                      )}

                      <div className="net-picker-model-detail">
                        <dl>
                          <dt>适用任务</dt><dd>{singlepoint ? '单点能' : card.tasks}</dd>
                          <dt>色散规则</dt><dd>{profile?.dispersionRule ?? (recipe ? `${recipe} 默认开启（截断 20 Å）` : card.id.startsWith('aimnet2') ? '内置 ωB97M-D3(BJ)' : '训练自带 VV10')}</dd>
                          {(profile?.speedHint || card.timing) && <><dt>实测参考</dt><dd>{profile?.speedHint ?? card.timing}</dd></>}
                          {netModelPublicationFacts[card.id] && <><dt>发表与引次</dt><dd>{netModelPublicationFacts[card.id]} <small>（2026-12-01 快照）</small></dd></>}
                          {(profile?.citation || card.facts?.citation) && <><dt>引用文献</dt><dd>{profile?.citation ?? card.facts?.citation}</dd></>}
                          {definition && <><dt>权重许可</dt><dd>{(definition.bytes / 1e6).toFixed(2)} MB · {definition.license}{external ? ' · 用户自导' : definition.downloadUrl ? ' · 按需下载' : isLocalPython ? ' · 官方直连/本地导入' : ' · 官方直连/随包'}{statusLabel ? ` · ${statusLabel}` : ''}</dd></>}
                        </dl>
                        {available && weights && !settings && ownsInstallControl && !isLocalPython && (
                          <NetInstallAction
                            key={weights.assetId}
                            model={weights}
                            installation={installation}
                            initialDevice={targetDevice}
                            disabled={reading || !!issue}
                            importWeights={importWeightDirect}
                            environmentMode={snapshot?.environmentMode}
                          />
                        )}
                        <div className="net-picker-model-actions">
                          <button type="button" className="shared-input-action" onClick={event => openWeightSettings(event.currentTarget)}>
                            打开完整权重与环境管理 →
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      </div>

      {settings && (
        <div className="net-picker-weights">
          <NetModelSettings ownerWindow={ownerWindow} navigation={navigation} initialSnapshot={snapshot} onSnapshot={setSnapshot} />
          {settingsExtra}
        </div>
      )}

      <footer className="net-picker-footer">
        <output aria-live="polite">
          {settings
            ? models.find(row => row.assetId === asset)?.label ?? asset
            : draft
              ? `当前选用：${netModelChoiceLabel(draft)}`
              : isLocalPython
                ? '请点击右侧「选用」选择已就绪模型，或点击「导入…」配置本地权重'
                : '请点击右侧「选用」选择已就绪模型，或点击「下载」获取权重'}
        </output>
        {settings ? (
          <InputSettingsAction variant="surface" onClick={goBack}>← 返回模型选择</InputSettingsAction>
        ) : (
          <>
            <InputSettingsAction variant="surface" onClick={onCancel}>取消</InputSettingsAction>
            <InputSettingsAction variant="primary" disabled={!canApply} onClick={() => { if (canApply) onApply(draft); }}>应用</InputSettingsAction>
          </>
        )}
      </footer>
    </DialogShell>
  );
}

interface PickerWindow {
  child: Window;
  root: Root;
  lease: AnalysisWindowLease;
  disposeVisuals(): void;
}

export function useNetModelPicker(options: PickerOptions) {
  const latest = useRef(options);
  latest.current = options;
  const popup = useRef<PickerWindow | undefined>(undefined);
  const generation = useRef(0);
  const pending = useRef(false);
  const [issue, setIssue] = useState('');
  const bridge = typeof window !== 'undefined' ? window.sciyueDesktop : undefined;
  const available = !!(bridge?.prepareAnalysisWindow && bridge.releaseAnalysisWindow && bridge.onAnalysisWindowEvent && bridge.readNetModels);

  useLayoutEffect(() => {
    const unsubscribe = bridge?.onAnalysisWindowEvent?.(event => {
      if (event.kind === 'closed' && event.leaseId === popup.current?.lease.leaseId) close(false);
    });
    return () => { unsubscribe?.(); close(); };
  }, [bridge, options.ownerKey, options.periodic, options.method, options.multiplicity, options.device, options.disabled]);

  function close(release = true) {
    generation.current++;
    const current = popup.current;
    popup.current = undefined;
    if (!current) return;
    current.disposeVisuals();
    queueMicrotask(() => {
      current.root.unmount();
      if (release) void bridge?.releaseAnalysisWindow?.({ leaseId: current.lease.leaseId }).catch(() => {
        if (!current.child.closed) current.child.close();
      });
    });
  }

  async function open() {
    if (!available || latest.current.disabled || pending.current) return;
    if (popup.current) { popup.current.child.focus(); return; }
    const stamp = generation.current, request = latest.current;
    const stillCurrent = () => generation.current === stamp && latest.current.ownerKey === request.ownerKey &&
      latest.current.periodic === request.periodic && latest.current.method === request.method &&
      latest.current.multiplicity === request.multiplicity && latest.current.device === request.device && !latest.current.disabled;
    const title = `${pickerTitle} · Ester Studio`;
    const width = 940, height = 680;
    let lease: AnalysisWindowLease | undefined, child: Window | null = null;
    let disposeVisuals: (() => void) | undefined;
    pending.current = true;
    setIssue('');
    try {
      lease = await bridge!.prepareAnalysisWindow!({ instanceId: `net-picker-${crypto.randomUUID()}`, title,
        bounds: { x: Math.round(window.screenX + (window.outerWidth - width) / 2), y: Math.round(window.screenY + (window.outerHeight - height) / 2), width, height } });
      if (!stillCurrent()) { await bridge!.releaseAnalysisWindow!({ leaseId: lease.leaseId }); return; }
      child = window.open('about:blank', lease.target, '');
      if (!child) throw Error('无法打开神经网络势选择窗口。');
      child.document.title = title;
      disposeVisuals = bootstrapWindowVisuals(document, child.document);
      const container = child.document.createElement('main');
      container.className = 'net-picker-native';
      child.document.body.appendChild(container);
      const root = createRoot(container);
      const onApply = (next: PesNetMethod) => { if (stillCurrent()) latest.current.onApply(next); close(); };
      root.render(<NetModelPickerView ownerWindow={window} domain={request.periodic ? 'periodic' : 'molecule'}
        method={request.method} allowed={request.allowed} multiplicity={request.multiplicity}
        singlepoint={request.singlepoint} device={request.device} onApply={onApply} onCancel={() => close()} />);
      const handle: PickerWindow = { child, root, lease, disposeVisuals };
      popup.current = handle;
      child.addEventListener('pagehide', () => { if (popup.current === handle) close(); }, { once: true });
      child.focus();
    } catch (error) {
      disposeVisuals?.();
      if (child && !child.closed) child.close();
      if (lease) void bridge?.releaseAnalysisWindow?.({ leaseId: lease.leaseId }).catch(() => {});
      setIssue(error instanceof Error ? error.message : String(error));
    } finally { pending.current = false; }
  }

  return { available, issue, open, close };
}
