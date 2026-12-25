import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Download, Globe, Upload, X } from 'lucide-react';
import { ANYSOLV_INSTALL_ASSET, type NetInstallDevice, type NetInstallEnvironment, type NetInstallSnapshot } from '../../modeling/pes/net-install';
import { NET_MODELS_CHANGED, type NetModelLinkRequest, type NetModelSnapshot, type NetModelStatus } from '../../modeling/pes/net-model-settings';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction, InputSettingsCheckbox } from '../InputSettingsLayout';
import { NetInstallDiagnostic } from './net-diagnostic-format';
import OpusInfoBadge from '../OpusInfoBadge';
import type { SettingsNavigation } from './SettingsPanel';
import { defaultNetDevice, setDefaultNetDevice } from './tool-session';
import {
  createWaveAPreviewBridges,
  isWaveAPreviewEnabled,
  readWaveADesktop,
  SHARED_TORCH_INSTALL_ASSET,
  type NetInstallSnapshotV2,
  type NetMirrorPolicy,
} from './wave-a-contracts';
import {
  findActiveNetJob,
  findNetJobIssue,
  formatNetJobStatus,
  NetDeviceControl,
  NetInstallLiveProgress,
  NetInstallParts,
  NetJobProgress,
  NetLocalWeightParts,
  netInstallEnvironmentReady,
  netRuntimeReady,
  netWeightReady,
  useNetInstallation,
  useNetInstallPlan,
} from './NetInstallAction';
import { NetPeriodicTable } from './NetPeriodicTable';
import { anysolvLeadProfile, formatShortSourceUrl, netAssetToPrimaryProfile, netModelAssets, netModelMirrorSources } from './net-model-picker-data';
import { useNetGpuPrewarmOptIn } from './net-prewarm';
import { transferSize } from './TransferProgress';
import './net-model-picker.css';

export const netWeightStatusLabel = (model: NetModelStatus) => {
  if (model.installedOnDemand && model.status === 'bundled') return '已下载安装';
  if (model.status === 'bundled') return '已随包提供';
  if (model.status === 'imported') return '已导入并校验';
  if (model.status === 'damaged') return '文件不匹配';
  return model.distribution === 'bundled' ? '权重未安装' : '未配置';
};

const speedTone = (tier?: string) =>
  tier === '极快' ? 'fast' : tier === '快' ? 'quick' : tier === '中' ? 'mid' : 'heavy';

function NetModelAccordionRow({
  model,
  open,
  onToggle,
  importWeights,
  openLink,
  detect,
  working,
  navigation,
  managed,
  installation,
  device,
  mirrorPolicy,
  active,
}: {
  model: NetModelStatus;
  open: boolean;
  onToggle(): void;
  importWeights?: (model: NetModelStatus) => void;
  openLink?: (model: NetModelStatus, kind: NetModelLinkRequest['kind'], mirror?: 'official' | 'hf-mirror') => void;
  detect?: (model: NetModelStatus) => void;
  working: boolean;
  navigation?: SettingsNavigation;
  managed: boolean;
  installation: ReturnType<typeof useNetInstallation>;
  device: NetInstallDevice;
  mirrorPolicy?: NetMirrorPolicy;
  active: boolean;
}) {
  const { plan, error: planError } = useNetInstallPlan(
    installation,
    model.assetId,
    device,
    active && open && (managed || Boolean(installation.install)),
  );
  const row = useRef<HTMLElement>(null);
  const panelId = useId();
  const weightReady = netWeightReady(model) || plan?.weight?.ready === true;
  const envReady = managed
    ? netInstallEnvironmentReady(plan?.environment, model, device)
    : model.runtimeAvailable;
  const ready = envReady && weightReady;
  const partial = !ready && Boolean(plan?.environment?.upgradeRequired);
  const activeRun = managed ? findActiveNetJob(installation, model.assetId, device) : undefined;
  const running = Boolean(activeRun);
  const activeJobText = formatNetJobStatus(activeRun?.job);
  const jobIssue = managed && !running ? findNetJobIssue(installation.jobs, model.assetId, device) : undefined;
  const catalogAsset = netModelAssets[model.assetId];
  const manual = plan?.weight?.requiresImport ?? (model.distribution === 'user' && !catalogAsset?.downloadUrl);

  const statusText = running
    ? activeJobText ?? '正在处理…'
    : jobIssue ? (manual && !weightReady ? '环境未完成 · 需导权重' : '安装未完成')
    : managed
      ? ready ? '模型可用' : partial ? '气相可用' : model.status === 'damaged' ? '文件不匹配' : manual && !weightReady ? '需导权重' : '待配置'
      : `${netWeightStatusLabel(model)}${model.runtimeAvailable ? '' : ' · 运行组件不可用'}`;
  const statusState: 'ready' | 'error' | 'partial' | 'unconfigured' =
    model.status === 'damaged' || jobIssue ? 'error'
    : running ? 'partial'
    : ready ? 'ready'
    : partial || weightReady || envReady ? 'partial'
    : 'unconfigured';

  const heads = model.methods.flatMap(method => method.head ? [method.head] : []);
  const importLabel = model.status === 'imported' || model.status === 'damaged' ? '重新导入' : '导入';
  const mirrorSource = netModelMirrorSources[model.assetId];
  const profile = netAssetToPrimaryProfile[model.assetId];
  const distDesc = manual
    ? `外置用户权重 (${model.license})`
    : model.status === 'bundled' && !model.installedOnDemand
      ? '随包内置权重'
      : '官方直连权重（按需下载）';

  useLayoutEffect(() => {
    if (!navigation) return;
    if (!navigation.isCurrent()) {
      navigation.complete({ status: 'superseded' });
      return;
    }
    if (!open) {
      onToggle();
      return;
    }
    if (!row.current?.getClientRects().length) {
      navigation.complete({ status: 'view-unavailable', message: '当前窗口无法显示此权重条目。' });
      return;
    }
    row.current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    row.current.focus({ preventScroll: true });
    navigation.complete({ status: 'selected', label: model.label, weightStatus: model.status, runtimeAvailable: model.runtimeAvailable });
  }, [model, navigation, onToggle, open]);

  const weightBytes = plan?.weight?.downloadBytes ?? model.bytes;

  return (
    <article
      className="net-accordion-card"
      ref={row}
      data-net-asset-id={model.assetId}
      data-net-status={model.status}
      data-expanded={open ? 'true' : 'false'}
      data-active-job={running ? 'true' : undefined}
      tabIndex={-1}
      aria-label={model.label}
    >
      <div className="net-accordion-header">
        <button
          type="button"
          className="net-accordion-toggle"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={onToggle}
        >
          <ChevronRight size={15} className="net-accordion-chevron" aria-hidden="true" />
          <div className="net-accordion-main">
            <div className="net-accordion-title-line">
              <strong className="net-accordion-title">{model.label}</strong>
              {heads.length > 1 && <span className="net-picker-model-head">{heads.join(' / ')}</span>}
              {profile && <span className="net-speed-badge" data-speed={speedTone(profile.speedTier)}>{profile.speedTier}</span>}
              <span className="net-accordion-size">{transferSize(model.bytes)}</span>
            </div>
            {profile?.systemTags.length ? (
              <div className="net-system-tags is-compact" aria-label="适配体系">
                {profile.systemTags.map(tag => <span className="net-system-tag" key={tag}>{tag}</span>)}
              </div>
            ) : (
              <span className="settings-tool-desc">{model.backend} {model.runtimeVersion} · {distDesc}</span>
            )}
          </div>
        </button>

        <div className="net-accordion-trailing">
          <output className="settings-tool-status" data-state={statusState}>{statusText}</output>
          {managed && running && !open && (
            <button
              type="button"
              className="shared-input-action net-accordion-quick-btn"
              data-input-action="true"
              data-input-variant="surface"
              aria-label={`取消 ${model.label}`}
              onClick={event => {
                event.stopPropagation();
                void installation.cancel(model.assetId, device, activeRun?.part ?? 'weight');
              }}
            >
              <X size={13} aria-hidden="true" />
              <span>取消</span>
            </button>
          )}
          {managed && !running && !weightReady && !manual && (
            <button
              type="button"
              className="shared-input-action button button-primary net-accordion-quick-btn"
              data-input-action="true"
              data-input-variant="primary"
              disabled={working || (plan !== undefined && plan.phase !== 'idle')}
              aria-label={`下载 ${model.label} 权重`}
              title={`下载权重（${transferSize(weightBytes)}）`}
              onClick={event => {
                event.stopPropagation();
                void installation.start(model.assetId, device, 'weight');
              }}
            >
              <Download size={13} aria-hidden="true" />
              <span>下载</span>
            </button>
          )}
          {managed && !running && !weightReady && manual && importWeights && (
            <button
              type="button"
              className="shared-input-action opus-settings-tonal-btn net-accordion-quick-btn"
              data-input-action="true"
              data-input-variant="surface"
              disabled={working}
              aria-label={`${importLabel} ${model.label}`}
              onClick={event => {
                event.stopPropagation();
                importWeights(model);
              }}
            >
              <Upload size={13} aria-hidden="true" />
              <span>导入…</span>
            </button>
          )}
          {managed && !running && weightReady && !envReady && (
            <button
              type="button"
              className="shared-input-action opus-settings-tonal-btn net-accordion-quick-btn"
              data-input-action="true"
              data-input-variant="surface"
              disabled={working || (plan !== undefined && plan.phase !== 'idle')}
              aria-label={`安装 ${model.label} 运行环境`}
              onClick={event => {
                event.stopPropagation();
                void installation.start(model.assetId, device, 'environment');
              }}
            >
              <Download size={13} aria-hidden="true" />
              <span>装环境</span>
            </button>
          )}
          {!managed && importWeights && (
            <button
              type="button"
              className="shared-input-action net-accordion-quick-btn"
              data-input-action="true"
              data-input-variant="surface"
              disabled={working}
              aria-label={`${importLabel} ${model.label}`}
              onClick={event => {
                event.stopPropagation();
                importWeights(model);
              }}
            >
              <Upload size={13} aria-hidden="true" />
              <span>{model.status === 'imported' || model.status === 'damaged' ? '重新导入…' : '导入…'}</span>
            </button>
          )}
        </div>
      </div>

      {!open && running && (
        <div className="net-accordion-inline-progress">
          <NetJobProgress job={activeRun?.job} label={model.label}/>
        </div>
      )}
      {!open && jobIssue && (
        <DismissibleNotice identity={jobIssue}>
          <NetInstallDiagnostic raw={jobIssue}/>
          <div className="settings-tool-actions">
            {managed && (
              <InputSettingsAction variant="surface" onClick={() => void installation.start(model.assetId, device, !envReady ? 'environment' : 'weight')}>
                重试
              </InputSettingsAction>
            )}
            {importWeights && !weightReady && (
              <InputSettingsAction variant="surface" onClick={() => importWeights(model)}>
                导入本地权重…
              </InputSettingsAction>
            )}
          </div>
        </DismissibleNotice>
      )}

      {open && (
        <div className="net-accordion-body" id={panelId}>
          {(catalogAsset?.source || profile) && (
            <div className="net-settings-overview">
              {catalogAsset?.source && (
                <div className="net-settings-source-bar">
                  <strong>官方地址</strong>
                  <button
                    type="button"
                    className="net-source-link-btn"
                    disabled={!openLink}
                    title={catalogAsset.source}
                    onClick={() => openLink?.(model, 'source')}
                  >
                    <span className="net-source-link-text">{formatShortSourceUrl(catalogAsset.source)}</span>
                    <span className="net-source-link-arrow" aria-hidden="true">↗</span>
                  </button>
                  {mirrorSource && (
                    <button
                      type="button"
                      className="net-source-link-btn"
                      disabled={!openLink}
                      title={mirrorSource.pageUrl}
                      onClick={() => openLink?.(model, 'source', 'hf-mirror')}
                    >
                      <span className="net-source-link-text">{mirrorSource.label}</span>
                      <span className="net-source-link-arrow" aria-hidden="true">↗</span>
                    </button>
                  )}
                  {catalogAsset.licenseUrl && (
                    <button
                      type="button"
                      className="net-source-link-btn"
                      disabled={!openLink}
                      title={catalogAsset.licenseUrl}
                      onClick={() => openLink?.(model, 'license')}
                    >
                      <span className="net-source-link-text">许可 ({model.license})</span>
                      <span className="net-source-link-arrow" aria-hidden="true">↗</span>
                    </button>
                  )}
                  <span className="net-settings-dist-meta">{model.backend} {model.runtimeVersion} · {distDesc}</span>
                </div>
              )}
              {profile && (
                <>
                  <div className="net-lead-callout">
                    <p className="net-picker-scope-line">{profile.scopeSummary}</p>
                  </div>
                  <div className="net-picker-facts-grid">
                    <div className="net-fact-cell"><span>提出日期</span><strong>{profile.date}</strong></div>
                    <div className="net-fact-cell"><span>尺寸</span><strong>{profile.size}</strong></div>
                    <div className="net-fact-cell"><span>训练集大小</span><strong>{profile.dataset}</strong></div>
                    <div className="net-fact-cell"><span>目标泛函</span><strong>{profile.functional}</strong></div>
                    <div className="net-fact-cell"><span>计算速度</span><strong>{profile.speedTier}（RTX 5080 热态参考）</strong></div>
                    <div className="net-fact-cell net-fact-flags">
                      <span>电荷与自旋</span>
                      <div className="net-flag-row">
                        <span className="net-cap-pill" data-supported={profile.chargeAccepted ? 'true' : 'false'}>{profile.chargeAccepted ? '✓' : '✗'} {profile.chargeText}</span>
                        <span className="net-cap-pill" data-supported={profile.spinAccepted ? 'true' : 'false'}>{profile.spinAccepted ? '✓' : '✗'} {profile.spinText}</span>
                      </div>
                    </div>
                  </div>
                  <NetPeriodicTable supported={profile.elements} summary={profile.elementSummary} compact />
                </>
              )}
            </div>
          )}

          {managed ? (
            <NetInstallParts
              model={model}
              installation={installation}
              plan={plan}
              planError={planError}
              device={device}
              mirrorPolicy={mirrorPolicy}
              disabled={working}
              importWeights={importWeights && (() => importWeights(model))}
            />
          ) : (importWeights || openLink) ? (
            <NetLocalWeightParts
              model={model}
              installation={installation}
              plan={plan}
              device={device}
              disabled={working}
              importWeights={importWeights && (() => importWeights(model))}
              sourceUrl={catalogAsset?.source}
            />
          ) : null}

          <div className="net-accordion-meta-footer">
            <details className="net-accordion-sha-details">
              <summary>版本、文件与 SHA-256</summary>
              <div className="settings-tool-file"><strong>权重文件</strong><code>{model.fileName}</code></div>
              {heads.length > 0 && <div className="settings-tool-file"><strong>共用权重的模型头</strong><code>{heads.join('、')}</code></div>}
              <div className="settings-tool-file"><strong>对应运行库</strong><span>{model.backend} {model.runtimeVersion}</span></div>
              <p>{model.publisher} · {model.version} · {model.license}</p>
              <p>SHA-256：<code>{model.sha256}</code></p>
            </details>
            <div className="settings-tool-actions">
              <InputSettingsAction variant="surface" ariaLabel={`检测 ${model.label}`} disabled={working || !detect} onClick={() => detect?.(model)}>检测</InputSettingsAction>
            </div>
          </div>
        </div>
      )}
    </article>
  );
}

export function SharedNetEnvironment({
  environment,
  device,
  consumers,
  installation,
  active,
  initialPlan,
}: {
  environment?: NetInstallEnvironment;
  device: NetInstallDevice;
  consumers: NetModelStatus[];
  installation: ReturnType<typeof useNetInstallation>;
  active: boolean;
  initialPlan?: NetInstallSnapshotV2;
}) {
  const [gpuPrewarm, setGpuPrewarm] = useNetGpuPrewarmOptIn();
  const { plan: fetchedTorchPlan } = useNetInstallPlan(installation, SHARED_TORCH_INSTALL_ASSET, device, active && Boolean(installation.install));
  const sharedTorchPlan = fetchedTorchPlan ?? initialPlan;
  const effectiveEnv = sharedTorchPlan?.environment ?? environment;
  const activeRun = findActiveNetJob(installation, SHARED_TORCH_INSTALL_ASSET, device);
  const running = Boolean(activeRun);
  const jobIssue = !running ? findNetJobIssue(installation.jobs, SHARED_TORCH_INSTALL_ASSET, device) : undefined;
  const ready = Boolean(
    sharedTorchPlan
      ? sharedTorchPlan.environment?.ready && sharedTorchPlan.environment?.deviceVerified !== false
      : environment?.ready && environment?.deviceVerified !== false,
  );
  const downloadBytes = sharedTorchPlan?.environment?.downloadBytes ?? environment?.downloadBytes;
  const localFilesReady = !ready && Boolean(
    (downloadBytes !== undefined && downloadBytes === 0) ||
    effectiveEnv?.sharedReady ||
    effectiveEnv?.sharedPath,
  );
  const canStandaloneInstall = Boolean((sharedTorchPlan ? sharedTorchPlan.phase === 'idle' : localFilesReady) && !ready);
  const deviceLabel = device === 'gpu' ? 'GPU' : 'CPU';
  const label = running
    ? (formatNetJobStatus(activeRun?.job) ?? '正在安装…')
    : jobIssue
      ? '安装未完成'
      : ready
        ? `${deviceLabel} 环境就绪`
        : localFilesReady
          ? '待验证设备'
          : `${deviceLabel} 未安装`;
  const statusState: 'ready' | 'partial' | 'error' | 'unconfigured' =
    jobIssue ? 'error' : running || localFilesReady ? 'partial' : ready ? 'ready' : 'unconfigured';
  const metaParts = [
    effectiveEnv?.python && `Python ${effectiveEnv.python}`,
    effectiveEnv?.cuda && `CUDA ${effectiveEnv.cuda}`,
    !ready && downloadBytes !== undefined && downloadBytes > 0 ? `需下载 ${transferSize(downloadBytes)}` : undefined,
    localFilesReady
      ? `本地环境文件已就绪（无需重新下载），验证本机 ${deviceLabel} 后即可启用`
      : '所有神经网络势模型共用，只需安装一次',
  ].filter(Boolean);
  return <section className="sy-settings-card net-settings-card wave-a-shared-torch-card" aria-label="共用运行环境">
    <div className="net-settings-row">
      <div className="settings-tool-heading">
        <h4>共用运行环境</h4>
        {effectiveEnv?.torch && <p className="net-settings-main">Torch {effectiveEnv.torch}</p>}
      </div>
      <div className="settings-tool-actions">
        {effectiveEnv ? <output className="net-settings-status settings-tool-status" data-state={statusState}>
          {label}
        </output> : <output className="net-settings-status settings-tool-status" data-state="unconfigured">待检测</output>}
        {running && (
          <InputSettingsAction variant="surface" ariaLabel="取消安装共用运行环境" onClick={() => void installation.cancel(SHARED_TORCH_INSTALL_ASSET, device, 'environment')}>
            <X size={13} aria-hidden="true" /> 取消
          </InputSettingsAction>
        )}
        {!running && canStandaloneInstall && (
          <InputSettingsAction variant="primary" onClick={() => void installation.start(SHARED_TORCH_INSTALL_ASSET, device, 'environment')}>
            {localFilesReady ? <><Check size={13} aria-hidden="true" /> 验证并启用环境</> : <><Download size={13} aria-hidden="true" /> 安装共用环境</>}
          </InputSettingsAction>
        )}
      </div>
    </div>
    {metaParts.length > 0 && <p className="settings-tool-desc net-settings-meta">{metaParts.join(' · ')}</p>}
    {running && <NetInstallLiveProgress title="共用运行环境" isEnvironment status={activeRun?.job} />}
    {!running && jobIssue && (
      <DismissibleNotice identity={jobIssue}>
        <NetInstallDiagnostic raw={jobIssue}/>
        <div className="settings-tool-actions">
          <InputSettingsAction variant="surface" onClick={() => void installation.start(SHARED_TORCH_INSTALL_ASSET, device, 'environment')}>
            重试
          </InputSettingsAction>
        </div>
      </DismissibleNotice>
    )}
    <div className="net-prewarm-row">
      <InputSettingsCheckbox label="提前预载 NET 权重至 GPU（显著缩短首次计算等待）" checked={gpuPrewarm} onChange={setGpuPrewarm}/>
      <OpusInfoBadge label="NET 预热说明" align="right" items={[
        '默认关闭：切换 NET 模型时仅静默预读本地已装共享层文件，不唤醒 GPU、不占显存。',
        '开启后：选中 GPU 模式 NET 模型时会在显存充足（保留 ≥3 GiB 余量）的前提下提前载入权重；若显存不足将自动安全退让，不影响正常计算。',
      ]}/>
    </div>
    {ready && (effectiveEnv?.sharedPath || consumers.length > 0) && <details>
      <summary>环境详情</summary>
      <dl className="net-settings-facts">
        {consumers.length > 0 && <><dt>已启用的模型</dt><dd>{consumers.map(model => model.label).join('、')}</dd></>}
        {effectiveEnv?.sharedPath && <><dt>安装位置</dt><dd><code>{effectiveEnv.sharedPath}</code></dd></>}
      </dl>
    </details>}
  </section>;
}

function NetTemporaryDownloads({ installation }: { installation: ReturnType<typeof useNetInstallation> }) {
  const { install, busy } = installation;
  const [storage, setStorage] = useState<NetInstallSnapshotV2>();
  const [confirmed, setConfirmed] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [clearError, setClearError] = useState('');
  const [removed, setRemoved] = useState<number>();
  const invoking = useRef(false);
  useEffect(() => {
    if (!install || clearing) return;
    let live = true;
    void install({ action: 'storage' }).then(result => {
      if (live) { setStorage(result); setError(result.error ?? ''); }
    }).catch(cause => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [busy, clearing, install]);

  async function clear() {
    if (!install || invoking.current) return;
    invoking.current = true;
    setConfirmed(false);
    setClearing(true);
    setClearError('');
    setRemoved(undefined);
    try {
      const next = await install({ action: 'clear-temp' });
      setStorage(next);
      setRemoved(next.removedBytes);
      setClearError(next.error ?? '');
    } catch (cause) {
      setClearError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      invoking.current = false;
      setClearing(false);
    }
  }
  const bytes = storage?.tempBytes;
  const tempState: 'ready' | 'error' | 'partial' | 'unconfigured' =
    clearing ? 'partial'
    : bytes === undefined ? (error ? 'error' : 'unconfigured')
    : bytes > 0 ? 'partial' : 'ready';
  return <section className="sy-settings-card net-settings-card" aria-label="临时下载" data-temp-state={tempState}>
    <div className="net-settings-row">
      <div className="settings-tool-heading"><h4>临时下载</h4>
        <p className="settings-tool-desc net-settings-desc">{clearing ? '正在清理…' : bytes === undefined
          ? error ? '占用暂不可读' : '正在读取占用…'
          : bytes > 0 ? `可释放 ${transferSize(bytes)}` : '暂无可清理文件'}
          {(busy || storage?.skippedActive) && ' · 跳过正在下载或使用的文件'}</p>
      </div>
      {!confirmed && <InputSettingsAction variant="surface" disabled={!bytes || clearing}
        onClick={() => setConfirmed(true)}>清理临时下载…</InputSettingsAction>}
    </div>
    {confirmed && <div className="net-settings-confirm">
      <p className="settings-tool-desc">清理 NET 与结构识别的临时下载文件{bytes === undefined ? '' : `（${transferSize(bytes)}）`}。已安装的环境和权重继续可用。</p>
      <div className="settings-tool-actions">
        <InputSettingsAction variant="surface" onClick={() => setConfirmed(false)}>取消</InputSettingsAction>
        <button type="button" className="shared-input-action button button-primary opus-danger-confirm-btn" data-input-action="true" data-input-variant="primary" data-danger="true" disabled={!bytes || clearing} onClick={() => void clear()}><span>确认清理</span></button>
      </div>
    </div>}
    {removed !== undefined && <p role="status">已清理 {transferSize(removed)} 临时文件</p>}
    {(clearError || error) && <DismissibleNotice identity={clearError || error}>{clearError || error}</DismissibleNotice>}
  </section>;
}

function AnySolvInstallation({ installation, device, mirrorPolicy, active }: {
  installation: ReturnType<typeof useNetInstallation>;
  device: NetInstallDevice;
  mirrorPolicy?: NetMirrorPolicy;
  active: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const { plan, error } = useNetInstallPlan(installation, ANYSOLV_INSTALL_ASSET, device, active);
  const envReady = netInstallEnvironmentReady(plan?.environment, undefined, device);
  const activeRun = findActiveNetJob(installation, ANYSOLV_INSTALL_ASSET, device);
  const running = Boolean(activeRun);
  const statusText = running ? (formatNetJobStatus(activeRun?.job) ?? '正在处理…') : envReady ? '组件可用' : '待配置';
  const statusState: 'ready' | 'partial' | 'unconfigured' = running ? 'partial' : envReady ? 'ready' : 'unconfigured';
  return (
    <section className="sy-settings-card net-settings-card net-anysolv-accordion" aria-label="AnySolv Compact">
      <article className="net-accordion-card is-borderless" data-expanded={open ? 'true' : 'false'}>
        <div className="net-accordion-header">
          <button type="button" className="net-accordion-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(v => !v)}>
            <ChevronRight size={15} className="net-accordion-chevron" aria-hidden="true" />
            <div className="net-accordion-main">
              <div className="net-accordion-title-line">
                <strong className="net-accordion-title">AnySolv Compact（神经溶剂层）</strong>
                <span className="net-accordion-size">24.3 MiB · 179 种 SMD 溶剂</span>
              </div>
              <div className="net-system-tags is-compact" aria-label="适配体系">
                {anysolvLeadProfile.systemTags.map(tag => <span className="net-system-tag" key={tag}>{tag}</span>)}
              </div>
            </div>
          </button>
          <div className="net-accordion-trailing">
            <output className="settings-tool-status" data-state={statusState}>{statusText}</output>
            {running && !open ? (
              <button type="button" className="shared-input-action net-accordion-quick-btn" data-input-action="true" data-input-variant="surface"
                onClick={event => { event.stopPropagation(); void installation.cancel(ANYSOLV_INSTALL_ASSET, device, 'environment'); }}>
                <X size={13} aria-hidden="true" /><span>取消</span>
              </button>
            ) : !running && !envReady ? (
              <button type="button" className="shared-input-action button button-primary net-accordion-quick-btn" data-input-action="true" data-input-variant="primary"
                disabled={plan?.phase !== 'idle'}
                onClick={event => { event.stopPropagation(); void installation.start(ANYSOLV_INSTALL_ASSET, device, 'environment'); }}>
                <Download size={13} aria-hidden="true" /><span>下载</span>
              </button>
            ) : null}
          </div>
        </div>
        {!open && running && (
          <div className="net-accordion-inline-progress">
            <NetJobProgress job={activeRun?.job} label="AnySolv Compact"/>
          </div>
        )}
        {open && (
          <div className="net-accordion-body" id={panelId}>
            <p className="settings-tool-desc net-settings-desc">24.34 MiB · MIT · 83 元素 H–Bi · 179 种 SMD 溶剂 · 2026-10 arXiv:2610.17226</p>
            <div className="net-lead-callout">
              <p className="net-picker-scope-line">{anysolvLeadProfile.scopeSummary}</p>
            </div>
            <NetInstallParts assetId={ANYSOLV_INSTALL_ASSET} installation={installation} plan={plan} planError={error} device={device} mirrorPolicy={mirrorPolicy} />
          </div>
        )}
      </article>
    </section>
  );
}

function formatGpuBackendLabel(gpuBackend?: NetModelSnapshot['gpuBackend']): string {
  if (gpuBackend === 'mps') return 'Apple Silicon MPS';
  if (gpuBackend === 'cuda') return 'NVIDIA CUDA';
  return '仅 CPU';
}

function LocalPythonEnvironmentCard({ snapshot, models, detecting, onDetect }: {
  snapshot: NetModelSnapshot;
  models: NetModelStatus[];
  detecting?: boolean;
  onDetect?: () => void;
}) {
  const hasPython = Boolean(snapshot.pythonPath);
  const hasTorch = Boolean(snapshot.torchVersion);
  const backendLabel = formatGpuBackendLabel(snapshot.gpuBackend);
  const statusText = !hasPython
    ? '未检测到可用 Python'
    : !hasTorch
      ? '缺少 PyTorch'
      : `已就绪 · ${backendLabel}`;
  const statusState: 'ready' | 'error' | 'partial' | 'unconfigured' = !hasPython
    ? (snapshot.pythonError ? 'error' : 'unconfigured')
    : !hasTorch
      ? 'partial'
      : 'ready';
  const readyBackends = [...new Set(models.filter(model => model.runtimeAvailable).map(model => model.backend))];
  const missingBackends = [...new Set(models.filter(model => !model.runtimeAvailable).map(model => model.backend))];
  const consumers = models.filter(model => netRuntimeReady(model) && netWeightReady(model));

  return (
    <section className="sy-settings-card net-settings-card" aria-label="本地 Python 运行环境">
      <div className="net-settings-row">
        <div className="settings-tool-heading">
          <h4>本地 / Conda Python 运行环境</h4>
          <p className="net-settings-main">
            {hasTorch ? `Torch ${snapshot.torchVersion} · ${backendLabel}` : hasPython ? `已找到 Python · ${backendLabel}` : '请配置本地或 Conda Python'}
          </p>
        </div>
        <output className="net-settings-status settings-tool-status" data-state={statusState}>
          {statusText}
        </output>
      </div>

      {snapshot.pythonPath ? (
        <div className="settings-tool-file">
          <strong>Python 路径</strong>
          <code>{snapshot.pythonPath}</code>
        </div>
      ) : (
        <p className="settings-tool-desc net-settings-desc">
          未检测到可用 Python{snapshot.pythonError ? `（${snapshot.pythonError}）` : '。请先安装或指定本地/Conda Python。'}
        </p>
      )}

      <dl className="net-settings-facts">
        <dt>加速后端</dt>
        <dd>{backendLabel}{snapshot.platform ? `（${snapshot.platform}）` : ''}</dd>
        <dt>PyTorch</dt>
        <dd>{snapshot.torchVersion ? `Torch ${snapshot.torchVersion}` : '未检测到 torch'}</dd>
        {readyBackends.length > 0 && (
          <>
            <dt>已就绪后端</dt>
            <dd>{readyBackends.join('、')}</dd>
          </>
        )}
        {missingBackends.length > 0 && (
          <>
            <dt>待安装后端</dt>
            <dd>{missingBackends.join('、')}</dd>
          </>
        )}
        {consumers.length > 0 && (
          <>
            <dt>已启用的模型</dt>
            <dd>{consumers.map(model => model.label).join('、')}</dd>
          </>
        )}
      </dl>

      <details open={!hasPython || !hasTorch || missingBackends.length > 0}>
        <summary>本地 / Conda Python 环境配置说明</summary>
        <div className="settings-tool-detail">
          <p className="settings-tool-desc">
            macOS / Linux 直接使用本地或 Conda Python（不提供 Windows 托管运行库自动安装）。可通过环境变量{' '}
            <code>SCIYUE_PYTHON</code> 或 <code>SCIYUE_NET_PYTHON</code> 指定包含所需依赖的 Python 3.12 可执行文件。
          </p>
          <p className="settings-tool-desc">
            所需依赖包：<code>torch</code>、<code>aimnet</code>、<code>orb-models</code>、<code>mace-torch</code>、<code>upet</code>、<code>anysolv</code>、<code>simple-dftd3</code>
          </p>
          <pre>{[
            'conda create -n lactone-net python=3.12 -y',
            'conda activate lactone-net',
            'pip install torch aimnet orb-models mace-torch upet anysolv',
            'conda install -c conda-forge simple-dftd3',
            'export SCIYUE_NET_PYTHON="$(which python3)"',
          ].join('\n')}</pre>
        </div>
      </details>

      {onDetect && (
        <div className="settings-tool-actions">
          <InputSettingsAction variant="surface" disabled={detecting} onClick={onDetect}>
            重新检测环境
          </InputSettingsAction>
        </div>
      )}
    </section>
  );
}

export default function NetModelSettings({
  ownerWindow = window,
  active = true,
  navigation,
  externalOnly = false,
  hideTempDownloads = false,
  initialSnapshot,
  onSnapshot,
  mirrorPolicy: controlledMirrorPolicy,
  onMirrorPolicyChange,
}: {
  ownerWindow?: Window; active?: boolean; navigation?: SettingsNavigation; externalOnly?: boolean; hideTempDownloads?: boolean;
  initialSnapshot?: NetModelSnapshot; onSnapshot?(snapshot: NetModelSnapshot): void;
  mirrorPolicy?: NetMirrorPolicy; onMirrorPolicyChange?(policy: NetMirrorPolicy): void;
}) {
  const bridge = ownerWindow.sciyueDesktop;
  const waveADesktop = readWaveADesktop(ownerWindow);
  const waveAPreview = isWaveAPreviewEnabled(ownerWindow);
  const previewNet = !bridge?.readNetModels && waveAPreview ? createWaveAPreviewBridges().net : undefined;
  const readNetModelsFn = bridge?.readNetModels ?? previewNet?.readNetModels;
  const importNetModelFn = bridge?.importNetModel ?? previewNet?.importNetModel;
  const openNetModelLinkFn = bridge?.openNetModelLink ?? previewNet?.openNetModelLink;
  const installation = useNetInstallation(ownerWindow, active);
  const section = useRef<HTMLElement>(null);
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() => (waveAPreview ? { 'orbmol-v2': true } : {} as Record<string, boolean>));
  const [device, setDevice] = useState<NetInstallDevice>(defaultNetDevice);
  const userPickedDevice = useRef(false);
  const handleDeviceChange = (next: NetInstallDevice) => {
    userPickedDevice.current = true;
    setDevice(next);
  };
  useEffect(() => {
    const infoFn = (bridge as { info?: () => Promise<{ emulatedX64OnArm64?: boolean }> } | undefined)?.info;
    if (!infoFn) return;
    let current = true;
    void infoFn().then(info => {
      if (!current) return;
      if (info?.emulatedX64OnArm64 === true) {
        setDefaultNetDevice('cpu');
        if (!userPickedDevice.current) setDevice('cpu');
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [bridge]);
  const [localMirrorPolicy, setLocalMirrorPolicy] = useState<NetMirrorPolicy>('auto-cn');
  const hydratedPolicy = useRef(false);
  const mirrorPolicy = controlledMirrorPolicy ?? localMirrorPolicy;
  const [refresh, setRefresh] = useState(0);
  const [workingAsset, setWorkingAsset] = useState<NetModelStatus['assetId']>();
  const [working, setWorking] = useState<'import' | 'detect'>();
  const busy = useRef(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const assetId = navigation?.target.assetId;
  const models = snapshot?.models.filter(model => !externalOnly || model.distribution === 'user') ?? [];
  const isLocalPythonMode = snapshot?.environmentMode === 'local-python';
  const initialManaged = !isLocalPythonMode && Boolean(installation.install);
  const { plan: sharedPlan } = useNetInstallPlan(installation, initialManaged ? models[0]?.assetId : undefined, device, active && initialManaged);
  const localPython = isLocalPythonMode || sharedPlan?.environment?.unsupportedManagedInstall === true;
  const managed = !localPython && Boolean(installation.install);

  useEffect(() => {
    const serverPolicy = installation.state?.mirrorPolicy;
    if (!hydratedPolicy.current && (serverPolicy === 'auto-cn' || serverPolicy === 'official')) {
      hydratedPolicy.current = true;
      setLocalMirrorPolicy(serverPolicy);
      onMirrorPolicyChange?.(serverPolicy);
    }
  }, [installation.state?.mirrorPolicy, onMirrorPolicyChange]);

  async function updateMirrorPolicy(next: NetMirrorPolicy) {
    hydratedPolicy.current = true;
    setLocalMirrorPolicy(next);
    onMirrorPolicyChange?.(next);
    const fn = waveADesktop?.netInstall ?? previewNet?.netInstall;
    if (fn) {
      try { await fn({ action: 'set-mirror-policy', policy: next }); } catch { /* Older host ignores additive action */ }
    }
  }

  useEffect(() => {
    if (!active || !readNetModelsFn) return;
    let current = true;
    const read = () => void readNetModelsFn({ verify: false }).then(value => { if (current && !busy.current) setSnapshot(value); }, error => {
      if (current) setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    });
    read();
    ownerWindow.addEventListener(NET_MODELS_CHANGED, read);
    return () => { current = false; ownerWindow.removeEventListener(NET_MODELS_CHANGED, read); };
  }, [active, readNetModelsFn, ownerWindow, refresh]);

  useLayoutEffect(() => {
    if (assetId && navigation?.isCurrent() && models.some(m => m.assetId === assetId)) {
      setExpandedIds(prev => prev[assetId] ? prev : { ...prev, [assetId]: true });
    }
  }, [assetId, models, navigation]);

  useLayoutEffect(() => {
    if (!active || !navigation) return;
    if (!navigation.isCurrent()) {
      navigation.complete({ status: 'superseded' });
      return;
    }
    if (!section.current?.getClientRects().length) {
      navigation.complete({ status: 'view-unavailable', message: '当前窗口无法显示神经网络势设置。' });
      return;
    }
    const assetAvailable = snapshot?.models.some(model => model.assetId === assetId && (!externalOnly || model.distribution === 'user'));
    if (!assetAvailable) {
      section.current.scrollIntoView({ block: 'start', inline: 'nearest' });
    }
    if (!assetId) navigation.complete({ status: 'selected' });
    else if (snapshot && !assetAvailable) {
      navigation.complete({ status: 'target-unavailable', message: '神经网络势设置已打开。请用 net_models 查询当前可定位的权重 assetId。' });
    } else if (!snapshot && (!bridge?.readNetModels || notice?.error)) {
      navigation.complete({ status: 'view-unavailable', message: notice?.text ?? '当前宿主无法读取 NET 权重状态。' });
    }
  }, [active, assetId, bridge, externalOnly, navigation, notice, snapshot]);

  async function importWeights(model: NetModelStatus) {
    if (!snapshot || !importNetModelFn || busy.current) return;
    busy.current = true;
    setWorkingAsset(model.assetId);
    setWorking('import');
    setNotice(undefined);
    try {
      const next = await importNetModelFn({ assetId: model.assetId, baseVersion: snapshot.version, device });
      if (!next) return;
      setSnapshot(next);
      onSnapshot?.(next);
      ownerWindow.dispatchEvent(new Event(NET_MODELS_CHANGED));
      setNotice({ text: `已导入并校验 ${model.label}。` });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
      setRefresh(version => version + 1);
    } finally { busy.current = false; setWorking(undefined); }
  }

  async function openLink(model: NetModelStatus, kind: NetModelLinkRequest['kind'], mirror?: 'official' | 'hf-mirror') {
    try { await openNetModelLinkFn?.({ assetId: model.assetId, kind, mirror }); }
    catch (error) { setNotice({ text: error instanceof Error ? error.message : String(error), error: true }); }
  }

  async function detect(model: NetModelStatus) {
    if (!readNetModelsFn || busy.current) return;
    busy.current = true;
    setWorkingAsset(model.assetId);
    setWorking('detect');
    setNotice(undefined);
    try {
      const next = await readNetModelsFn();
      setSnapshot(next);
      onSnapshot?.(next);
      const item = next.models.find(row => row.assetId === model.assetId);
      if (item) setNotice({ text: `${item.label} · ${netWeightStatusLabel(item)}${item.runtimeAvailable ? '' : ' · 运行组件不可用'}`, error: item.status === 'damaged' });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally { busy.current = false; setWorking(undefined); }
  }

  async function detectEnvironment() {
    if (!bridge?.readNetModels || busy.current) return;
    busy.current = true;
    setWorkingAsset(undefined);
    setWorking('detect');
    setNotice(undefined);
    try {
      const next = await bridge.readNetModels({ verify: false });
      setSnapshot(next);
      onSnapshot?.(next);
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally { busy.current = false; setWorking(undefined); }
  }

  const toggleModel = (id: string) => {
    setExpandedIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className={managed || localPython ? 'net-settings-group' : 'sy-settings-card'} aria-label={externalOnly ? '外部权重' : '神经网络势'} ref={section}>
      {managed && Boolean(snapshot) && (models.length > 0 || !externalOnly) ? (
        <div className="net-settings-header">
          <h3>{externalOnly ? '外部权重' : '神经网络势'}</h3>
          <div className="settings-tool-actions net-settings-device">
            <NetDeviceControl device={device} setDevice={handleDeviceChange} />
          </div>
        </div>
      ) : <h3>{externalOnly ? '外部权重' : '神经网络势'}</h3>}

      {((managed && !externalOnly) || waveAPreview) && (
        <div className="wave-a-net-mirror-bar" aria-label="下载线路设置">
          <div className="wave-a-mirror-group">
            <Globe size={14} aria-hidden="true" />
            <span className="wave-a-inline-label">下载线路</span>
            <div className="wave-a-segmented" role="group" aria-label="下载线路选择">
              <button
                type="button"
                aria-pressed={mirrorPolicy === 'auto-cn'}
                onClick={() => void updateMirrorPolicy('auto-cn')}
              >
                自动（推荐）
              </button>
              <button
                type="button"
                aria-pressed={mirrorPolicy === 'official'}
                onClick={() => void updateMirrorPolicy('official')}
              >
                官方源
              </button>
            </div>
          </div>
          <div className="wave-a-mirror-actions">
            <span className="settings-tool-desc">
              {device === 'cpu'
                ? 'CPU 轻量模式（不含显卡运行库）'
                : mirrorPolicy === 'auto-cn'
                  ? '优先走国内高校与镜像源，异常自动回退官方源'
                  : '直连上游官方源下载环境与权重'}
            </span>
          </div>
        </div>
      )}

      {!readNetModelsFn && !snapshot && <p role="status">权重管理在桌面应用中可用。</p>}
      {readNetModelsFn && !snapshot && !notice && <p role="status">正在读取权重状态…</p>}

      {localPython && snapshot && (
        <LocalPythonEnvironmentCard
          snapshot={snapshot}
          models={models}
          detecting={working === 'detect'}
          onDetect={bridge?.readNetModels ? detectEnvironment : undefined}
        />
      )}

      {managed && models.length > 0 && (
        <SharedNetEnvironment
          environment={sharedPlan?.environment}
          device={device}
          consumers={models.filter(model => netRuntimeReady(model, device) && netWeightReady(model))}
          installation={installation}
          active={active}
        />
      )}

      {models.length > 0 && (
        <section className={managed || localPython ? 'sy-settings-card net-settings-card net-models-accordion-section' : 'net-models-accordion-section'} aria-label="模型下载与管理">
          <div className="net-accordion-section-head">
            <h4>神经网络势模型（{models.length}）</h4>
            <span className="settings-tool-desc">
              {localPython
                ? '点击任意模型行展开详情、直链与本地导入入口；支持全部官方与外置权重导入'
                : '点击任意模型行展开详情、周期表与镜像源；支持多模型并发下载'}
            </span>
          </div>
          <div className="net-accordion-list" role="list">
            {models.map(model => (
              <NetModelAccordionRow
                key={model.assetId}
                model={model}
                open={Boolean(expandedIds[model.assetId])}
                onToggle={() => toggleModel(model.assetId)}
                working={!!working && workingAsset === model.assetId}
                navigation={model.assetId === assetId ? navigation : undefined}
                managed={managed}
                installation={installation}
                device={device}
                mirrorPolicy={mirrorPolicy}
                active={active}
                importWeights={importNetModelFn ? importWeights : undefined}
                detect={readNetModelsFn ? detect : undefined}
                openLink={openNetModelLinkFn ? openLink : undefined}
              />
            ))}
          </div>
        </section>
      )}

      {managed && active && !externalOnly && (!readNetModelsFn || Boolean(snapshot)) && (
        <AnySolvInstallation installation={installation} device={device} mirrorPolicy={mirrorPolicy} active={active} />
      )}
      {managed && active && !externalOnly && !hideTempDownloads && (!readNetModelsFn || Boolean(snapshot)) && (
        <NetTemporaryDownloads installation={installation} />
      )}
      {working && <p role="status">{working === 'import' ? '正在校验并保存权重…' : '正在检测权重与运行组件…'}</p>}
      {notice && <DismissibleNotice identity={notice.text} role={notice.error ? 'alert' : 'status'}>{notice.text}</DismissibleNotice>}
    </section>
  );
}
