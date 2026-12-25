'use strict';

function isolatedPythonArgs(...args) {
  return ['-I', '-B', '-X', 'utf8', ...args];
}

module.exports = { isolatedPythonArgs };
