import catalog from '../../desktop/net-catalog.json';
import { stableToken } from './identity';
import type { CitationFact } from './types';

type NetChoice = { assetId: string; head?: string };
type NetAsset = { assetId: string; package: string; sha256: string };
const choices: Readonly<Record<string, NetChoice>> = catalog.methods;
const assets: Readonly<Record<string, NetAsset>> = catalog.assets;

// Historical A25 checkpoints retained for verifying existing results.
// This table is used only for citations and never participates in model discovery.
const historical: Readonly<Record<string, Omit<NetAsset, 'assetId'> & { head?: string }>> = {
  'aimnet2-pd': { package: 'aimnet', sha256: '93f10dd5522e187d7d6aaf3b18d54c07746f5452c2e8063cf77fd0420dc39ebd' },
  qcof: { package: 'mace-torch', head: 'Default', sha256: '1d866cea50b34f7e6344900883e5470162361f8bc65af65d6ac5fa7038c5c1c6' },
  'mof0-v2': { package: 'mace-torch', head: 'pbe_d3', sha256: '04113c54cb5f8e1f30babbbda12cd97df401a65c1424f24c4cf1bcce247f12db' },
  'sevennet-nano-6': { package: 'sevenn', sha256: 'f53132f0847aaeba40be9e2e92440ac17d169366b92c8f23edfafbd92e166b39' },
  'dpa32-cluster': { package: 'deepmd-kit', head: 'Domains_Cluster', sha256: '876354744aeaae17b2639a6a690514470273784f2b4836280850f50cbb799165' },
};

export function knownNetCitationMethod(method: string): boolean {
  return method === 'aimnet2' || Object.hasOwn(choices, method) || Object.hasOwn(historical, method);
}

/** Match the evaluated asset and head to the submitted method. Older
 * molecular receipts identify the asset by SHA-256 instead of assetId. */
export function netCitationEvidence(requestMethod: string, receipt: Record<string, unknown> | undefined) {
  if (!receipt || !knownNetCitationMethod(requestMethod)) return;
  const method = receipt.engine;
  if (typeof method !== 'string') return;
  const actualChoice = method === 'aimnet2' ? 'aimnet2-wb97m-d3' : method;
  const requestedChoice = requestMethod === 'aimnet2' ? 'aimnet2-wb97m-d3' : requestMethod;
  const matches = requestedChoice === 'aimnet2-auto' ? actualChoice === 'aimnet2-wb97m-d3' || actualChoice === 'aimnet2-nse'
    : requestedChoice === actualChoice;
  if (!matches || method === 'aimnet2-auto') return;
  const choice = Object.hasOwn(choices, actualChoice) ? choices[actualChoice] : undefined;
  const archive = Object.hasOwn(historical, actualChoice) ? historical[actualChoice] : undefined;
  const asset = choice ? { ...assets[choice.assetId], head: choice.head } : archive ? { assetId: actualChoice, ...archive } : undefined;
  if (!asset) return;
  const { assetId, head, weightSha256, version, device, netCalls, netRuntime } = receipt;
  if (typeof weightSha256 !== 'string' || weightSha256.toLowerCase() !== asset.sha256 ||
      (assetId !== undefined && assetId !== asset.assetId) || head !== asset.head) return;
  return { method, software: asset.package, version: typeof version === 'string' ? version : undefined,
    detail: { requestMethod, engine: method, assetId: asset.assetId, head, weightSha256, device, netCalls, netRuntime } };
}

export function netEvaluationObserved(receipt: Record<string, unknown> | undefined): boolean {
  const calls = receipt?.netCalls as Record<string, unknown> | undefined;
  return ['e', 'eg', 'hessian'].some(key => {
    const count = calls?.[key];
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0;
  });
}

const outerDispersionMethods = new Set(['mace-mh1-omat-pbe', 'mace-mh1-oc20', 'orb-v3-omat', 'sevennet-nano-6', 'pet-mad-1.6-xs', 'pet-mad-1.6-s']);

function citationRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The caller has verified a retained outcome and its actual NET asset. A run
 * receipt may hold the last evaluation's split; it need not be this frame's split. */
export function collectNetCorrectionFacts(
  base: Omit<CitationFact, 'id' | 'feature'>,
  net: NonNullable<ReturnType<typeof netCitationEvidence>>,
  receipt: Record<string, unknown> | undefined,
): CitationFact[] {
  const solvent = citationRecord(receipt?.netSolvation);
  const facts: CitationFact[] = [];
  if ((solvent?.method === 'anysolv' || solvent?.method === 'delta-alpb') && typeof solvent.solvent === 'string'
      && Number.isFinite(solvent.baseEnergyHartree) && Number.isFinite(solvent.correctionEnergyHartree)) {
    const method = solvent.method;
    const solventIdentity = [base.documentId, base.sourceId, base.taskId, base.jobId, base.stage, base.frameId, method, solvent.solvent];
    const evidence = [...base.evidence, { kind: 'metadata' as const, locator: `${base.sourceId}:netSolvation`, detail:JSON.stringify(solvent) }];
    facts.push({ ...base, id:`citation:${stableToken(JSON.stringify(solventIdentity))}`, feature:'solvation', method, evidence,
      purpose: '实际加到气相 NET 的隐式溶剂增量' });
    if (method === 'anysolv' && solvent.correctionDevice === 'cuda' && solvent.warpBackend === 'split-m-fp32'
        && typeof solvent.warpVersion === 'string' && solvent.warpVersion.trim()) {
      const version = solvent.warpVersion.trim();
      facts.push({ ...base, id:`citation:${stableToken(JSON.stringify([...solventIdentity, 'NVIDIA Warp', version]))}`,
        feature:'runtime-dependency', kind:'runtime-dependency', method:'NVIDIA Warp', software:'NVIDIA Warp', version, evidence,
        purpose:'AnySolv 实际求值使用的 CUDA Warp 算子' });
    }
    const work = citationRecord(receipt?.deltaAlpbWork);
    if (method === 'delta-alpb' && solvent.correctionDevice === 'cpu' &&
        typeof work?.completePairs === 'number' && work.completePairs > 0) {
      const gas = citationRecord(work.gas), alpb = citationRecord(work.alpb);
      const gasIdentity = citationRecord(gas?.engineIdentity), alpbIdentity = citationRecord(alpb?.engineIdentity);
      const version = gas?.version;
      const hash = gasIdentity?.librarySha256;
      if (gas?.engine === 'libxtb' && alpb?.engine === 'libxtb' && typeof version === 'string' && version.trim() &&
          version === alpb.version && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) && hash === alpbIdentity?.librarySha256) {
        facts.push({ ...base, id:`citation:${stableToken(JSON.stringify([...solventIdentity, 'xTB', version, hash]))}`,
          feature:'runtime-dependency', kind:'runtime-dependency', method:'xTB', software:'xTB', version,
          evidence:[...evidence,{kind:'metadata',locator:`${base.sourceId}:deltaAlpbWork`,
            detail:JSON.stringify({engine:'libxtb',version,librarySha256:hash,completePairs:work.completePairs})}],
          purpose:'实际计算 Δ-ALPB 差值的 CPU libxtb 库' });
      }
    }
  }
  if (!outerDispersionMethods.has(net.method)) return facts;
  const dispersion = citationRecord(receipt?.netDispersion ?? citationRecord(receipt?.netRuntime)?.netDispersion);
  const dispersionMethod = dispersion?.method;
  if (!dispersion || (dispersionMethod !== 'pbe-d3-bj' &&
       !(dispersionMethod === 'rpbe-d3-zero' && net.method === 'mace-mh1-oc20') &&
       !(dispersionMethod === 'r2scan-d3-bj' && ['pet-mad-1.6-xs', 'pet-mad-1.6-s'].includes(net.method)))) return facts;
  const { library, libraryVersion, device, pairCutoffAngstrom, coordinationCutoffAngstrom, pairSmoothingWidthAngstrom,
    modelEnergyHartree, dispersionEnergyHartree } = dispersion;
  if (device !== 'cpu' && device !== 'cuda' || typeof library !== 'string' || !library.trim() ||
      typeof pairCutoffAngstrom !== 'number' || !Number.isFinite(pairCutoffAngstrom) || pairCutoffAngstrom <= 0 ||
      typeof coordinationCutoffAngstrom !== 'number' || !Number.isFinite(coordinationCutoffAngstrom) || coordinationCutoffAngstrom <= 0 ||
      !Number.isFinite(modelEnergyHartree) || !Number.isFinite(dispersionEnergyHartree)) return facts;

  const evidence = [...base.evidence, { kind: 'metadata' as const,
    locator: `${base.evidence[0]?.locator ?? base.sourceId}:netDispersion`,
    detail: JSON.stringify({ scope: 'retained-run-evaluation', netMethod: net.method, assetId: net.detail.assetId,
      head: net.detail.head, weightSha256: net.detail.weightSha256, ...dispersion }) }];
  const parameters = { pairCutoffAngstrom, coordinationCutoffAngstrom, device,
    ...(typeof pairSmoothingWidthAngstrom === 'number' && Number.isFinite(pairSmoothingWidthAngstrom) ? { pairSmoothingWidthAngstrom } : {}) };
  const recipeIdentity = dispersionMethod === 'pbe-d3-bj' ? [] : [dispersionMethod];
  const id = (feature: string) => `citation:${stableToken(JSON.stringify([base.documentId, base.sourceId, base.taskId,
    base.jobId, base.stage, base.frameId, feature, net.method, library, libraryVersion, parameters, ...recipeIdentity]))}`;
  facts.push({ ...base, id: id('net-dispersion'), feature: 'net-dispersion', method: dispersionMethod,
    parameters, evidence, purpose: '保留 NET 结果中实际使用的外加色散' });
  const implementation = library.trim().toLowerCase();
  const software = device === 'cpu' && ['simple-dftd3', 'simple dft-d3', 's-dftd3'].includes(implementation) ? 'Simple DFT-D3'
    : device === 'cuda' && ['nvalchemi-toolkit-ops', 'nvalchemiops', 'nvidia alchemi toolkit-ops'].includes(implementation)
      ? 'NVIDIA ALCHEMI Toolkit-Ops' : undefined;
  const version = typeof libraryVersion === 'string' && libraryVersion.trim() ? libraryVersion.trim() : undefined;
  if (software) facts.push({ ...base, id: id('runtime-dependency'), feature: 'runtime-dependency', kind: 'runtime-dependency',
    method: software, software, version, parameters, evidence, purpose: '实际求得外加 D3 校正的实现' });
  return facts;
}
