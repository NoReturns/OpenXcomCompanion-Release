'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  VERIFIED_BUILD_SHA256,
  companionRuntimeLayout,
  evaluateInboxQuarantine,
  assessDeployReadiness,
  assessLauncherReadiness,
  checkRuntimeDllDependencies,
  buildDeployManifest,
} = require('../lib/companion-canonical-runtime.cjs');

describe('companion canonical runtime (M1-25A)', () => {
  it('resolves canonical layout paths from repo root', () => {
    const repo = path.resolve(__dirname, '../../..');
    const layout = companionRuntimeLayout(repo);
    assert.match(layout.runtimeExe, /runtime[\\/]m0[\\/]bin[\\/]openxcom\.exe$/i);
    assert.match(layout.snapshotYaml, /local[\\/]m0[\\/]tactical-live\.yaml$/);
    assert.match(layout.userDir, /local[\\/]m0[\\/]user$/);
  });

  it('quarantines inbox when terminal result exists (failed KNEEL case)', () => {
    const decision = evaluateInboxQuarantine({
      inboxExists: true,
      resultExists: true,
      resultStatus: 'REJECTED',
      resultParseError: false,
    });
    assert.equal(decision.action, 'quarantine');
  });

  it('blocks launch on EXECUTING result when inbox command_id does not match', () => {
    const decision = evaluateInboxQuarantine({
      inboxExists: true,
      resultExists: true,
      resultStatus: 'EXECUTING',
      resultParseError: false,
      inboxValue: { command_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      resultCommandId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    assert.equal(decision.action, 'block_launch');
  });

  it('allows launch for matching same-session orphan EXECUTING inbox (engine resume on first tick)', () => {
    const commandId = '4edcb66798fd0c658d6e4a284d226aba';
    const sessionId = 'd9eaee51df461c01e9fb601690f39147';
    const decision = evaluateInboxQuarantine({
      inboxExists: true,
      resultExists: true,
      resultStatus: 'EXECUTING',
      resultParseError: false,
      inboxValue: { command_id: commandId, session_id: sessionId },
      resultCommandId: commandId,
      snapshotBinding: {
        sessionId,
        snapshotSha256: 'f56f1c97b4ad22daa117e38fceb871501a464ba03240b02f7ca469247e4d8886',
        turn: 1,
        stateVersion: 0,
      },
    });
    assert.equal(decision.action, 'warn');
    assert.equal(decision.reason, 'orphan_executing_resume');
  });

  it('quarantines cross-session EXECUTING pair when snapshot session differs', () => {
    const commandId = 'synthetic-session-a-auto-29';
    const decision = evaluateInboxQuarantine({
      inboxExists: true,
      resultExists: true,
      resultStatus: 'EXECUTING',
      resultParseError: false,
      inboxValue: {
        command_id: commandId,
        session_id: '0900aaf614e9efb2838c6c4ef2a5c56f',
      },
      resultCommandId: commandId,
      snapshotBinding: {
        sessionId: 'd9eaee51df461c01e9fb601690f39147',
        snapshotSha256: 'f56f1c97b4ad22daa117e38fceb871501a464ba03240b02f7ca469247e4d8886',
        turn: 1,
        stateVersion: 0,
      },
    });
    assert.equal(decision.action, 'quarantine');
    assert.equal(decision.reason, 'stale_session_executing_orphan');
  });

  it('blocks launch when session identity for EXECUTING pair is ambiguous', () => {
    const commandId = '4edcb66798fd0c658d6e4a284d226aba';
    const decision = evaluateInboxQuarantine({
      inboxExists: true,
      resultExists: true,
      resultStatus: 'EXECUTING',
      resultParseError: false,
      inboxValue: { command_id: commandId, session_id: '0900aaf614e9efb2838c6c4ef2a5c56f' },
      resultCommandId: commandId,
    });
    assert.equal(decision.action, 'block_launch');
    assert.equal(decision.reason, 'ambiguous_session_identity');
  });

  it('does not quarantine when inbox absent', () => {
    const decision = evaluateInboxQuarantine({
      inboxExists: false,
      resultExists: true,
      resultStatus: 'COMPLETED',
      resultParseError: false,
    });
    assert.equal(decision.action, 'none');
  });

  it('refuses deploy when OpenXcom is running', () => {
    const layout = companionRuntimeLayout(path.resolve(__dirname, '../../..'));
    const readiness = assessDeployReadiness({
      buildExePath: layout.buildReleaseExe,
      buildSha256: VERIFIED_BUILD_SHA256,
      runtimeExePath: layout.runtimeExe,
      runtimeBin: layout.runtimeBin,
      openXcomRunning: true,
      existsSync: () => true,
    });
    assert.equal(readiness.ok, false);
    assert.match(readiness.errors.join(' '), /running/i);
  });

  it('refuses deploy when build hash differs', () => {
    const layout = companionRuntimeLayout(path.resolve(__dirname, '../../..'));
    const readiness = assessDeployReadiness({
      buildExePath: layout.buildReleaseExe,
      buildSha256: 'deadbeef',
      runtimeExePath: layout.runtimeExe,
      runtimeBin: layout.runtimeBin,
      openXcomRunning: false,
      existsSync: () => true,
    });
    assert.equal(readiness.ok, false);
    assert.match(readiness.errors.join(' '), /SHA-256 mismatch/i);
  });

  it('launcher requires verified runtime hash', () => {
    const layout = companionRuntimeLayout(path.resolve(__dirname, '../../..'));
    const readiness = assessLauncherReadiness({
      runtimeExePath: layout.runtimeExe,
      runtimeSha256: 'bad',
      manifestSha256: VERIFIED_BUILD_SHA256,
      snapshotPath: layout.snapshotYaml,
      userDirPath: layout.userDir,
      inboxDecision: { action: 'none' },
      existsSync: () => true,
    });
    assert.equal(readiness.ok, false);
  });

  it('launcher accepts verified runtime hash and quarantined inbox', () => {
    const layout = companionRuntimeLayout(path.resolve(__dirname, '../../..'));
    const readiness = assessLauncherReadiness({
      runtimeExePath: layout.runtimeExe,
      runtimeSha256: VERIFIED_BUILD_SHA256,
      manifestSha256: VERIFIED_BUILD_SHA256,
      snapshotPath: layout.snapshotYaml,
      userDirPath: layout.userDir,
      inboxDecision: { action: 'none' },
      existsSync: (p) => p !== layout.snapshotYaml,
    });
    assert.equal(readiness.ok, true);
    assert.ok(readiness.warnings.length >= 1);
  });

  it('buildDeployManifest records schema and sha', () => {
    const doc = buildDeployManifest({
      sha256: VERIFIED_BUILD_SHA256,
      sourceExe: 'C:\\build\\openxcom.exe',
      sizeBytes: 3694080,
      deployedAtIso: '2026-11-04T10:00:00.000Z',
    });
    assert.equal(doc.schema_version, 1);
    assert.equal(doc.sha256, VERIFIED_BUILD_SHA256);
  });

  it('runtime DLL checklist includes SDL and yaml-cpp', () => {
    const bin = path.join('example-runtime', 'bin');
    const present = new Set(['SDL.dll', 'SDL_image.dll', 'SDL_mixer.dll', 'SDL_gfx.dll', 'yaml-cpp.dll', 'zlib1.dll']
      .map((name) => path.join(bin, name)));
    const exists = (filename) => present.has(filename);
    assert.equal(checkRuntimeDllDependencies(bin, exists).ok, true);
    present.delete(path.join(bin, 'yaml-cpp.dll'));
    assert.deepEqual(checkRuntimeDllDependencies(bin, exists), { ok: false, missing: ['yaml-cpp.dll'] });
  });
});
