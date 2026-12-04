import type { TransferProgress as Progress } from '../../modeling/portable-update';

const sizes = ['B', 'KiB', 'MiB', 'GiB'];
export function transferSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const index = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))));
  const amount = bytes / 1024 ** index;
  const digits = index >= 3 ? 2 : 1;
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits }).format(amount)} ${sizes[index]}`;
}

export default function TransferProgress({ value, label, speed }: { value?: Progress; label: string; speed?:number }) {
  const total = value?.totalBytes ?? 0;
  const known = Number.isFinite(total) && total > 0;
  const bytes = value?.receivedBytes ?? 0;
  const received = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  const pct = known ? Math.min(100, (received / total) * 100) : undefined;
  const pctText = pct === undefined ? ''
    : ` (${total >= 1024 ** 3 ? pct.toFixed(1) : Math.round(pct)}%)`;
  return <div className="settings-transfer-progress">
    <progress aria-label={label} {...(known ? { value: Math.min(total, received), max: total } : {})}/>
    {value && <output>{transferSize(received)}{known && ` / ${transferSize(total)}${pctText}`}{speed!==undefined && Number.isFinite(speed) && speed>0 && ' · '+transferSize(speed)+'/s'}</output>}
  </div>;
}
