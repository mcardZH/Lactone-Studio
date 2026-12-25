import assert from 'node:assert/strict';
import { basename, win32 } from 'node:path';

export const DEFAULT_DESKTOP_ROOT = 'G:/sciyue/artifacts/internal';
export function portableArtifactNames(version, revision = '') {
  assert(typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/.test(version) && version.length <= 64, 'Invalid portable version');
  assert(revision === '' || /^r(?:[2-9]|[1-9]\d+)$/.test(revision), 'Revision must be explicit r2 or higher');
  const renamed = Number(version.split('.')[0]) > 0 || Number(version.split('.')[1]) >= 65;
  const ester = Number(version.split('.')[0]) > 0;
  const suffix = revision ? '-' + revision : '', directory = (ester ? 'Ester-Studio-v' : renamed ? 'SY-Studio-v' : 'SciYue-v') + version + suffix;
  return { version, revision, directory, archiveRoot: directory, archiveName: directory + '-win64.zip', executableName: ester ? 'Ester-Studio.exe' : renamed ? 'SY-Studio.exe' : 'sciyue.exe' };
}
export function versionFileText(version, revision = '', stage = 'integrated-candidate') {
  const names = portableArtifactNames(version, revision);
  return `${names.executableName === 'Ester-Studio.exe' ? 'Ester Studio' : names.executableName === 'SY-Studio.exe' ? 'SY-Studio' : 'SciYue'} v${names.version}${revision ? ' (' + revision + ')' : ''}\nEntry: ${names.executableName}\nBuild stage: ${stage}\nDistribution: internal; public release not approved\n`;
}
export function packageRelativePath(value) {
  assert(typeof value === 'string' && !/^[A-Za-z]:|^[\\/]/.test(value), 'Unsafe portable relative path');
  const parts = value.replaceAll('\\', '/').split('/');
  assert(parts.every(part => part && part !== '.' && part !== '..' && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)), 'Unsafe portable relative component');
  return parts.join('/');
}
const leaf = value => basename(value.replaceAll('\\', '/'));
export function archiveRootForManifest(manifest) {
  const root = manifest.archiveRoot ?? leaf(manifest.output);
  assert(packageRelativePath(root) === root && !root.includes('/'), 'Archive root must be one safe directory');
  return root;
}
export function validateArtifactIdentity(manifest, { requireNewNaming = false } = {}) {
  const archiveRoot = archiveRootForManifest(manifest), executableName = manifest.executableName ?? leaf(manifest.executable);
  assert(packageRelativePath(executableName) === executableName && !executableName.includes('/'), 'Executable must be a leaf');
  assert(leaf(manifest.executable) === executableName, 'Manifest executable identity differs');
  assert.equal(win32.normalize(manifest.executable), win32.join(manifest.output, executableName), 'Executable must belong to the exact application directory');
  if (requireNewNaming || manifest.executableName !== undefined) {
    let names = portableArtifactNames(manifest.version, manifest.packageRevision ?? '');
    // The delivered original v1 package keeps its exact historical identity.
    // A new Ester package still follows the current default naming contract.
    if (manifest.version === '1.0.0' && executableName === 'SY-Studio.exe') {
      const directory = 'SY-Studio-v' + manifest.version + (manifest.packageRevision ? '-' + manifest.packageRevision : '');
      names = { ...names, directory, archiveRoot: directory, archiveName: directory + '-win64.zip', executableName: 'SY-Studio.exe' };
    }
    assert.equal(executableName, names.executableName); assert.equal(archiveRoot, names.archiveRoot); assert.equal(leaf(manifest.output), names.directory);
    if (manifest.appDirectory !== undefined) assert.equal(manifest.appDirectory, names.directory);
    if (manifest.archive) assert.equal(leaf(manifest.archive.path), names.archiveName);
  }
  return { archiveRoot, executableName };
}
export function validatePackageFileList(files) {
  assert(Array.isArray(files) && files.length > 0, 'Complete package files required');
  const names = new Set();
  for (const file of files) {
    const name = packageRelativePath(file.path), key = name.toLowerCase();
    assert(!names.has(key), 'Duplicate/case-colliding package file'); names.add(key);
    assert(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && /^[a-f0-9]{64}$/.test(file.sha256), 'Invalid package file identity');
  }
}
export function validateDeliveryAcceptance(acceptance, manifest, { manifestPath, manifestSha256 }) {
  validateArtifactIdentity(manifest, { requireNewNaming: true }); validatePackageFileList(manifest.files);
  assert(manifest.stage === 'integrated-candidate' && !manifest.temporaryDistOverride && manifest.publicDistribution === false, 'Only accepted internal integrated packages may be delivered');
  assert(typeof acceptance.status === 'string' && acceptance.status.startsWith('accepted-internal-') && acceptance.version === manifest.version && acceptance.publicReleaseApproved === false, 'Main internal candidate acceptance required');
  assert(acceptance.package?.manifest === manifestPath && acceptance.package.manifestSha256 === manifestSha256 && acceptance.package.output === manifest.output && acceptance.package.executable === manifest.executable, 'Acceptance/package binding differs');
  assert(manifest.archive && Number.isSafeInteger(manifest.archive.bytes) && manifest.archive.bytes > 0 && /^[a-f0-9]{64}$/.test(manifest.archive.sha256) && manifest.archive.members === manifest.files.length && manifest.archive.crcReadbackPassed === true, 'Complete accepted ZIP identity required');
  const archiveKeys = Object.keys(manifest.archive).sort();
  assert(JSON.stringify(Object.keys(acceptance.package.archive ?? {}).sort()) === JSON.stringify(archiveKeys) && archiveKeys.every(key => acceptance.package.archive[key] === manifest.archive[key]), 'Acceptance/archive binding differs');
  assert(acceptance.package.sameExtraction22And4And60 === true, 'Successful same-extraction software/display/worker acceptance required');
  assert(manifest.files.some(file => file.path === 'sciyue.exe') && manifest.files.some(file => file.path === 'VERSION.txt'), 'Versioned complete application required');
  const forbidden = /(?:^|\/)(?:\.private|private|tests|manuals?|skills?|customer-files|session-backup)(?:\/|$)/i;
  assert(!manifest.files.some(file => forbidden.test(file.path) || file.path.startsWith('resources/analysis/') || file.path.startsWith('resources/app/desktop/analysis/')), 'Private/deferred resources forbidden');
}
export function desktopDeliveryPlan(manifest, revision = manifest.packageRevision ?? '', desktopRoot = DEFAULT_DESKTOP_ROOT) {
  const names = portableArtifactNames(manifest.version, revision);
  assert.equal(revision, manifest.packageRevision ?? '', 'Delivery revision must match the accepted package; never silently rename an old package');
  validatePackageFileList(manifest.files);
  const extraNames = [names.archiveName, 'delivery-receipt.json', 'delivery-failed.json'];
  assert(!manifest.files.some(file => extraNames.some(name => name.toLowerCase() === file.path.toLowerCase())), 'Delivery metadata filename collides with package');
  const target = win32.join(desktopRoot, names.directory);
  const maxNativeFullPathLength = Math.max(0, ...manifest.files.filter(file => /\.(?:dll|pyd|obf)$/i.test(file.path)).map(file => win32.join(target, file.path).length));
  assert(maxNativeFullPathLength < 260, 'Desktop native path exceeds legacy Windows loader limit');
  return { ...names, desktopRoot, target, maxNativeFullPathLength, refuseExistingTarget: true, autoLaunch: false };
}
