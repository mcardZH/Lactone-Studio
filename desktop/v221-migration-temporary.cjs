'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { physicalFs: fs, ordinary } = require('./storage-activity.cjs');
const { identity, inside, removeInventory, allocatedBytes } = require('./storage-file-inventory.cjs');

const DAY = 24 * 60 * 60 * 1000;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const stageName = new RegExp(`^\\.v221-import-(${UUID})$`);
const partName = new RegExp(`^\\.v221-transfer-${UUID}\\.tmp$`);
const stageMarker = '.es-v221-stage-v1.json';
const expired = (stat, now) => now - Number(stat.mtimeMs) >= DAY;

function recordMigrationStage(folder, id, channel) {
  const stat = ordinary(folder, true);
  fs.writeFileSync(path.join(folder, stageMarker), JSON.stringify({ schema: 1, id, channel, device: String(stat.dev), inode: String(stat.ino) }),
    { flag: 'wx', mode: 0o600, flush: true });
}

function pinnedStage(folder, id, channel, allowLegacy) {
  const root = ordinary(folder, true), file = path.join(folder, stageMarker);
  try {
    const stat = ordinary(file, false);
    if (stat.nlink !== 1n || stat.size > 4096n) return false;
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record?.schema === 1 && record.id === id && record.channel === channel && record.device === String(root.dev) && record.inode === String(root.ino);
  } catch (error) { return allowLegacy && error.code === 'ENOENT'; }
}

async function stageInventory(folder, accepts) {
  const rootStat = ordinary(folder, true), files = [], directories = [];
  const parts = createHash('sha256').update(identity(rootStat));
  let walked = 0;
  async function visit(directory, relative) {
    directories.push({ relative, stat: ordinary(directory, true) });
    for (const name of fs.readdirSync(directory).sort()) {
      if (++walked % 64 === 0) await yieldTurn();
      const member = path.join(directory, name), key = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(member, { bigint: true });
      if (!inside(folder, member) || !accepts(key, stat.isDirectory())) throw Error('Unowned migration member');
      parts.update(key + '\0' + identity(stat) + '\0');
      if (stat.isDirectory()) await visit(member, key);
      else {
        if (ordinary(member, false).nlink !== 1n) throw Error('Linked migration member');
        files.push({ relative: key, stat, removeLast: key === stageMarker });
      }
    }
  }
  await visit(folder, '');
  return { rootStat, files, directories, fingerprint: parts.digest('hex') };
}

function candidate(root, location, inventory, id) {
  return { root, path: location, stageId: id, inventory,
    id: createHash('sha256').update(location + '\0' + inventory.fingerprint).digest('hex') };
}

async function privateCandidate(root, id, channel, accepts, allowLegacy) {
  const folder = path.join(root, '.v221-import-' + id);
  if (!inside(root, folder) || !pinnedStage(folder, id, channel, allowLegacy)) return null;
  const inventory = await stageInventory(folder, (relative, directory) => relative === stageMarker && !directory || accepts(relative, directory));
  return candidate(root, folder, inventory, id);
}

async function migrationCandidates(profile, protectedIds, accepts, now = Date.now()) {
  const result = [], channel = profile.layout.channel, root = profile.paths.license;
  try {
    ordinary(root, true);
    for (const name of fs.readdirSync(root)) {
      const match = stageName.exec(name);
      if (!match || protectedIds.has(match[1])) continue;
      try {
        if (!expired(ordinary(path.join(root, name), true), now)) continue;
        const owned = await privateCandidate(root, match[1], channel, accepts, true);
        if (owned) result.push(owned);
      } catch { /* Unknown or linked content is preserved. */ }
    }
  } catch { /* An unreadable private root cannot contribute candidates. */ }
  let walked = 0;
  async function scan(directory, mutationRoot) {
    try { ordinary(directory, true); }
    catch { return; }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++walked % 64 === 0) await yieldTurn();
      const location = path.join(directory, entry.name);
      if (entry.isDirectory()) await scan(location, mutationRoot);
      else if (partName.test(entry.name)) {
        try {
          const stat = ordinary(location, false);
          if (stat.nlink !== 1n || !expired(stat, now)) continue;
          result.push(candidate(mutationRoot, location, { files: [{ relative: '', stat }], directories: [], fingerprint: identity(stat) }));
        } catch { /* Preserve unusual objects. */ }
      }
    }
  }
  const shared = profile.layout.sharedDataRoot;
  for (const directory of [path.join(profile.paths.data, 'net-runtime'), profile.paths.netWeights]) {
    if (inside(shared, directory)) await scan(directory, shared);
  }
  return result;
}

function visibleMigrationCandidate(item, inUse) {
  return { id: item.id, path: item.path, label: '旧版导入暂存', detail: '未被迁移引用的已中断导入文件。',
    bytes: item.inventory.files.reduce((sum, file) => sum + allocatedBytes(file.stat), 0), fileCount: item.inventory.files.length, inUse };
}

module.exports = { stageMarker, recordMigrationStage, privateCandidate, migrationCandidates, visibleMigrationCandidate, removeInventory };
