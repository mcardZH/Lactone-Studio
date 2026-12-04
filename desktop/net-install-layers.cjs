'use strict';

const { createHash } = require('node:crypto');

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sameFile(a, b) {
  return a.bytes === b.bytes && a.sha256 === b.sha256;
}

function projectionDigest(rows) {
  // The original on-disk key sorts tuples by their string value. Compute that key once per tuple.
  const ordered = rows.map(({ row, relative }) => {
    const tuple = [relative, row.bytes, row.sha256];
    return { tuple, key: String(tuple) };
  }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return digest(ordered.map(entry => entry.tuple));
}

// A complete wheel projection can move as a unit. Keep partial projections
// where they were so native DLLs, regular packages and their data stay together.
function compileLayers(profile, portableMember) {
  const layers = new Map();
  const archives = new Map();
  const contents = new Map();
  const aliases = new Map();
  const members = new Map();
  const add = (map, key, item) => {
    const list = map.get(key) ?? [];
    if (!map.has(key)) map.set(key, list);
    list.push(item);
  };
  const active = new Set([...profile.common, ...Object.values(profile.families).flat()]);
  for (const name of active) {
    const groups = new Map();
    const entry = profile.archive[name];
    if (!entry) throw new Error('NET 运行库缺少锁定归档。');
    for (const row of entry.members) {
      portableMember(row.target);
      portableMember(row.path);
      const slash = row.target.indexOf('/');
      const group = row.target.slice(0, slash);
      if (slash < 1 || group !== 'common' && !Object.hasOwn(profile.families, group)) {
        throw new Error('NET 共享层包含未知的目录。');
      }
      const relative = row.target.slice(slash + 1);
      const part = relative.split('/')[0];
      add(groups, group, { row, relative, part });
      const key = group + '/' + part.toLowerCase();
      const owners = contents.get(key) ?? new Set();
      owners.add(name);
      contents.set(key, owners);
    }
    archives.set(name, groups);
  }
  for (const [name, groups] of archives) {
    const groupNames = [...groups.keys()].sort();
    const shared = groupNames.length > 1 && new Set([...groups.values()].map(projectionDigest)).size === 1 &&
      [...groups].every(([group, rows]) =>
        rows.every(({ part }) => contents.get(group + '/' + part.toLowerCase()).size === 1));
    const projection = new Map();
    for (const [group, rows] of groups) {
      const bucket = shared ? 'shared-' + groupNames.join('-')
        : group === 'common' && name === profile.sharedOps?.archive ? 'common-ops' : group;
      add(aliases, group, { bucket, archive: name });
      const layer = layers.get(bucket) ?? new Map();
      layers.set(bucket, layer);
      for (const { row, relative } of rows) {
        const identity = relative.toLowerCase();
        const previous = layer.get(identity);
        if (previous && (previous.relative !== relative || !sameFile(previous.row, row))) {
          throw new Error('NET 共享层包含冲突文件。');
        }
        layer.set(identity, { row, relative });
        const key = bucket + '/' + relative;
        if (!projection.has(key)) projection.set(key, { ...row, bucket, relative, legacyTargets: [] });
        projection.get(key).legacyTargets.push(row.target);
        members.set(row.target, { bucket, relative });
      }
    }
    archives.set(name, [...projection.values()]);
  }
  const folders = new Map([...layers].map(([bucket, rows]) => [
    bucket, bucket + '/r-' + projectionDigest([...rows.values()]).slice(0, 20),
  ]));
  const target = ({ bucket, relative }) => folders.get(bucket) + '/' + relative;
  const projections = new Map();
  return {
    artifact(entry) {
      let projection = projections.get(entry.name);
      if (!projection) {
        const members = archives.get(entry.name).map(({ path, bytes, sha256, legacyTargets, bucket, relative }) =>
          ({ path, bytes, sha256, target: target({ bucket, relative }), legacyTargets }));
        projection = { members, layer: true,
          key: digest([entry.sha256, members.map(({ path, bytes, sha256, target }) => [path, bytes, sha256, target])]) };
        projections.set(entry.name, projection);
      }
      return { ...entry, ...projection };
    },
    paths(entries, groups) {
      const names = new Set(entries.map(entry => entry.name));
      return Object.fromEntries([...aliases].filter(([group]) => groups.includes(group)).map(([group, rows]) => {
        const selected = [...new Set(rows.filter(row => names.has(row.archive)).map(row => row.bucket))];
        // Each lane keeps its own packages before the compatible shared ones.
        selected.sort((a, b) => (a === group ? -1 : b === group ? 1 : a.localeCompare(b)));
        return [group, selected.map(bucket => folders.get(bucket))];
      }));
    },
    member(name) { const row = members.get(name); return row && target(row); },
  };
}

function bytecodePlan(artifact, cacheTag) {
  const shipped = new Set(artifact.members.map(row => row.target.toLowerCase()));
  const members = artifact.members.flatMap(({ bytes, sha256, target }) => {
    if (!target.endsWith('.py')) return [];
    const slash = target.lastIndexOf('/');
    const cache = target.slice(0, slash + 1) + '__pycache__/' + target.slice(slash + 1, -3) + '.' + cacheTag + '.pyc';
    return shipped.has(cache.toLowerCase()) ? [] : [{ bytes, sha256, target, cache }];
  });
  return { key: artifact.key, members };
}

module.exports = { compileLayers, bytecodePlan };
