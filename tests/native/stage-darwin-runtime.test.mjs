import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  CANONICAL_LOCKED_PREFIX,
  OFFICIAL_DARWIN_XTB_ARCHIVES,
  XTB_OPTIONAL_PARAMS,
  XTB_REQUIRED_DYLIBS,
  XTB_REQUIRED_PARAMS,
  acquireStagingLock,
  buildInventoryFiles,
  ensureDarwinRuntimeReady,
  hasResidualPrefixInBuffer,
  hasResidualPrefixInString,
  isAllowedSitePackagesTopEntry,
  relocateMachOBinary,
  replaceMachOPrefixSlots,
  replacePrefixInString,
  runImportProbe,
  stageDarwinRuntime,
  validateDevRuntimeCapabilities,
  resolveDefaultCondaPrefix,
  verifyMachOArchitecture,
  lockDirectoryTreeReadOnly,
  verifyTreeReadOnly,
  makeDirectoryTreeWritable,
  renameWithRetryAndFallbackSync,
  recoverInterruptedStagingTransaction,
  copyIncompleteMarkerPath,
  sourceObsoleteMarkerPath
} from '../../scripts/native/stage-darwin-runtime.mjs';

const require = createRequire(import.meta.url);
const {
  developmentNative,
  developmentXtb,
  currentRuntimeEnvironment
} = require('../../desktop/current-runtime.cjs');

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const REAL_DEV_BOOTSTRAP = fs.readFileSync(
  path.join(REPO_ROOT, 'scripts/native/dev-runtime.py'),
  'utf8'
);

const MINIMAL_STDLIB_REL_PATHS = [
  'lib/python3.12/__future__.py',
  'lib/python3.12/threading.py',
  'lib/python3.12/os.py',
  'lib/python3.12/stat.py',
  'lib/python3.12/_collections_abc.py',
  'lib/python3.12/posixpath.py',
  'lib/python3.12/genericpath.py',
  'lib/python3.12/abc.py',
  'lib/python3.12/codecs.py',
  'lib/python3.12/io.py',
  'lib/python3.12/_sitebuiltins.py',
  'lib/python3.12/site.py',
  'lib/python3.12/sysconfig.py',
  'lib/python3.12/_osx_support.py',
  'lib/python3.12/_sysconfigdata__darwin_darwin.py',
  'lib/python3.12/types.py',
  'lib/python3.12/enum.py',
  'lib/python3.12/functools.py',
  'lib/python3.12/operator.py',
  'lib/python3.12/keyword.py',
  'lib/python3.12/reprlib.py',
  'lib/python3.12/warnings.py',
  'lib/python3.12/linecache.py',
  'lib/python3.12/tokenize.py',
  'lib/python3.12/token.py',
  'lib/python3.12/re/__init__.py',
  'lib/python3.12/re/_compiler.py',
  'lib/python3.12/re/_constants.py',
  'lib/python3.12/re/_parser.py',
  'lib/python3.12/re/_casefix.py',
  'lib/python3.12/sre_compile.py',
  'lib/python3.12/sre_parse.py',
  'lib/python3.12/sre_constants.py',
  'lib/python3.12/copyreg.py',
  'lib/python3.12/pathlib.py',
  'lib/python3.12/fnmatch.py',
  'lib/python3.12/ntpath.py',
  'lib/python3.12/errno.py',
  'lib/python3.12/urllib/__init__.py',
  'lib/python3.12/urllib/parse.py',
  'lib/python3.12/ipaddress.py',
  'lib/python3.12/json/__init__.py',
  'lib/python3.12/json/decoder.py',
  'lib/python3.12/json/encoder.py',
  'lib/python3.12/json/scanner.py',
  'lib/python3.12/runpy.py',
  'lib/python3.12/pkgutil.py',
  'lib/python3.12/weakref.py',
  'lib/python3.12/_weakrefset.py',
  'lib/python3.12/collections/__init__.py',
  'lib/python3.12/collections/abc.py',
  'lib/python3.12/contextlib.py',
  'lib/python3.12/importlib/__init__.py',
  'lib/python3.12/importlib/_bootstrap.py',
  'lib/python3.12/importlib/_bootstrap_external.py',
  'lib/python3.12/importlib/machinery.py',
  'lib/python3.12/importlib/util.py',
  'lib/python3.12/importlib/_abc.py',
  'lib/python3.12/importlib/abc.py',
  'lib/python3.12/importlib/resources/__init__.py',
  'lib/python3.12/importlib/resources/_common.py',
  'lib/python3.12/importlib/resources/_adapters.py',
  'lib/python3.12/importlib/resources/abc.py',
  'lib/python3.12/typing.py',
  'lib/python3.12/inspect.py',
  'lib/python3.12/dis.py',
  'lib/python3.12/opcode.py',
  'lib/python3.12/ast.py',
  'lib/python3.12/encodings/__init__.py',
  'lib/python3.12/encodings/aliases.py',
  'lib/python3.12/encodings/utf_8.py',
  'lib/python3.12/encodings/ascii.py',
  'lib/python3.12/encodings/latin_1.py',
  'lib/python3.12/struct.py',
  'lib/python3.12/ctypes/__init__.py',
  'lib/python3.12/ctypes/_endian.py',
  'lib/python3.12/lib-dynload/_ctypes.cpython-312-darwin.so',
  'lib/python3.12/lib-dynload/_json.cpython-312-darwin.so',
  'lib/python3.12/lib-dynload/_struct.cpython-312-darwin.so',
  'lib/python3.12/lib-dynload/math.cpython-312-darwin.so'
];

function ensureRepoSourcesAvailable() {
  const tcPythonDir = path.join(
    REPO_ROOT,
    '.local/toolchains/darwin-arm64/conda-py312-arm64/python'
  );
  const depDir = path.join(REPO_ROOT, '.local/dependencies/darwin-arm64/conda-chem-arm64');
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    ensureDarwinRuntimeReady({ appPath: REPO_ROOT, platformId: 'darwin-arm64' });
  }
  return { tcPythonDir, depDir };
}

function embedPrefixIntoMachO(filePath, newPrefix) {
  execFileSync('codesign', ['--remove-signature', filePath], { stdio: 'ignore' });
  const buf = fs.readFileSync(filePath);
  for (const needleStr of [CANONICAL_LOCKED_PREFIX, '/opt/anaconda3/envs/ester-studio']) {
    const needle = Buffer.from(needleStr, 'utf8');
    let pos = 0;
    while ((pos = buf.indexOf(needle, pos)) !== -1) {
      let strStart = pos;
      while (strStart > 0 && buf[strStart - 1] !== 0) strStart -= 1;
      let strEnd = pos;
      while (strEnd < buf.length && buf[strEnd] !== 0) strEnd += 1;
      let nulEnd = strEnd;
      while (nulEnd < buf.length && buf[nulEnd] === 0) nulEnd += 1;
      const origStr = buf.subarray(strStart, strEnd).toString('utf8');
      const nextStr = origStr.split(needleStr).join(newPrefix);
      const nextBuf = Buffer.from(nextStr, 'utf8');
      if (nextBuf.length < nulEnd - strStart) {
        buf.fill(0, strStart, nulEnd);
        nextBuf.copy(buf, strStart);
      }
      pos = nulEnd;
    }
  }
  fs.writeFileSync(filePath, buf);
  execFileSync('codesign', ['-s', '-', '-f', '-i', path.basename(filePath), filePath], {
    stdio: 'ignore'
  });
}

function buildMockCondaPrefix(condaDir, tcPythonDir, depDir, options = {}) {
  const copyFlag = fs.constants.COPYFILE_FICLONE || 0;
  const binFiles = ['bin/python3'];
  const libDylibs = [
    'lib/libpython3.12.dylib',
    'lib/libintl.8.dylib',
    'lib/libiconv.2.dylib',
    'lib/libffi.8.dylib'
  ];
  for (const rel of [...binFiles, ...libDylibs, ...MINIMAL_STDLIB_REL_PATHS]) {
    const src = path.join(tcPythonDir, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(condaDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(fs.realpathSync(src), dst, copyFlag);
    fs.chmodSync(dst, rel.startsWith('bin/') ? 0o755 : 0o644);
  }

  // Embed condaDir into python3 Mach-O and _sysconfigdata__darwin_darwin.py to test prefix relocation
  embedPrefixIntoMachO(path.join(condaDir, 'bin/python3'), condaDir);
  const sysconfigFile = path.join(condaDir, 'lib/python3.12/_sysconfigdata__darwin_darwin.py');
  fs.writeFileSync(
    sysconfigFile,
    `build_time_vars = {'prefix': '${condaDir}', 'INCLUDEPY': '${condaDir}/include/python3.12'}\n`,
    'utf8'
  );
  // Seed a .orig file in stdlib to verify it is excluded
  fs.writeFileSync(`${sysconfigFile}.orig`, 'orig-backup\n', 'utf8');

  const siteDir = path.join(condaDir, 'lib/python3.12/site-packages');
  fs.mkdirSync(path.join(siteDir, 'rdkit/__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'rdkit/__pycache__/stale.pyc'), 'pyc');

  // Create symlinked rdkit/__init__.py, RDConfig.py, and prefix-dependent RDPaths.py
  const realInit = path.join(condaDir, 'real_rdkit_init.py');
  fs.writeFileSync(realInit, `VERSION = ${JSON.stringify(options.rdkitVersion || 'mock-rdkit')}\n`, 'utf8');
  fs.symlinkSync(realInit, path.join(siteDir, 'rdkit/__init__.py'));
  fs.writeFileSync(
    path.join(siteDir, 'rdkit/RDPaths.py'),
    [
      'import os',
      `RDDataDir = '${condaDir}/share/RDKit/Data'`,
      `_share = '${condaDir}/share/RDKit'`
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(siteDir, 'rdkit/RDConfig.py'),
    [
      'import os',
      'if "RDBASE" in os.environ:',
      '    RDBaseDir = os.environ["RDBASE"]',
      '    RDDataDir = os.path.join(RDBaseDir, "Data")',
      'else:',
      '    import rdkit.RDPaths',
      '    from rdkit.RDPaths import *',
      '    os.environ["RDBASE"] = rdkit.RDPaths._share'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(siteDir, 'rdkit/CTestTestfile.cmake'), `subdirs("${condaDir}")\n`, 'utf8');

  // Create share/RDKit/Data/Salts.txt in condaDir
  const rdkitDataDir = path.join(condaDir, 'share/RDKit/Data');
  fs.mkdirSync(rdkitDataDir, { recursive: true });
  fs.writeFileSync(path.join(rdkitDataDir, 'Salts.txt'), '// Mock RDKit Salts\nCl\tChloride\n', 'utf8');
  fs.writeFileSync(path.join(condaDir, 'share/RDKit/README.md'), '# RDKit\n', 'utf8');
  fs.writeFileSync(path.join(condaDir, 'share/RDKit/license.txt'), 'BSD-3-Clause\n', 'utf8');

  // Create required scientific packages and submodules: rdkit.Chem.AllChem, ase.build, spglib, tblite.{interface,library}, scipy.{linalg,optimize,spatial}
  fs.mkdirSync(path.join(siteDir, 'rdkit/Chem'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'rdkit/Chem/__init__.py'), '__all__ = ["AllChem"]\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'rdkit/Chem/AllChem.py'), 'ETKDG = True\n', 'utf8');

  const otherModules = options.omitScipy ? ['ase', 'spglib', 'tblite'] : ['ase', 'spglib', 'tblite', 'scipy'];
  for (const modName of otherModules) {
    fs.mkdirSync(path.join(siteDir, modName), { recursive: true });
    fs.writeFileSync(
      path.join(siteDir, modName, '__init__.py'),
      `__version__ = "1.0.0"\nBUILD_PREFIX = "${condaDir}"\n`,
      'utf8'
    );
  }
  const distMods = ['rdkit', ...otherModules];
  for (const modName of distMods) {
    if (options.omitTbliteDistInfo && modName === 'tblite') continue;
    const ver = modName === 'tblite' ? options.tbliteDistVersion || '0.8.0' : '1.0.0';
    const distInfoDir = path.join(siteDir, `${modName}-${ver}.dist-info`);
    fs.mkdirSync(distInfoDir, { recursive: true });
    fs.writeFileSync(
      path.join(distInfoDir, 'METADATA'),
      `Metadata-Version: 2.1\nName: ${modName}\nVersion: ${ver}\n`,
      'utf8'
    );
  }
  if (otherModules.includes('ase')) {
    fs.writeFileSync(path.join(siteDir, 'ase/build.py'), 'make_supercell = True\n', 'utf8');
  }
  if (otherModules.includes('tblite')) {
    fs.writeFileSync(
      path.join(siteDir, 'tblite/interface.py'),
      'def Calculator(*args, **kwargs):\n    return True\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(siteDir, 'tblite/library.py'),
      'def get_version():\n    return (0, 8, 0)\n',
      'utf8'
    );
  }
  if (otherModules.includes('scipy')) {
    if (!options.omitScipyLinalg) {
      fs.writeFileSync(path.join(siteDir, 'scipy/linalg.py'), 'norm = True\n', 'utf8');
    }
    fs.writeFileSync(path.join(siteDir, 'scipy/optimize.py'), 'minimize = True\n', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'scipy/spatial.py'), 'cKDTree = True\n', 'utf8');
  }
  if (options.badDylibArch) {
    const x64So = path.join(siteDir, 'scipy/_x86_64_ext.cpython-312-darwin.so');
    fs.mkdirSync(path.dirname(x64So), { recursive: true });
    const x64Buf = Buffer.alloc(64);
    x64Buf.writeUInt32LE(0xfeedfacf, 0);
    x64Buf.writeUInt32LE(0x01000007, 4);
    fs.writeFileSync(x64So, x64Buf);
  }
  fs.writeFileSync(path.join(siteDir, 'distutils-precedence.pth'), 'import sys\n', 'utf8');

  // Copy genuine xtb binary and required dylibs + params
  const xtbBin = path.join(condaDir, 'bin/xtb');
  if (options.fakeXtbAsPython) {
    fs.copyFileSync(fs.realpathSync(path.join(tcPythonDir, 'bin/python3')), xtbBin, copyFlag);
  } else {
    fs.copyFileSync(fs.realpathSync(path.join(depDir, 'xtb/bin/xtb')), xtbBin, copyFlag);
  }
  fs.chmodSync(xtbBin, 0o755);

  fs.mkdirSync(path.join(condaDir, 'lib'), { recursive: true });
  for (const dylibName of XTB_REQUIRED_DYLIBS) {
    const srcDylib = path.join(depDir, 'xtb/lib', dylibName);
    if (!fs.existsSync(srcDylib)) continue;
    const dstDylib = path.join(condaDir, 'lib', dylibName);
    fs.copyFileSync(fs.realpathSync(srcDylib), dstDylib, copyFlag);
    fs.chmodSync(dstDylib, 0o755);
  }

  const xtbShare = path.join(condaDir, 'share/xtb');
  fs.mkdirSync(xtbShare, { recursive: true });
  for (const paramName of XTB_REQUIRED_PARAMS) {
    const srcParam = path.join(depDir, 'xtb/share/xtb', paramName);
    const dstParam = path.join(xtbShare, paramName);
    fs.copyFileSync(fs.realpathSync(srcParam), dstParam, copyFlag);
    fs.chmodSync(dstParam, 0o644);
  }
  for (const optParam of XTB_OPTIONAL_PARAMS) {
    const srcParam = path.join(depDir, 'xtb/share/xtb', optParam);
    if (!fs.existsSync(srcParam)) continue;
    const dstParam = path.join(xtbShare, optParam);
    fs.copyFileSync(fs.realpathSync(srcParam), dstParam, copyFlag);
    fs.chmodSync(dstParam, 0o644);
  }
}

test('resolveDefaultCondaPrefix prioritizes SCIYUE_CONDA_ENV and ignores Conda base roots and symlink aliases', () => {
  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'es-conda-env-'));
  const tmpEnvDir = path.join(tmpRoot, 'custom-env');
  const fakeBaseDir = path.join(tmpRoot, 'miniconda3');
  const symlinkToBase = path.join(tmpRoot, 'base-alias');
  fs.mkdirSync(tmpEnvDir, { recursive: true });
  fs.mkdirSync(path.join(fakeBaseDir, 'condabin'), { recursive: true });
  fs.mkdirSync(path.join(fakeBaseDir, 'envs'), { recursive: true });
  fs.symlinkSync(fakeBaseDir, symlinkToBase);
  try {
    assert.equal(
      resolveDefaultCondaPrefix({
        SCIYUE_CONDA_ENV: tmpEnvDir,
        CONDA_PREFIX: '/opt/anaconda3'
      }),
      tmpEnvDir
    );
    const expectedFallback = fs.existsSync('/opt/anaconda3/envs/ester-studio')
      ? '/opt/anaconda3/envs/ester-studio'
      : null;
    for (const invalidCandidate of [
      '/nonexistent/path/12345',
      '/opt/anaconda3',
      fakeBaseDir,
      symlinkToBase
    ]) {
      assert.equal(
        resolveDefaultCondaPrefix({
          SCIYUE_CONDA_ENV: invalidCandidate,
          CONDA_PREFIX: '/opt/anaconda3'
        }),
        expectedFallback
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('verifyMachOArchitecture validates thin and fat Mach-O headers and rejects architecture mismatch', () => {
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'es-macho-'));
  try {
    // 1. Thin arm64 binary
    const arm64Bin = path.join(tmpDir, 'arm64-bin');
    const arm64Buf = Buffer.alloc(64);
    arm64Buf.writeUInt32LE(0xfeedfacf, 0);
    arm64Buf.writeUInt32LE(0x0100000c, 4);
    fs.writeFileSync(arm64Bin, arm64Buf);

    verifyMachOArchitecture(arm64Bin, 'darwin-arm64');
    assert.throws(
      () => verifyMachOArchitecture(arm64Bin, 'darwin-x64'),
      /STAGE_ARCH_MISMATCH/
    );
    assert.throws(
      () => verifyMachOArchitecture(arm64Bin, 'linux-x64'),
      /STAGE_PLATFORM_UNSUPPORTED/
    );

    // 2. Thin x86_64 binary
    const x64Bin = path.join(tmpDir, 'x64-bin');
    const x64Buf = Buffer.alloc(64);
    x64Buf.writeUInt32LE(0xfeedfacf, 0);
    x64Buf.writeUInt32LE(0x01000007, 4);
    fs.writeFileSync(x64Bin, x64Buf);

    verifyMachOArchitecture(x64Bin, 'darwin-x64');
    assert.throws(
      () => verifyMachOArchitecture(x64Bin, 'darwin-arm64'),
      /STAGE_ARCH_MISMATCH/
    );

    // 3. Universal 2 fat binary (0xcafebabe BE, 2 slices: x86_64 + arm64)
    const universalBin = path.join(tmpDir, 'universal2-bin');
    const fatBuf = Buffer.alloc(64);
    fatBuf.writeUInt32BE(0xcafebabe, 0);
    fatBuf.writeUInt32BE(2, 4); // nfat_arch = 2
    fatBuf.writeUInt32BE(0x01000007, 8); // slice 0 cputype = CPU_TYPE_X86_64
    fatBuf.writeUInt32BE(0x0100000c, 28); // slice 1 cputype = CPU_TYPE_ARM64
    fs.writeFileSync(universalBin, fatBuf);

    verifyMachOArchitecture(universalBin, 'darwin-arm64');
    verifyMachOArchitecture(universalBin, 'darwin-x64');

    // 4. Single-slice fat binary (x86_64 only)
    const x64OnlyFatBin = path.join(tmpDir, 'x64-only-fat-bin');
    const x64FatBuf = Buffer.alloc(64);
    x64FatBuf.writeUInt32BE(0xcafebabe, 0);
    x64FatBuf.writeUInt32BE(1, 4); // nfat_arch = 1
    x64FatBuf.writeUInt32BE(0x01000007, 8);
    fs.writeFileSync(x64OnlyFatBin, x64FatBuf);

    verifyMachOArchitecture(x64OnlyFatBin, 'darwin-x64');
    assert.throws(
      () => verifyMachOArchitecture(x64OnlyFatBin, 'darwin-arm64'),
      /STAGE_ARCH_MISMATCH/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildInventoryFiles uses locale-independent codepoint sorting and replaceMachOPrefixSlots rejects short slots', () => {
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'es-inv-slot-'));
  try {
    const pyDir = path.join(tmpDir, 'python');
    fs.mkdirSync(pyDir, { recursive: true });
    // Under localeCompare('en'), 'a.py' < 'B.py' < '_a.py', whereas ASCII codepoint order is 'B.py' (0x42) < '_a.py' (0x5f) < 'a.py' (0x61)
    for (const name of ['a.py', 'B.py', '_a.py']) {
      fs.writeFileSync(path.join(pyDir, name), name, 'utf8');
    }
    const inv = buildInventoryFiles(tmpDir, ['python']);
    assert.deepEqual(
      inv.map((f) => f.path),
      ['python/B.py', 'python/_a.py', 'python/a.py']
    );

    // Conda 256-byte placeholder slot with ample trailing NULs succeeds
    const ampleSlot = Buffer.alloc(280, 0);
    ampleSlot.write('/short/prefix/lib/libfoo.dylib', 0, 'utf8');
    ampleSlot.write('NEXT', 274, 'utf8');
    const replaced = replaceMachOPrefixSlots(
      ampleSlot,
      ['/short/prefix'],
      CANONICAL_LOCKED_PREFIX,
      'libfoo.dylib'
    );
    assert.equal(replaced, true);
    assert.ok(ampleSlot.toString('utf8').startsWith(`${CANONICAL_LOCKED_PREFIX}/lib/libfoo.dylib\0`));

    // Slot too short to fit CANONICAL_LOCKED_PREFIX throws STAGE_RELOCATION_FAILED
    const tightSlot = Buffer.from('/a/b\0NEXT', 'utf8');
    assert.throws(
      () =>
        replaceMachOPrefixSlots(tightSlot, ['/a/b'], CANONICAL_LOCKED_PREFIX, 'tight.dylib'),
      /STAGE_RELOCATION_FAILED/
    );

    // Adjacent zero-valued integer field after a 16-byte fixed C array must NOT be overwritten into 1869360495 ('o-lo')
    const fixedArrayPlusZeroInt = Buffer.alloc(64, 0);
    fixedArrayPlusZeroInt.write('/tmp/conda', 0, 'utf8');
    fixedArrayPlusZeroInt.writeUInt32LE(0, 16); // int nextField = 0 at offset 16
    fixedArrayPlusZeroInt.writeUInt32LE(0xdeadbeef, 48); // non-zero sentinel after zero fields
    assert.throws(
      () =>
        replaceMachOPrefixSlots(
          fixedArrayPlusZeroInt,
          ['/tmp/conda'],
          CANONICAL_LOCKED_PREFIX,
          'fixed-struct.dylib'
        ),
      /STAGE_RELOCATION_FAILED/
    );
    assert.equal(
      fixedArrayPlusZeroInt.readUInt32LE(16),
      0,
      'Adjacent zero integer at offset 16 must remain 0 and never be overwritten'
    );

    // Valid 64-bit Mach-O binary with LC_SEGMENT_64 (__TEXT,__const) and LC_SYMTAB where a 16-byte prefix array is followed by a zero integer at +16
    const machOStructBuf = Buffer.alloc(512, 0);
    machOStructBuf.writeUInt32LE(0xfeedfacf, 0);
    machOStructBuf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
    machOStructBuf.writeUInt32LE(6, 12); // MH_DYLIB
    machOStructBuf.writeUInt32LE(2, 16); // ncmds = 2 (LC_SEGMENT_64 + LC_SYMTAB)
    machOStructBuf.writeUInt32LE(152 + 24, 20); // sizeofcmds
    // LC_SEGMENT_64 at offset 32 (72 + 80 = 152 bytes)
    machOStructBuf.writeUInt32LE(0x19, 32);
    machOStructBuf.writeUInt32LE(152, 36);
    machOStructBuf.write('__TEXT', 40, 'utf8');
    machOStructBuf.writeBigUInt64LE(0n, 56); // vmaddr
    machOStructBuf.writeBigUInt64LE(512n, 64); // vmsize
    machOStructBuf.writeBigUInt64LE(0n, 72); // fileoff
    machOStructBuf.writeBigUInt64LE(512n, 80); // filesize
    machOStructBuf.writeUInt32LE(1, 96); // nsects = 1
    // Section 0 at offset 104 (80 bytes): __const in __TEXT, fileoff=256, size=128
    machOStructBuf.write('__const', 104, 'utf8');
    machOStructBuf.write('__TEXT', 120, 'utf8');
    machOStructBuf.writeBigUInt64LE(256n, 136); // sect addr = 256
    machOStructBuf.writeBigUInt64LE(128n, 144); // sect size = 128
    machOStructBuf.writeUInt32LE(256, 152); // sect fileoff = 256
    // LC_SYMTAB at offset 184 (24 bytes): symoff=400, nsyms=2
    machOStructBuf.writeUInt32LE(0x02, 184);
    machOStructBuf.writeUInt32LE(24, 188);
    machOStructBuf.writeUInt32LE(400, 192); // symoff = 400
    machOStructBuf.writeUInt32LE(2, 196); // nsyms = 2
    // Symbol 0 at 400: _prefix at addr 256 (n_type=0x0e, n_sect=1)
    machOStructBuf.writeUInt8(0x0e, 404);
    machOStructBuf.writeUInt8(1, 405);
    machOStructBuf.writeBigUInt64LE(256n, 408);
    // Symbol 1 at 416: _zero_int at addr 272 (256 + 16) (n_type=0x0e, n_sect=1)
    machOStructBuf.writeUInt8(0x0e, 420);
    machOStructBuf.writeUInt8(1, 421);
    machOStructBuf.writeBigUInt64LE(272n, 424);
    // Write 16-byte prefix at offset 256 and zero integer at offset 272 (256 + 16)
    machOStructBuf.write('/tmp/conda', 256, 'utf8');
    machOStructBuf.writeUInt32LE(0, 272);
    assert.throws(
      () =>
        replaceMachOPrefixSlots(
          machOStructBuf,
          ['/tmp/conda'],
          CANONICAL_LOCKED_PREFIX,
          'macho-adjacent-zero.dylib'
        ),
      /STAGE_RELOCATION_FAILED/
    );
    assert.equal(machOStructBuf.readUInt32LE(272), 0, 'Mach-O adjacent zero integer at 272 must remain 0');

    // Prefix that is a substring prefix of CANONICAL_LOCKED_PREFIX ('/opt/ester-studio' vs '/opt/ester-studio-locked-runtime')
    // and '=' compiler flag boundary (-fdebug-prefix-map=/opt/ester-studio=/usr/local/src/conda-prefix)
    const subPrefixSlot = Buffer.alloc(280, 0);
    subPrefixSlot.write('/opt/ester-studio/lib/libfoo.dylib', 0, 'utf8');
    assert.equal(hasResidualPrefixInString('/opt/ester-studio/lib/libfoo.dylib', '/opt/ester-studio', CANONICAL_LOCKED_PREFIX), true);
    assert.equal(hasResidualPrefixInString('-fdebug-prefix-map=/opt/ester-studio=/usr/local/src/conda-prefix', '/opt/ester-studio', CANONICAL_LOCKED_PREFIX), true);
    assert.equal(hasResidualPrefixInString(`${CANONICAL_LOCKED_PREFIX}/lib/libfoo.dylib`, '/opt/ester-studio', CANONICAL_LOCKED_PREFIX), false);
    assert.equal(
      replacePrefixInString(
        '-fdebug-prefix-map=/opt/ester-studio=/usr/local/src/conda-prefix',
        '/opt/ester-studio',
        CANONICAL_LOCKED_PREFIX
      ),
      `-fdebug-prefix-map=${CANONICAL_LOCKED_PREFIX}=/usr/local/src/conda-prefix`
    );
    assert.equal(
      replaceMachOPrefixSlots(subPrefixSlot, ['/opt/ester-studio'], CANONICAL_LOCKED_PREFIX, 'subprefix.dylib'),
      true
    );
    assert.equal(hasResidualPrefixInBuffer(subPrefixSlot, '/opt/ester-studio', CANONICAL_LOCKED_PREFIX), false);
    assert.ok(subPrefixSlot.toString('utf8').startsWith(`${CANONICAL_LOCKED_PREFIX}/lib/libfoo.dylib\0`));

    // Version-agnostic .dist-info matching for allowed packages
    assert.equal(isAllowedSitePackagesTopEntry('tblite-0.9.5.dist-info'), true);
    assert.equal(isAllowedSitePackagesTopEntry('rdkit-2027.3.1.dist-info'), true);
    assert.equal(isAllowedSitePackagesTopEntry('unlisted_pkg-1.0.0.dist-info'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('acquireStagingLock atomically writes owner token, recovers stale dead-PID locks, prevents old holder from deleting new lock, and blocks multi-process contention', () => {
  const tmpApp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'es-lock-race-'));
  try {
    const lockDir = path.join(tmpApp, '.local', '.staging.lock');
    const ownerFile = path.join(lockDir, 'owner.json');

    // 1. Seed a stale lock with a dead PID (999999) and old token
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({ pid: 999999, token: 'dead-token-1', startedAt: Date.now() - 60000 }),
      'utf8'
    );

    // 2. acquireStagingLock recovers the stale dead-PID lock and installs current process token
    const releaseActive = acquireStagingLock(tmpApp);
    const activeOwner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    assert.equal(activeOwner.pid, process.pid);
    assert.notEqual(activeOwner.token, 'dead-token-1');

    // 3. Multi-process contention: a separate Node child process attempting acquireStagingLock fails with STAGE_CONCURRENT_BUSY
    const scriptUrl = new URL('../../scripts/native/stage-darwin-runtime.mjs', import.meta.url).href;
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { acquireStagingLock } from ${JSON.stringify(scriptUrl)}; acquireStagingLock(${JSON.stringify(tmpApp)});`
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        ),
      /STAGE_CONCURRENT_BUSY/
    );

    // 4. Simulate a stale lock holder whose token was replaced: calling old release must NOT delete the new holder's lock
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, token: 'newer-holder-token', startedAt: Date.now() }),
      'utf8'
    );
    releaseActive();
    assert.equal(fs.existsSync(lockDir), true, 'Old release callback must not delete lock owned by newer token');
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).token, 'newer-holder-token');
  } finally {
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('stageDarwinRuntime enforces prefix-independent reproducibility, non-destructive transactional rollback, xTB verification, and RDKit data relocation', () => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    assert.throws(
      () => stageDarwinRuntime({ platformId: 'linux-x64' }),
      /STAGE_PLATFORM_UNSUPPORTED/
    );
    return;
  }
  const { tcPythonDir, depDir } = ensureRepoSourcesAvailable();

  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'es-stage-darwin-'));
  const condaShortDir = path.join(tmpRoot, 'conda-short');
  const condaLongDir = path.join(
    tmpRoot,
    'nested/deep/cloned-conda-environment-with-a-much-longer-directory-prefix'
  );
  const badCondaDir = path.join(tmpRoot, 'conda-bad');
  const checkoutDir = path.join(tmpRoot, 'checkout');
  try {
    buildMockCondaPrefix(condaShortDir, tcPythonDir, depDir);
    buildMockCondaPrefix(condaLongDir, tcPythonDir, depDir);

    const engineDir = path.join(checkoutDir, 'desktop', 'chemistry');
    const scriptsNativeDir = path.join(checkoutDir, 'scripts', 'native');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(scriptsNativeDir, { recursive: true });
    const mockEngineCode = [
      'import json, os, pathlib, re, sys',
      'if "SCIYUE_PYTHON" in os.environ or "DYLD_LIBRARY_PATH" in os.environ:',
      '    raise RuntimeError(f"Ambient SCIYUE_PYTHON or DYLD_LIBRARY_PATH leaked into capabilities probe: {dict(os.environ)}")',
      'tblite_ver = None',
      'for p in sys.path:',
      '    sp = pathlib.Path(p)',
      '    if sp.is_dir():',
      '        for d in sorted(sp.glob("tblite-*.dist-info")):',
      '            m = re.search(r"^Version:\\s*(\\S+)", (d / "METADATA").read_text(encoding="utf-8"), re.M)',
      '            if m:',
      '                tblite_ver = m.group(1)',
      'print(json.dumps({',
      '    "schema": "sciyue-native-capabilities/v1",',
      '    "periodicGfn2BondOrders": False,',
      '    "periodicBondPerception": "empirical"',
      '}))'
    ].join('\n');
    fs.writeFileSync(path.join(engineDir, 'engine.py'), `${mockEngineCode}\n`, 'utf8');
    fs.writeFileSync(path.join(scriptsNativeDir, 'dev-runtime.py'), REAL_DEV_BOOTSTRAP, 'utf8');

    // Seed a stale file in target .local to verify successful commit cleans old members
    const staleFile = path.join(
      checkoutDir,
      '.local/dependencies/darwin-arm64/conda-chem-arm64/python/stale_unlisted.py'
    );
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, 'STALE = True\n', 'utf8');

    // 1. Valid staging from condaShortDir succeeds, cleans stale files, relocates RDKit data, and locks read-only
    const staged = stageDarwinRuntime({
      appPath: checkoutDir,
      platformId: 'darwin-arm64',
      condaPrefix: condaShortDir,
      updateLocks: true,
      lockReadOnly: true
    });

    assert.ok(fs.existsSync(staged.profilePath));
    assert.equal(fs.existsSync(staleFile), false);
    const stagedRdkitInit = path.join(
      staged.dependencyRoot,
      'python/lib/python3.12/site-packages/rdkit/__init__.py'
    );
    assert.equal(fs.lstatSync(stagedRdkitInit).isSymbolicLink(), false);
    assert.equal((fs.lstatSync(stagedRdkitInit).mode & 0o222), 0);

    // Verify RDKit share/RDKit/Data/Salts.txt was staged inside site-packages/rdkit/share/RDKit/Data
    const stagedSalts = path.join(
      staged.dependencyRoot,
      'python/lib/python3.12/site-packages/rdkit/share/RDKit/Data/Salts.txt'
    );
    assert.equal(fs.existsSync(stagedSalts), true);

    // Verify CTestTestfile.cmake and .orig files were excluded
    assert.equal(
      fs.existsSync(
        path.join(
          staged.dependencyRoot,
          'python/lib/python3.12/site-packages/rdkit/CTestTestfile.cmake'
        )
      ),
      false
    );
    assert.equal(
      fs.existsSync(
        path.join(
          staged.toolchainRoot,
          'python/lib/python3.12/_sysconfigdata__darwin_darwin.py.orig'
        )
      ),
      false
    );

    // 2. Prefix-independent reproducibility: staging from condaLongDir (different prefix path length!)
    // with updateLocks: false and verifyCommittedLocks: true MUST succeed without STAGE_LOCK_DRIFT!
    const restagedFromLongPrefix = stageDarwinRuntime({
      appPath: checkoutDir,
      platformId: 'darwin-arm64',
      condaPrefix: condaLongDir,
      updateLocks: false,
      verifyCommittedLocks: true,
      lockReadOnly: true
    });
    assert.equal(restagedFromLongPrefix.toolchainFileCount, staged.toolchainFileCount);
    assert.equal(restagedFromLongPrefix.dependencyFileCount, staged.dependencyFileCount);
    assert.equal(restagedFromLongPrefix.xtbFileCount, staged.xtbFileCount);

    // 3. Non-destructive rollback on failures: existing .local in checkoutDir must remain valid and read-only!
    // 3a. Architecture mismatch (darwin-x64)
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-x64',
          condaPrefix: condaShortDir,
          updateLocks: true
        }),
      /STAGE_ARCH_MISMATCH/
    );

    // 3b. Fake xTB binary (copied python3) or mismatched xTB version
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { fakeXtbAsPython: true });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: true
        }),
      /STAGE_XTB_INVALID/
    );
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: condaShortDir,
          expectedXtbVersion: '6.4.2',
          updateLocks: true
        }),
      /STAGE_XTB_VERSION_MISMATCH/
    );

    const badArchivePath = path.join(tmpRoot, 'tampered-xtb-6.8.0.tar.xz');
    fs.writeFileSync(badArchivePath, 'not-an-official-xtb-archive\n', 'utf8');
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: condaShortDir,
          xtbArchive: badArchivePath,
          updateLocks: true
        }),
      /STAGE_XTB_ARCHIVE_HASH_MISMATCH/
    );

    const cachedArm64Archive = path.join(
      REPO_ROOT,
      '.cache/upstream',
      OFFICIAL_DARWIN_XTB_ARCHIVES['darwin-arm64'].filename
    );
    if (fs.existsSync(cachedArm64Archive)) {
      const stagedFromArchive = stageDarwinRuntime({
        appPath: checkoutDir,
        platformId: 'darwin-arm64',
        condaPrefix: badCondaDir,
        xtbArchive: cachedArm64Archive,
        updateLocks: true,
        lockReadOnly: true
      });
      assert.equal(
        fs.existsSync(path.join(stagedFromArchive.dependencyRoot, 'xtb/lib')),
        false,
        'Statically linked 6.8.0 Darwin archive runtime must not materialize empty lib/'
      );
      assert.equal(
        fs.existsSync(
          path.join(stagedFromArchive.dependencyRoot, 'xtb/share/xtb/param_ipea-xtb.txt')
        ),
        true
      );
      stageDarwinRuntime({
        appPath: checkoutDir,
        platformId: 'darwin-arm64',
        condaPrefix: condaShortDir,
        updateLocks: true,
        lockReadOnly: true
      });
    }

    // 3c. Missing required scientific module (scipy omitted), missing submodule (scipy.linalg), or missing .dist-info metadata
    fs.rmSync(badCondaDir, { recursive: true, force: true });
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { omitScipy: true });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: true
        }),
      /STAGE_IMPORT_PROBE_FAILED/
    );

    fs.rmSync(badCondaDir, { recursive: true, force: true });
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { omitScipyLinalg: true });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: true
        }),
      /STAGE_IMPORT_PROBE_FAILED/
    );

    fs.rmSync(badCondaDir, { recursive: true, force: true });
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { omitTbliteDistInfo: true });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: true
        }),
      /STAGE_IMPORT_PROBE_FAILED/
    );

    // 3c-2. Wrong Mach-O architecture inside site-packages (.so extension is x86_64 on darwin-arm64)
    fs.rmSync(badCondaDir, { recursive: true, force: true });
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { badDylibArch: true });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: true
        }),
      /STAGE_ARCH_MISMATCH/
    );

    // 3d. Lock drift when a file in Conda prefix is modified and updateLocks: false
    fs.rmSync(badCondaDir, { recursive: true, force: true });
    buildMockCondaPrefix(badCondaDir, tcPythonDir, depDir, { rdkitVersion: 'mutated-version' });
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: badCondaDir,
          updateLocks: false,
          verifyCommittedLocks: true
        }),
      /STAGE_LOCK_DRIFT/
    );

    // 3e. Missing one of the 4 lock/profile files when updateLocks: false & verifyCommittedLocks: true
    const savedProfileText = fs.readFileSync(staged.profilePath, 'utf8');
    fs.unlinkSync(staged.profilePath);
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: condaShortDir,
            updateLocks: false,
            verifyCommittedLocks: true
          }),
        /STAGE_LOCK_DRIFT/
      );
    } finally {
      fs.writeFileSync(staged.profilePath, savedProfileText, 'utf8');
    }

    // 3f. Pre-swap verification failure (corrupted dev-runtime.py, missing engine.py, or missing dev-runtime.py) rejects BEFORE touching .local!
    const engineFile = path.join(engineDir, 'engine.py');
    const savedEngineText = fs.readFileSync(engineFile, 'utf8');
    fs.unlinkSync(engineFile);
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: condaShortDir,
            updateLocks: true
          }),
        /STAGE_ENGINE_MISSING/
      );
    } finally {
      fs.writeFileSync(engineFile, savedEngineText, 'utf8');
    }

    const devRuntimeFile = path.join(scriptsNativeDir, 'dev-runtime.py');
    fs.unlinkSync(devRuntimeFile);
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: condaShortDir,
            updateLocks: true
          }),
        /STAGE_DEV_RUNTIME_MISSING/
      );
    } finally {
      fs.writeFileSync(devRuntimeFile, REAL_DEV_BOOTSTRAP, 'utf8');
    }

    fs.writeFileSync(devRuntimeFile, 'import sys\nsys.exit("SIMULATED_DEV_RUNTIME_FAILURE")\n', 'utf8');
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: badCondaDir,
            updateLocks: true,
            lockReadOnly: true
          }),
        /STAGE_DEV_RUNTIME_FAILED/
      );
    } finally {
      fs.writeFileSync(devRuntimeFile, REAL_DEV_BOOTSTRAP, 'utf8');
    }

    // 3g. Fault injection on 1st rename (target -> backup fails before backup exists), 2nd rename (next -> target fails),
    // and 7th rename (first lock file target -> backup fails after 3 directories swapped),
    // WITH read-only parent directory (0555) to verify parent permissions are restored after rollback!
    const tcParentDir = path.dirname(staged.toolchainRoot);
    const depParentDir = path.dirname(staged.dependencyRoot);
    fs.chmodSync(tcParentDir, 0o555);
    fs.chmodSync(depParentDir, 0o555);
    try {
      // First: inject chmodImpl failure on the 2nd read-only parent directory (depParentDir) and verify 1st parent directory (tcParentDir) is restored to 0555!
      let parentChmodStep = 0;
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: badCondaDir,
            updateLocks: true,
            lockReadOnly: true,
            chmodImpl: (targetP, mode) => {
              parentChmodStep += 1;
              if (parentChmodStep === 2) {
                throw new Error('INJECTED_SECOND_PARENT_CHMOD_FAILURE');
              }
              fs.chmodSync(targetP, mode);
            }
          }),
        /INJECTED_SECOND_PARENT_CHMOD_FAILURE/
      );
      assert.equal(
        fs.lstatSync(tcParentDir).mode & 0o777,
        0o555,
        'First parent directory mode 0555 must be restored when second parent chmod fails'
      );

      for (const failAtStep of [1, 2, 7]) {
        let renameStep = 0;
        assert.throws(
          () =>
            stageDarwinRuntime({
              appPath: checkoutDir,
              platformId: 'darwin-arm64',
              condaPrefix: badCondaDir,
              updateLocks: true,
              lockReadOnly: true,
              renameImpl: (oldP, newP) => {
                renameStep += 1;
                if (renameStep === failAtStep) {
                  throw new Error(`INJECTED_RENAME_FAILURE_STEP_${failAtStep}`);
                }
                fs.renameSync(oldP, newP);
              }
            }),
          new RegExp(`INJECTED_RENAME_FAILURE_STEP_${failAtStep}`)
        );
        assert.equal(fs.existsSync(path.join(staged.toolchainRoot, 'python/bin/python3')), true);
        assert.equal(fs.readFileSync(staged.profilePath, 'utf8'), savedProfileText);
        assert.equal(
          fs.lstatSync(tcParentDir).mode & 0o777,
          0o555,
          'Read-only parent directory mode 0555 must be restored after rollback'
        );
        assert.equal(
          fs.lstatSync(depParentDir).mode & 0o777,
          0o555,
          'Read-only dependency parent directory mode 0555 must be restored after rollback'
        );
        verifyTreeReadOnly(staged.toolchainRoot);
        verifyTreeReadOnly(staged.dependencyRoot);
        verifyTreeReadOnly(path.join(checkoutDir, '.local/preparation/darwin-arm64'));
      }

      // 3g-1a. Subprocess terminated via real OS SIGTERM (in-process process.kill and external kill -TERM),
      // SIGKILL right after parent chmod (before swap), or SIGKILL mid-swap recovers transaction journal
      // and restores original .local runtime, lock files, and 0555 parent modes!
      const scriptUrl = new URL('../../scripts/native/stage-darwin-runtime.mjs', import.meta.url).href;
      for (const crashMode of ['SIGTERM_SELF', 'SIGTERM_EXTERNAL', 'SIGKILL_CHMOD', 'SIGKILL_SWAP']) {
        assert.throws(() =>
          execFileSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `
              import fs from 'node:fs';
              import { spawnSync } from 'node:child_process';
              import { stageDarwinRuntime } from ${JSON.stringify(scriptUrl)};
              let step = 0;
              let chmodStep = 0;
              stageDarwinRuntime({
                appPath: ${JSON.stringify(checkoutDir)},
                platformId: 'darwin-arm64',
                condaPrefix: ${JSON.stringify(condaShortDir)},
                updateLocks: true,
                lockReadOnly: true,
                chmodImpl: (targetP, mode) => {
                  chmodStep += 1;
                  fs.chmodSync(targetP, mode);
                  if (${JSON.stringify(crashMode)} === 'SIGKILL_CHMOD' && chmodStep === 1) {
                    process.kill(process.pid, 'SIGKILL');
                  }
                },
                renameImpl: (oldP, newP) => {
                  step += 1;
                  fs.renameSync(oldP, newP);
                  if (step === 1) {
                    if (${JSON.stringify(crashMode)} === 'SIGTERM_SELF') {
                      process.kill(process.pid, 'SIGTERM');
                    } else if (${JSON.stringify(crashMode)} === 'SIGTERM_EXTERNAL') {
                      spawnSync('kill', ['-TERM', String(process.pid)]);
                    } else if (${JSON.stringify(crashMode)} === 'SIGKILL_SWAP') {
                      process.kill(process.pid, 'SIGKILL');
                    }
                  }
                }
              });
              `
            ],
            { stdio: ['ignore', 'pipe', 'pipe'] }
          )
        );
        if (crashMode.startsWith('SIGKILL_')) {
          // Even when the next stageDarwinRuntime call cannot restage (missing condaPrefix), acquiring the lock recovers the journal first!
          assert.throws(
            () =>
              stageDarwinRuntime({
                appPath: checkoutDir,
                platformId: 'darwin-arm64',
                condaPrefix: '/nonexistent/conda/prefix/after/crash',
                updateLocks: true
              }),
            /STAGE_SOURCE_MISSING/
          );
        }
        assert.equal(
          fs.existsSync(path.join(staged.toolchainRoot, 'python/bin/python3')),
          true,
          `Toolchain root must be restored after ${crashMode}`
        );
        assert.equal(fs.readFileSync(staged.profilePath, 'utf8'), savedProfileText);
        assert.equal(fs.lstatSync(tcParentDir).mode & 0o777, 0o555);
        assert.equal(fs.lstatSync(depParentDir).mode & 0o777, 0o555);
        verifyTreeReadOnly(staged.toolchainRoot);
      }
    } finally {
      fs.chmodSync(tcParentDir, 0o755);
      fs.chmodSync(depParentDir, 0o755);
    }

    // 3g-1b. Invalid TMPDIR causing mkdtempSync failure still releases staging lock so immediate retry does not fail with STAGE_CONCURRENT_BUSY
    const prevTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = path.join(tmpRoot, 'nonexistent-tmpdir-for-lock-test');
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: condaShortDir,
            updateLocks: true
          }),
        /ENOENT/
      );
    } finally {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
    }
    assert.equal(
      fs.existsSync(path.join(checkoutDir, '.local', '.staging.lock')),
      false,
      'Staging lock must be released even when mkdtempSync fails'
    );

    // 3g-2. relocateMachOBinary handles source prefix '/opt/ester-studio' (substring prefix of CANONICAL_LOCKED_PREFIX)
    const machOSubPrefixCopy = path.join(tmpRoot, 'python3-subprefix-copy');
    fs.copyFileSync(path.join(tcPythonDir, 'bin/python3'), machOSubPrefixCopy);
    fs.chmodSync(machOSubPrefixCopy, 0o755);
    embedPrefixIntoMachO(machOSubPrefixCopy, '/opt/ester-studio');
    relocateMachOBinary(machOSubPrefixCopy, ['/opt/ester-studio'], CANONICAL_LOCKED_PREFIX);
    assert.equal(
      hasResidualPrefixInBuffer(fs.readFileSync(machOSubPrefixCopy), '/opt/ester-studio', CANONICAL_LOCKED_PREFIX),
      false
    );

    // 3h. Concurrent staging lock rejects simultaneous stageDarwinRuntime calls
    const releaseManualLock = acquireStagingLock(checkoutDir);
    try {
      assert.throws(
        () =>
          stageDarwinRuntime({
            appPath: checkoutDir,
            platformId: 'darwin-arm64',
            condaPrefix: condaShortDir,
            updateLocks: true
          }),
        /STAGE_CONCURRENT_BUSY/
      );
    } finally {
      releaseManualLock();
    }

    // Confirm that after all failed staging attempts above (including 1st, 2nd, and 7th rename fault injections),
    // checkoutDir's existing runtime, preparation, and locks are untouched, completely read-only, and pass developmentNative and developmentXtb!
    assert.equal(fs.readFileSync(staged.profilePath, 'utf8'), savedProfileText);
    verifyTreeReadOnly(staged.toolchainRoot);
    verifyTreeReadOnly(staged.dependencyRoot);
    verifyTreeReadOnly(path.join(checkoutDir, '.local/preparation/darwin-arm64'));

    // 4. Version-agnostic .dist-info staging AND ambient SCIYUE_PYTHON / DYLD_LIBRARY_PATH sanitization:
    // upgrading tblite to 0.9.5 while process.env.SCIYUE_PYTHON and DYLD_LIBRARY_PATH are set still strips both and passes --capabilities probe
    const condaUpgradedTbliteDir = path.join(tmpRoot, 'conda-tblite-095');
    buildMockCondaPrefix(condaUpgradedTbliteDir, tcPythonDir, depDir, {
      tbliteDistVersion: '0.9.5'
    });
    const prevSciyuePython = process.env.SCIYUE_PYTHON;
    const prevDyldLibPath = process.env.DYLD_LIBRARY_PATH;
    process.env.SCIYUE_PYTHON = '/usr/bin/python3';
    process.env.DYLD_LIBRARY_PATH = '/bad/ambient/dyld/path';
    let upgradedStage;
    try {
      upgradedStage = stageDarwinRuntime({
        appPath: checkoutDir,
        platformId: 'darwin-arm64',
        condaPrefix: condaUpgradedTbliteDir,
        updateLocks: true,
        lockReadOnly: true
      });
    } finally {
      if (prevSciyuePython === undefined) delete process.env.SCIYUE_PYTHON;
      else process.env.SCIYUE_PYTHON = prevSciyuePython;
      if (prevDyldLibPath === undefined) delete process.env.DYLD_LIBRARY_PATH;
      else process.env.DYLD_LIBRARY_PATH = prevDyldLibPath;
    }
    assert.ok(
      fs.existsSync(
        path.join(
          upgradedStage.dependencyRoot,
          'python/lib/python3.12/site-packages/tblite-0.9.5.dist-info/METADATA'
        )
      )
    );
    verifyTreeReadOnly(upgradedStage.toolchainRoot);
    verifyTreeReadOnly(upgradedStage.dependencyRoot);
    verifyTreeReadOnly(path.join(checkoutDir, '.local/preparation/darwin-arm64'));

    // 5. If rollback itself fails on an extreme filesystem fault, the backup directory is preserved and its path is reported
    let stepForRollbackFail = 0;
    assert.throws(
      () =>
        stageDarwinRuntime({
          appPath: checkoutDir,
          platformId: 'darwin-arm64',
          condaPrefix: condaShortDir,
          updateLocks: true,
          renameImpl: (oldP, newP) => {
            stepForRollbackFail += 1;
            if (stepForRollbackFail === 2) {
              throw new Error('PRIMARY_SWAP_FAILURE');
            }
            fs.renameSync(oldP, newP);
          },
          rollbackRenameImpl: () => {
            throw new Error('SIMULATED_ROLLBACK_FS_FAULT');
          }
        }),
      /STAGE_ROLLBACK_INCOMPLETE: Backups preserved/
    );
    const preservedBaks = fs
      .readdirSync(path.dirname(upgradedStage.toolchainRoot))
      .filter((n) => n.startsWith('.stage-bak-'));
    assert.equal(preservedBaks.length, 1);
    fs.renameSync(
      path.join(path.dirname(upgradedStage.toolchainRoot), preservedBaks[0]),
      upgradedStage.toolchainRoot
    );

    const selectedNative = developmentNative(checkoutDir, { platformId: 'darwin-arm64' });
    assert.equal(selectedNative.platform, 'darwin-arm64');
    assert.equal(selectedNative.provenance.locked, true);

    const selectedXtb = developmentXtb(checkoutDir, { platformId: 'darwin-arm64' });
    assert.ok(selectedXtb.root.endsWith('/xtb'));

    const envVars = currentRuntimeEnvironment({
      packaged: false,
      appPath: checkoutDir,
      executable: selectedNative.executable,
      platformId: 'darwin-arm64',
      environment: process.env
    });
    assert.equal(envVars.PYTHONDONTWRITEBYTECODE, '1');
    assert.ok(envVars.DYLD_FALLBACK_LIBRARY_PATH.includes('/python/lib'));

    // Cross-architecture runImportProbe static disk verification (e.g., staging darwin-x64 on darwin-arm64 or vice versa)
    const crossPlatformId = process.arch === 'arm64' ? 'darwin-x64' : 'darwin-arm64';
    const crossProbe = runImportProbe({
      pythonExecutable: selectedNative.executable,
      tcAbsRoot: upgradedStage.toolchainRoot,
      depAbsRoot: upgradedStage.dependencyRoot,
      platformId: crossPlatformId,
    });
    assert.equal(crossProbe.passed, true);
    assert.equal(crossProbe.platform, crossPlatformId);
    assert.deepEqual(crossProbe.modules, ['ase', 'rdkit', 'scipy', 'spglib', 'tblite']);
    assert.throws(
      () =>
        runImportProbe({
          pythonExecutable: selectedNative.executable,
          tcAbsRoot: upgradedStage.toolchainRoot,
          depAbsRoot: path.join(tmpRoot, 'nonexistent-dep-root'),
          platformId: crossPlatformId,
        }),
      /STAGE_IMPORT_PROBE_FAILED/
    );

    // 6. Strict macOS CI directory-rename invariant: renameImpl must never receive a 0555 (non-owner-writable) source directory
    const strictCheckoutDir = path.join(tmpRoot, 'strict-macos-ci-checkout');
    fs.mkdirSync(path.join(strictCheckoutDir, 'desktop/chemistry'), { recursive: true });
    fs.mkdirSync(path.join(strictCheckoutDir, 'scripts/native'), { recursive: true });
    fs.writeFileSync(
      path.join(strictCheckoutDir, 'desktop/chemistry/engine.py'),
      `${mockEngineCode}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(strictCheckoutDir, 'scripts/native/dev-runtime.py'),
      REAL_DEV_BOOTSTRAP,
      'utf8'
    );
    let strictRenameCalls = 0;
    const strictMacRenameImpl = (oldP, newP) => {
      strictRenameCalls += 1;
      const st = fs.lstatSync(oldP);
      if (st.isDirectory() && (st.mode & 0o200) === 0) {
        const err = new Error(`EACCES: permission denied, rename '${oldP}' -> '${newP}'`);
        err.code = 'EACCES';
        throw err;
      }
      fs.renameSync(oldP, newP);
    };
    const firstStrictStage = stageDarwinRuntime({
      appPath: strictCheckoutDir,
      platformId: 'darwin-arm64',
      condaPrefix: condaShortDir,
      updateLocks: true,
      lockReadOnly: true,
      renameImpl: strictMacRenameImpl,
      rollbackRenameImpl: strictMacRenameImpl
    });
    assert.ok(strictRenameCalls >= 7);
    verifyTreeReadOnly(firstStrictStage.toolchainRoot);
    verifyTreeReadOnly(firstStrictStage.dependencyRoot);
    verifyTreeReadOnly(path.join(strictCheckoutDir, '.local/preparation/darwin-arm64'));

    // Re-staging over an already locked 0555 runtime also keeps source/backup dirs owner-writable during rename and re-locks afterward
    const secondStrictStage = stageDarwinRuntime({
      appPath: strictCheckoutDir,
      platformId: 'darwin-arm64',
      condaPrefix: condaShortDir,
      updateLocks: true,
      lockReadOnly: true,
      renameImpl: strictMacRenameImpl,
      rollbackRenameImpl: strictMacRenameImpl
    });
    verifyTreeReadOnly(secondStrictStage.toolchainRoot);
    verifyTreeReadOnly(secondStrictStage.dependencyRoot);
    verifyTreeReadOnly(path.join(strictCheckoutDir, '.local/preparation/darwin-arm64'));
  } finally {
    makeDirectoryTreeWritable(tmpRoot);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('renameWithRetryAndFallbackSync retries transient EACCES/EBUSY and falls back to mode-preserving copy on persistent EACCES', () => {
  const isPosix = process.platform !== 'win32';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'es-rename-retry-test-'));
  try {
    // 1. Transient EACCES + EBUSY clears on 3rd attempt via atomic rename, restoring original 0555 directory mode on POSIX
    const srcA = path.join(tmpRoot, 'src-transient');
    const dstA = path.join(tmpRoot, 'dst-transient');
    fs.mkdirSync(path.join(srcA, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(srcA, 'sub', 'lib.dylib'), 'macho-bytes', 'utf8');
    if (isPosix) {
      lockDirectoryTreeReadOnly(srcA);
      verifyTreeReadOnly(srcA);
    }

    let attemptsA = 0;
    const sleepsA = [];
    renameWithRetryAndFallbackSync(srcA, dstA, {
      sleepFn: (ms) => sleepsA.push(ms),
      retryDelaysMs: [10, 20, 40],
      rawRenameSync: (oldP, newP) => {
        attemptsA += 1;
        if (attemptsA <= 2) {
          const err = new Error('transient scanner handle');
          err.code = attemptsA === 1 ? 'EACCES' : 'EBUSY';
          throw err;
        }
        assert.notEqual(fs.lstatSync(oldP).mode & 0o200, 0, 'Retry must grant owner-write before re-attempting rename');
        fs.renameSync(oldP, newP);
      }
    });
    assert.equal(attemptsA, 3);
    assert.deepEqual(sleepsA, [10, 20]);
    assert.equal(fs.existsSync(srcA), false);
    assert.equal(fs.readFileSync(path.join(dstA, 'sub', 'lib.dylib'), 'utf8'), 'macho-bytes');
    if (isPosix) {
      verifyTreeReadOnly(dstA);
    }

    // 2. Persistent EACCES on directory rename falls back to exact-mode directory copy + cleanup
    const srcB = path.join(tmpRoot, 'src-persistent');
    const dstB = path.join(tmpRoot, 'dst-persistent');
    fs.mkdirSync(path.join(srcB, 'bin'), { recursive: true });
    const binFile = path.join(srcB, 'bin', 'python3');
    fs.writeFileSync(binFile, '#!/bin/sh\n', 'utf8');
    if (isPosix) {
      fs.chmodSync(binFile, 0o755);
      lockDirectoryTreeReadOnly(srcB);
      verifyTreeReadOnly(srcB);
    }

    let attemptsB = 0;
    renameWithRetryAndFallbackSync(srcB, dstB, {
      sleepFn: () => {},
      retryDelaysMs: [5, 10],
      rawRenameSync: () => {
        attemptsB += 1;
        const err = new Error('VM volume blocks directory rename');
        err.code = 'EACCES';
        throw err;
      }
    });
    assert.equal(attemptsB, 3);
    assert.equal(fs.existsSync(srcB), false);
    assert.equal(fs.existsSync(copyIncompleteMarkerPath(dstB)), false);
    assert.equal(fs.existsSync(sourceObsoleteMarkerPath(srcB)), false);
    assert.equal(fs.existsSync(path.join(dstB, 'bin', 'python3')), true);
    if (isPosix) {
      assert.notEqual(fs.lstatSync(path.join(dstB, 'bin', 'python3')).mode & 0o111, 0);
      verifyTreeReadOnly(dstB);
    }

    // 3. Non-retryable error (ENOENT) fails immediately without sleeping
    let attemptsC = 0;
    assert.throws(
      () =>
        renameWithRetryAndFallbackSync(
          path.join(tmpRoot, 'missing-src'),
          path.join(tmpRoot, 'missing-dst'),
          {
            sleepFn: () => {
              throw new Error('Should not sleep on ENOENT');
            },
            rawRenameSync: (o, n) => {
              attemptsC += 1;
              fs.renameSync(o, n);
            }
          }
        ),
      /ENOENT/
    );
    assert.equal(attemptsC, 1);

    // 4. Crash-consistency of recoverInterruptedStagingTransaction across interrupted fallback directory copies
    // 4a. Pre-existing runtime (existed: true) interrupted mid-backup copy (.copy-incomplete on backupPath):
    //     must preserve intact targetPath, discard partial backupPath, and restore targetMode!
    const appA = path.join(tmpRoot, 'crash-app-backup-incomplete');
    const tcTargetA = path.join(appA, '.local/toolchains/darwin-arm64/conda-py312-arm64');
    const tcNextA = path.join(appA, '.local/toolchains/darwin-arm64/.stage-next-a-tc');
    const tcBakA = path.join(appA, '.local/toolchains/darwin-arm64/.stage-bak-a-tc');
    fs.mkdirSync(path.join(tcTargetA, 'python/bin'), { recursive: true });
    fs.writeFileSync(path.join(tcTargetA, 'python/bin/python3'), 'INTACT_RUNTIME', 'utf8');
    fs.writeFileSync(path.join(tcTargetA, 'inventory.json'), '{"intact":true}\n', 'utf8');
    if (isPosix) {
      lockDirectoryTreeReadOnly(tcTargetA);
      // Simulate renameDirectorySafely having granted 0o200 to tcTargetA right before mid-copy crash
      fs.chmodSync(tcTargetA, 0o755);
    }
    fs.mkdirSync(path.join(tcBakA, 'python'), { recursive: true });
    fs.writeFileSync(path.join(tcBakA, 'python/truncated'), 'PARTIAL', 'utf8');
    fs.writeFileSync(copyIncompleteMarkerPath(tcBakA), '', 'utf8');
    fs.mkdirSync(tcNextA, { recursive: true });
    fs.writeFileSync(
      path.join(appA, '.local/.staging-journal.json'),
      JSON.stringify({
        swapId: 'a',
        txRoot: null,
        items: [
          {
            targetPath: tcTargetA,
            nextPath: tcNextA,
            backupPath: tcBakA,
            existed: true,
            targetMode: 0o555
          }
        ],
        modifiedParentModes: []
      }),
      'utf8'
    );
    assert.equal(recoverInterruptedStagingTransaction(appA), true);
    assert.equal(fs.readFileSync(path.join(tcTargetA, 'python/bin/python3'), 'utf8'), 'INTACT_RUNTIME');
    assert.equal(fs.readFileSync(path.join(tcTargetA, 'inventory.json'), 'utf8'), '{"intact":true}\n');
    assert.equal(fs.existsSync(tcBakA), false);
    assert.equal(fs.existsSync(copyIncompleteMarkerPath(tcBakA)), false);
    assert.equal(fs.existsSync(tcNextA), false);
    assert.equal(fs.existsSync(path.join(appA, '.local/.staging-journal.json')), false);
    if (isPosix) {
      verifyTreeReadOnly(tcTargetA);
    }

    // 4b. Clean checkout (existed: false) interrupted mid-install copy (both partial targetPath and nextPath exist):
    //     must unconditionally delete both partial targetPath and nextPath!
    const appB = path.join(tmpRoot, 'crash-app-clean-install-incomplete');
    const tcTargetB = path.join(appB, '.local/toolchains/darwin-arm64/conda-py312-arm64');
    const tcNextB = path.join(appB, '.local/toolchains/darwin-arm64/.stage-next-b-tc');
    const tcBakB = path.join(appB, '.local/toolchains/darwin-arm64/.stage-bak-b-tc');
    fs.mkdirSync(path.join(tcTargetB, 'python'), { recursive: true });
    fs.writeFileSync(path.join(tcTargetB, 'python/half-copied'), 'PARTIAL', 'utf8');
    fs.writeFileSync(copyIncompleteMarkerPath(tcTargetB), '', 'utf8');
    fs.mkdirSync(path.join(tcNextB, 'python/bin'), { recursive: true });
    fs.writeFileSync(path.join(tcNextB, 'python/bin/python3'), 'STAGED_NEXT', 'utf8');
    fs.writeFileSync(
      path.join(appB, '.local/.staging-journal.json'),
      JSON.stringify({
        swapId: 'b',
        txRoot: null,
        items: [
          {
            targetPath: tcTargetB,
            nextPath: tcNextB,
            backupPath: tcBakB,
            existed: false,
            targetMode: null
          }
        ],
        modifiedParentModes: []
      }),
      'utf8'
    );
    assert.equal(recoverInterruptedStagingTransaction(appB), true);
    assert.equal(fs.existsSync(tcTargetB), false);
    assert.equal(fs.existsSync(copyIncompleteMarkerPath(tcTargetB)), false);
    assert.equal(fs.existsSync(tcNextB), false);
    assert.equal(fs.existsSync(path.join(appB, '.local/.staging-journal.json')), false);

    // 4c. Recovery itself interrupted mid-rmSync(backupPath) (.source-obsolete on backupPath after targetPath restored):
    //     subsequent recovery must keep complete targetPath and finish deleting half-removed backupPath!
    const appC = path.join(tmpRoot, 'crash-app-obsolete-backup');
    const tcTargetC = path.join(appC, '.local/toolchains/darwin-arm64/conda-py312-arm64');
    const tcBakC = path.join(appC, '.local/toolchains/darwin-arm64/.stage-bak-c-tc');
    fs.mkdirSync(path.join(tcTargetC, 'python/bin'), { recursive: true });
    fs.writeFileSync(path.join(tcTargetC, 'python/bin/python3'), 'RESTORED_COMPLETE', 'utf8');
    if (isPosix) {
      lockDirectoryTreeReadOnly(tcTargetC);
    }
    fs.mkdirSync(tcBakC, { recursive: true });
    fs.writeFileSync(path.join(tcBakC, 'leftover'), 'HALF_DELETED', 'utf8');
    fs.writeFileSync(sourceObsoleteMarkerPath(tcBakC), '', 'utf8');
    fs.writeFileSync(
      path.join(appC, '.local/.staging-journal.json'),
      JSON.stringify({
        swapId: 'c',
        txRoot: null,
        items: [
          {
            targetPath: tcTargetC,
            nextPath: path.join(appC, '.local/toolchains/darwin-arm64/.stage-next-c-tc'),
            backupPath: tcBakC,
            existed: true,
            targetMode: 0o555
          }
        ],
        modifiedParentModes: []
      }),
      'utf8'
    );
    assert.equal(recoverInterruptedStagingTransaction(appC), true);
    assert.equal(fs.readFileSync(path.join(tcTargetC, 'python/bin/python3'), 'utf8'), 'RESTORED_COMPLETE');
    assert.equal(fs.existsSync(tcBakC), false);
    assert.equal(fs.existsSync(sourceObsoleteMarkerPath(tcBakC)), false);
    if (isPosix) {
      verifyTreeReadOnly(tcTargetC);
    }
  } finally {
    makeDirectoryTreeWritable(tmpRoot);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('validateDevRuntimeCapabilities accepts v2.2.7 empirical and legacy tblite formats and rejects invalid payloads', () => {
  const empirical = validateDevRuntimeCapabilities(
    '{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":false,"periodicBondPerception":"empirical"}\n',
  );
  assert.equal(empirical.periodicBondPerception, 'empirical');

  const legacy = validateDevRuntimeCapabilities(
    '{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":true,"tbliteVersion":"0.6.0"}\n',
  );
  assert.equal(legacy.tbliteVersion, '0.6.0');

  assert.throws(() => validateDevRuntimeCapabilities('not-json'), /Invalid JSON/);
  assert.throws(
    () => validateDevRuntimeCapabilities('{"schema":"other","periodicGfn2BondOrders":false,"periodicBondPerception":"empirical"}'),
    /unsupported payload/,
  );
  assert.throws(
    () => validateDevRuntimeCapabilities('{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":false}'),
    /unsupported payload/,
  );
  assert.throws(
    () => validateDevRuntimeCapabilities('{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":false,"periodicBondPerception":"   "}'),
    /unsupported payload/,
  );
  assert.throws(
    () => validateDevRuntimeCapabilities('{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":true}'),
    /unsupported payload/,
  );
  assert.throws(
    () => validateDevRuntimeCapabilities('{"schema":"sciyue-native-capabilities/v1","periodicGfn2BondOrders":true,"tbliteVersion":" "}'),
    /unsupported payload/,
  );
});
