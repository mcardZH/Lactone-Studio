'use strict';
const { configureBridgeProtection, protect, unprotect } = require('./dpapi.cjs');
const { bridgeHealthSchema, resolveBridgeInstallation } = require('./installed-connection.cjs');

async function start() {
  if (process.argv[2] === '--check-migration-source') {
    const { runMigrationSourceCheck } = require('../es-migration-source.cjs');
    let reason;
    const status = await runMigrationSourceCheck(process.argv.slice(2), ES_MIGRATION_SOURCE_AUTHORITY, line => {
      reason = JSON.parse(line).rejectReason;
      process.stdout.write(line.endsWith('\n') ? line : line + '\n');
    });
    const installerStatus = { 'same-as-target': 3, 'version-unsupported': 4, 'version-newer': 5 };
    process.exitCode = status === 2 ? (installerStatus[reason] ?? status) : status;
    return;
  }
  if (process.argv[2] === '--uninstall-owned-slots' || process.argv[2] === '--retire-obsolete-staged') {
    const args = process.argv.slice(3);
    if (args.length !== 4 || args[0] !== '--bootstrap' || args[2] !== '--bootstrap-sha256') throw Error('卸载请求缺少原安装身份。');
    const { uninstallOwnedSlots, retireObsoleteStaged } = require('../installed-uninstall.cjs');
    const command = process.argv[2] === '--uninstall-owned-slots' ? uninstallOwnedSlots : retireObsoleteStaged;
    const result = await command(process.execPath, args[1], args[3]);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.status === 'busy') process.exitCode = 2;
    else if (result.status === 'partial') process.exitCode = 3;
    else if (result.status === 'complete' && result.preservedUpdateCache.length) process.exitCode = 4;
    return;
  }
  if (process.argv.length === 3 && process.argv[2] === '--health-check') {
    configureBridgeProtection(resolveBridgeInstallation().installRoot);
    const publicProbe = Buffer.from(bridgeHealthSchema);
    const recovered = await unprotect(await protect(publicProbe));
    if (!recovered.equals(publicProbe)) throw Error('Windows protection self-check failed');
    process.stdout.write(JSON.stringify({ schema: bridgeHealthSchema, dpapi: true }) + '\n');
    return;
  }
  await require('./stdio.cjs').main({ stable: true });
}

start().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
