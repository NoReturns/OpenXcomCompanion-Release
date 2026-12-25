'use strict';

const { execFile, execFileSync } = require('node:child_process');
const testIsolation = require('./test-isolation-guard.cjs');

// AUD-027: test processes get the preventive isolation guards from the first library require.
testIsolation.ensureInstalled();

/**
 * execFileSync with windowsHide on Win32 so gh/PowerShell do not flash console windows (M1-25F).
 */
function execFileSyncHidden(file, args, options = {}, execImpl = execFileSync) {
  if (execImpl === execFileSync) {
    testIsolation.assertRealGhSpawnAllowed(file, args);
  }
  const opts = { ...options };
  if (process.platform === 'win32') {
    opts.windowsHide = true;
  }
  return execImpl(file, args, opts);
}

/**
 * Non-blocking execFile with windowsHide on Win32. Resolves stdout; rejects on spawn failure,
 * non-zero exit or timeout. Used where a synchronous call would stall the daemon event loop
 * (and therefore its heartbeat) — RETRIEVE-FIX-01.
 */
function execFileHiddenAsync(file, args, options = {}, execImpl = execFile) {
  if (execImpl === execFile) {
    testIsolation.assertRealGhSpawnAllowed(file, args);
  }
  const opts = { encoding: 'utf8', ...options };
  if (process.platform === 'win32') {
    opts.windowsHide = true;
  }
  return new Promise((resolve, reject) => {
    execImpl(file, args, opts, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
    });
  });
}

module.exports = {
  execFileSyncHidden,
  execFileHiddenAsync,
};
