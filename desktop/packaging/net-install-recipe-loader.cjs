'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const readInventory = {
  'net-install-members-aimnet.json': () => readFileSync(join(__dirname, 'net-install-members-aimnet.json')),
  'net-install-members-common-cpu.json': () => readFileSync(join(__dirname, 'net-install-members-common-cpu.json')),
  'net-install-members-common.json': () => readFileSync(join(__dirname, 'net-install-members-common.json')),
  'net-install-members-orb.json': () => readFileSync(join(__dirname, 'net-install-members-orb.json')),
  'net-install-members-pet.json': () => readFileSync(join(__dirname, 'net-install-members-pet.json')),
  'net-install-members-solvent.json': () => readFileSync(join(__dirname, 'net-install-members-solvent.json')),
};

function loadNetRecipe() {
  const recipe = JSON.parse(readFileSync(join(__dirname, 'net-install-recipe.json'), 'utf8'));
  for (const profile of Object.values(recipe.profiles)) {
    const members = new Map();
    for (const { file, sha256 } of profile.memberFiles) {
      if (!Object.hasOwn(readInventory, file)) {
        throw new Error('Invalid NET component inventory name');
      }
      const bytes = readInventory[file]();
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('NET component inventory differs from the release recipe');
      }
      for (const [name, rows] of Object.entries(JSON.parse(bytes))) {
        if (!Object.hasOwn(profile.archive, name)) throw new Error('NET component has no archive source');
        const previous = members.get(name) ?? [];
        members.set(name, previous.concat(rows));
      }
    }
    for (const [name, source] of Object.entries(profile.archive)) {
      if (!members.get(name)?.length) throw new Error('NET archive has no component inventory');
      source.members = members.get(name);
    }
  }
  return recipe;
}

module.exports = { loadNetRecipe };
