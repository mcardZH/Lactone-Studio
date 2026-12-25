const NUMPY_WARNING_LINE = /UserWarning:\s*Failed to initialize NumPy:\s*No module named ['"]numpy['"]|torchvision[\\/].*functional_tensor\.py.*Failed to initialize NumPy|^\s*warnings\.warn\(\s*f?["']Failed to initialize NumPy/i;

function decodeCudaIntVersion(rawCode: string): string | null {
  const n = Number(rawCode);
  if (!Number.isInteger(n) || n < 1000) return null;
  const major = Math.floor(n / 1000);
  const minor = Math.floor((n % 1000) / 10);
  return `${major}.${minor}`;
}

export function summarizeNetInstallError(raw: string): { summary: string; details?: string } {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return { summary: '' };

  const keptLines = normalized
    .split('\n')
    .filter(line => !NUMPY_WARNING_LINE.test(line))
    .map(line => line.trimEnd());
  const cleaned = keptLines.join('\n').trim() || normalized;

  const oldDriver = /The NVIDIA driver on your system is too old\s*\(found version\s*(\d+)\)/i.exec(cleaned);
  if (oldDriver) {
    const cudaVer = decodeCudaIntVersion(oldDriver[1]);
    const verLabel = cudaVer ? `仅支持到 CUDA ${cudaVer}（驱动内部版本 ${oldDriver[1]}）` : `驱动内部版本 ${oldDriver[1]}`;
    const summary = `当前 NVIDIA 显卡驱动版本过旧（${verLabel}），无法启用 GPU 版 PyTorch（需支持 CUDA 12.8 及以上驱动）。请升级 NVIDIA 显卡驱动后重试，或切换为 CPU 环境。`;
    return { summary, details: cleaned !== summary ? cleaned : undefined };
  }
  if (/CUDA driver version is insufficient for CUDA runtime version/i.test(cleaned)) {
    const summary = '当前 NVIDIA 显卡驱动版本低于 GPU 运行环境所需的 CUDA 12.8，请升级显卡驱动后重试，或切换为 CPU 环境。';
    return { summary, details: cleaned };
  }

  const nonEmpty = keptLines.map(l => l.trim()).filter(Boolean);
  const hasTraceback = /Traceback \(most recent call last\)/i.test(cleaned) || nonEmpty.length > 3;
  if (!hasTraceback) {
    return { summary: nonEmpty.join(' ') || normalized };
  }
  const chineseLead = nonEmpty.find(line => /[\u4e00-\u9fff]/.test(line));
  const tailLine = nonEmpty.at(-1) ?? '';
  const summary = chineseLead && tailLine && chineseLead !== tailLine && !tailLine.startsWith('File ')
    ? `${chineseLead}（${tailLine}）`
    : (chineseLead || tailLine || nonEmpty[0] || normalized);
  return { summary, details: cleaned };
}

export function NetInstallDiagnostic({ raw }: { raw: string }) {
  const { summary, details } = summarizeNetInstallError(raw);
  if (!details) return <>{summary}</>;
  return (
    <div className="net-diagnostic-block">
      <p className="net-diagnostic-summary">{summary}</p>
      <details className="net-diagnostic-details">
        <summary>查看诊断详情</summary>
        <pre>{details}</pre>
      </details>
    </div>
  );
}

export function trainedElectronicStateNotice(
  charge: number,
  multiplicity: number,
  periodic: boolean,
): { text: string; nonstandard: boolean } {
  const nonstandard =
    (Number.isFinite(charge) && charge !== 0)
    || (Number.isFinite(multiplicity) && multiplicity !== 1);
  if (nonstandard) {
    const alt = periodic ? 'MACE-POLAR-1-M 或 xTB' : 'AIMNet2-auto、OrbMol-v2 或 xTB';
    return {
      nonstandard: true,
      text: `当前模型按固定训练态求值，不区分电荷与自旋（q=${charge}、M=${multiplicity} 仅保留结构来源记录；若需显式电荷/自旋请改选 ${alt}）。`,
    };
  }
  return {
    nonstandard: false,
    text: '当前模型按固定训练态求值（此处仅记录结构来源电荷与多重度）。',
  };
}
