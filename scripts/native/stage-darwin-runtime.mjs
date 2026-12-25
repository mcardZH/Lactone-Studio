#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
  developmentNative,
  developmentXtb,
  currentRuntimeEnvironment,
} = require("../../desktop/current-runtime.cjs");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_APP_PATH = path.resolve(__dirname, "../..");

export const CANONICAL_LOCKED_PREFIX = "/opt/ester-studio-locked-runtime";

export const REQUIRED_SCIENTIFIC_MODULES = Object.freeze([
  "rdkit",
  "ase",
  "spglib",
  "tblite",
  "scipy",
]);

export const DEFAULT_PROBE_MODULES = REQUIRED_SCIENTIFIC_MODULES;

export const STDLIB_TOP_EXCLUDES = new Set([
  "__pycache__",
  "config-3.12-darwin",
  "ensurepip",
  "idlelib",
  "lib2to3",
  "pydoc_data",
  "site-packages",
  "test",
  "tkinter",
  "turtledemo",
]);

export const ALLOWED_SITE_PACKAGES_TOP_ENTRIES = new Set([
  "README.txt",
  "_cffi_backend.cpython-312-darwin.so",
  "_distutils_hack",
  "ase",
  "ase-3.29.0.dist-info",
  "cairo",
  "cffi",
  "cffi-2.1.1.dist-info",
  "charset_normalizer",
  "charset_normalizer-3.5.1.dist-info",
  "dateutil",
  "importlib_resources",
  "importlib_resources-7.1.0.dist-info",
  "munkres-1.1.4-py3.9.egg-info",
  "munkres.py",
  "numpy",
  "numpy-2.5.4.dist-info",
  "packaging",
  "packaging-26.3.dist-info",
  "pycairo-1.29.2.dist-info",
  "pycparser",
  "pycparser-3.12.dist-info",
  "pylab.py",
  "python_dateutil-4.0.0.dist-info",
  "rdkit",
  "rdkit-2026.9.1.dist-info",
  "rlPyCairo",
  "rlpycairo-0.4.0.dist-info",
  "scipy",
  "scipy-1.18.1.dist-info",
  "spglib",
  "spglib-2.8.0.dist-info",
  "tblite",
  "tblite-0.8.0.dist-info",
  "threadpoolctl-3.7.0.dist-info",
  "threadpoolctl.py",
  "typing_extensions-4.16.0.dist-info",
  "typing_extensions.py",
  "unicodedata2-18.0.0.dist-info",
  "unicodedata2.cpython-312-darwin.so",
  "zipp",
  "zipp-4.1.2.dist-info",
]);

export const ALLOWED_SITE_PACKAGES_DIST_INFO_PREFIXES = Object.freeze([
  "ase",
  "cffi",
  "charset_normalizer",
  "importlib_resources",
  "munkres",
  "numpy",
  "packaging",
  "pycairo",
  "pycparser",
  "python_dateutil",
  "rdkit",
  "rlpycairo",
  "scipy",
  "spglib",
  "tblite",
  "threadpoolctl",
  "typing_extensions",
  "unicodedata2",
  "zipp",
]);

export function isAllowedSitePackagesTopEntry(name) {
  if (ALLOWED_SITE_PACKAGES_TOP_ENTRIES.has(name)) return true;
  const match = /^([A-Za-z0-9_.-]+?)-[0-9][A-Za-z0-9_.-]*\.(?:dist-info|egg-info)$/.exec(name);
  if (!match) return false;
  const normalizedPkg = match[1].toLowerCase().replace(/-/g, "_");
  return ALLOWED_SITE_PACKAGES_DIST_INFO_PREFIXES.includes(normalizedPkg);
}

export const EXPECTED_XTB_VERSION = "6.8.0";

export const OFFICIAL_DARWIN_XTB_ARCHIVES = Object.freeze({
  "darwin-arm64": Object.freeze({
    version: "6.8.0",
    filename: "xtb-6.8.0-macos-arm64-openblas.tar.xz",
    url: "https://github.com/grimme-lab/xtb/releases/download/v6.8.0/xtb-6.8.0-macos-arm64-openblas.tar.xz",
    sha256: "fdbbf60abdc3fdd8bde24bfecba2cb12d23ad4e1c59ba283037f0212ca4a3cc9",
    bytes: 13048200,
  }),
  "darwin-x64": Object.freeze({
    version: "6.8.0",
    filename: "xtb-6.8.0-macos-x86_64-openblas.tar.xz",
    url: "https://github.com/grimme-lab/xtb/releases/download/v6.8.0/xtb-6.8.0-macos-x86_64-openblas.tar.xz",
    sha256: "247c9a58e3c01174dbd4cf905c708b6bf9ed24abcd2cb58b49022951f8ea01d9",
    bytes: 16758012,
  }),
});

export const TOOLCHAIN_DYLIB_PREFIXES = Object.freeze([
  "libpython",
  "libintl",
  "libiconv",
  "libffi",
  "liblzma",
  "libz",
  "libbz2",
  "libsqlite3",
  "libcrypto",
  "libssl",
  "libncurses",
  "libreadline",
  "libtinfo",
  "libexpat",
  "libmpdec",
]);

export const XTB_REQUIRED_DYLIBS = Object.freeze([
  "libblas.3.dylib",
  "liblapack.3.dylib",
  "libopenblas.0.dylib",
  "libgfortran.5.dylib",
  "libomp.dylib",
  "libquadmath.0.dylib",
  "libgcc_s.1.1.dylib",
]);

export const XTB_REQUIRED_PARAMS = Object.freeze([
  ".param_gfnff.xtb",
  "param_gfn0-xtb.txt",
  "param_gfn1-xtb.txt",
  "param_gfn2-xtb.txt",
]);

export const XTB_OPTIONAL_PARAMS = Object.freeze([
  "param_gfn1-si-xtb.txt",
  "param_ipea-xtb.txt",
]);

export function readEmbeddedXtbVersion(xtbBinPath) {
  if (!xtbBinPath || !fs.existsSync(xtbBinPath)) return null;
  const rawLatin1 = fs.readFileSync(xtbBinPath).toString("latin1");
  const match = /xtb version(?:\x00+|\s*|":\s*")(\d+\.\d+\.\d+(?:pre)?)/i.exec(rawLatin1);
  return match ? match[1] : null;
}

export const CANONICAL_RDPATHS_PY = [
  "import os",
  "# unset so to trigger exceptions and track use: RDBaseDir=os.environ['RDBASE']",
  "RDCodeDir=os.path.dirname(os.path.abspath(__file__))",
  "# not really hard-coded alternative RDCodeDir=os.path.dirname(__file__)",
  "_share = os.path.join(RDCodeDir, 'share', 'RDKit')",
  "RDDataDir=os.path.join(_share,'Data')",
  "RDDocsDir=os.path.join(_share,'Docs')",
  "RDProjDir=os.path.join(_share,'Projects')",
  "RDContribDir=os.path.join(_share,'Contrib')",
  "",
].join("\n");

const machORelocationCache = new Map();

function normalizeRel(p) {
  return p.split(path.sep).join("/");
}

function sha256Buffer(buf) {
  return {
    bytes: buf.length,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
  };
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

export function readMachOCpuTypes(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, header, 0, 64, 0);
    if (bytesRead < 8) return [];
    const magicBE = header.readUInt32BE(0);
    const magicLE = header.readUInt32LE(0);
    if (magicLE === 0xfeedfacf) {
      return [header.readUInt32LE(4)];
    }
    if (magicBE === 0xfeedfacf) {
      return [header.readUInt32BE(4)];
    }
    if (magicBE === 0xcafebabe && bytesRead >= 8) {
      const nfat = header.readUInt32BE(4);
      const types = [];
      for (let i = 0; i < Math.min(nfat, 8); i += 1) {
        const offset = 8 + i * 20;
        if (offset + 4 <= bytesRead) {
          types.push(header.readUInt32BE(offset));
        }
      }
      return types;
    }
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyMachOArchitecture(filePath, platformId) {
  if (platformId !== "darwin-arm64" && platformId !== "darwin-x64") {
    throw new Error(`STAGE_PLATFORM_UNSUPPORTED: Unsupported Darwin platformId ${platformId}`);
  }
  const expectedCpuType = platformId === "darwin-arm64" ? CPU_TYPE_ARM64 : CPU_TYPE_X86_64;
  const cpuTypes = readMachOCpuTypes(filePath);
  if (!cpuTypes.includes(expectedCpuType)) {
    throw new Error(
      `STAGE_ARCH_MISMATCH: Binary ${filePath} has Mach-O cpuTypes [${cpuTypes
        .map((x) => `0x${x.toString(16)}`)
        .join(", ")}], which does not match target platform ${platformId}`
    );
  }
}

export function verifyTreeMachOArchitectures(rootDir, platformId) {
  if (!fs.existsSync(rootDir)) return;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isDirectory()) {
        stack.push(fullPath);
      } else if (
        lstat.isFile() &&
        (readMachOCpuTypes(fullPath).length > 0 ||
          entry.name.endsWith(".dylib") ||
          entry.name.endsWith(".so"))
      ) {
        verifyMachOArchitecture(fullPath, platformId);
      }
    }
  }
}

export function makeDirectoryTreeWritable(rootDir) {
  if (!fs.existsSync(rootDir)) return;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    try {
      const st = fs.lstatSync(dir);
      if (st.isDirectory()) {
        fs.chmodSync(dir, st.mode | 0o200);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const childStat = fs.lstatSync(full);
          if (childStat.isDirectory()) {
            stack.push(full);
          } else if (childStat.isFile()) {
            fs.chmodSync(full, childStat.mode | 0o200);
          }
        }
      } else if (st.isFile()) {
        fs.chmodSync(dir, st.mode | 0o200);
      }
    } catch {
      // ignore
    }
  }
}

export function lockDirectoryTreeReadOnly(rootDir, { keepRootWritable = false } = {}) {
  if (!fs.existsSync(rootDir)) return;
  const resolvedRoot = path.resolve(rootDir);
  const dirs = [];
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    dirs.push(dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        fs.chmodSync(full, st.mode & ~0o222);
      }
    }
  }
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const dirPath = dirs[i];
    const st = fs.lstatSync(dirPath);
    if (keepRootWritable && dirPath === resolvedRoot) {
      fs.chmodSync(dirPath, (st.mode & ~0o022) | 0o200);
    } else {
      fs.chmodSync(dirPath, st.mode & ~0o222);
    }
  }
}

export function verifyTreeReadOnly(rootDir, { allowWritableRoot = false } = {}) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`STAGE_READONLY_FAILED: Directory does not exist: ${rootDir}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    const st = fs.lstatSync(current);
    const disallowedMask = allowWritableRoot && current === resolvedRoot ? 0o022 : 0o222;
    if ((st.mode & disallowedMask) !== 0) {
      throw new Error(`STAGE_READONLY_FAILED: Path remains writable: ${current}`);
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
    }
  }
}

function isPrefixBoundaryChar(ch) {
  return (
    ch === undefined ||
    ch === "/" ||
    ch === "\0" ||
    ch === "=" ||
    ch === ":" ||
    ch === ";" ||
    ch === "'" ||
    ch === '"' ||
    ch === "," ||
    ch === ")" ||
    ch === "]" ||
    ch === "}" ||
    ch === ">" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r"
  );
}

export function hasResidualPrefixInString(str, oldPrefix, newPrefix = CANONICAL_LOCKED_PREFIX) {
  if (!oldPrefix || oldPrefix === newPrefix) return false;
  let idx = 0;
  while ((idx = str.indexOf(oldPrefix, idx)) !== -1) {
    if (
      newPrefix &&
      str.startsWith(newPrefix, idx) &&
      isPrefixBoundaryChar(str[idx + newPrefix.length])
    ) {
      idx += newPrefix.length;
      continue;
    }
    const nextCh = str[idx + oldPrefix.length];
    if (isPrefixBoundaryChar(nextCh)) {
      return true;
    }
    idx += oldPrefix.length;
  }
  return false;
}

export function replacePrefixInString(str, oldPrefix, newPrefix = CANONICAL_LOCKED_PREFIX) {
  if (!oldPrefix || oldPrefix === newPrefix) return str;
  let out = "";
  let cursor = 0;
  while (cursor < str.length) {
    const idx = str.indexOf(oldPrefix, cursor);
    if (idx === -1) {
      out += str.slice(cursor);
      break;
    }
    if (
      newPrefix &&
      str.startsWith(newPrefix, idx) &&
      isPrefixBoundaryChar(str[idx + newPrefix.length])
    ) {
      out += str.slice(cursor, idx + newPrefix.length);
      cursor = idx + newPrefix.length;
      continue;
    }
    const nextCh = str[idx + oldPrefix.length];
    if (isPrefixBoundaryChar(nextCh)) {
      out += str.slice(cursor, idx) + newPrefix;
      cursor = idx + oldPrefix.length;
    } else {
      out += str.slice(cursor, idx + oldPrefix.length);
      cursor = idx + oldPrefix.length;
    }
  }
  return out;
}

export function hasResidualPrefixInBuffer(buf, oldPrefix, newPrefix = CANONICAL_LOCKED_PREFIX) {
  if (!oldPrefix || oldPrefix === newPrefix) return false;
  const oldBuf = Buffer.from(oldPrefix, "utf8");
  let pos = 0;
  while ((pos = buf.indexOf(oldBuf, pos)) !== -1) {
    let strStart = pos;
    while (strStart > 0 && buf[strStart - 1] !== 0) strStart -= 1;
    let strEnd = pos;
    while (strEnd < buf.length && buf[strEnd] !== 0) strEnd += 1;
    const origStr = buf.subarray(strStart, strEnd).toString("utf8");
    if (hasResidualPrefixInString(origStr, oldPrefix, newPrefix)) {
      return true;
    }
    pos = Math.max(strEnd, pos + oldBuf.length);
  }
  return false;
}

const DYLIB_AND_RPATH_LC_CMDS = new Set([
  0x0c, // LC_LOAD_DYLIB
  0x0d, // LC_ID_DYLIB
  0x18,
  0x80000018, // LC_LOAD_WEAK_DYLIB
  0x1c,
  0x8000001c, // LC_RPATH
  0x1f,
  0x8000001f, // LC_REEXPORT_DYLIB
  0x20, // LC_LAZY_LOAD_DYLIB
  0x23,
  0x80000023, // LC_LOAD_UPWARD_DYLIB
]);

function parseMachOSliceBounds(buf, sliceOff, sliceEnd, lcSlots, sections, symbolOffsets) {
  if (sliceOff + 32 > sliceEnd || buf.readUInt32LE(sliceOff) !== 0xfeedfacf) {
    return false;
  }
  const ncmds = buf.readUInt32LE(sliceOff + 16);
  const sizeofcmds = buf.readUInt32LE(sliceOff + 20);
  const cmdsEnd = Math.min(sliceEnd, sliceOff + 32 + sizeofcmds);
  const sliceSections = [];
  const symtabs = [];

  let cmdOff = sliceOff + 32;
  for (let i = 0; i < ncmds && cmdOff + 8 <= cmdsEnd; i += 1) {
    const cmd = buf.readUInt32LE(cmdOff);
    const cmdsize = buf.readUInt32LE(cmdOff + 4);
    if (cmdsize < 8 || cmdOff + cmdsize > cmdsEnd) break;

    if (DYLIB_AND_RPATH_LC_CMDS.has(cmd) && cmdsize >= 16) {
      const strOff = buf.readUInt32LE(cmdOff + 8);
      if (strOff >= 12 && strOff < cmdsize) {
        lcSlots.push({ start: cmdOff + strOff, end: cmdOff + cmdsize });
      }
    } else if (cmd === 0x19 && cmdsize >= 72) {
      // LC_SEGMENT_64
      const nsects = buf.readUInt32LE(cmdOff + 64);
      let sectOff = cmdOff + 72;
      for (let s = 0; s < nsects && sectOff + 80 <= cmdOff + cmdsize; s += 1) {
        const sectname = buf
          .subarray(sectOff, sectOff + 16)
          .toString("utf8")
          .replace(/\0.*$/, "");
        const segname = buf
          .subarray(sectOff + 16, sectOff + 32)
          .toString("utf8")
          .replace(/\0.*$/, "");
        const addr = buf.readBigUInt64LE(sectOff + 32);
        const size = Number(buf.readBigUInt64LE(sectOff + 40));
        const fileoff = sliceOff + buf.readUInt32LE(sectOff + 48);
        const flags = buf.readUInt32LE(sectOff + 64);
        const sectRecord = {
          segname,
          sectname,
          addr,
          start: fileoff,
          end: Math.min(sliceEnd, fileoff + size),
          flags,
        };
        sliceSections.push(sectRecord);
        sections.push(sectRecord);
        sectOff += 80;
      }
    } else if (cmd === 0x02 && cmdsize >= 24) {
      // LC_SYMTAB
      const symoff = sliceOff + buf.readUInt32LE(cmdOff + 8);
      const nsyms = buf.readUInt32LE(cmdOff + 12);
      symtabs.push({ symoff, nsyms });
    }
    cmdOff += cmdsize;
  }

  for (const { symoff, nsyms } of symtabs) {
    for (let s = 0; s < nsyms; s += 1) {
      const entryOff = symoff + s * 16;
      if (entryOff + 16 > sliceEnd) break;
      const nType = buf.readUInt8(entryOff + 4);
      const nSect = buf.readUInt8(entryOff + 5);
      const nValue = buf.readBigUInt64LE(entryOff + 8);
      if ((nType & 0x0e) === 0x0e && nSect >= 1 && nSect <= sliceSections.length) {
        const sect = sliceSections[nSect - 1];
        if (nValue >= sect.addr) {
          const rel = Number(nValue - sect.addr);
          if (rel >= 0 && sect.start + rel <= sect.end) {
            symbolOffsets.push(sect.start + rel);
          }
        }
      }
    }
  }
  return true;
}

function parseMachOStructuralBounds(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  const magicLE = buf.readUInt32LE(0);
  const magicBE = buf.readUInt32BE(0);
  const lcSlots = [];
  const sections = [];
  const symbolOffsets = [];

  if (magicLE === 0xfeedfacf) {
    parseMachOSliceBounds(buf, 0, buf.length, lcSlots, sections, symbolOffsets);
    symbolOffsets.sort((a, b) => a - b);
    return { lcSlots, sections, symbolOffsets };
  }
  if (magicBE === 0xcafebabe) {
    const nfat = buf.readUInt32BE(4);
    let anySlice = false;
    for (let i = 0; i < Math.min(nfat, 8); i += 1) {
      const archOff = 8 + i * 20;
      if (archOff + 20 > buf.length) break;
      const sliceOff = buf.readUInt32BE(archOff + 8);
      const sliceSize = buf.readUInt32BE(archOff + 12);
      const sliceEnd = Math.min(buf.length, sliceOff + sliceSize);
      if (parseMachOSliceBounds(buf, sliceOff, sliceEnd, lcSlots, sections, symbolOffsets)) {
        anySlice = true;
      }
    }
    if (anySlice) {
      symbolOffsets.sort((a, b) => a - b);
      return { lcSlots, sections, symbolOffsets };
    }
  }
  return null;
}

export function replaceMachOPrefixSlots(buf, oldPrefixes, newPrefix, filePath = "<buffer>") {
  let modified = false;
  const machOBounds = parseMachOStructuralBounds(buf);

  for (const oldPrefix of oldPrefixes) {
    if (!oldPrefix || oldPrefix === newPrefix) continue;
    const oldBuf = Buffer.from(oldPrefix, "utf8");
    let pos = 0;
    while ((pos = buf.indexOf(oldBuf, pos)) !== -1) {
      let strStart = pos;
      while (strStart > 0 && buf[strStart - 1] !== 0) strStart -= 1;
      let strEnd = pos;
      while (strEnd < buf.length && buf[strEnd] !== 0) strEnd += 1;
      let nulEnd = strEnd;
      while (nulEnd < buf.length && buf[nulEnd] === 0) nulEnd += 1;

      let maxSlotEnd = nulEnd;
      let inLoadCommand = false;
      if (machOBounds) {
        const lc = machOBounds.lcSlots.find((s) => pos >= s.start && strEnd <= s.end);
        if (lc) {
          inLoadCommand = true;
          strStart = Math.max(strStart, lc.start);
          maxSlotEnd = Math.min(nulEnd, lc.end);
        } else {
          const sect = machOBounds.sections.find((s) => pos >= s.start && strEnd <= s.end);
          const isExecutableSection =
            sect && ((sect.flags & 0x80000000) !== 0 || sect.sectname === "__text");
          if (!sect || isExecutableSection) {
            throw new Error(
              `STAGE_RELOCATION_FAILED: Refusing to relocate prefix '${oldPrefix}' outside Mach-O load commands or data/const sections in ${filePath} (offset ${pos})`
            );
          }
          strStart = Math.max(strStart, sect.start);
          maxSlotEnd = Math.min(nulEnd, sect.end);
          for (const symOff of machOBounds.symbolOffsets) {
            if (symOff > strStart && symOff <= pos) {
              strStart = symOff;
            } else if (symOff >= strEnd && symOff < maxSlotEnd) {
              maxSlotEnd = symOff;
              break;
            }
          }
        }
      }

      const origStr = buf.subarray(strStart, strEnd).toString("utf8");
      if (!hasResidualPrefixInString(origStr, oldPrefix, newPrefix)) {
        pos = Math.max(strEnd, pos + oldBuf.length);
        continue;
      }
      const newStr = replacePrefixInString(origStr, oldPrefix, newPrefix);
      const newStrBuf = Buffer.from(newStr, "utf8");
      const origLen = strEnd - strStart;
      const isExpanding = newStrBuf.length > origLen;

      const boundedSlotLen = maxSlotEnd - strStart;
      const boundedNulCount = maxSlotEnd - strEnd;
      if (isExpanding && !inLoadCommand && (boundedSlotLen < 256 || boundedNulCount < 64)) {
        throw new Error(
          `STAGE_RELOCATION_FAILED: Refusing to expand prefix '${oldPrefix}' to '${newPrefix}' in non-placeholder slot (${boundedSlotLen} bytes, ${boundedNulCount} trailing NULs) in ${filePath}`
        );
      }
      if (newStrBuf.length >= boundedSlotLen) {
        throw new Error(
          `STAGE_RELOCATION_FAILED: Mach-O string slot (${boundedSlotLen} bytes) in ${filePath} is too short to relocate prefix '${oldPrefix}' to '${newPrefix}' (${newStrBuf.length + 1} bytes required)`
        );
      }

      const clearEnd = Math.min(maxSlotEnd, Math.max(strEnd, strStart + newStrBuf.length + 1));
      buf.fill(0, strStart, clearEnd);
      newStrBuf.copy(buf, strStart);
      modified = true;
      pos = maxSlotEnd;
    }
  }
  return modified;
}

export function relocateMachOBinary(filePath, oldPrefixes, newPrefix = CANONICAL_LOCKED_PREFIX) {
  const validPrefixes = [...new Set(oldPrefixes.filter((p) => p && p !== newPrefix))].sort(
    (a, b) => b.length - a.length
  );
  if (validPrefixes.length === 0) return;

  const initialBuf = fs.readFileSync(filePath);
  const hasMatch = validPrefixes.some((p) => hasResidualPrefixInBuffer(initialBuf, p, newPrefix));
  if (!hasMatch) return;

  const st = fs.lstatSync(filePath);
  fs.chmodSync(filePath, st.mode | 0o200);

  try {
    execFileSync("codesign", ["--remove-signature", filePath], { stdio: "ignore" });
  } catch {
    // ignore if unsigned
  }

  const unsignedBuf = fs.readFileSync(filePath);
  replaceMachOPrefixSlots(unsignedBuf, validPrefixes, newPrefix, filePath);
  for (const p of validPrefixes) {
    if (hasResidualPrefixInBuffer(unsignedBuf, p, newPrefix)) {
      throw new Error(
        `STAGE_RELOCATION_FAILED: Residual prefix '${p}' remained in Mach-O binary ${filePath}`
      );
    }
  }
  const unsignedHash = crypto.createHash("sha256").update(unsignedBuf).digest("hex");

  const cachedSigned = machORelocationCache.get(unsignedHash);
  if (cachedSigned) {
    fs.writeFileSync(filePath, cachedSigned);
    fs.chmodSync(filePath, st.mode);
    return;
  }

  fs.writeFileSync(filePath, unsignedBuf);
  execFileSync("codesign", ["-s", "-", "-f", "-i", "ester-studio-runtime", filePath], {
    stdio: "ignore",
  });
  const signedBuf = fs.readFileSync(filePath);
  if (machORelocationCache.size >= 256) machORelocationCache.clear();
  machORelocationCache.set(unsignedHash, signedBuf);
  fs.chmodSync(filePath, st.mode);
}

export function relocateTreePrefixes(rootDir, oldPrefixes, newPrefix = CANONICAL_LOCKED_PREFIX) {
  if (!fs.existsSync(rootDir)) return;
  const validPrefixes = [...new Set(oldPrefixes.filter((p) => p && p !== newPrefix))].sort(
    (a, b) => b.length - a.length
  );
  if (validPrefixes.length === 0) return;

  const walk = (dir) => {
    if (typeof activeSignalCheck === "function") activeSignalCheck();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isDirectory()) {
        walk(fullPath);
      } else if (lstat.isFile()) {
        if (readMachOCpuTypes(fullPath).length > 0) {
          relocateMachOBinary(fullPath, validPrefixes, newPrefix);
        } else {
          const buf = fs.readFileSync(fullPath);
          const hasMatch = validPrefixes.some((p) => hasResidualPrefixInBuffer(buf, p, newPrefix));
          if (hasMatch && !buf.includes(0)) {
            let text = buf.toString("utf8");
            for (const p of validPrefixes) {
              text = replacePrefixInString(text, p, newPrefix);
            }
            fs.chmodSync(fullPath, lstat.mode | 0o200);
            fs.writeFileSync(fullPath, text, "utf8");
            fs.chmodSync(fullPath, lstat.mode);
          }
        }
      }
    }
  };
  walk(rootDir);
}

export function cleanBytecodeAndSymlinks(rootDir) {
  if (!fs.existsSync(rootDir)) return;
  makeDirectoryTreeWritable(rootDir);
  const walk = (dir) => {
    if (typeof activeSignalCheck === "function") activeSignalCheck();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        const realTarget = fs.realpathSync(fullPath);
        const targetStat = fs.statSync(realTarget);
        fs.unlinkSync(fullPath);
        if (targetStat.isFile()) {
          fs.copyFileSync(realTarget, fullPath);
          fs.chmodSync(fullPath, targetStat.mode);
        }
        continue;
      }
      if (lstat.isDirectory()) {
        if (entry.name === "__pycache__" || entry.name === "test" || entry.name === "tests") {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
          walk(fullPath);
        }
      } else if (
        lstat.isFile() &&
        (entry.name.endsWith(".pyc") ||
          entry.name.endsWith(".pyo") ||
          entry.name.endsWith(".pth") ||
          entry.name.endsWith(".orig") ||
          entry.name.endsWith(".a") ||
          entry.name === "CTestTestfile.cmake")
      ) {
        fs.unlinkSync(fullPath);
      }
    }
  };
  walk(rootDir);
}

function compareCodepointStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildInventoryFiles(rootDir, contentDirectories = ["python"]) {
  const files = [];
  for (const contentDir of contentDirectories) {
    const absDir = path.join(rootDir, contentDir);
    if (!fs.existsSync(absDir)) continue;
    const stack = [absDir];
    while (stack.length > 0) {
      if (typeof activeSignalCheck === "function") activeSignalCheck();
      const current = stack.pop();
      const entries = fs
        .readdirSync(current, { withFileTypes: true })
        .sort((a, b) => compareCodepointStrings(a.name, b.name));
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        const lstat = fs.lstatSync(fullPath);
        if (lstat.isDirectory()) {
          stack.push(fullPath);
        } else if (lstat.isFile()) {
          const { bytes, sha256 } = sha256File(fullPath);
          files.push({
            path: normalizeRel(path.relative(rootDir, fullPath)),
            bytes,
            sha256,
          });
        }
      }
    }
  }
  files.sort((a, b) => compareCodepointStrings(a.path, b.path));
  return files;
}

export function resolveDarwinXtbSource({
  condaPrefix = null,
  platformId = `darwin-${process.arch}`,
  appPath = DEFAULT_APP_PATH,
  xtbPrefix = null,
  xtbArchive = null,
  expectedXtbVersion = EXPECTED_XTB_VERSION,
  env = process.env,
} = {}) {
  const resolvedAppPath = path.resolve(appPath);
  const officialSpec = OFFICIAL_DARWIN_XTB_ARCHIVES[platformId];
  let archivePath = xtbArchive ? path.resolve(xtbArchive) : null;
  let sourcePrefix = xtbPrefix ? path.resolve(xtbPrefix) : null;

  if (!archivePath && !sourcePrefix && condaPrefix) {
    const resolvedConda = path.resolve(condaPrefix);
    const condaXtbBin = path.join(resolvedConda, "bin", "xtb");
    const embeddedVer = readEmbeddedXtbVersion(condaXtbBin);
    const needsFallbackArchive =
      expectedXtbVersion === EXPECTED_XTB_VERSION &&
      (!fs.existsSync(condaXtbBin) ||
        (embeddedVer !== null && embeddedVer !== EXPECTED_XTB_VERSION));
    if (needsFallbackArchive && officialSpec) {
      const envArchive = env.SCIYUE_XTB_ARCHIVE ? path.resolve(env.SCIYUE_XTB_ARCHIVE) : null;
      const cachedArchive = path.join(resolvedAppPath, ".cache", "upstream", officialSpec.filename);
      if (envArchive && fs.existsSync(envArchive)) {
        archivePath = envArchive;
      } else if (fs.existsSync(cachedArchive)) {
        archivePath = cachedArchive;
      }
    }
    if (!archivePath) {
      sourcePrefix = resolvedConda;
    }
  }

  if (archivePath) {
    if (!fs.existsSync(archivePath)) {
      throw new Error(`STAGE_XTB_MISSING: xTB archive does not exist: ${archivePath}`);
    }
    if (officialSpec && (!expectedXtbVersion || expectedXtbVersion === officialSpec.version)) {
      const actualSha = sha256File(archivePath).sha256;
      if (actualSha !== officialSpec.sha256) {
        throw new Error(
          `STAGE_XTB_ARCHIVE_HASH_MISMATCH: Expected SHA-256 ${officialSpec.sha256} for ${archivePath}, got ${actualSha}`
        );
      }
    }
    const extractRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "es-xtb-archive-"));
    try {
      execFileSync(
        "/usr/bin/tar",
        ["-xJf", archivePath, "-C", extractRoot, "stage/bin/xtb", "stage/share/xtb"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
    } catch (err) {
      fs.rmSync(extractRoot, { recursive: true, force: true });
      const stderr = err.stderr ? String(err.stderr).trim() : err.message;
      throw new Error(`STAGE_XTB_ARCHIVE_EXTRACT_FAILED: Failed to unpack ${archivePath}: ${stderr}`);
    }
    const extractedStage = path.join(extractRoot, "stage");
    return {
      xtbPrefix: extractedStage,
      fromArchive: true,
      cleanup: () => fs.rmSync(extractRoot, { recursive: true, force: true }),
    };
  }

  if (!sourcePrefix) {
    return null;
  }
  return {
    xtbPrefix: sourcePrefix,
    fromArchive: false,
    cleanup: () => {},
  };
}

function stageXtbFromSource(sourcePrefix, runtimeXtbDir, { expectedXtbVersion, fallbackLibDir, copyFlag }) {
  const srcXtbBin = path.join(sourcePrefix, "bin", "xtb");
  const srcXtbShare = path.join(sourcePrefix, "share", "xtb");
  if (!fs.existsSync(srcXtbBin) || !fs.existsSync(srcXtbShare)) {
    throw new Error(
      `STAGE_XTB_MISSING: Expected xtb binary and share/xtb parameters in ${sourcePrefix}`
    );
  }
  const dstXtbBin = path.join(runtimeXtbDir, "bin", "xtb");
  fs.mkdirSync(path.dirname(dstXtbBin), { recursive: true });
  fs.copyFileSync(fs.realpathSync(srcXtbBin), dstXtbBin, copyFlag);
  fs.chmodSync(dstXtbBin, 0o755);

  const srcLibDir = fs.existsSync(path.join(sourcePrefix, "lib"))
    ? path.join(sourcePrefix, "lib")
    : fallbackLibDir;
  if (expectedXtbVersion !== "6.8.0" && srcLibDir) {
    const dstXtbLib = path.join(runtimeXtbDir, "lib");
    let copiedAnyDylib = false;
    for (const dylibName of XTB_REQUIRED_DYLIBS) {
      const srcDylib = path.join(srcLibDir, dylibName);
      if (!fs.existsSync(srcDylib)) continue;
      if (!copiedAnyDylib) {
        fs.mkdirSync(dstXtbLib, { recursive: true });
        copiedAnyDylib = true;
      }
      fs.copyFileSync(fs.realpathSync(srcDylib), path.join(dstXtbLib, dylibName), copyFlag);
    }
  }

  const dstXtbShare = path.join(runtimeXtbDir, "share", "xtb");
  fs.mkdirSync(dstXtbShare, { recursive: true });
  for (const paramName of XTB_REQUIRED_PARAMS) {
    const srcParam = path.join(srcXtbShare, paramName);
    if (!fs.existsSync(srcParam)) {
      throw new Error(`STAGE_XTB_PARAM_MISSING: Missing ${srcParam}`);
    }
    fs.copyFileSync(fs.realpathSync(srcParam), path.join(dstXtbShare, paramName), copyFlag);
  }
  for (const optParam of XTB_OPTIONAL_PARAMS) {
    const srcParam = path.join(srcXtbShare, optParam);
    if (fs.existsSync(srcParam)) {
      fs.copyFileSync(fs.realpathSync(srcParam), path.join(dstXtbShare, optParam), copyFlag);
    }
  }
}

export function stageFromCondaPrefix(
  condaPrefix,
  toolchainPythonDir,
  runtimePythonDir,
  runtimeXtbDir,
  options = {}
) {
  const resolvedPrefix = path.resolve(condaPrefix);
  if (!fs.existsSync(resolvedPrefix)) {
    throw new Error(`STAGE_SOURCE_MISSING: Conda prefix does not exist: ${resolvedPrefix}`);
  }
  const realPrefix = fs.realpathSync(resolvedPrefix);
  const prefixesToRelocate = [resolvedPrefix, realPrefix, "/opt/anaconda3/envs/ester-studio"];
  const copyFlag = fs.constants.COPYFILE_FICLONE || 0;
  const expectedXtbVersion =
    options.expectedXtbVersion === undefined ? EXPECTED_XTB_VERSION : options.expectedXtbVersion;

  makeDirectoryTreeWritable(toolchainPythonDir);
  makeDirectoryTreeWritable(runtimePythonDir);
  makeDirectoryTreeWritable(runtimeXtbDir);
  fs.rmSync(toolchainPythonDir, { recursive: true, force: true });
  fs.rmSync(runtimePythonDir, { recursive: true, force: true });
  fs.rmSync(runtimeXtbDir, { recursive: true, force: true });

  const srcBinPythonPath = path.join(resolvedPrefix, "bin", "python3");
  if (!fs.existsSync(srcBinPythonPath)) {
    throw new Error(`STAGE_PYTHON_MISSING: ${srcBinPythonPath} does not exist`);
  }
  const srcBinPython = fs.realpathSync(srcBinPythonPath);
  const dstBinPython = path.join(toolchainPythonDir, "bin", "python3");
  fs.mkdirSync(path.dirname(dstBinPython), { recursive: true });
  fs.copyFileSync(srcBinPython, dstBinPython, copyFlag);
  fs.chmodSync(dstBinPython, 0o755);

  const srcLibDir = path.join(resolvedPrefix, "lib");
  if (!fs.existsSync(srcLibDir)) {
    throw new Error(`STAGE_LIB_MISSING: ${srcLibDir} does not exist`);
  }
  for (const entry of fs.readdirSync(srcLibDir, { withFileTypes: true })) {
    if (entry.name.endsWith(".dylib")) {
      const realDylib = fs.realpathSync(path.join(srcLibDir, entry.name));
      const dstRtDylib = path.join(runtimePythonDir, "lib", entry.name);
      fs.mkdirSync(path.dirname(dstRtDylib), { recursive: true });
      fs.copyFileSync(realDylib, dstRtDylib, copyFlag);

      if (TOOLCHAIN_DYLIB_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) {
        const dstTcDylib = path.join(toolchainPythonDir, "lib", entry.name);
        fs.mkdirSync(path.dirname(dstTcDylib), { recursive: true });
        fs.copyFileSync(realDylib, dstTcDylib, copyFlag);
      }
    }
  }

  const srcPyStdlib = path.join(resolvedPrefix, "lib", "python3.12");
  const dstPyStdlib = path.join(toolchainPythonDir, "lib", "python3.12");
  if (!fs.existsSync(srcPyStdlib)) {
    throw new Error(`STAGE_STDLIB_MISSING: ${srcPyStdlib} does not exist`);
  }
  const copyStdlib = (srcDir, dstDir, isTop = false) => {
    if (typeof activeSignalCheck === "function") activeSignalCheck();
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (isTop && STDLIB_TOP_EXCLUDES.has(entry.name)) continue;
      if (entry.name === "__pycache__" || entry.name === "test" || entry.name === "tests") continue;
      const srcFull = path.join(srcDir, entry.name);
      const dstFull = path.join(dstDir, entry.name);
      const realFull = fs.realpathSync(srcFull);
      const st = fs.statSync(realFull);
      if (st.isDirectory()) {
        copyStdlib(realFull, dstFull, false);
      } else if (
        st.isFile() &&
        !entry.name.endsWith(".pyc") &&
        !entry.name.endsWith(".pyo") &&
        !entry.name.endsWith(".orig") &&
        !entry.name.endsWith(".a") &&
        entry.name !== "CTestTestfile.cmake"
      ) {
        fs.copyFileSync(realFull, dstFull, copyFlag);
        fs.chmodSync(dstFull, st.mode);
      }
    }
  };
  copyStdlib(srcPyStdlib, dstPyStdlib, true);

  const srcSitePackages = path.join(srcPyStdlib, "site-packages");
  const dstSitePackages = path.join(runtimePythonDir, "lib", "python3.12", "site-packages");
  if (!fs.existsSync(srcSitePackages)) {
    throw new Error(`STAGE_SITE_PACKAGES_MISSING: ${srcSitePackages} does not exist`);
  }
  const copySitePackages = (srcDir, dstDir, isTop = false) => {
    if (typeof activeSignalCheck === "function") activeSignalCheck();
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (isTop && !isAllowedSitePackagesTopEntry(entry.name)) continue;
      if (entry.name === "__pycache__" || entry.name === "test" || entry.name === "tests") continue;
      if (entry.name.endsWith(".pth") || entry.name.endsWith(".orig")) continue;
      if (entry.name === "CTestTestfile.cmake") continue;
      const srcFull = path.join(srcDir, entry.name);
      const dstFull = path.join(dstDir, entry.name);
      const realFull = fs.realpathSync(srcFull);
      const st = fs.statSync(realFull);
      if (st.isDirectory()) {
        copySitePackages(realFull, dstFull, false);
      } else if (
        st.isFile() &&
        !entry.name.endsWith(".pyc") &&
        !entry.name.endsWith(".pyo") &&
        !entry.name.endsWith(".a")
      ) {
        fs.copyFileSync(realFull, dstFull, copyFlag);
        fs.chmodSync(dstFull, st.mode);
      }
    }
  };
  copySitePackages(srcSitePackages, dstSitePackages, true);

  // Stage RDKit share/RDKit/Data into site-packages/rdkit/share/RDKit and write relative RDPaths.py
  const dstRdkitDir = path.join(dstSitePackages, "rdkit");
  if (!fs.existsSync(dstRdkitDir)) {
    throw new Error(`STAGE_RDKIT_MISSING: rdkit package not found in ${dstSitePackages}`);
  }
  const candidateRdkitShareDirs = [
    path.join(resolvedPrefix, "share", "RDKit"),
    path.join(dstRdkitDir, "share", "RDKit"),
  ];
  const srcRdkitShare = candidateRdkitShareDirs.find((d) =>
    fs.existsSync(path.join(d, "Data"))
  );
  if (!srcRdkitShare) {
    throw new Error(
      `STAGE_RDKIT_DATA_MISSING: Expected share/RDKit/Data in ${resolvedPrefix}`
    );
  }
  const dstRdkitShare = path.join(dstRdkitDir, "share", "RDKit");
  if (path.resolve(srcRdkitShare) !== path.resolve(dstRdkitShare)) {
    const copyTree = (srcDir, dstDir) => {
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const s = fs.realpathSync(path.join(srcDir, entry.name));
        const d = path.join(dstDir, entry.name);
        const st = fs.statSync(s);
        if (st.isDirectory()) {
          copyTree(s, d);
        } else if (st.isFile()) {
          fs.copyFileSync(s, d, copyFlag);
          fs.chmodSync(d, st.mode);
        }
      }
    };
    copyTree(path.join(srcRdkitShare, "Data"), path.join(dstRdkitShare, "Data"));
    for (const metaFile of ["README.md", "license.txt"]) {
      const sMeta = path.join(srcRdkitShare, metaFile);
      if (fs.existsSync(sMeta)) {
        fs.copyFileSync(fs.realpathSync(sMeta), path.join(dstRdkitShare, metaFile), copyFlag);
      }
    }
  }
  const rdPathsFile = path.join(dstRdkitDir, "RDPaths.py");
  if (fs.existsSync(rdPathsFile)) {
    fs.chmodSync(rdPathsFile, 0o644);
  }
  fs.writeFileSync(rdPathsFile, CANONICAL_RDPATHS_PY, "utf8");

  // 3. xTB runtime: bin/xtb, share/xtb/param* (plus lib/*.dylib for legacy < 6.8.0 bundles)
  const resolvedXtb = resolveDarwinXtbSource({
    condaPrefix: resolvedPrefix,
    platformId: options.platformId || `darwin-${process.arch}`,
    appPath: options.appPath || DEFAULT_APP_PATH,
    xtbPrefix: options.xtbPrefix || null,
    xtbArchive: options.xtbArchive || null,
    expectedXtbVersion,
  });
  try {
    stageXtbFromSource(resolvedXtb.xtbPrefix, runtimeXtbDir, {
      expectedXtbVersion,
      fallbackLibDir: srcLibDir,
      copyFlag,
    });
  } finally {
    resolvedXtb.cleanup();
  }

  cleanBytecodeAndSymlinks(toolchainPythonDir);
  cleanBytecodeAndSymlinks(runtimePythonDir);
  cleanBytecodeAndSymlinks(runtimeXtbDir);

  relocateTreePrefixes(toolchainPythonDir, prefixesToRelocate, CANONICAL_LOCKED_PREFIX);
  relocateTreePrefixes(runtimePythonDir, prefixesToRelocate, CANONICAL_LOCKED_PREFIX);
  relocateTreePrefixes(runtimeXtbDir, prefixesToRelocate, CANONICAL_LOCKED_PREFIX);
}

export function verifyStagedXtbRuntime(
  xtbDir,
  pythonBinPath,
  platformId,
  expectedVersion = EXPECTED_XTB_VERSION
) {
  const xtbBinPath = path.join(xtbDir, "bin", "xtb");
  if (!fs.existsSync(xtbBinPath)) {
    throw new Error(`STAGE_XTB_MISSING: ${xtbBinPath} does not exist`);
  }
  verifyMachOArchitecture(xtbBinPath, platformId);

  if (pythonBinPath && fs.existsSync(pythonBinPath)) {
    const pyHash = sha256File(pythonBinPath).sha256;
    const xtbHash = sha256File(xtbBinPath).sha256;
    if (pyHash === xtbHash) {
      throw new Error(
        "STAGE_XTB_INVALID: xtb binary is identical to python3 executable (fake xtb binary rejected)"
      );
    }
  }

  const machOCpus = readMachOCpuTypes(xtbBinPath);
  if (machOCpus.length > 0 && expectedVersion) {
    const embeddedVersion = readEmbeddedXtbVersion(xtbBinPath);
    if (!embeddedVersion || embeddedVersion !== expectedVersion) {
      throw new Error(
        `STAGE_XTB_VERSION_MISMATCH: Expected xtb version ${expectedVersion}, got ${embeddedVersion || "unverified"}`
      );
    }
  }

  let hasXtbLibDir = false;
  try {
    fs.lstatSync(path.join(xtbDir, "lib"));
    hasXtbLibDir = true;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (expectedVersion !== "6.8.0" || hasXtbLibDir) {
    for (const dylibName of XTB_REQUIRED_DYLIBS) {
      const dylibPath = path.join(xtbDir, "lib", dylibName);
      if (!fs.existsSync(dylibPath)) {
        throw new Error(`STAGE_XTB_DYLIB_MISSING: ${dylibPath} does not exist`);
      }
      verifyMachOArchitecture(dylibPath, platformId);
    }
  }

  for (const paramName of XTB_REQUIRED_PARAMS) {
    const paramPath = path.join(xtbDir, "share", "xtb", paramName);
    if (!fs.existsSync(paramPath) || fs.statSync(paramPath).size < 1024) {
      throw new Error(
        `STAGE_XTB_PARAM_INVALID: Parameter file ${paramPath} is missing or truncated`
      );
    }
  }

  let parsedVersion = expectedVersion || EXPECTED_XTB_VERSION;
  if (process.platform === "darwin" && `darwin-${process.arch}` === platformId) {
    let out;
    try {
      out = execFileSync(xtbBinPath, ["--version"], {
        env: {
          PATH: "/usr/bin:/bin",
          XTBPATH: path.join(xtbDir, "share", "xtb"),
          OMP_NUM_THREADS: "1",
          DYLD_FALLBACK_LIBRARY_PATH: hasXtbLibDir
            ? [path.join(xtbDir, "lib"), "/usr/lib"].join(path.delimiter)
            : "/usr/lib",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = err.stderr ? String(err.stderr).trim() : err.message;
      throw new Error(`STAGE_XTB_PROBE_FAILED: xtb --version failed: ${stderr}`);
    }
    const verMatch = /xtb\s+version\s+([0-9]+\.[0-9]+\.[0-9]+)/i.exec(String(out));
    if (!verMatch) {
      throw new Error(`STAGE_XTB_PROBE_FAILED: Unexpected xtb --version output: ${out}`);
    }
    parsedVersion = verMatch[1];
    if (expectedVersion && parsedVersion !== expectedVersion) {
      throw new Error(
        `STAGE_XTB_VERSION_MISMATCH: Expected xtb version ${expectedVersion}, got ${parsedVersion}`
      );
    }
  }
  return parsedVersion;
}

export function runImportProbe({
  pythonExecutable,
  tcAbsRoot,
  depAbsRoot,
  platformId,
  probeModules = REQUIRED_SCIENTIFIC_MODULES,
}) {
  if (!Array.isArray(probeModules) || probeModules.length === 0) {
    throw new Error("STAGE_IMPORT_PROBE_INVALID: probeModules must be a non-empty array");
  }
  for (const reqMod of REQUIRED_SCIENTIFIC_MODULES) {
    if (!probeModules.includes(reqMod)) {
      throw new Error(
        `STAGE_IMPORT_PROBE_INVALID: probeModules is missing required scientific module '${reqMod}'`
      );
    }
  }

  const sitePackagesDir = path.join(depAbsRoot, "python", "lib", "python3.12", "site-packages");
  if (process.platform !== "darwin" || `darwin-${process.arch}` !== platformId) {
    if (!fs.existsSync(sitePackagesDir)) {
      throw new Error(
        `STAGE_IMPORT_PROBE_FAILED: Missing site-packages directory: ${sitePackagesDir}`
      );
    }
    const entries = fs.readdirSync(sitePackagesDir);
    const versions = {};
    for (const modName of probeModules) {
      const modDir = path.join(sitePackagesDir, modName);
      if (!fs.existsSync(modDir) || !fs.statSync(modDir).isDirectory()) {
        throw new Error(
          `STAGE_IMPORT_PROBE_FAILED: Missing module directory in locked site-packages: ${modDir}`
        );
      }
      const distCandidates = entries
        .filter((e) => e.startsWith(`${modName}-`) && e.endsWith(".dist-info"))
        .sort();
      if (distCandidates.length === 0) {
        throw new Error(
          `STAGE_IMPORT_PROBE_FAILED: Missing ${modName}-*.dist-info metadata in locked site-packages: ${sitePackagesDir}`
        );
      }
      const metaFile = path.join(sitePackagesDir, distCandidates[0], "METADATA");
      if (!fs.existsSync(metaFile) || !fs.statSync(metaFile).isFile()) {
        throw new Error(
          `STAGE_IMPORT_PROBE_FAILED: Missing METADATA file in ${distCandidates[0]}`
        );
      }
      const metaText = fs.readFileSync(metaFile, "utf8");
      const verMatch = /^Version:\s*(\S+)/m.exec(metaText);
      if (!verMatch) {
        throw new Error(`STAGE_IMPORT_PROBE_FAILED: Missing Version header in ${metaFile}`);
      }
      versions[modName] = verMatch[1];
    }
    const saltsFile = path.join(sitePackagesDir, "rdkit", "share", "RDKit", "Data", "Salts.txt");
    if (!fs.existsSync(saltsFile) || !fs.statSync(saltsFile).isFile()) {
      throw new Error(
        `STAGE_IMPORT_PROBE_FAILED: RDKit Salts.txt missing inside locked runtime: ${saltsFile}`
      );
    }
    return {
      schema: "sciyue-import-probe-v1",
      passed: true,
      platform: platformId,
      modules: [...probeModules].sort(),
      versions,
    };
  }
  const probeScript = [
    "import importlib, json, os, pathlib, re, sys",
    "for k in list(os.environ.keys()):",
    "    if k.upper() == 'RDBASE':",
    "        os.environ.pop(k, None)",
    `tc_root = pathlib.Path(${JSON.stringify(tcAbsRoot)}).resolve()`,
    `dep_site = pathlib.Path(${JSON.stringify(sitePackagesDir)}).resolve()`,
    "exe = pathlib.Path(sys.executable).resolve()",
    "prefix = pathlib.Path(sys.prefix).resolve()",
    "if not exe.is_relative_to(tc_root) or not prefix.is_relative_to(tc_root):",
    "    raise RuntimeError(f'Probe interpreter escaped toolchain root: {exe} / {prefix}')",
    "sys.path[:] = [str(dep_site)] + [str(pathlib.Path(p).resolve()) for p in sys.path if p and pathlib.Path(p).resolve().is_relative_to(tc_root)]",
    "loaded = {}",
    "versions = {}",
    `for mod_name in ${JSON.stringify(probeModules)}:`,
    "    mod = importlib.import_module(mod_name)",
    "    mod_file = pathlib.Path(getattr(mod, '__file__', '')).resolve()",
    "    if not mod_file.is_relative_to(dep_site):",
    "        raise RuntimeError(f'Module {mod_name} loaded from outside locked site-packages: {mod_file}')",
    "    dist_Candidates = sorted(dep_site.glob(f'{mod_name}-*.dist-info'))",
    "    if not dist_Candidates:",
    "        raise RuntimeError(f'Missing {mod_name}-*.dist-info metadata in locked site-packages: {dep_site}')",
    "    meta_file = dist_Candidates[0] / 'METADATA'",
    "    if not meta_file.is_file():",
    "        raise RuntimeError(f'Missing METADATA file in {dist_Candidates[0]}')",
    "    meta_text = meta_file.read_text(encoding='utf-8', errors='replace')",
    "    ver_match = re.search(r'^Version:\\s*(\\S+)', meta_text, re.M)",
    "    if not ver_match:",
    "        raise RuntimeError(f'Missing Version header in {meta_file}')",
    "    ver = ver_match.group(1)",
    "    if (tc_root / 'python/lib/python3.12/importlib/metadata/__init__.py').is_file():",
    "        import importlib.metadata",
    "        dist = importlib.metadata.distribution(mod_name)",
    "        dist_path = pathlib.Path(dist._path).resolve()",
    "        if not dist_path.is_relative_to(dep_site) or dist.version != ver:",
    "            raise RuntimeError(f'Distribution metadata mismatch for {mod_name}: {dist_path} ({dist.version} vs {ver})')",
    "    loaded[mod_name] = str(mod_file)",
    "    versions[mod_name] = ver",
    "from rdkit import RDConfig",
    "import tblite.interface, tblite.library, rdkit.Chem.AllChem, scipy.linalg, scipy.optimize, scipy.spatial, ase.build",
    "if not callable(getattr(tblite.interface, 'Calculator', None)) or not callable(getattr(tblite.library, 'get_version', None)):",
    "    raise RuntimeError('tblite Calculator or get_version is not callable')",
    "rd_data = pathlib.Path(RDConfig.RDDataDir).resolve()",
    "expected_rd_data = (dep_site / 'rdkit' / 'share' / 'RDKit' / 'Data').resolve()",
    "if rd_data != expected_rd_data or not (rd_data / 'Salts.txt').is_file():",
    "    raise RuntimeError(f'RDKit RDDataDir escaped locked runtime: {rd_data} (expected {expected_rd_data})')",
    "if sys.platform == 'darwin' and (tc_root / 'python/lib/python3.12/ctypes/__init__.py').is_file():",
    "    import ctypes",
    "    libc = ctypes.CDLL(None)",
    "    libc._dyld_image_count.restype = ctypes.c_uint32",
    "    libc._dyld_get_image_name.argtypes = [ctypes.c_uint32]",
    "    libc._dyld_get_image_name.restype = ctypes.c_char_p",
    `    dep_root = pathlib.Path(${JSON.stringify(depAbsRoot)}).resolve()`,
    "    for i in range(libc._dyld_image_count()):",
    "        raw = libc._dyld_get_image_name(i)",
    "        if raw:",
    "            p = raw.decode('utf-8', errors='replace')",
    "            base = os.path.basename(p)",
    "            if base.startswith(('libpython', 'libRDKit', 'libtblite', 'libsymspg')):",
    "                rp = pathlib.Path(p).resolve()",
    "                if not rp.is_relative_to(tc_root) and not rp.is_relative_to(dep_root):",
    "                    raise RuntimeError(f'Native library {base} escaped locked runtime: {rp}')",
    "print(json.dumps({'schema': 'sciyue-import-probe-v1', 'passed': True, 'platform': " +
      JSON.stringify(platformId) +
      ", 'modules': sorted(list(loaded.keys())), 'versions': versions}))",
  ].join("\n");

  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    OMP_NUM_THREADS: "1",
    RDBASE: "/invalid/ambient/rdbase/must/be/ignored",
    DYLD_FALLBACK_LIBRARY_PATH: [
      path.join(depAbsRoot, "python", "lib"),
      path.join(tcAbsRoot, "python", "lib"),
      "/usr/lib",
    ].join(path.delimiter),
  };

  let stdout;
  try {
    stdout = execFileSync(pythonExecutable, ["-I", "-S", "-B", "-c", probeScript], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`STAGE_IMPORT_PROBE_FAILED: ${stderr}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`STAGE_IMPORT_PROBE_FAILED: Invalid JSON output from probe: ${stdout}`);
  }
  if (!parsed || parsed.passed !== true) {
    throw new Error("STAGE_IMPORT_PROBE_FAILED: Probe did not report passed=true");
  }
  return parsed;
}

let activeSignalCheck = null;

function copyDirectoryTree(srcDir, dstDir) {
  if (typeof activeSignalCheck === "function") activeSignalCheck();
  const copyFlag = fs.constants.COPYFILE_FICLONE || 0;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcFull = path.join(srcDir, entry.name);
    const dstFull = path.join(dstDir, entry.name);
    const st = fs.lstatSync(srcFull);
    if (st.isDirectory()) {
      copyDirectoryTree(srcFull, dstFull);
    } else if (st.isFile()) {
      fs.copyFileSync(srcFull, dstFull, copyFlag);
      fs.chmodSync(dstFull, st.mode | 0o200);
    }
  }
}

function copyDirectoryTreePreservingModes(srcDir, dstDir) {
  if (typeof activeSignalCheck === "function") activeSignalCheck();
  const copyFlag = fs.constants.COPYFILE_FICLONE || 0;
  const dirModes = [];
  const walk = (sDir, dDir) => {
    if (typeof activeSignalCheck === "function") activeSignalCheck();
    const sStat = fs.lstatSync(sDir);
    fs.mkdirSync(dDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dDir, (sStat.mode & 0o777) | 0o200);
    dirModes.push([dDir, sStat.mode & 0o777]);
    for (const entry of fs.readdirSync(sDir, { withFileTypes: true })) {
      const srcFull = path.join(sDir, entry.name);
      const dstFull = path.join(dDir, entry.name);
      const st = fs.lstatSync(srcFull);
      if (st.isDirectory()) {
        walk(srcFull, dstFull);
      } else if (st.isFile()) {
        fs.copyFileSync(srcFull, dstFull, copyFlag);
        fs.chmodSync(dstFull, st.mode & 0o777);
      }
    }
  };
  walk(srcDir, dstDir);
  for (let i = dirModes.length - 1; i >= 0; i -= 1) {
    const [dDir, exactMode] = dirModes[i];
    fs.chmodSync(dDir, exactMode);
  }
}

const RETRYABLE_RENAME_CODES = new Set(["EACCES", "EPERM", "EBUSY"]);
const FALLBACK_COPY_RENAME_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EXDEV"]);
const DEFAULT_RENAME_RETRY_DELAYS_MS = Object.freeze([25, 50, 100, 200, 400, 800]);
const COPY_INCOMPLETE_SUFFIX = ".copy-incomplete";
const SOURCE_OBSOLETE_SUFFIX = ".source-obsolete";

export function copyIncompleteMarkerPath(targetPath) {
  return `${targetPath}${COPY_INCOMPLETE_SUFFIX}`;
}

export function sourceObsoleteMarkerPath(sourcePath) {
  return `${sourcePath}${SOURCE_OBSOLETE_SUFFIX}`;
}

function removeSwapSidecarMarkers(basePath) {
  if (!basePath || typeof basePath !== "string") return;
  for (const marker of [copyIncompleteMarkerPath(basePath), sourceObsoleteMarkerPath(basePath)]) {
    try {
      if (fs.existsSync(marker)) {
        fs.rmSync(marker, { force: true });
      }
    } catch {
      // ignore
    }
  }
}

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, Math.trunc(ms));
}

export function renameWithRetryAndFallbackSync(
  oldPath,
  newPath,
  {
    rawRenameSync = fs.renameSync,
    sleepFn = sleepSyncMs,
    retryDelaysMs = DEFAULT_RENAME_RETRY_DELAYS_MS,
  } = {}
) {
  let savedOldDirMode = null;
  let lastErr = null;
  const maxAttempts = 1 + retryDelaysMs.length;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (typeof activeSignalCheck === "function") activeSignalCheck();
      try {
        rawRenameSync(oldPath, newPath);
        if (savedOldDirMode !== null && fs.existsSync(newPath)) {
          fs.chmodSync(newPath, savedOldDirMode);
          savedOldDirMode = null;
        }
        return;
      } catch (err) {
        lastErr = err;
        if (!err || !RETRYABLE_RENAME_CODES.has(err.code)) {
          break;
        }
        for (const parent of [path.dirname(oldPath), path.dirname(newPath)]) {
          if (fs.existsSync(parent)) {
            const pst = fs.lstatSync(parent);
            if ((pst.mode & 0o200) === 0) {
              try {
                fs.chmodSync(parent, pst.mode | 0o200);
              } catch {
                // ignore
              }
            }
          }
        }
        if (fs.existsSync(oldPath)) {
          const ost = fs.lstatSync(oldPath);
          if (ost.isDirectory() && (ost.mode & 0o200) === 0) {
            if (savedOldDirMode === null) {
              savedOldDirMode = ost.mode & 0o777;
            }
            try {
              fs.chmodSync(oldPath, ost.mode | 0o200);
            } catch {
              // ignore
            }
          }
        }
        if (attempt < retryDelaysMs.length) {
          sleepFn(retryDelaysMs[attempt]);
        }
      }
    }

    if (
      lastErr &&
      FALLBACK_COPY_RENAME_CODES.has(lastErr.code) &&
      fs.existsSync(oldPath) &&
      fs.lstatSync(oldPath).isDirectory() &&
      !fs.existsSync(newPath)
    ) {
      const dstIncompleteMarker = copyIncompleteMarkerPath(newPath);
      const srcObsoleteMarker = sourceObsoleteMarkerPath(oldPath);
      try {
        fs.writeFileSync(dstIncompleteMarker, "", "utf8");
        copyDirectoryTreePreservingModes(oldPath, newPath);
        if (savedOldDirMode !== null && fs.existsSync(newPath)) {
          fs.chmodSync(newPath, savedOldDirMode);
          savedOldDirMode = null;
        }
        fs.writeFileSync(srcObsoleteMarker, "", "utf8");
        fs.rmSync(dstIncompleteMarker, { force: true });
      } catch {
        if (fs.existsSync(newPath)) {
          makeDirectoryTreeWritable(newPath);
          fs.rmSync(newPath, { recursive: true, force: true });
        }
        removeSwapSidecarMarkers(newPath);
        try {
          fs.rmSync(srcObsoleteMarker, { force: true });
        } catch {
          // ignore
        }
        throw lastErr;
      }
      makeDirectoryTreeWritable(oldPath);
      fs.rmSync(oldPath, { recursive: true, force: true });
      removeSwapSidecarMarkers(oldPath);
      return;
    }

    throw lastErr;
  } finally {
    if (savedOldDirMode !== null && fs.existsSync(oldPath)) {
      try {
        fs.chmodSync(oldPath, savedOldDirMode);
      } catch {
        // ignore
      }
    }
  }
}

function renameDirectorySafely(renameFn, srcPath, dstPath, { finalDirMode = null } = {}) {
  let isDir = false;
  let origSrcMode = null;
  if (fs.existsSync(srcPath)) {
    const st = fs.lstatSync(srcPath);
    if (st.isDirectory()) {
      isDir = true;
      origSrcMode = st.mode & 0o777;
      if ((origSrcMode & 0o200) === 0) {
        fs.chmodSync(srcPath, origSrcMode | 0o200);
      }
    }
  }
  try {
    renameFn(srcPath, dstPath);
  } catch (err) {
    if (isDir && origSrcMode !== null && fs.existsSync(srcPath)) {
      try {
        fs.chmodSync(srcPath, origSrcMode);
      } catch {
        // ignore
      }
    }
    throw err;
  }
  if (isDir && fs.existsSync(dstPath)) {
    const targetMode = finalDirMode !== null ? finalDirMode : origSrcMode;
    if (typeof targetMode === "number") {
      fs.chmodSync(dstPath, targetMode);
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function recoverInterruptedStagingTransaction(
  appPath,
  { rollbackRenameImpl = renameWithRetryAndFallbackSync } = {}
) {
  const localDir = path.join(path.resolve(appPath), ".local");
  try {
    if (fs.existsSync(localDir)) {
      for (const name of fs.readdirSync(localDir)) {
        if (name.startsWith(".staging-journal.json.tmp-")) {
          fs.rmSync(path.join(localDir, name), { force: true });
        }
      }
    }
  } catch {
    // ignore
  }
  const journalFile = path.join(localDir, ".staging-journal.json");
  if (!fs.existsSync(journalFile)) return false;

  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalFile, "utf8"));
  } catch {
    try {
      fs.unlinkSync(journalFile);
    } catch {
      // ignore
    }
    return false;
  }

  const items = Array.isArray(journal?.items) ? journal.items : [];
  const parentModes = Array.isArray(journal?.modifiedParentModes)
    ? journal.modifiedParentModes
    : [];
  const recoveredParentModes = new Map();
  for (const entry of parentModes) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
      if (!recoveredParentModes.has(entry[0])) {
        recoveredParentModes.set(entry[0], entry[1]);
      }
    }
  }
  const rollbackErrors = [];

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || typeof item.targetPath !== "string") continue;
    try {
      const parentDir = path.dirname(item.targetPath);
      if (fs.existsSync(parentDir)) {
        const pst = fs.lstatSync(parentDir);
        if ((pst.mode & 0o200) === 0) {
          if (!recoveredParentModes.has(parentDir)) {
            recoveredParentModes.set(parentDir, pst.mode & 0o777);
          }
          fs.chmodSync(parentDir, pst.mode | 0o200);
        }
      }
      if (item.existed) {
        const backupIncomplete = item.backupPath
          ? fs.existsSync(copyIncompleteMarkerPath(item.backupPath))
          : false;
        const backupObsolete = item.backupPath
          ? fs.existsSync(sourceObsoleteMarkerPath(item.backupPath))
          : false;
        const hasValidBackup = Boolean(
          item.backupPath && fs.existsSync(item.backupPath) && !backupIncomplete && !backupObsolete
        );
        if (hasValidBackup) {
          if (fs.existsSync(item.targetPath)) {
            makeDirectoryTreeWritable(item.targetPath);
            fs.rmSync(item.targetPath, { recursive: true, force: true });
          }
          removeSwapSidecarMarkers(item.targetPath);
          renameDirectorySafely(rollbackRenameImpl, item.backupPath, item.targetPath, {
            finalDirMode: typeof item.targetMode === "number" ? item.targetMode : null,
          });
        } else {
          removeSwapSidecarMarkers(item.targetPath);
          if (
            typeof item.targetMode === "number" &&
            fs.existsSync(item.targetPath) &&
            fs.lstatSync(item.targetPath).isDirectory()
          ) {
            fs.chmodSync(item.targetPath, item.targetMode);
          }
        }
      } else {
        if (fs.existsSync(item.targetPath)) {
          makeDirectoryTreeWritable(item.targetPath);
          fs.rmSync(item.targetPath, { recursive: true, force: true });
        }
        removeSwapSidecarMarkers(item.targetPath);
      }
      for (const tempPath of [item.nextPath, item.backupPath]) {
        if (tempPath) {
          if (fs.existsSync(tempPath)) {
            makeDirectoryTreeWritable(tempPath);
            fs.rmSync(tempPath, { recursive: true, force: true });
          }
          removeSwapSidecarMarkers(tempPath);
        }
      }
    } catch (rbErr) {
      rollbackErrors.push(
        `${item.targetPath} (backup at ${item.backupPath}): ${rbErr.message}`
      );
    }
  }

  if (journal?.txRoot && typeof journal.txRoot === "string" && fs.existsSync(journal.txRoot)) {
    try {
      makeDirectoryTreeWritable(journal.txRoot);
      fs.rmSync(journal.txRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  for (const [dirPath, origMode] of [...recoveredParentModes.entries()].reverse()) {
    try {
      if (fs.existsSync(dirPath)) {
        fs.chmodSync(dirPath, origMode);
      }
    } catch {
      // ignore
    }
  }

  if (rollbackErrors.length > 0) {
    throw new Error(
      `STAGE_ROLLBACK_INCOMPLETE: Backups preserved during journal recovery: ${rollbackErrors.join(
        "; "
      )}`
    );
  }

  try {
    fs.unlinkSync(journalFile);
  } catch {
    // ignore
  }
  return true;
}

export function acquireStagingLock(appPath) {
  const resolvedAppPath = path.resolve(appPath);
  const localDir = path.join(resolvedAppPath, ".local");
  fs.mkdirSync(localDir, { recursive: true });
  const lockDir = path.join(localDir, ".staging.lock");
  const ownerFile = path.join(lockDir, "owner.json");
  const recoverLockDir = path.join(localDir, ".staging.recover.lock");
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  const ownerPayload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() });

  const createPreparedLockViaRename = () => {
    const tmpDir = path.join(localDir, `.staging-lock-init-${token}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "owner.json"), ownerPayload, "utf8");
    try {
      // On POSIX/APFS, renaming a non-empty directory over an existing non-empty directory atomically fails with ENOTEMPTY/EEXIST,
      // and when lockDir does not exist, lockDir becomes visible with owner.json already inside it in a single atomic rename!
      fs.renameSync(tmpDir, lockDir);
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  };

  const readExistingOwner = () => {
    try {
      const raw = fs.readFileSync(ownerFile, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  try {
    createPreparedLockViaRename();
  } catch (err) {
    if (err && (err.code === "EEXIST" || err.code === "ENOTEMPTY" || err.code === "EACCES")) {
      const existingOwner = readExistingOwner();
      const existingPid = existingOwner && typeof existingOwner.pid === "number" ? existingOwner.pid : null;
      if (existingPid && isProcessAlive(existingPid)) {
        throw new Error(
          `STAGE_CONCURRENT_BUSY: Another staging operation (pid=${existingPid}) is active in ${lockDir}`
        );
      }
      // If ownerFile could not be parsed (e.g. external manual directory without owner.json), treat recent (<5s) dir as busy
      if (!existingOwner) {
        try {
          const st = fs.lstatSync(lockDir);
          if (Date.now() - st.mtimeMs < 5000) {
            throw new Error(
              `STAGE_CONCURRENT_BUSY: Another staging operation is initializing ${lockDir}`
            );
          }
        } catch (statErr) {
          if (statErr && String(statErr.message).includes("STAGE_CONCURRENT_BUSY")) {
            throw statErr;
          }
        }
      }
      // Serialize stale lock cleanup via recoverLockDir so two processes never race to delete a newly acquired lock
      try {
        fs.mkdirSync(recoverLockDir);
      } catch {
        throw new Error(
          `STAGE_CONCURRENT_BUSY: Concurrent stale-lock recovery in progress for ${lockDir}`
        );
      }
      try {
        const recheckedOwner = readExistingOwner();
        const recheckedPid =
          recheckedOwner && typeof recheckedOwner.pid === "number" ? recheckedOwner.pid : null;
        if (recheckedPid && isProcessAlive(recheckedPid)) {
          throw new Error(
            `STAGE_CONCURRENT_BUSY: Another staging operation (pid=${recheckedPid}) acquired ${lockDir}`
          );
        }
        makeDirectoryTreeWritable(lockDir);
        fs.rmSync(lockDir, { recursive: true, force: true });
        createPreparedLockViaRename();
      } finally {
        fs.rmSync(recoverLockDir, { recursive: true, force: true });
      }
    } else {
      throw err;
    }
  }

  const releaseFn = () => {
    try {
      const currentOwner = readExistingOwner();
      if (currentOwner && currentOwner.token === token) {
        makeDirectoryTreeWritable(lockDir);
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  };

  try {
    recoverInterruptedStagingTransaction(resolvedAppPath);
  } catch (recoverErr) {
    releaseFn();
    throw recoverErr;
  }

  return releaseFn;
}

export function validateDevRuntimeCapabilities(stdoutText) {
  let capJson;
  try {
    capJson = JSON.parse(String(stdoutText || "").trim());
  } catch {
    throw new Error(
      `STAGE_DEV_RUNTIME_FAILED: Invalid JSON from dev-runtime.py --capabilities: ${stdoutText}`
    );
  }
  const hasLegacyPeriodicBondOrders =
    capJson?.periodicGfn2BondOrders === true &&
    typeof capJson.tbliteVersion === "string" &&
    capJson.tbliteVersion.trim().length > 0;
  const hasEmpiricalPeriodicPerception =
    capJson?.periodicGfn2BondOrders === false &&
    typeof capJson.periodicBondPerception === "string" &&
    capJson.periodicBondPerception.trim().length > 0;
  if (
    !capJson ||
    capJson.schema !== "sciyue-native-capabilities/v1" ||
    (!hasLegacyPeriodicBondOrders && !hasEmpiricalPeriodicPerception)
  ) {
    throw new Error(
      `STAGE_DEV_RUNTIME_FAILED: dev-runtime.py --capabilities returned unsupported payload: ${JSON.stringify(
        capJson
      )}`
    );
  }
  return capJson;
}

function verifyDevRuntimeCapabilities(appRootPath, platformId) {
  const enginePyPath = path.join(appRootPath, "desktop", "chemistry", "engine.py");
  const devRuntimePyPath = path.join(appRootPath, "scripts", "native", "dev-runtime.py");
  if (!fs.existsSync(enginePyPath) || !fs.statSync(enginePyPath).isFile()) {
    throw new Error(
      `STAGE_ENGINE_MISSING: Required chemistry engine ${enginePyPath} does not exist`
    );
  }
  if (!fs.existsSync(devRuntimePyPath) || !fs.statSync(devRuntimePyPath).isFile()) {
    throw new Error(
      `STAGE_DEV_RUNTIME_MISSING: Required bootstrap ${devRuntimePyPath} does not exist`
    );
  }

  const selectedNative = developmentNative(appRootPath, { platformId });
  developmentXtb(appRootPath, { platformId });

  if (process.platform === "darwin" && `darwin-${process.arch}` === platformId) {
    const cleanAmbientEnv = { ...process.env };
    delete cleanAmbientEnv.SCIYUE_PYTHON;
    const rtEnv = {
      ...cleanAmbientEnv,
      ...currentRuntimeEnvironment({
        packaged: false,
        appPath: appRootPath,
        executable: selectedNative.executable,
        platformId,
        environment: cleanAmbientEnv,
      }),
    };
    delete rtEnv.SCIYUE_PYTHON;
    for (const [k, v] of Object.entries(rtEnv)) {
      if (v === undefined) delete rtEnv[k];
    }
    let capStdout;
    try {
      capStdout = execFileSync(
        selectedNative.executable,
        ["-I", "-S", "-B", devRuntimePyPath, "--capabilities"],
        {
          cwd: path.dirname(enginePyPath),
          env: rtEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
    } catch (err) {
      const stderr = err.stderr ? String(err.stderr).trim() : err.message;
      throw new Error(`STAGE_DEV_RUNTIME_FAILED: dev-runtime.py verification failed: ${stderr}`);
    }
    validateDevRuntimeCapabilities(capStdout);
  }
}

export function stageDarwinRuntime({
  appPath = DEFAULT_APP_PATH,
  platformId = `darwin-${process.arch}`,
  condaPrefix = null,
  xtbPrefix = null,
  xtbArchive = null,
  toolchainLockId = "conda-py312-arm64",
  runtimeLockId = "conda-chem-arm64",
  xtbLockId = `${platformId}-xtb-v1`,
  expectedXtbVersion = EXPECTED_XTB_VERSION,
  updateLocks = false,
  verifyCommittedLocks = true,
  lockReadOnly = true,
  renameImpl = renameWithRetryAndFallbackSync,
  rollbackRenameImpl = renameWithRetryAndFallbackSync,
  chmodImpl = fs.chmodSync,
} = {}) {
  if (platformId !== "darwin-arm64" && platformId !== "darwin-x64") {
    throw new Error(`STAGE_PLATFORM_UNSUPPORTED: Unsupported platformId: ${platformId}`);
  }

  const resolvedAppPath = path.resolve(appPath);
  const releaseLock = acquireStagingLock(resolvedAppPath);
  const swapId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  let txRoot = path.join(os.tmpdir(), `es-darwin-stage-tx-${swapId}`);

  const tcRelRoot = `.local/toolchains/${platformId}/${toolchainLockId}`;
  const depRelRoot = `.local/dependencies/${platformId}/${runtimeLockId}`;
  const prepRelDir = `.local/preparation/${platformId}`;

  const tcAbsRoot = path.join(resolvedAppPath, tcRelRoot);
  const depAbsRoot = path.join(resolvedAppPath, depRelRoot);
  const prepAbsDir = path.join(resolvedAppPath, prepRelDir);
  const packagingAbsDir = path.join(resolvedAppPath, "desktop", "packaging");

  const tcLockRel = `desktop/packaging/native-toolchain.${platformId}.lock.json`;
  const tcLockAbs = path.join(resolvedAppPath, tcLockRel);
  const depLockRel = `desktop/packaging/native-runtime.${platformId}.lock.json`;
  const depLockAbs = path.join(resolvedAppPath, depLockRel);
  const xtbLockRel = `desktop/packaging/xtb-runtime.${platformId}.lock.json`;
  const xtbLockAbs = path.join(resolvedAppPath, xtbLockRel);
  const profileRel = `desktop/packaging/native-profile.${platformId}.json`;
  const profileAbs = path.join(resolvedAppPath, profileRel);

  const shouldWriteLocks = updateLocks || !verifyCommittedLocks;

  const nextTcRoot = path.join(path.dirname(tcAbsRoot), `.stage-next-${swapId}-tc`);
  const nextDepRoot = path.join(path.dirname(depAbsRoot), `.stage-next-${swapId}-dep`);
  const nextPrepDir = path.join(path.dirname(prepAbsDir), `.stage-next-${swapId}-prep`);

  const readExistingMode = (targetP) =>
    fs.existsSync(targetP) ? fs.lstatSync(targetP).mode & 0o777 : null;

  const swapPlan = [
    {
      targetPath: tcAbsRoot,
      nextPath: nextTcRoot,
      backupPath: path.join(path.dirname(tcAbsRoot), `.stage-bak-${swapId}-tc`),
      existed: fs.existsSync(tcAbsRoot),
      targetMode: readExistingMode(tcAbsRoot),
    },
    {
      targetPath: depAbsRoot,
      nextPath: nextDepRoot,
      backupPath: path.join(path.dirname(depAbsRoot), `.stage-bak-${swapId}-dep`),
      existed: fs.existsSync(depAbsRoot),
      targetMode: readExistingMode(depAbsRoot),
    },
    {
      targetPath: prepAbsDir,
      nextPath: nextPrepDir,
      backupPath: path.join(path.dirname(prepAbsDir), `.stage-bak-${swapId}-prep`),
      existed: fs.existsSync(prepAbsDir),
      targetMode: readExistingMode(prepAbsDir),
    },
  ];
  if (shouldWriteLocks) {
    const lockPlanDefs = [
      { targetPath: tcLockAbs, tag: "tc-lock" },
      { targetPath: depLockAbs, tag: "dep-lock" },
      { targetPath: xtbLockAbs, tag: "xtb-lock" },
      { targetPath: profileAbs, tag: "profile" },
    ];
    for (const def of lockPlanDefs) {
      swapPlan.push({
        targetPath: def.targetPath,
        nextPath: path.join(packagingAbsDir, `.stage-next-${swapId}-${def.tag}`),
        backupPath: path.join(packagingAbsDir, `.stage-bak-${swapId}-${def.tag}`),
        existed: fs.existsSync(def.targetPath),
        targetMode: readExistingMode(def.targetPath),
        tag: def.tag,
      });
    }
  }

  const modifiedParentModes = new Map();
  const journalFile = path.join(resolvedAppPath, ".local", ".staging-journal.json");
  let preserveBackups = false;

  const syncJournal = () => {
    const journalPayload = {
      swapId,
      txRoot,
      items: swapPlan.map((item) => ({
        targetPath: item.targetPath,
        nextPath: item.nextPath,
        backupPath: item.backupPath,
        existed: item.existed,
        targetMode: item.targetMode,
      })),
      modifiedParentModes: [...modifiedParentModes.entries()],
    };
    const tmpJournal = `${journalFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpJournal, `${JSON.stringify(journalPayload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpJournal, journalFile);
  };

  const origProcessKill = process.kill;
  const prevSignalCheck = activeSignalCheck;
  let handlingSignal = false;
  const handleTerminationSignal = (sig) => {
    if (handlingSignal) return;
    handlingSignal = true;
    process.kill = origProcessKill;
    activeSignalCheck = prevSignalCheck;
    try {
      recoverInterruptedStagingTransaction(resolvedAppPath, { rollbackRenameImpl });
    } catch {
      // ignore
    }
    try {
      if (txRoot && fs.existsSync(txRoot)) {
        makeDirectoryTreeWritable(txRoot);
        fs.rmSync(txRoot, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
    try {
      for (const [dirPath, origMode] of [...modifiedParentModes.entries()].reverse()) {
        if (fs.existsSync(dirPath)) {
          fs.chmodSync(dirPath, origMode);
        }
      }
    } catch {
      // ignore
    }
    releaseLock();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };

  process.once("SIGTERM", handleTerminationSignal);
  process.once("SIGINT", handleTerminationSignal);

  const baselineZeroFifos = new Set();
  if (process.platform === "darwin" || process.platform === "linux") {
    try {
      for (const name of fs.readdirSync("/dev/fd")) {
        const fd = Number(name);
        if (fd <= 2 || !Number.isInteger(fd)) continue;
        try {
          const st = fs.fstatSync(fd);
          if (st.isFIFO() && st.size === 0) baselineZeroFifos.add(fd);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const checkPendingTerminationSignal = () => {
    if (handlingSignal) return;
    if (baselineZeroFifos.size === 0) return;
    for (const fd of baselineZeroFifos) {
      if (!baselineZeroFifos.has(fd + 1)) continue;
      try {
        const st = fs.fstatSync(fd);
        if (st.isFIFO() && st.size >= 16 && st.size % 16 === 0) {
          const buf = Buffer.alloc(16);
          const bytesRead = fs.readSync(fd, buf, 0, 16, null);
          if (bytesRead === 16) {
            const signum = buf.readInt32LE(8);
            if (signum === 15 || signum === 2) {
              handleTerminationSignal(signum === 2 ? "SIGINT" : "SIGTERM");
              return;
            }
          }
        }
      } catch {
        // ignore
      }
    }
  };
  activeSignalCheck = checkPendingTerminationSignal;

  process.kill = function interceptedProcessKill(pid, sig = "SIGTERM") {
    const numPid = Number(pid);
    const isSelf = numPid === process.pid || numPid === 0 || numPid === -process.pid;
    const normSig =
      sig === 15 || sig === "SIGTERM"
        ? "SIGTERM"
        : sig === 2 || sig === "SIGINT"
          ? "SIGINT"
          : null;
    if (isSelf && normSig) {
      handleTerminationSignal(normSig);
      return true;
    }
    return origProcessKill.call(this, pid, sig);
  };

  const ensureDirSelfWritable = (dirPath) => {
    checkPendingTerminationSignal();
    if (!fs.existsSync(dirPath)) return;
    const st = fs.lstatSync(dirPath);
    if ((st.mode & 0o200) === 0) {
      if (!modifiedParentModes.has(dirPath)) {
        modifiedParentModes.set(dirPath, st.mode & 0o777);
        syncJournal();
      }
      chmodImpl(dirPath, st.mode | 0o200);
      checkPendingTerminationSignal();
    }
  };

  try {
    // Persist initial transaction journal BEFORE creating txRoot or modifying any parent directory mode
    syncJournal();
    checkPendingTerminationSignal();

    const enginePyPath = path.join(resolvedAppPath, "desktop", "chemistry", "engine.py");
    const devRuntimePyPath = path.join(resolvedAppPath, "scripts", "native", "dev-runtime.py");
    if (!fs.existsSync(enginePyPath) || !fs.statSync(enginePyPath).isFile()) {
      throw new Error(
        `STAGE_ENGINE_MISSING: Required chemistry engine ${enginePyPath} does not exist`
      );
    }
    if (!fs.existsSync(devRuntimePyPath) || !fs.statSync(devRuntimePyPath).isFile()) {
      throw new Error(
        `STAGE_DEV_RUNTIME_MISSING: Required bootstrap ${devRuntimePyPath} does not exist`
      );
    }

    // Stage in an isolated transaction directory mirroring appPath layout so dev-runtime.py --capabilities runs BEFORE swapping appPath
    fs.mkdirSync(txRoot);
    const txTcAbsRoot = path.join(txRoot, tcRelRoot);
    const txDepAbsRoot = path.join(txRoot, depRelRoot);
    const txPrepAbsDir = path.join(txRoot, prepRelDir);
    const txPackagingDir = path.join(txRoot, "desktop", "packaging");

    fs.mkdirSync(path.join(txTcAbsRoot, "python"), { recursive: true });
    fs.mkdirSync(path.join(txDepAbsRoot, "python"), { recursive: true });
    fs.mkdirSync(path.join(txDepAbsRoot, "xtb"), { recursive: true });
    fs.mkdirSync(txPrepAbsDir, { recursive: true });
    fs.mkdirSync(txPackagingDir, { recursive: true });

    if (condaPrefix) {
      stageFromCondaPrefix(
        condaPrefix,
        path.join(txTcAbsRoot, "python"),
        path.join(txDepAbsRoot, "python"),
        path.join(txDepAbsRoot, "xtb"),
        {
          platformId,
          appPath: resolvedAppPath,
          xtbPrefix,
          xtbArchive,
          expectedXtbVersion,
        }
      );
    } else {
      const explicitXtbSource = resolveDarwinXtbSource({
        platformId,
        appPath: resolvedAppPath,
        xtbPrefix,
        xtbArchive,
        expectedXtbVersion,
      });
      if (
        !fs.existsSync(path.join(tcAbsRoot, "python")) ||
        !fs.existsSync(path.join(depAbsRoot, "python")) ||
        (!explicitXtbSource && !fs.existsSync(path.join(depAbsRoot, "xtb")))
      ) {
        explicitXtbSource?.cleanup();
        throw new Error(
          `STAGE_SOURCE_MISSING: No condaPrefix provided and existing .local directories are incomplete in ${resolvedAppPath}`
        );
      }
      copyDirectoryTree(path.join(tcAbsRoot, "python"), path.join(txTcAbsRoot, "python"));
      copyDirectoryTree(path.join(depAbsRoot, "python"), path.join(txDepAbsRoot, "python"));
      if (explicitXtbSource) {
        try {
          stageXtbFromSource(explicitXtbSource.xtbPrefix, path.join(txDepAbsRoot, "xtb"), {
            expectedXtbVersion,
            fallbackLibDir: null,
            copyFlag: fs.constants.COPYFILE_FICLONE || 0,
          });
        } finally {
          explicitXtbSource.cleanup();
        }
      } else {
        copyDirectoryTree(path.join(depAbsRoot, "xtb"), path.join(txDepAbsRoot, "xtb"));
      }
      cleanBytecodeAndSymlinks(path.join(txTcAbsRoot, "python"));
      cleanBytecodeAndSymlinks(path.join(txDepAbsRoot, "python"));
      cleanBytecodeAndSymlinks(path.join(txDepAbsRoot, "xtb"));
      relocateTreePrefixes(
        path.join(txTcAbsRoot, "python"),
        ["/opt/anaconda3/envs/ester-studio"],
        CANONICAL_LOCKED_PREFIX
      );
      relocateTreePrefixes(
        path.join(txDepAbsRoot, "python"),
        ["/opt/anaconda3/envs/ester-studio"],
        CANONICAL_LOCKED_PREFIX
      );
      relocateTreePrefixes(
        path.join(txDepAbsRoot, "xtb"),
        ["/opt/anaconda3/envs/ester-studio"],
        CANONICAL_LOCKED_PREFIX
      );
    }
    checkPendingTerminationSignal();

    const txPythonBinPath = path.join(txTcAbsRoot, "python", "bin", "python3");
    if (!fs.existsSync(txPythonBinPath)) {
      throw new Error(`STAGE_PYTHON_MISSING: ${txPythonBinPath} does not exist`);
    }

    verifyMachOArchitecture(txPythonBinPath, platformId);
    verifyTreeMachOArchitectures(path.join(txTcAbsRoot, "python"), platformId);
    verifyTreeMachOArchitectures(path.join(txDepAbsRoot, "python"), platformId);
    const verifiedXtbVersion = verifyStagedXtbRuntime(
      path.join(txDepAbsRoot, "xtb"),
      txPythonBinPath,
      platformId,
      expectedXtbVersion
    );
    checkPendingTerminationSignal();
    verifyTreeMachOArchitectures(path.join(txDepAbsRoot, "xtb"), platformId);

    const xtbRuntimeDescriptorPath = path.join(txDepAbsRoot, "xtb", "runtime.json");
    const xtbDescriptorPayload = {
      schema: "sciyue-xtb-bundled-runtime/v1",
      version: verifiedXtbVersion,
      platform: platformId,
      scope: "local-experimental",
      localUseReady: true,
      publicRedistributionReviewed: false,
      distributionLicenseReady: false,
      entry: "bin/xtb",
      dataDirectory: "share/xtb",
      methods: ["gfn0", "gfn1", "gfn2", "gfnff"],
    };
    fs.writeFileSync(
      xtbRuntimeDescriptorPath,
      `${JSON.stringify(xtbDescriptorPayload, null, 2)}\n`,
      "utf8"
    );

    const tcFiles = buildInventoryFiles(txTcAbsRoot, ["python"]);
    const depFiles = buildInventoryFiles(txDepAbsRoot, ["python"]);
    const xtbFiles = buildInventoryFiles(txDepAbsRoot, ["xtb"]);

    if (tcFiles.length === 0 || depFiles.length === 0 || xtbFiles.length === 0) {
      throw new Error(
        `STAGE_RUNTIME_EMPTY: Staged runtime has empty inventory (tc=${tcFiles.length}, dep=${depFiles.length}, xtb=${xtbFiles.length})`
      );
    }

    const probeResult = runImportProbe({
      pythonExecutable: txPythonBinPath,
      tcAbsRoot: txTcAbsRoot,
      depAbsRoot: txDepAbsRoot,
      platformId,
      probeModules: REQUIRED_SCIENTIFIC_MODULES,
    });
    checkPendingTerminationSignal();

    const tcInvRel = `${tcRelRoot}/inventory.json`;
    const tcInvPayload = {
      schema: "sciyue-native-toolchain-lock-v1",
      lockId: toolchainLockId,
      root: tcRelRoot,
      files: tcFiles,
    };
    const tcInvText = `${JSON.stringify(tcInvPayload, null, 2)}\n`;
    const tcInvMeta = sha256Buffer(Buffer.from(tcInvText, "utf8"));

    const depInvRel = `${depRelRoot}/inventory.json`;
    const depInvPayload = {
      schema: "sciyue-native-runtime-lock-v1",
      lockId: runtimeLockId,
      root: depRelRoot,
      files: depFiles,
    };
    const depInvText = `${JSON.stringify(depInvPayload, null, 2)}\n`;
    const depInvMeta = sha256Buffer(Buffer.from(depInvText, "utf8"));

    const tcLockPayload = {
      schema: "sciyue-native-toolchain-lock-v1",
      platform: platformId,
      lockId: toolchainLockId,
      root: tcRelRoot,
      contentDirectories: ["python"],
      python: "python/bin/python3",
      inventory: {
        bytes: tcInvMeta.bytes,
        path: tcInvRel,
        sha256: tcInvMeta.sha256,
      },
    };
    const tcLockText = `${JSON.stringify(tcLockPayload, null, 2)}\n`;
    const tcLockMeta = sha256Buffer(Buffer.from(tcLockText, "utf8"));

    const depLockPayload = {
      schema: "sciyue-native-runtime-lock-v1",
      platform: platformId,
      lockId: runtimeLockId,
      root: depRelRoot,
      contentDirectories: ["python"],
      inventory: {
        bytes: depInvMeta.bytes,
        path: depInvRel,
        sha256: depInvMeta.sha256,
      },
    };
    const depLockText = `${JSON.stringify(depLockPayload, null, 2)}\n`;
    const depLockMeta = sha256Buffer(Buffer.from(depLockText, "utf8"));

    const xtbLockPayload = {
      schema: "sciyue-xtb-lock-v1",
      platform: platformId,
      lockId: xtbLockId,
      root: depRelRoot,
      contentDirectories: ["xtb"],
      localUseReady: true,
      entry: "xtb/bin/xtb",
      dataDirectory: "xtb/share/xtb",
      files: xtbFiles,
    };
    const xtbLockText = `${JSON.stringify(xtbLockPayload, null, 2)}\n`;
    const xtbLockMeta = sha256Buffer(Buffer.from(xtbLockText, "utf8"));

    const probePayload = {
      schema: "sciyue-import-probe-v1",
      passed: true,
      scienceExecuted: false,
      platform: platformId,
      runtimeLock: {
        bytes: depLockMeta.bytes,
        path: depLockRel,
        sha256: depLockMeta.sha256,
      },
      toolchainLock: {
        bytes: tcLockMeta.bytes,
        path: tcLockRel,
        sha256: tcLockMeta.sha256,
      },
      xtbLock: {
        bytes: xtbLockMeta.bytes,
        path: xtbLockRel,
        sha256: xtbLockMeta.sha256,
      },
      modules: probeResult.modules,
    };
    const probeRel = `${prepRelDir}/import-probe.json`;
    const probeText = `${JSON.stringify(probePayload, null, 2)}\n`;
    const probeMeta = sha256Buffer(Buffer.from(probeText, "utf8"));

    const prepRel = `${prepRelDir}/native-preparation.json`;
    const prepPayload = {
      schema: "sciyue-native-preparation-v1",
      passed: true,
      scienceExecuted: false,
      runtimeLock: {
        bytes: depLockMeta.bytes,
        path: depLockRel,
        sha256: depLockMeta.sha256,
      },
      toolchainLock: {
        bytes: tcLockMeta.bytes,
        path: tcLockRel,
        sha256: tcLockMeta.sha256,
      },
      xtbLock: {
        bytes: xtbLockMeta.bytes,
        path: xtbLockRel,
        sha256: xtbLockMeta.sha256,
      },
      importProbe: {
        bytes: probeMeta.bytes,
        path: probeRel,
        sha256: probeMeta.sha256,
      },
    };
    const prepText = `${JSON.stringify(prepPayload, null, 2)}\n`;
    const prepMeta = sha256Buffer(Buffer.from(prepText, "utf8"));

    const profilePayload = {
      schema: "sciyue-native-profile-v1",
      platform: platformId,
      runtimeLock: depLockRel,
      toolchainLock: tcLockRel,
      xtbLock: xtbLockRel,
      preparation: {
        bytes: prepMeta.bytes,
        path: prepRel,
        sha256: prepMeta.sha256,
      },
    };
    const profileText = `${JSON.stringify(profilePayload, null, 2)}\n`;

    // Verify against existing committed locks & profile BEFORE touching appPath
    const lockAndProfilePaths = [tcLockAbs, depLockAbs, xtbLockAbs, profileAbs];
    const existingLockAndProfileCount = lockAndProfilePaths.filter((p) => fs.existsSync(p)).length;
    const nextProfileMeta = sha256Buffer(Buffer.from(profileText, "utf8"));
    if (verifyCommittedLocks && !updateLocks) {
      if (existingLockAndProfileCount < lockAndProfilePaths.length) {
        throw new Error(
          `STAGE_LOCK_DRIFT: Missing committed lock or profile files in ${packagingAbsDir} (found ${existingLockAndProfileCount}/${lockAndProfilePaths.length}; pass updateLocks: true or --update-locks to initialize or update)`
        );
      }
      const committedTcMeta = sha256File(tcLockAbs);
      const committedDepMeta = sha256File(depLockAbs);
      const committedXtbMeta = sha256File(xtbLockAbs);
      const committedProfileMeta = sha256File(profileAbs);

      if (
        committedTcMeta.sha256 !== tcLockMeta.sha256 ||
        committedDepMeta.sha256 !== depLockMeta.sha256 ||
        committedXtbMeta.sha256 !== xtbLockMeta.sha256 ||
        committedProfileMeta.sha256 !== nextProfileMeta.sha256
      ) {
        throw new Error(
          `STAGE_LOCK_DRIFT: Staged inventory or preparation differs from committed locks/profile in ${packagingAbsDir} (pass updateLocks: true or --update-locks to update)`
        );
      }
    }

    // Complete txRoot layout and run full pre-swap verification (developmentNative, developmentXtb, dev-runtime.py --capabilities) BEFORE touching appPath
    fs.writeFileSync(path.join(txTcAbsRoot, "inventory.json"), tcInvText, "utf8");
    fs.writeFileSync(path.join(txDepAbsRoot, "inventory.json"), depInvText, "utf8");
    fs.writeFileSync(path.join(txPrepAbsDir, "import-probe.json"), probeText, "utf8");
    fs.writeFileSync(path.join(txPrepAbsDir, "native-preparation.json"), prepText, "utf8");
    fs.writeFileSync(path.join(txRoot, tcLockRel), tcLockText, "utf8");
    fs.writeFileSync(path.join(txRoot, depLockRel), depLockText, "utf8");
    fs.writeFileSync(path.join(txRoot, xtbLockRel), xtbLockText, "utf8");
    fs.writeFileSync(path.join(txRoot, profileRel), profileText, "utf8");
    copyDirectoryTree(
      path.join(resolvedAppPath, "desktop", "chemistry"),
      path.join(txRoot, "desktop", "chemistry")
    );
    fs.mkdirSync(path.join(txRoot, "scripts", "native"), { recursive: true });
    fs.copyFileSync(devRuntimePyPath, path.join(txRoot, "scripts", "native", "dev-runtime.py"));
    verifyDevRuntimeCapabilities(txRoot, platformId);
    checkPendingTerminationSignal();

    fs.mkdirSync(path.dirname(tcAbsRoot), { recursive: true });
    fs.mkdirSync(path.dirname(depAbsRoot), { recursive: true });
    fs.mkdirSync(path.dirname(prepAbsDir), { recursive: true });
    ensureDirSelfWritable(path.dirname(tcAbsRoot));
    ensureDirSelfWritable(path.dirname(depAbsRoot));
    ensureDirSelfWritable(path.dirname(prepAbsDir));

    fs.mkdirSync(nextTcRoot, { recursive: true });
    fs.mkdirSync(nextDepRoot, { recursive: true });
    fs.mkdirSync(nextPrepDir, { recursive: true });

    copyDirectoryTree(path.join(txTcAbsRoot, "python"), path.join(nextTcRoot, "python"));
    copyDirectoryTree(path.join(txDepAbsRoot, "python"), path.join(nextDepRoot, "python"));
    copyDirectoryTree(path.join(txDepAbsRoot, "xtb"), path.join(nextDepRoot, "xtb"));

    fs.writeFileSync(path.join(nextTcRoot, "inventory.json"), tcInvText, "utf8");
    fs.writeFileSync(path.join(nextDepRoot, "inventory.json"), depInvText, "utf8");
    fs.writeFileSync(path.join(nextPrepDir, "import-probe.json"), probeText, "utf8");
    fs.writeFileSync(path.join(nextPrepDir, "native-preparation.json"), prepText, "utf8");

    if (lockReadOnly) {
      lockDirectoryTreeReadOnly(nextTcRoot, { keepRootWritable: true });
      lockDirectoryTreeReadOnly(nextDepRoot, { keepRootWritable: true });
      lockDirectoryTreeReadOnly(nextPrepDir, { keepRootWritable: true });
      verifyTreeReadOnly(nextTcRoot, { allowWritableRoot: true });
      verifyTreeReadOnly(nextDepRoot, { allowWritableRoot: true });
      verifyTreeReadOnly(nextPrepDir, { allowWritableRoot: true });
    }

    if (shouldWriteLocks) {
      fs.mkdirSync(packagingAbsDir, { recursive: true });
      ensureDirSelfWritable(packagingAbsDir);
      const lockTextByTag = {
        "tc-lock": tcLockText,
        "dep-lock": depLockText,
        "xtb-lock": xtbLockText,
        profile: profileText,
      };
      for (const item of swapPlan) {
        if (item.tag && Object.prototype.hasOwnProperty.call(lockTextByTag, item.tag)) {
          fs.writeFileSync(item.nextPath, lockTextByTag[item.tag], "utf8");
        }
      }
    }
    checkPendingTerminationSignal();

    const appliedSwaps = [];
    try {
      for (const item of swapPlan) {
        checkPendingTerminationSignal();
        const parentDir = path.dirname(item.targetPath);
        fs.mkdirSync(parentDir, { recursive: true });
        ensureDirSelfWritable(parentDir);
        const existed = fs.existsSync(item.targetPath);
        const swapRecord = { ...item, existed, backedUp: false, installed: false };
        appliedSwaps.push(swapRecord);
        if (existed) {
          renameDirectorySafely(renameImpl, item.targetPath, item.backupPath);
          swapRecord.backedUp = true;
          checkPendingTerminationSignal();
        }
        const nextSt = fs.existsSync(item.nextPath) ? fs.lstatSync(item.nextPath) : null;
        const lockTargetRoot = Boolean(lockReadOnly && !item.tag && nextSt && nextSt.isDirectory());
        const desiredMode = lockTargetRoot ? nextSt.mode & 0o777 & ~0o222 : null;
        renameDirectorySafely(renameImpl, item.nextPath, item.targetPath, {
          finalDirMode: desiredMode,
        });
        swapRecord.installed = true;
        if (lockTargetRoot) {
          verifyTreeReadOnly(item.targetPath);
        }
        checkPendingTerminationSignal();
      }

      // Warm up final committed Mach-O inodes and verify committed checkout admission
      runImportProbe({
        pythonExecutable: path.join(tcAbsRoot, "python", "bin", "python3"),
        tcAbsRoot,
        depAbsRoot,
        platformId,
        probeModules: REQUIRED_SCIENTIFIC_MODULES,
      });
      checkPendingTerminationSignal();
      verifyDevRuntimeCapabilities(resolvedAppPath, platformId);
      checkPendingTerminationSignal();
      if (fs.existsSync(journalFile)) {
        fs.unlinkSync(journalFile);
      }
    } catch (commitErr) {
      checkPendingTerminationSignal();
      const rollbackErrors = [];
      for (let i = appliedSwaps.length - 1; i >= 0; i -= 1) {
        const item = appliedSwaps[i];
        try {
          const parentDir = path.dirname(item.targetPath);
          if (fs.existsSync(parentDir)) {
            const pst = fs.lstatSync(parentDir);
            if ((pst.mode & 0o200) === 0) {
              fs.chmodSync(parentDir, pst.mode | 0o200);
            }
          }
          if (item.installed || item.backedUp) {
            if (fs.existsSync(item.targetPath)) {
              makeDirectoryTreeWritable(item.targetPath);
              fs.rmSync(item.targetPath, { recursive: true, force: true });
            }
            removeSwapSidecarMarkers(item.targetPath);
            if (item.existed && item.backedUp && fs.existsSync(item.backupPath)) {
              renameDirectorySafely(rollbackRenameImpl, item.backupPath, item.targetPath, {
                finalDirMode: typeof item.targetMode === "number" ? item.targetMode : null,
              });
            }
          }
        } catch (rbErr) {
          preserveBackups = true;
          rollbackErrors.push(`${item.targetPath} (backup at ${item.backupPath}): ${rbErr.message}`);
        }
      }
      if (!preserveBackups && fs.existsSync(journalFile)) {
        try {
          fs.unlinkSync(journalFile);
        } catch {
          // ignore
        }
      }
      if (preserveBackups) {
        throw new Error(
          `${commitErr.message} (STAGE_ROLLBACK_INCOMPLETE: Backups preserved: ${rollbackErrors.join(
            "; "
          )})`
        );
      }
      throw commitErr;
    }

    return {
      appPath: resolvedAppPath,
      platformId,
      profilePath: profileAbs,
      toolchainRoot: tcAbsRoot,
      dependencyRoot: depAbsRoot,
      toolchainFileCount: tcFiles.length,
      dependencyFileCount: depFiles.length,
      xtbFileCount: xtbFiles.length,
    };
  } finally {
    checkPendingTerminationSignal();
    process.kill = origProcessKill;
    activeSignalCheck = prevSignalCheck;
    process.removeListener("SIGTERM", handleTerminationSignal);
    process.removeListener("SIGINT", handleTerminationSignal);

    if (!preserveBackups) {
      for (const item of swapPlan) {
        removeSwapSidecarMarkers(item.targetPath);
        for (const tempPath of [item.nextPath, item.backupPath]) {
          try {
            if (fs.existsSync(tempPath)) {
              makeDirectoryTreeWritable(tempPath);
              fs.rmSync(tempPath, { recursive: true, force: true });
            }
            removeSwapSidecarMarkers(tempPath);
          } catch {
            // ignore
          }
        }
      }
    }
    if (txRoot) {
      try {
        if (fs.existsSync(txRoot)) {
          makeDirectoryTreeWritable(txRoot);
          fs.rmSync(txRoot, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup error so lock is always released
      }
    }
    for (const [dirPath, origMode] of [...modifiedParentModes.entries()].reverse()) {
      try {
        if (fs.existsSync(dirPath)) {
          fs.chmodSync(dirPath, origMode);
        }
      } catch {
        // ignore
      }
    }
    if (!preserveBackups && fs.existsSync(journalFile)) {
      try {
        fs.unlinkSync(journalFile);
      } catch {
        // ignore
      }
    }
    releaseLock();
  }
}

export function ensureDarwinRuntimeReady({
  appPath = DEFAULT_APP_PATH,
  platformId = `darwin-${process.arch}`,
  condaPrefix = null,
  xtbPrefix = null,
  xtbArchive = null,
  waitTimeoutMs = 180000,
} = {}) {
  const resolvedAppPath = path.resolve(appPath);
  const lockDir = path.join(resolvedAppPath, ".local", ".staging.lock");
  const isReady = () => {
    if (fs.existsSync(lockDir)) return false;
    try {
      developmentNative(resolvedAppPath, { platformId });
      developmentXtb(resolvedAppPath, { platformId });
      return true;
    } catch {
      return false;
    }
  };
  if (isReady()) return;

  const sleepSync = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  const deadline = Date.now() + waitTimeoutMs;
  while (true) {
    if (isReady()) return;
    try {
      const resolvedPrefix = condaPrefix || resolveDefaultCondaPrefix();
      if (!resolvedPrefix) {
        throw new Error(
          `STAGE_SOURCE_MISSING: Cannot stage ${resolvedAppPath} because no Conda environment was found`
        );
      }
      stageDarwinRuntime({
        appPath: resolvedAppPath,
        platformId,
        condaPrefix: resolvedPrefix,
        xtbPrefix,
        xtbArchive,
      });
      return;
    } catch (err) {
      if (err && String(err.message).includes("STAGE_CONCURRENT_BUSY") && Date.now() < deadline) {
        sleepSync(200);
        continue;
      }
      throw err;
    }
  }
}

export function isCondaBaseRoot(candidatePath) {
  try {
    const real = fs.realpathSync(candidatePath);
    const baseName = path.basename(real).toLowerCase();
    if (
      fs.existsSync(path.join(real, "condabin")) ||
      fs.existsSync(path.join(real, "envs")) ||
      real === "/opt/anaconda3" ||
      real === "/opt/miniconda3" ||
      real === "/opt/miniforge3" ||
      baseName === "anaconda3" ||
      baseName === "miniconda3" ||
      baseName === "miniforge3"
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function resolveDefaultCondaPrefix(env = process.env) {
  if (
    env.SCIYUE_CONDA_ENV &&
    fs.existsSync(env.SCIYUE_CONDA_ENV) &&
    !isCondaBaseRoot(env.SCIYUE_CONDA_ENV)
  ) {
    return path.resolve(env.SCIYUE_CONDA_ENV);
  }
  const dedicatedEnv = "/opt/anaconda3/envs/ester-studio";
  if (fs.existsSync(dedicatedEnv) && !isCondaBaseRoot(dedicatedEnv)) {
    return dedicatedEnv;
  }
  return null;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--app-path" && argv[i + 1]) {
      opts.appPath = argv[++i];
    } else if (arg === "--conda-prefix" && argv[i + 1]) {
      opts.condaPrefix = argv[++i];
    } else if (arg === "--xtb-prefix" && argv[i + 1]) {
      opts.xtbPrefix = argv[++i];
    } else if (arg === "--xtb-archive" && argv[i + 1]) {
      opts.xtbArchive = argv[++i];
    } else if (arg === "--platform" && argv[i + 1]) {
      opts.platformId = argv[++i];
    } else if (arg === "--update-locks") {
      opts.updateLocks = true;
    } else if (arg === "--no-readonly") {
      opts.lockReadOnly = false;
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  if (!cliOpts.condaPrefix) {
    const resolved = resolveDefaultCondaPrefix(process.env);
    if (resolved) {
      cliOpts.condaPrefix = resolved;
    }
  }
  const result = stageDarwinRuntime(cliOpts);
  console.log(
    `Staged ${result.platformId} runtime in ${result.appPath} (${result.toolchainFileCount} toolchain files, ${result.dependencyFileCount} dependency files, ${result.xtbFileCount} xtb files)`
  );
}
