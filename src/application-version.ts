import applicationPackage from '../package.json';

/** package.json is the source of both the tool-compatible and visible versions.
 * Machine identity isolates profiles; display identity follows the approved
 * internal-test naming and must accompany every visible/exported ES version. */
type ModificationNoticeConfig = {
  unofficialLabel?: string;
  productName?: string;
  shortName?: string;
  modifiedVersion?: string;
  modifier?: string;
  sourceRepository?: string;
  upstreamName?: string;
  upstreamVersion?: string;
  upstreamAuthor?: string;
  upstreamRepository?: string;
};

type ApplicationPackageVersion = {
  version: string;
  displayVersion?: string;
  releaseChannel: string;
  productName?: string;
  modificationNotice?: ModificationNoticeConfig;
};

export function createApplicationVersion(pkg: ApplicationPackageVersion) {
  const machineVersion = pkg.version;
  const displayVersion = pkg.displayVersion || machineVersion;
  const releaseChannel = pkg.releaseChannel;
  const legacyDevelopment = releaseChannel === 'development';
  const development = legacyDevelopment || releaseChannel === 'beta' && /^\d+\.\d+\.\d+-dev[1-9]\d*$/.test(machineVersion);
  const productName = pkg.productName || 'Lactone Studio';
  const notice = Object.freeze({
    unofficialModification: true as const,
    unofficialLabel: pkg.modificationNotice?.unofficialLabel || '非官方修改版',
    productName,
    shortName: pkg.modificationNotice?.shortName || 'LS',
    modifiedVersion: pkg.modificationNotice?.modifiedVersion || `${displayVersion}-lactone.1`,
    modifier: pkg.modificationNotice?.modifier || 'mcardZH',
    sourceRepository: pkg.modificationNotice?.sourceRepository || 'https://github.com/mcardZH/Lactone-Studio',
    upstreamName: pkg.modificationNotice?.upstreamName || 'Ester Studio (ES)',
    upstreamVersion: pkg.modificationNotice?.upstreamVersion || displayVersion,
    upstreamAuthor: pkg.modificationNotice?.upstreamAuthor || 'Zixuan Zhang',
    upstreamRepository: pkg.modificationNotice?.upstreamRepository || 'https://github.com/Ahey1/Ester-Studio',
  });
  return Object.freeze({
    productName,
    shortName: notice.shortName,
    machineVersion, displayVersion, releaseChannel, development,
    label: `v${displayVersion}${legacyDevelopment ? ' · 开发版 · 仅内测' : ''}`,
    modificationNotice: notice,
  });
}

function installedApplicationVersion(): ApplicationPackageVersion {
  const text = document.getElementById('es-application-version')?.textContent;
  if (!text) throw new Error('Missing Ester Studio renderer version metadata');
  const version: ApplicationPackageVersion = JSON.parse(text);
  if (typeof version?.version !== 'string' || typeof version.releaseChannel !== 'string'
      || version.displayVersion !== undefined && typeof version.displayVersion !== 'string')
    throw new Error('Invalid Ester Studio renderer version metadata');
  return version;
}

// Vite removes the package import from production chunks. The initial HTML
// carries the version, so a version bump leaves compiled renderer assets reusable.
export const applicationVersion = createApplicationVersion(import.meta.env.PROD ? installedApplicationVersion() : applicationPackage);
export const modificationNotice = applicationVersion.modificationNotice;
const {machineVersion, displayVersion, releaseChannel, development} = applicationVersion;

/** Historical/project-supplied version identities remain historical. */
export function displayApplicationVersion(version: string): string {
  return version === machineVersion ? displayVersion : version;
}

export function applicationVersionNote(version: string): string | undefined {
  return development && (version === machineVersion || version === displayVersion)
    ? `开发版；仅内测。machineVersion=${machineVersion}; displayVersion=${displayVersion}; releaseChannel=${releaseChannel}`
    : undefined;
}
