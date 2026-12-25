import { useEffect, useRef, useState } from 'react';
import type { DesktopBridge } from '../../modeling/contracts';
import type { NetInstallAssetId, NetInstallDevice, NetInstallEnvironment, NetInstallPart, NetInstallSnapshot } from '../../modeling/pes/net-install';
import { NET_MODELS_CHANGED, type NetModelStatus } from '../../modeling/pes/net-model-settings';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import { NetInstallDiagnostic } from './net-diagnostic-format';
import TransferProgress, { transferSize } from './TransferProgress';

export function netInstallBusy(snapshot?: NetInstallSnapshot | NetInstallSnapshotV2) {
  return snapshot?.phase === 'downloading' || snapshot?.phase === 'verifying' || snapshot?.phase === 'installing';
}

export function formatNetArtifactLabel(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  let decoded = fileName.trim();
  if (!decoded) return undefined;
  try { decoded = decodeURIComponent(decoded); } catch { /* Keep raw file name if percent sequence is literal. */ }
  const wheelMatch = /^([A-Za-z0-9_.-]+)-([0-9][A-Za-z0-9.+_-]*?)(?:-(?:cp\d+|py\d+|pp\d+|none|abi\d+|any|win|linux|macosx)[^.]*)?\.whl$/i.exec(decoded);
  if (wheelMatch) return `${wheelMatch[1].replaceAll('_', '-')}-${wheelMatch[2]}`;
  return decoded.replace(/\.tar\.gz$/i, '');
}

function netItemCounter(job?: NetInstallSnapshot | NetInstallSnapshotV2): string {
  const { itemIndex: current, itemTotal: total } = job ?? {};
  if (current !== undefined && total !== undefined && Number.isSafeInteger(current) && Number.isSafeInteger(total) && current > 0 && current <= total) {
    return ` (${current}/${total})`;
  }
  return '';
}

function isDownloadStage(job?: NetInstallSnapshot | NetInstallSnapshotV2) {
  return job?.stage ? job.stage === 'downloading' : job?.phase === 'downloading';
}

export function NetJobProgress({ job, label }: { job?: NetInstallSnapshot | NetInstallSnapshotV2; label: string }) {
  const downloading = isDownloadStage(job);
  const transfer = downloading || job?.stage === 'connecting' || job?.stage === 'queued';
  return <TransferProgress value={downloading ? job?.progress : undefined} speed={downloading ? job?.speedBytesPerSec : undefined} label={`${label}${transfer ? '下载' : '安装'}进度`}/>;
}

export function formatNetJobStatus(job?: NetInstallSnapshot | NetInstallSnapshotV2): string | undefined {
  if (!job || !netInstallBusy(job)) return undefined;
  const stage = job.stage;
  const pkg = formatNetArtifactLabel(job.fileName);
  const counter = netItemCounter(job);
  if (stage === 'connecting') return pkg ? `连接中 · ${pkg}${counter}` : `正在连接${counter}…`;
  if (stage === 'queued') return '等待下载位…';
  if (stage === 'compiling') return `编译缓存${counter}…`;
  if (stage === 'activating') return '正在启用…';
  if (stage === 'extracting') return pkg ? `解压中 · ${pkg}${counter}` : `正在解压${counter}…`;
  if (stage === 'verifying' || !stage && job.phase === 'verifying') return pkg ? `校验中 · ${pkg}${counter}` : `正在校验${counter}…`;
  if (isDownloadStage(job)) {
    const received = job.progress?.receivedBytes;
    const total = job.progress?.totalBytes ?? 0;
    const pct = received !== undefined && Number.isFinite(received) && received >= 0 && Number.isFinite(total) && total > 0
      ? `${total >= 1024 ** 3 ? Math.min(100, (received / total) * 100).toFixed(1) : Math.min(100, Math.round((received / total) * 100))}%`
      : '';
    const spd = job.speedBytesPerSec !== undefined && Number.isFinite(job.speedBytesPerSec) && job.speedBytesPerSec > 0
      ? `${transferSize(job.speedBytesPerSec)}/s` : '';
    return [`下载中${pkg ? ` · ${pkg}` : ''}${counter}`, pct, spd].filter(Boolean).join(' · ');
  }
  return '正在准备…';
}

import {
  createWaveAPreviewBridges,
  isWaveAPreviewEnabled,
  type NetInstallAssetIdV2,
  type NetInstallRequestV2,
  type NetInstallSnapshotV2,
  type NetMirrorPolicy,
} from './wave-a-contracts';
import { netModelAssets, netModelMirrorSources, netOverseasDirectAssets } from './net-model-picker-data';

export function NetInstallLiveProgress({
  title,
  isEnvironment,
  status,
}: {
  title: string;
  isEnvironment: boolean;
  status?: NetInstallSnapshotV2;
}) {
  const stage = status?.stage;
  const pkg = formatNetArtifactLabel(status?.fileName);
  const counter = netItemCounter(status);
  const activeHost = status?.activeMirrorHost || status?.host;
  const resumedBytes = status?.resumedBytes;
  const stageLine = stage === 'connecting'
    ? `正在连接${pkg ? ` · ${pkg}` : ''}${counter}${activeHost ? `（${activeHost}）` : ''}`
    : isDownloadStage(status)
      ? `正在下载${pkg ? ` · ${pkg}` : ''}${counter}${activeHost ? `（${activeHost}）` : ''}`
      : stage === 'compiling'
        ? `正在编译 Python 字节码缓存${counter}…`
        : stage === 'activating'
          ? '正在启用并自检运行环境…'
          : stage === 'queued'
            ? '等待空闲下载位…'
            : stage === 'extracting'
              ? `正在解压${pkg ? ` · ${pkg}` : '本地组件'}${counter}`
              : stage === 'verifying' || status?.phase === 'verifying'
                ? `正在校验${pkg ? ` · ${pkg}` : '本地组件'}${counter}`
              : '正在准备安装…';
  return (
    <>
      <div className="net-install-live-status" role="status">{stageLine}</div>
      <NetJobProgress job={status} label={title}/>
      {resumedBytes !== undefined && resumedBytes > 0 && isDownloadStage(status) && (
        <p className="net-install-progress-hint">已续传 {transferSize(resumedBytes)}，支持断点续下。</p>
      )}
      {isEnvironment && (stage === 'extracting' || stage === 'verifying') && (
        <p className="net-install-progress-hint">正在解压并校验组件完整性…</p>
      )}
    </>
  );
}

export function findActiveNetJob(
  installation: { jobs?: readonly NetInstallSnapshotV2[]; state?: NetInstallSnapshotV2; pendingKeys?: readonly string[] },
  assetId: NetInstallAssetIdV2,
  device: NetInstallDevice,
): { job?: NetInstallSnapshotV2; part?: NetInstallPart } | undefined {
  const jobs = installation.jobs ?? (installation.state ? [installation.state] : []);
  const matching = jobs.filter(job => job.assetId === assetId && job.device === device && netInstallBusy(job));
  const preferred = matching.find(job => job.part === 'weight') ?? matching[0];
  if (preferred) return { job: preferred, part: preferred.part ?? 'weight' };
  const pending = installation.pendingKeys ?? [];
  if (pending.includes(`${assetId}:${device}:weight`)) return { part: 'weight' };
  if (pending.includes(`${assetId}:${device}:environment`)) return { part: 'environment' };
  return undefined;
}

export function findNetJobIssue(jobs: readonly NetInstallSnapshotV2[], assetId: NetInstallAssetIdV2, device: NetInstallDevice) {
  return jobs.find(job => job.assetId === assetId && job.device === device && (job.phase === 'failed' || job.phase === 'unavailable') && job.error)?.error;
}

export const netWeightReady = (model: NetModelStatus) => model.status === 'bundled' || model.status === 'imported';
export const netRuntimeReady = (model: NetModelStatus, device?: NetInstallDevice) =>
  (device && model.runtimeDevices?.[device]) ?? model.runtimeAvailable;
export function netInstallEnvironmentReady(environment?: NetInstallEnvironment, model?: NetModelStatus, device?: NetInstallDevice) {
  if (environment?.upgradeRequired && environment.upgradeReason !== 'shared-ops') return false;
  return !!(environment?.ready && environment.deviceVerified !== false || model && netRuntimeReady(model, device));
}

export function useNetInstallation(ownerWindow: Window, active = true) {
  const bridge: Partial<DesktopBridge> | undefined = ownerWindow.sciyueDesktop;
  const previewNet = !bridge?.netInstall && isWaveAPreviewEnabled(ownerWindow) ? createWaveAPreviewBridges().net : undefined;
  const install = (bridge?.netInstall ?? previewNet?.netInstall) as ((request: NetInstallRequestV2) => Promise<NetInstallSnapshotV2>) | undefined;
  const subscribe = (bridge?.subscribeNetInstall ?? previewNet?.subscribeNetInstall) as ((listener: (snapshot: NetInstallSnapshotV2) => void) => () => void) | undefined;
  const [state, setState] = useState<NetInstallSnapshotV2>();
  const [revision,setRevision]=useState(0);
  const [pendingKeys,setPendingKeys]=useState<string[]>([]);
  const [localFailures,setLocalFailures]=useState<Record<string,NetInstallSnapshotV2>>({});
  const [cancelError,setCancelError]=useState('');
  const running=useRef(new Set<string>());
  const keyFor=(assetId:NetInstallAssetIdV2, device:NetInstallDevice, part:NetInstallPart)=>[assetId,device,part].join(':');
  function clearLocalFailure(key: string) {
    setLocalFailures(previous => {
      if (!previous[key]) return previous;
      const next = {...previous};
      delete next[key];
      return next;
    });
  }
  useEffect(()=>{
    if(!active||!install)return;
    let live=true,received=false;
    const accept=(next:NetInstallSnapshotV2)=>{
      if(!live)return;
      received=true;setState(next);
      if(next.key&&(netInstallBusy(next)||next.phase==='ready'))clearLocalFailure(next.key);
      if(next.phase==='ready'||next.phase==='failed'){
        setRevision(value=>value+1);
        if(next.phase==='ready')ownerWindow.dispatchEvent(new Event(NET_MODELS_CHANGED));
      }
    };
    const refresh=()=>setRevision(value=>value+1);
    ownerWindow.addEventListener(NET_MODELS_CHANGED,refresh);
    const off=subscribe?.(accept);
    void install({action:'status'}).then(next=>{if(!received)accept(next);}).catch(()=>{});
    return ()=>{live=false;off?.();ownerWindow.removeEventListener(NET_MODELS_CHANGED,refresh);};
  },[active,subscribe,install,ownerWindow]);
  async function start(assetId:NetInstallAssetIdV2,device:NetInstallDevice,part:NetInstallPart,mirror?:'official'|'hf-mirror'){
    const key=keyFor(assetId,device,part);
    if(!install||running.current.has(key))return;
    running.current.add(key);setPendingKeys([...running.current]);setCancelError('');
    clearLocalFailure(key);
    try{
      const req = (mirror && assetId !== 'shared-torch'
        ? {action:'install',assetId,device,part,mirror}
        : {action:'install',assetId,device,part}) as NetInstallRequestV2;
      const next=await install(req);
      if(next.phase==='unavailable')setLocalFailures(previous=>({...previous,[key]:{...next,assetId,device,part,key}}));
      else if(!subscribe){setState(next);setRevision(value=>value+1);}
    }catch(error){
      const failed:NetInstallSnapshotV2={phase:'failed',assetId,device,part,key,error:error instanceof Error?error.message:String(error)};
      setLocalFailures(previous=>({...previous,[key]:failed}));
    }finally{running.current.delete(key);setPendingKeys([...running.current]);}
  }
  async function cancel(assetId:NetInstallAssetIdV2,device:NetInstallDevice,part:NetInstallPart){
    if(!install)return;
    try{
      const req = {action:'cancel',assetId,device,part} as NetInstallRequestV2;
      const next=await install(req);
      if(!subscribe)setState(next);
    }catch(error){setCancelError(error instanceof Error?error.message:String(error));}
  }
  const nativeJobs=state?.jobs??(state?[state]:[]);
  const jobs=[...Object.values(localFailures),...nativeJobs.filter(job=>!job.key||!localFailures[job.key])];
  return {install,state,jobs,revision,pendingKeys,keyFor,busy:pendingKeys.length>0||jobs.some(netInstallBusy),start,cancel,cancelError,ownerWindow};

}

type Installation = ReturnType<typeof useNetInstallation>;

export function useNetInstallPlan(installation: Installation, assetId: NetInstallAssetIdV2 | undefined,
  device: NetInstallDevice, active: boolean) {
  const { install, revision } = installation;
  const [plan, setPlan] = useState<NetInstallSnapshotV2>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active || !install || !assetId) return;
    let current = true;
    setError('');
    void install({ action: 'plan', assetId, device } as NetInstallRequestV2).then(next => {
      if (!current) return;
      if (next.assetId && next.assetId !== assetId || next.device && next.device !== device) {
        setPlan(undefined);
        setError('无法读取这个模型和安装目标的组件信息。');
        return;
      }
      setPlan({ ...next, assetId, device });
    }).catch(cause => {
      if (current) {
        setPlan(undefined);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    });
    return () => { current = false; };
  }, [active, assetId, revision, device, install]);
  return { plan: plan?.assetId === assetId && plan?.device === device ? plan : undefined, error };
}

export function NetDeviceControl({ device, setDevice, disabled }: {
  device: NetInstallDevice;
  setDevice(device: NetInstallDevice): void;
  disabled?: boolean;
}) {
  return <label>安装目标 <select value={device} disabled={disabled}
    onChange={event => setDevice(event.currentTarget.value === 'cpu' ? 'cpu' : 'gpu')}>
    <option value="gpu">GPU</option><option value="cpu">CPU</option>
  </select></label>;
}

const partLabels: Record<NetInstallPart, string> = { environment: '运行环境', weight: '模型权重' };

function fallbackDownloadUrl(fileName: string, sourceUrl?: string): string | undefined {
  if (!sourceUrl) return undefined;
  try {
    const source = new URL(sourceUrl);
    if (source.hostname === 'github.com' && source.pathname.includes('/releases/tag/')) {
      return `${sourceUrl.replace('/releases/tag/', '/releases/download/')}/${encodeURIComponent(fileName)}`;
    }
  } catch { /* Ignore invalid fallback URL. */ }
  return undefined;
}

export function NetLocalWeightParts({ model, installation, plan, device, disabled = false, importWeights, sourceUrl }: {
  model: NetModelStatus;
  installation: Installation;
  plan?: NetInstallSnapshot | NetInstallSnapshotV2;
  device: NetInstallDevice;
  disabled?: boolean;
  importWeights?: () => void;
  sourceUrl?: string;
}) {
  const [source, setSource] = useState<'official' | 'hf-mirror'>('official');
  const [actionError, setActionError] = useState('');
  const weight = plan?.weight;
  const mirror = weight?.mirrorAvailable ? source : 'official';
  const rawUrl = weight?.downloadUrl ?? fallbackDownloadUrl(model.fileName, sourceUrl);
  let directUrl: URL | undefined;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (mirror === 'hf-mirror' && parsed.hostname === 'huggingface.co') parsed.hostname = 'hf-mirror.com';
      directUrl = parsed;
    } catch { /* Ignore malformed download URL. */ }
  }
  const owner = installation.ownerWindow;
  async function weightAction(kind: 'copy' | 'download' | 'folder') {
    if (!owner) return;
    try {
      if (kind === 'copy' && directUrl) await owner.navigator.clipboard.writeText(directUrl.href);
      else if (kind !== 'copy') await owner.sciyueDesktop?.openNetModelLink?.({ assetId: model.assetId, device, kind, mirror });
      setActionError('');
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
  }
  const confirmedWeight = netWeightReady(model);
  const weightsReady = confirmedWeight || weight?.ready === true;
  const fileName = weight?.fileName ?? model.fileName;
  const fileBytes = weight?.bytes ?? model.bytes;
  const facts = model.status === 'damaged' ? '文件不匹配'
    : weight?.origin === 'local' ? '已从本地导入'
    : confirmedWeight ? (model.status === 'imported' ? '已从本地导入' : model.installedOnDemand ? '已下载并校验' : '已随包提供')
    : weightsReady ? '已下载并校验'
    : `需导入本地权重${fileBytes !== undefined && fileBytes > 0 ? ` · ${transferSize(fileBytes)}` : ''}`;
  const canBrowserDownload = Boolean(directUrl || (!installation.install && owner.sciyueDesktop?.openNetModelLink));
  const canOpenFolder = Boolean(weight?.installedPath || (!installation.install && weightsReady && owner.sciyueDesktop?.openNetModelLink));

  return (
    <div className="settings-tool-list net-install-parts">
      <div className="net-install-part">
        <div className="net-settings-row">
          <div>
            <strong className="settings-tool-title">{partLabels.weight}</strong>
            <p className="settings-tool-desc">{facts}</p>
          </div>
          <div className="settings-tool-actions">
            {importWeights && (
              <InputSettingsAction
                variant="surface"
                className={!confirmedWeight ? 'opus-settings-tonal-btn' : undefined}
                disabled={disabled}
                ariaLabel={`${model.status === 'missing' ? '导入' : '重新导入'} ${model.label}`}
                onClick={importWeights}
              >
                {weightsReady ? '重新导入…' : '导入本地权重…'}
              </InputSettingsAction>
            )}
          </div>
        </div>
        {fileName && (
          <div className="settings-tool-actions net-weight-meta-strip">
            <span>{fileName}{fileBytes !== undefined && ` · ${transferSize(fileBytes)}`}{directUrl && ` · ${directUrl.hostname}`}</span>
            <div className="net-weight-meta-actions">
              {weight?.mirrorAvailable && (
                <select aria-label="权重下载源" value={mirror}
                  onChange={event => setSource(event.currentTarget.value === 'hf-mirror' ? 'hf-mirror' : 'official')}>
                  <option value="official">官方源</option>
                  <option value="hf-mirror">国内镜像</option>
                </select>
              )}
              {directUrl && (
                <InputSettingsAction variant="surface" onClick={() => void weightAction('copy')}>复制直链</InputSettingsAction>
              )}
              {canBrowserDownload && (
                <InputSettingsAction variant="surface" onClick={() => void weightAction('download')}>浏览器下载 ↗</InputSettingsAction>
              )}
              {canOpenFolder && (
                <InputSettingsAction variant="surface" onClick={() => void weightAction('folder')}>打开所在目录</InputSettingsAction>
              )}
            </div>
          </div>
        )}
        {actionError && <DismissibleNotice identity={actionError}>{actionError}</DismissibleNotice>}
      </div>
    </div>
  );
}

export function NetInstallParts({ model, assetId = model?.assetId, installation, plan, planError, device, mirrorPolicy, disabled = false, importWeights }: {
  model?: NetModelStatus;
  assetId?: NetInstallAssetId;
  installation: Installation;
  plan?: NetInstallSnapshot | NetInstallSnapshotV2;
  planError?: string;
  device: NetInstallDevice;
  mirrorPolicy?: NetMirrorPolicy;
  disabled?: boolean;
  importWeights?: () => void;
}) {
  const {start,cancel,cancelError}=installation;
  const jobs=installation.jobs ?? (installation.state?[installation.state]:[]);
  const effectivePolicy = mirrorPolicy ?? (installation.state as NetInstallSnapshotV2 | undefined)?.mirrorPolicy;
  const [userSource,setUserSource]=useState<'official'|'hf-mirror'>();
  const [actionError,setActionError]=useState('');
  useEffect(()=>{setUserSource(undefined);},[effectivePolicy]);
  const manualMirror=assetId ? netModelMirrorSources[assetId] : undefined;
  const hasMirrorChoice=Boolean(plan?.weight?.mirrorAvailable || manualMirror);
  const displayMirror:'official'|'hf-mirror'=hasMirrorChoice
    ? (userSource ?? (effectivePolicy==='auto-cn' ? 'hf-mirror' : 'official'))
    : 'official';
  const installMirror:'official'|'hf-mirror'|undefined=plan?.weight?.mirrorAvailable
    ? (userSource ?? (effectivePolicy==='official' ? 'official' : undefined))
    : undefined;
  const directUrl=(()=>{
    const explicitUrl = displayMirror === 'hf-mirror' ? plan?.weight?.mirrorDownloadUrl : plan?.weight?.officialDownloadUrl;
    if (explicitUrl) return new URL(explicitUrl);
    if(manualMirror && displayMirror==='hf-mirror')return new URL(manualMirror.directUrl);
    if(!plan?.weight?.downloadUrl)return undefined;
    const url=new URL(plan.weight.downloadUrl);
    if(displayMirror==='hf-mirror' && url.hostname==='huggingface.co')url.hostname='hf-mirror.com';
    return url;
  })();
  const owner=installation.ownerWindow;
  async function weightAction(kind:'copy'|'download'|'folder'){
    if(!assetId || !owner)return;
    try{
      if(kind==='copy' && directUrl)await owner.navigator.clipboard.writeText(directUrl.href);
      else if(kind!=='copy')await owner.sciyueDesktop?.openNetModelLink?.({assetId:assetId as NetModelStatus['assetId'],device,kind,mirror:displayMirror});
      setActionError('');
    }catch(error){setActionError(error instanceof Error?error.message:String(error));}
  }
  if(!assetId)return null;
  if (plan?.environment?.unsupportedManagedInstall) {
    return model ? (
      <NetLocalWeightParts
        model={model}
        installation={installation}
        plan={plan}
        device={device}
        disabled={disabled}
        importWeights={importWeights}
      />
    ) : null;
  }
  const environment = plan?.environment;
  const weight = plan?.weight;
  const envReady = netInstallEnvironmentReady(environment, model, device);
  const upgradeRequired = environment?.upgradeRequired === true;
  const performanceUpgrade = upgradeRequired && environment.upgradeReason === 'shared-ops';
  const needsDeviceCheck = !upgradeRequired && environment?.ready && !envReady;
  const localEnvPresent = !upgradeRequired && !envReady && !needsDeviceCheck && environment?.downloadBytes === 0;
  const envFacts = performanceUpgrade ? envReady ? '已就绪，可升级加速组件' : '待配置新版加速组件'
    : upgradeRequired ? '气相可用，需补齐 D3 组件'
    : envReady ? '已就绪'
    : needsDeviceCheck ? '待验证设备'
    : localEnvPresent ? '本地组件已就绪（无需重新下载）'
    : environment?.sharedReady ? '复用已装 Torch' : '待配置';
  const environmentAction = performanceUpgrade ? '升级加速组件' : upgradeRequired ? '补齐运行环境'
    : needsDeviceCheck ? '验证设备'
    : localEnvPresent ? '验证并启用环境'
    : model ? '安装运行环境' : '安装 AnySolv Compact';
  const confirmedWeight = !!model && netWeightReady(model);
  const weightsReady = confirmedWeight || weight?.ready === true;
  const downloadableUserWeight = model?.distribution === 'user' && Boolean(netModelAssets[model.assetId]?.downloadUrl);
  const manual = weight?.requiresImport ?? (model?.distribution === 'user' && !downloadableUserWeight);
  const reportedError = planError || plan?.error;
  const parts: readonly NetInstallPart[] = model ? ['environment', 'weight'] : ['environment'];
  return <div className="settings-tool-list net-install-parts">
    {parts.map(part => {
      const title = model ? partLabels[part] : '溶剂组件';
      const isEnvironment = part === 'environment';
      const status = jobs.find(job=>job.assetId===assetId && job.device===device && job.part===part);
      const work = netInstallBusy(status) || (installation.pendingKeys??[]).includes([assetId,device,part].join(':'));
      const ready = isEnvironment ? envReady : weightsReady;
      const canInstall = !ready || isEnvironment && performanceUpgrade;
      const manualWeight = !isEnvironment && manual;
      const overseasDirectWeight = !isEnvironment && !manual && !hasMirrorChoice && Boolean(assetId && netOverseasDirectAssets.has(assetId));
      const bytes = isEnvironment ? environment?.downloadBytes : weight?.downloadBytes;
      const facts = isEnvironment ? envFacts
        : model?.status === 'damaged' ? '文件不匹配' : weight?.origin==='local' ? '已从本地导入' : confirmedWeight
          ? model.status === 'imported' ? downloadableUserWeight ? '权重已校验' : '已从本地导入'
            : model.installedOnDemand ? '已下载并校验' : '已随包提供'
          : weightsReady ? '已下载并校验'
          : manual ? `${model?.license ?? '上游许可'} · 下载后导入本地权重`
          : overseasDirectWeight ? '海外官方源 · 若直连较慢可复制直链下载后点「导入本地权重…」启用'
          : '可单独下载';
      const installLabel = isEnvironment ? environmentAction : '下载权重';
      const partMirror = isEnvironment ? undefined : installMirror;
      return <div className="net-install-part" key={part} data-install-active={work ? 'true' : undefined}>
        <div className="net-settings-row">
          <div>
            <strong className="settings-tool-title">{title}</strong>
            <p className="settings-tool-desc">{facts}{canInstall && !manualWeight && bytes !== undefined && bytes > 0 && ` · ${transferSize(bytes)}`}</p>
          </div>
          <div className="settings-tool-actions">
            {work && <InputSettingsAction variant="surface" ariaLabel={`取消 ${title}`} onClick={() => void cancel(assetId,device,part)}>取消</InputSettingsAction>}
            {!work && !isEnvironment && model && importWeights && <InputSettingsAction variant="surface"
              className={!confirmedWeight ? 'opus-settings-tonal-btn' : undefined}
              disabled={disabled}
              ariaLabel={`${model.status === 'missing' ? '导入' : '重新导入'} ${model.label}`}
              onClick={importWeights}>{weightsReady ? '重新导入…' : '导入本地权重…'}</InputSettingsAction>}
            {!work && canInstall && !manualWeight && <InputSettingsAction variant={isEnvironment ? 'surface' : 'primary'}
              className={isEnvironment ? 'opus-settings-tonal-btn' : undefined}
              disabled={disabled || plan?.phase !== 'idle'}
              onClick={() => void start(assetId, device, part, partMirror)}>{installLabel}</InputSettingsAction>}
          </div>
        </div>
        {!isEnvironment && weight?.fileName && <div className="settings-tool-actions net-weight-meta-strip">
          <span>{weight.fileName}{weight.bytes!==undefined && ' · '+transferSize(weight.bytes)}{directUrl && ' · '+directUrl.hostname}</span>
          <div className="net-weight-meta-actions">
            {hasMirrorChoice && <select aria-label="权重下载源" value={displayMirror} disabled={work}
              onChange={event=>setUserSource(event.currentTarget.value==='hf-mirror'?'hf-mirror':'official')}>
              <option value="official">官方源</option><option value="hf-mirror">国内镜像</option></select>}
            {directUrl && <><InputSettingsAction variant="surface" onClick={()=>void weightAction('copy')}>复制直链</InputSettingsAction>
              <InputSettingsAction variant="surface" onClick={()=>void weightAction('download')}>浏览器下载 ↗</InputSettingsAction></>}
            {weight.installedPath && <InputSettingsAction variant="surface" onClick={()=>void weightAction('folder')}>打开所在目录</InputSettingsAction>}
          </div>
        </div>}
        {work && <NetInstallLiveProgress title={title} isEnvironment={isEnvironment} status={status} />}
        {!work && status?.error && <DismissibleNotice identity={status.error}><NetInstallDiagnostic raw={status.error}/>
          <div className="settings-tool-actions"><InputSettingsAction variant="surface" disabled={work} onClick={()=>void start(assetId,device,part,partMirror)}>重试</InputSettingsAction>
            {!isEnvironment && directUrl && <InputSettingsAction variant="surface" onClick={()=>void weightAction('copy')}>复制直链</InputSettingsAction>}
            {!isEnvironment && importWeights && <InputSettingsAction variant="surface" onClick={importWeights}>导入本地权重…</InputSettingsAction>}</div>
        </DismissibleNotice>}
        {!isEnvironment && actionError && <DismissibleNotice identity={actionError}><NetInstallDiagnostic raw={actionError}/></DismissibleNotice>}
        {work && cancelError && <DismissibleNotice identity={cancelError}><NetInstallDiagnostic raw={cancelError}/></DismissibleNotice>}
      </div>;
    })}
    {!plan && !reportedError && <p className="settings-tool-desc" role="status">正在读取所需组件…</p>}
    {reportedError && <DismissibleNotice identity={reportedError}><NetInstallDiagnostic raw={reportedError}/></DismissibleNotice>}
  </div>;
}

export default function NetInstallAction({ model, installation, initialDevice = 'gpu', mirrorPolicy, disabled = false, importWeights, environmentMode }: {
  model: NetModelStatus;
  installation: Installation;
  initialDevice?: NetInstallDevice;
  mirrorPolicy?: NetMirrorPolicy;
  disabled?: boolean;
  importWeights?: (trigger: HTMLElement) => void;
  environmentMode?: 'managed' | 'local-python';
}) {
  const [device, setDevice] = useState<NetInstallDevice>(initialDevice);
  const controls = useRef<HTMLDivElement>(null);
  const localPython = environmentMode === 'local-python';
  const { plan, error } = useNetInstallPlan(installation, localPython ? undefined : model.assetId, device, !localPython);
  if (localPython || plan?.environment?.unsupportedManagedInstall || !installation.install) return null;
  return <div className="net-install-controls" ref={controls} tabIndex={-1}>
    <div className="settings-tool-actions"><NetDeviceControl device={device} setDevice={setDevice} disabled={disabled}/></div>
    <NetInstallParts model={model} installation={installation} plan={plan} planError={error}
      device={device} mirrorPolicy={mirrorPolicy} disabled={disabled}
      importWeights={importWeights && (() => { if (controls.current) importWeights(controls.current); })}/>
  </div>;
}
