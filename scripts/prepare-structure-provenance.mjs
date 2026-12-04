// Generate the desktop validator from its sole TypeScript authority.
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { Script } from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const sourcePath = 'src/core/structure-library-provenance.ts';
const generated = join(root, '.cache/generated-structure-provenance');
const compiler = join(root, 'node_modules/typescript/bin/tsc');
const run = promisify(execFile);

async function compile(stage, options) {
  try {
    await run(process.execPath, [compiler, '--ignoreConfig', sourcePath, '--target', 'es2022', '--skipLibCheck', ...options],
      { cwd: root, windowsHide: true });
  } catch (error) {
    throw Error(`Structure provenance validator ${stage} failed: ${error.stdout || error.stderr || error.message}`, { cause: error });
  }
}

// Type-only references reach browser code, so check the full graph in its ESM context.
await compile('type check', ['--module', 'esnext', '--moduleResolution', 'bundler', '--noEmit']);

await mkdir(generated, { recursive: true });
if ((await lstat(generated)).isSymbolicLink()) throw Error('Generated validator directory must not be a link');
// Emit only the checked validator for the CommonJS host.
await compile('CommonJS emission', ['--module', 'commonjs', '--noCheck', '--noResolve', '--rootDir', '.', '--outDir', generated]);
const code = await readFile(join(generated, 'src/core/structure-library-provenance.js'), 'utf8');
if (/\brequire\s*\(/.test(code)) throw Error('Provenance validator must have no runtime imports');
new Script(code, { filename: sourcePath });

const hash = createHash('sha256').update(await readFile(join(root, sourcePath))).digest('hex');
const header = `// Generated from ${sourcePath}; SHA256 ${hash}\n`;
await writeFile(join(root, 'desktop/structure-library-provenance-runtime.cjs'), header + code.replaceAll('\r\n', '\n'));
console.log('Prepared same-source desktop structure provenance validator.');
