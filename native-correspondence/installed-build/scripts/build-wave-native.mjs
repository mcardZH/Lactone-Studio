import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

const project = path.resolve(import.meta.dirname, '..');
const nodeVersion = '24.16.0';
const nodeHash = 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3';
const licenseHash = '4573185d56580da2b890ba34a85a409257640f1c5632eade4300137266194d18';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);
const migrationTrustFiles = {
  stable: 'scripts/release/trust/update-package-trust.json',
  beta: 'scripts/release/trust/update-beta-trust.json',
};

async function loadMigrationTrust() {
  const rings = {};
  const admittedKeys = new Set();
  for (const [lane, file] of Object.entries(migrationTrustFiles)) {
    const ring = JSON.parse(await readFile(path.join(project, file), 'utf8'));
    const channel = lane === 'stable' ? 'official' : lane;
    assert.equal(ring.channel, channel, 'Migration source trust belongs to a different channel');
    assert(Array.isArray(ring.publicKeys) && ring.publicKeys.length === 2,
      'Migration source verification requires the reviewed primary and backup public keys');
    for (const pem of ring.publicKeys) {
      assert(typeof pem === 'string' && /^-----BEGIN PUBLIC KEY-----\r?\n[\s\S]+-----END PUBLIC KEY-----\s*$/.test(pem),
        'Embed only public SPKI material');
      const key = createPublicKey(pem);
      assert.equal(key.asymmetricKeyType, 'ed25519');
      const fingerprint = sha256(key.export({ type: 'spki', format: 'der' }));
      assert(!admittedKeys.has(fingerprint), 'Migration trust requires independent keys across both channels');
      admittedKeys.add(fingerprint);
    }
    rings[lane] = { channel, publicKeys: ring.publicKeys };
  }
  return { channel: 'beta', rings };
}

function unsignedExecutable(bytes) {
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(pe), 0x4550, 'Expected a Windows PE image');
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'Expected x64 Node');
  const optional = pe + 24;
  assert.equal(bytes.readUInt16LE(optional), 0x20b, 'Expected a PE32+ image');
  const directory = optional + 112 + 4 * 8;
  const certificate = bytes.readUInt32LE(directory);
  const length = bytes.readUInt32LE(directory + 4);
  if (!certificate && !length) return bytes;
  assert(certificate > optional && length > 0 && certificate + length === bytes.length, 'Unexpected PE certificate layout');
  bytes.fill(0, directory, directory + 8);
  bytes.writeUInt32LE(0, optional + 64);
  return bytes.subarray(0, certificate);
}

export async function buildWaveNative({ toolsRoot, outputRoot, nodeLicense }) {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 build required');
  assert([toolsRoot, outputRoot, nodeLicense].every(value => typeof value === 'string' && path.isAbsolute(value)),
    'Supply absolute paths for the locked toolchain root, output root and Node license');
  const lock = JSON.parse(await readFile(path.join(project, 'desktop/packaging/native-toolchain.lock.json'), 'utf8'));
  const compiler = path.join(toolsRoot, lock.root, lock.compiler);
  const node = path.join(toolsRoot, '.local/toolchains/win-x64', 'node-' + nodeHash.slice(0, 12), 'node.exe');
  const [compilerBytes, nodeBytes, license] = await Promise.all([compiler, node, nodeLicense].map(file => readFile(file)));
  assert.equal(sha256(compilerBytes), lock.entryIdentities.compiler.sha256, 'Native compiler identity differs');
  assert.equal(sha256(nodeBytes), nodeHash, 'Pinned bridge Node identity differs');
  assert.equal(sha256(license), licenseHash, 'Require the complete Node.js 24.16.0 LICENSE');

  await mkdir(outputRoot, { recursive: true });
  const output = await mkdtemp(path.join(outputRoot, 'wave-native-'));
  const env = { ...process.env, TEMP: output, TMP: output, ZIG_LOCAL_CACHE_DIR: path.join(output, 'zig-cache'),
    ZIG_GLOBAL_CACHE_DIR: path.join(output, 'zig-global-cache') };
  delete env.NODE_OPTIONS;
  const launch = (executable, args) => run(executable, args, { cwd: output, env, windowsHide: true, timeout: 180000 });
  const worker = path.join(output, 'es-worker-job.exe');
  const injector = path.join(output, 'embed-sea.exe');
  const dpapi = path.join(output, 'es-mcp-dpapi.node');
  const bridge = path.join(output, 'es-mcp-bridge.exe');
  const bundled = path.join(output, 'bridge.cjs');
  const blob = path.join(output, 'bridge.blob');
  const config = path.join(output, 'sea-config.json');
  const bundledLicense = path.join(output, `nodejs-v${nodeVersion}-LICENSE.txt`);
  const workerSource = 'desktop/launcher/es-worker-job.c';
  const injectorSource = 'desktop/launcher/embed-sea.c';
  const dpapiSource = 'desktop/launcher/es-mcp-dpapi.c';
  const processIdentitySource = 'desktop/task-system/platform/windows-process-identity.cs';
  const entryPoint = 'desktop/mcp/bridge-entry.cjs';
  const compile = (source, target) => launch(compiler,
    ['cc', '-target', 'x86_64-windows-gnu', '-O2', '-Wall', '-Wextra', '-Werror', '-municode', '-static',
      path.join(project, source), '-o', target]);
  const requireToolchain = createRequire(path.join(toolsRoot, 'package.json'));
  const esbuild = requireToolchain('esbuild');
  const dependencyLock = JSON.parse(await readFile(path.join(project, 'package-lock.json'), 'utf8'));
  assert.equal(esbuild.version, dependencyLock.packages['node_modules/esbuild'].version, 'Locked esbuild version required');
  const migrationTrust = await loadMigrationTrust();
  const { version: currentVersion } = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  const [, , , bundle] = await Promise.all([
    compile(workerSource, worker), compile(injectorSource, injector),
    launch(compiler, ['cc', '-target', 'x86_64-windows-gnu', '-shared', '-O2', '-Wall', '-Wextra', '-Werror',
      path.join(project, dpapiSource), '-o', dpapi, '-lcrypt32']),
    esbuild.build({ absWorkingDir: project, entryPoints: [entryPoint], outfile: bundled, platform: 'node',
      define: { 'process.versions.electron': 'undefined', ES_MIGRATION_SOURCE_AUTHORITY: JSON.stringify(migrationTrust) },
      target: 'node24', format: 'cjs', bundle: true, metafile: true, legalComments: 'inline' }),
  ]);
  const inputs = Object.keys(bundle.metafile.inputs);
  const migrationTrustInput = '<define:ES_MIGRATION_SOURCE_AUTHORITY>';
  assert(inputs.includes(migrationTrustInput), 'The standalone source verifier must embed its reviewed trust');
  const bundledSources = inputs.filter(file => file !== migrationTrustInput);
  assert(bundledSources.every(file => file === 'package.json' || file.startsWith('desktop/')),
    'The bridge must build from bundled product modules and Node built-ins');
  await writeFile(config, JSON.stringify({
    main: bundled, output: blob, useSnapshot: false, useCodeCache: false,
    disableExperimentalSEAWarning: true, execArgvExtension: 'none',
    assets: { 'es-mcp-dpapi.node': dpapi, 'es-storage-windows-process-identity.cs': path.join(project, processIdentitySource) },
  }), { flag: 'wx' });
  await launch(node, ['--experimental-sea-config', config]);

  const unsigned = unsignedExecutable(nodeBytes);
  const fuse = Buffer.from('NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0');
  const offset = unsigned.indexOf(fuse);
  assert(offset >= 0 && unsigned.indexOf(fuse, offset + fuse.length) === -1, 'Expected exactly one inactive SEA fuse');
  unsigned[offset + fuse.length - 1] = 49;
  await writeFile(bridge, unsigned, { flag: 'wx' });
  await launch(injector, [bridge, blob]);
  // Load the real bundled uninstall entry without touching an installed root.
  // Test the diagnostic as well as exit status to catch missing SEA modules.
  const uninstallProbe = await launch(bridge, ['--uninstall-owned-slots', '--bootstrap', 'v2.2.2-dev1',
    '--bootstrap-sha256', '0'.repeat(64)]).then(() => null, error => error);
  assert.equal(uninstallProbe?.code, 1, 'The standalone bridge must reject an uninstall outside its installed path');
  const uninstallProbeMessage = uninstallProbe.stderr.trim();
  assert.equal(uninstallProbeMessage, '此卸载入口必须从所属安装目录运行。', 'The SEA uninstall dependency closure is incomplete');
  const missingSource = path.join(output, 'missing-migration-source');
  const migrationProbe = await launch(bridge, ['--check-migration-source', missingSource,
    '--target-root', path.join(output, 'unused-installed-root'),
    '--target-data', path.join(output, 'unused-shared-data'),
    '--current-version', currentVersion]).then(() => null, error => error);
  assert.equal(migrationProbe?.code, 2, 'The standalone source verifier must reject a missing source');
  const migrationProbeStatus = JSON.parse(migrationProbe.stdout);
  assert.equal(migrationProbeStatus.valid, false, 'The SEA migration verification closure is incomplete');
  await writeFile(bundledLicense, license, { flag: 'wx' });

  const recordFile = async file => {
    const content = await readFile(file);
    return { path: file, bytes: content.length, sha256: sha256(content) };
  };
  const receipt = {
    schema: 'ester-studio-wave-native-build/v1', platform: 'win32-x64', nodeVersion, nodeHash,
    nodeSource: `https://nodejs.org/dist/v${nodeVersion}/win-x64/node.exe`,
    licenseSource: `https://github.com/nodejs/node/blob/v${nodeVersion}/LICENSE`,
    compiler: { path: compiler, sha256: lock.entryIdentities.compiler.sha256 }, esbuild: esbuild.version,
    sources: await Promise.all([...new Set([workerSource, injectorSource, dpapiSource, processIdentitySource,
      'scripts/build-wave-native.mjs', 'desktop/packaging/native-toolchain.lock.json', ...bundledSources,
      ...Object.values(migrationTrustFiles)])].sort()
      .map(file => recordFile(path.join(project, file)))),
    worker: await recordFile(worker), bridge: await recordFile(bridge), dpapi: await recordFile(dpapi), license: await recordFile(bundledLicense),
    uninstallProbe: { exitCode: uninstallProbe.code, message: uninstallProbeMessage },
    migrationProbe: { exitCode: migrationProbe.code, rejectReason: migrationProbeStatus.rejectReason },
  };
  const receiptPath = path.join(output, 'native-build.json');
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  return { receiptPath, ...receipt };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(project, 'scripts/build-wave-native.mjs')) {
  const args = Object.fromEntries(process.argv.slice(2).map(value => {
    const match = /^--(tools-root|output-root|node-license)=(.+)$/.exec(value);
    assert(match, 'Use --tools-root=, --output-root= and --node-license=');
    return match.slice(1);
  }));
  const receipt = await buildWaveNative({ toolsRoot: args['tools-root'], outputRoot: args['output-root'], nodeLicense: args['node-license'] });
  console.log(JSON.stringify(receipt, null, 2));
}
