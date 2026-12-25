import netCatalog from '../../../desktop/net-catalog.json';

export const NET_MODELS_CHANGED = 'sciyue:net-models-changed';
export const NET_MODELS = netCatalog.methods;
export type NetMethod = keyof typeof NET_MODELS;
export type NetModelAssetId = keyof typeof netCatalog.assets;
export type NetPeriodicMethod = 'orb-v3-omat' | 'mace-polar-1-m' | 'mace-mh1-omat-pbe'
  | 'mace-mh1-oc20' | 'pet-mad-1.6-xs' | 'pet-mad-1.6-s';
export type NetMolecularMethod = Exclude<NetMethod, NetPeriodicMethod> | 'pet-mad-1.6-xs' | 'pet-mad-1.6-s';
type NetMethodScope = 'molecule' | 'periodic' | 'both';

export const NET_METHOD_ASSET = Object.fromEntries(Object.entries(NET_MODELS)
  .map(([id, method]) => [id, method.assetId])) as Record<NetMethod, NetModelAssetId>;
export const NET_METHOD_SCOPE = Object.fromEntries(Object.entries(NET_MODELS)
  .map(([id, method]) => [id, method.scope])) as Record<NetMethod, NetMethodScope>;
export function netMethodOffered(method: string) {
  if (!Object.hasOwn(NET_MODELS, method)) return true;
  const entry = NET_MODELS[method as NetMethod];
  return !('retired' in entry && entry.retired);
}
export const NET_IMPORT_ASSET_IDS = [...new Set(Object.values(NET_MODELS)
  .filter(method => !('retired' in method && method.retired)).map(method => method.assetId as NetModelAssetId))];
export const NET_USER_ASSET_IDS = (Object.keys(netCatalog.assets) as NetModelAssetId[])
  .filter(id => netCatalog.assets[id].distribution === 'user' &&
    Object.entries(NET_MODELS).some(([method, entry]) => entry.assetId === id && netMethodOffered(method)));

const methodIds = Object.keys(NET_MODELS) as NetMethod[];
export function netMethodMatchesScope(method: NetMethod, periodic: boolean) {
  return NET_METHOD_SCOPE[method] === 'both' || NET_METHOD_SCOPE[method] === (periodic ? 'periodic' : 'molecule');
}
export const NET_PERIODIC_METHODS = methodIds.filter((id): id is NetPeriodicMethod => netMethodOffered(id) && netMethodMatchesScope(id, true));
export const NET_MOLECULAR_METHODS = methodIds.filter((id): id is NetMolecularMethod => netMethodOffered(id) && netMethodMatchesScope(id, false));
export const NET_SAMPLING_METHODS = NET_MOLECULAR_METHODS.filter(id => NET_MODELS[id].sampling);
export const NET_PERIODIC_SAMPLING_METHODS = NET_PERIODIC_METHODS.filter(id => NET_MODELS[id].sampling);

export interface NetModelStatus {
  assetId: NetModelAssetId;
  label: string;
  distribution: 'bundled' | 'user';
  fileName: string;
  version: string;
  publisher: string;
  license: string;
  sha256: string;
  bytes: number;
  backend: string;
  runtimeVersion: string;
  runtimeAvailable: boolean;
  runtimeDevices?: { cpu: boolean; gpu: boolean };
  installedOnDemand?: boolean;
  status: 'bundled' | 'imported' | 'missing' | 'damaged';
  methods: Array<{ id: NetMethod; head?: string; scope?: NetMethodScope; label?: string; sampling?: boolean;
    electronicState?: string; precision?: string; openShellAssetId?: NetModelAssetId;
    externalDispersion?: 'pbe-d3bj' | 'rpbe-d3-zero' | 'r2scan-d3-bj' }>;
}

export interface NetModelSnapshot {
  version: string;
  models: NetModelStatus[];
  environmentMode?: 'managed' | 'local-python';
  platform?: string;
  pythonPath?: string | null;
  pythonError?: string;
  torchVersion?: string | null;
  gpuBackend?: 'cuda' | 'mps' | 'none';
}

export interface NetModelImportRequest {
  device?: 'cpu' | 'gpu';
  assetId: NetModelAssetId;
  baseVersion: string;
}

export interface NetModelLinkRequest {
  assetId: NetModelAssetId;
  kind: 'source' | 'license' | 'download' | 'folder';
  device?: 'cpu'|'gpu';
  mirror?: 'official'|'hf-mirror';
}
