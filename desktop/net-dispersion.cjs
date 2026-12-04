'use strict';

function validateNetDispersion(method, value) {
  if (value === undefined) return;
  // The public build has no NET catalog, but still loads the shared hosts.
  let methods;
  try {
    ({ methods } = require('./net-catalog.json'));
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') throw new Error('NET D3 dispersion is unavailable in this build');
    throw error;
  }
  const keys = ['pairCutoffAngstrom', 'coordinationCutoffAngstrom'];
  const recipe = Object.hasOwn(methods, method) && methods[method].externalDispersion;
  const expected = recipe === 'pbe-d3bj' ? 'pbe-d3-bj' : recipe;
  if (!expected || !value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'method' && !keys.includes(key)) ||
      (Object.hasOwn(value, 'method') && value.method !== expected) ||
      !keys.every(key => Object.hasOwn(value, key) && Number.isFinite(value[key]) && value[key] > 0) || value.pairCutoffAngstrom <= 2)
    throw new Error('Invalid NET D3 method or cutoff settings');
  return Object.fromEntries([...keys, ...(Object.hasOwn(value, 'method') ? ['method'] : [])].map(key => [key, value[key]]));
}

function matchesNetDispersionDevice(settings, primaryDevice, correctionDevice) {
  return correctionDevice === 'cpu' ||
    (primaryDevice === 'gpu' && settings.method !== 'rpbe-d3-zero' && correctionDevice === 'cuda');
}

module.exports = { validateNetDispersion, matchesNetDispersionDevice };
