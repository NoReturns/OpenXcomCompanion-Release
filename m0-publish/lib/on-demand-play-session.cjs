'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomic } = require('./local-atomic.cjs');
const { appendDiagnosticEvent } = require('./on-demand-daemon-diagnostics.cjs');
const {
  canonicalSnapshotPath,
  readOwnershipRecord,
  discoverLiveDaemonForSnapshot,
  ownershipMatchesToken,
} = require('./on-demand-daemon-ownership.cjs');
const {
  DAEMON_STATE,
  listVerifiedDaemonsForSnapshot,
  reconcileDaemonMarkersForStoppedPid,
  verifyDaemonProcessIdentityForPid,
} = require('./on-demand-daemon-health.cjs');
const {
  isProcessRunning,
  stopProcessTree,
  DAEMON_SCRIPT_NAME,
  getProcessCreationIdentity,
  isProcessQueryUnknownResult,
  PID_CREATION_SKEW_MS,
} = require('./on-demand-daemon-process.cjs');

function pidIsRunning(pid, deps = {}) {
  if (typeof deps.isProcessRunning === 'function') {
    return deps.isProcessRunning(pid);
  }
  return isProcessRunning(pid, deps.platform);
}

const PLAY_SESSION_LEASE_FILENAME = '.companion-play-session-lease.json';
const PLAY_SESSION_SCHEMA_VERSION = 1;

function resolvePlaySessionLeasePath(snapshotDir) {
  return path.join(snapshotDir, PLAY_SESSION_LEASE_FILENAME);
}

function readPlaySessionLease(snapshotDir, io = {}) {
  const existsSync = io.existsSync ?? fs.existsSync;
  const readFileSync = io.readFileSync ?? fs.readFileSync;
  const leasePath = resolvePlaySessionLeasePath(snapshotDir);
  if (!existsSync(leasePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(leasePath, 'utf8'));
  } catch {
    return null;
  }
}

function writePlaySessionLease(snapshotDir, payload, io = {}) {
  const writeFileSync = io.writeFileSync ?? fs.writeFileSync;
  const renameSync = io.renameSync ?? fs.renameSync;
  writeJsonAtomic(resolvePlaySessionLeasePath(snapshotDir), {
    schema_version: PLAY_SESSION_SCHEMA_VERSION,
    updated_at_ms: Date.now(),
    ...payload,
  }, writeFileSync, renameSync);
}

function removePlaySessionLease(snapshotDir, io = {}) {
  const existsSync = io.existsSync ?? fs.existsSync;
  const unlinkSync = io.unlinkSync ?? fs.unlinkSync;
  const leasePath = resolvePlaySessionLeasePath(snapshotDir);
  if (existsSync(leasePath)) {
    unlinkSync(leasePath);
  }
}

function isForeignPlaySessionActive(lease, sessionId, deps = {}) {
  if (!lease || !lease.session_id) {
    return false;
  }
  if (sessionId && lease.session_id === sessionId) {
    return false;
  }
  if (Number.isFinite(lease.game_pid) && pidIsRunning(lease.game_pid, deps)) {
    return true;
  }
  if (Number.isFinite(lease.launcher_pid) && pidIsRunning(lease.launcher_pid, deps)) {
    return true;
  }
  return false;
}

function normalizePidList(pids) {
  const out = new Set();
  for (const pid of pids ?? []) {
    const n = Number(pid);
    if (Number.isFinite(n) && n > 0) {
      out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function reconcilePlaySessionLeaseAfterFailedDaemonStart(options = {}) {
  const snapshotPath = canonicalSnapshotPath(options.snapshotPath);
  const snapshotDir = path.dirname(snapshotPath);
  const deps = options.deps ?? {};
  const sessionId = options.sessionId;
  const launcherPid = options.launcherPid != null ? Number(options.launcherPid) : null;
  if (!sessionId) {
    return { ok: false, reason: 'session_id_required' };
  }
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return { ok: true, action: 'lease_replaced_or_missing' };
  }
  if (launcherPid != null && Number(lease.launcher_pid) !== launcherPid) {
    return { ok: true, action: 'launcher_mismatch' };
  }
  if (Number.isFinite(lease.game_pid) && pidIsRunning(lease.game_pid, deps)) {
    return { ok: false, reason: 'game_still_running', deferred: true };
  }
  const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
  if (inventory.verified.length > 0) {
    return { ok: false, reason: 'verified_daemon_still_live' };
  }
  const { readDaemonReady } = require('./on-demand-daemon-process.cjs');
  const ready = readDaemonReady(snapshotDir, deps);
  if (ready?.pid && pidIsRunning(ready.pid, deps)) {
    return { ok: false, reason: 'daemon_process_still_running_with_ready_marker' };
  }
  removePlaySessionLease(snapshotDir, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_lease_reconciled',
    session_id: sessionId,
    via: 'failed_daemon_start',
    launcher_pid: launcherPid,
  }, deps);
  return { ok: true, action: 'lease_removed', removed: true };
}

function beginCompanionPlaySession(options = {}) {
  const snapshotPath = canonicalSnapshotPath(options.snapshotPath);
  const snapshotDir = path.dirname(snapshotPath);
  const deps = options.deps ?? {};
  const launcherPid = Number(options.launcherPid ?? process.pid);
  const nowMs = options.nowMs ?? Date.now();

  const existing = readPlaySessionLease(snapshotDir, deps);
  if (existing && isForeignPlaySessionActive(existing, null, deps)) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_begin_blocked',
      reason: 'foreign_play_session_active',
      foreign_session_id: existing.session_id,
      foreign_game_pid: existing.game_pid ?? null,
    }, deps);
    return {
      ok: false,
      error: 'Another companion play session is still active for this snapshot.',
      blocker: 'foreign_play_session_active',
      lease: existing,
    };
  }

  const sessionId = options.sessionId ?? crypto.randomBytes(16).toString('hex');
  const lease = {
    session_id: sessionId,
    snapshot_path: snapshotPath,
    launcher_pid: launcherPid,
    game_pid: null,
    daemon_pids: normalizePidList(options.daemonPids),
    claimed_at_ms: nowMs,
  };
  writePlaySessionLease(snapshotDir, lease, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_began',
    session_id: sessionId,
    launcher_pid: launcherPid,
  }, deps);
  return { ok: true, sessionId, lease };
}

function updatePlaySessionLease(snapshotDir, sessionId, patch, io = {}) {
  const lease = readPlaySessionLease(snapshotDir, io);
  if (!lease || lease.session_id !== sessionId) {
    return { ok: false, reason: 'lease_mismatch' };
  }
  const next = {
    ...lease,
    ...patch,
    session_id: sessionId,
    daemon_pids: patch.daemon_pids
      ? normalizePidList(patch.daemon_pids)
      : normalizePidList(lease.daemon_pids),
    updated_at_ms: Date.now(),
  };
  writePlaySessionLease(snapshotDir, next, io);
  return { ok: true, lease: next };
}

function registerPlaySessionDaemonPid(snapshotPath, sessionId, daemonPid, deps = {}) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return { ok: false, reason: 'lease_mismatch' };
  }
  const daemonPids = normalizePidList([...(lease.daemon_pids ?? []), daemonPid]);
  return updatePlaySessionLease(snapshotDir, sessionId, { daemon_pids: daemonPids }, deps);
}

const OPENXCOM_GAME_EXE_NAME = 'openxcom.exe';

function isOpenXcomGameExecutable(executablePath) {
  return typeof executablePath === 'string'
    && executablePath.length > 0
    && path.basename(executablePath).toLowerCase() === OPENXCOM_GAME_EXE_NAME;
}

/** Operator guidance for each registration refusal (ASTER-COMPANION-REMEDIATION-P0 Stage 2). */
const GAME_REGISTRATION_HINTS = Object.freeze({
  lease_mismatch: 'The play session was replaced or ended; relaunch through the companion launcher.',
  invalid_game_pid: 'The launcher did not supply a valid game process id; relaunch through the companion launcher.',
  game_already_registered: 'This play session already has a different game bound; relaunch to start a new session.',
  launch_identity_incomplete: 'The launcher could not read the game start time and path from its process handle; relaunch.',
  launch_identity_not_openxcom: 'The launched process is not openxcom.exe; check the launcher configuration.',
  launch_identity_mismatch: 'The process now holding the launched pid does not match the launched game; relaunch.',
  game_process_not_found: 'The game process exited before it could be registered; relaunch.',
  game_identity_unknown: 'Windows process information (WMI) did not answer while the game registered. '
    + 'Commands stay refused for this session. Relaunch with the current launcher, which binds the game from its process handle.',
  game_identity_incomplete: 'Windows returned the game process without a start time or executable path (for example an elevated game '
    + 'with a non-elevated relay). Commands stay refused for this session. Relaunch both at the same elevation with the current launcher.',
  not_openxcom_executable: 'The registered pid is not openxcom.exe; relaunch through the companion launcher.',
});

function refuseGameRegistration(snapshotDir, lease, sessionId, gamePid, reason, detail, deps) {
  const hint = GAME_REGISTRATION_HINTS[reason] ?? 'Relaunch through the companion launcher.';
  appendDiagnosticEvent(snapshotDir, {
    kind: 'game_registration_refused',
    session_id: sessionId,
    game_pid: Number.isFinite(Number(gamePid)) ? Number(gamePid) : null,
    reason,
    detail: detail ?? null,
    hint,
  }, deps);
  if (lease && lease.session_id === sessionId && !Number.isFinite(lease.game_pid)) {
    // Recorded so the watchdog and delivery gate can name the cause; game_pid stays unset.
    updatePlaySessionLease(snapshotDir, sessionId, {
      game_registration_refused: { reason, detail: detail ?? null, at_ms: deps.nowMs ?? Date.now() },
    }, deps);
  }
  return { ok: false, reason, detail: detail ?? null, hint };
}

/**
 * Bind the play session to its game process (AUD-003, AUD-010; REMEDIATION-P0 Stage 2).
 *
 * The lease records game_pid only together with a verified creation time and executable path:
 *   - launchIdentity { creationMs, executablePath } comes from the launcher's own process handle
 *     (Start-Process -PassThru: StartTime, Path), so it names the process that was launched, with
 *     no WMI involved. A WMI answer, when available, must agree with it (otherwise the pid already
 *     belongs to another process); an unanswered WMI query does not block it.
 *   - Without launchIdentity (legacy launchers) the WMI answer at registration must be complete.
 * Anything else is refused: game_pid stays unset, so delivery is refused ('game_not_bound' /
 * 'game_registration_refused') and the session's existing grace and shutdown rules apply.
 * A registered identity is never replaced or completed later (no backfill): re-registration of
 * the same pid and identity is idempotent, anything else is refused.
 */
function registerPlaySessionGamePid(snapshotPath, sessionId, gamePid, deps = {}, launchIdentity = null) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return refuseGameRegistration(snapshotDir, null, sessionId, gamePid, 'lease_mismatch', null, deps);
  }
  const pid = Number(gamePid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return refuseGameRegistration(snapshotDir, lease, sessionId, gamePid, 'invalid_game_pid', null, deps);
  }

  let bound = null;
  let source = null;
  const query = getProcessCreationIdentity(pid, deps);
  const queryUnknown = isProcessQueryUnknownResult(query);
  if (launchIdentity) {
    const creationMs = Number(launchIdentity.creationMs);
    const executablePath = typeof launchIdentity.executablePath === 'string' ? launchIdentity.executablePath : '';
    if (!Number.isFinite(creationMs) || creationMs <= 0 || !executablePath) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'launch_identity_incomplete', null, deps);
    }
    if (!isOpenXcomGameExecutable(executablePath)) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'launch_identity_not_openxcom', executablePath, deps);
    }
    if (!queryUnknown && query.ok === false) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'game_process_not_found', query.reason ?? null, deps);
    }
    if (!queryUnknown && query.ok) {
      if (Number.isFinite(query.creationMs) && Math.abs(query.creationMs - creationMs) > PID_CREATION_SKEW_MS) {
        return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'launch_identity_mismatch',
          `creation ${query.creationMs} vs launched ${creationMs}`, deps);
      }
      if (query.executablePath && String(query.executablePath).toLowerCase() !== executablePath.toLowerCase()) {
        return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'launch_identity_mismatch',
          `path ${query.executablePath} vs launched ${executablePath}`, deps);
      }
    }
    bound = { creationMs, executablePath };
    source = 'launcher_process_handle';
  } else {
    if (queryUnknown) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'game_identity_unknown', query?.reason ?? null, deps);
    }
    if (query.ok === false) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'game_process_not_found', query.reason ?? null, deps);
    }
    if (!query.executablePath || !Number.isFinite(query.creationMs)) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'game_identity_incomplete',
        `creation=${query.creationMs ?? null} path=${query.executablePath ?? null}`, deps);
    }
    if (!isOpenXcomGameExecutable(query.executablePath)) {
      return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'not_openxcom_executable', query.executablePath, deps);
    }
    bound = { creationMs: query.creationMs, executablePath: query.executablePath };
    source = 'process_query_at_registration';
  }

  if (Number.isFinite(lease.game_pid)) {
    const same = lease.game_pid === pid
      && lease.game_creation_ms === bound.creationMs
      && typeof lease.game_executable_path === 'string'
      && lease.game_executable_path.toLowerCase() === bound.executablePath.toLowerCase();
    if (same) {
      return { ok: true, lease, idempotent: true };
    }
    return refuseGameRegistration(snapshotDir, lease, sessionId, pid, 'game_already_registered',
      `bound pid ${lease.game_pid}`, deps);
  }

  const nowMs = deps.nowMs ?? Date.now();
  const result = updatePlaySessionLease(snapshotDir, sessionId, {
    game_pid: pid,
    game_registered_at_ms: nowMs,
    game_creation_ms: bound.creationMs,
    game_executable_path: bound.executablePath,
    game_identity_source: source,
    game_registration_refused: null,
  }, deps);
  if (result.ok) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'game_registered',
      session_id: sessionId,
      game_pid: pid,
      identity_source: source,
      wmi: queryUnknown ? 'unknown' : (query.ok ? 'answered' : 'not_found'),
    }, deps);
  }
  return result;
}

function adoptDaemonIntoPlaySessionLease(snapshotPath, daemonPid, sessionId, deps = {}) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return { ok: false, reason: 'lease_mismatch' };
  }
  const verified = verifyDaemonProcessIdentityForPid(snapshotPath, Number(daemonPid), deps);
  if (!verified.ok) {
    return { ok: false, reason: 'daemon_not_verified_for_adopt', detail: verified.reason };
  }
  const prior = normalizePidList(lease.daemon_pids);
  const daemonPids = normalizePidList([...prior, daemonPid]);
  if (daemonPids.length === prior.length) {
    return { ok: true, adopted: false, lease };
  }
  const updated = updatePlaySessionLease(snapshotDir, sessionId, { daemon_pids: daemonPids }, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_daemon_adopted',
    session_id: sessionId,
    pid: daemonPid,
  }, deps);
  return { ...updated, adopted: true };
}

function classifyShutdownTargets(snapshotPath, sessionId, deps = {}) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return {
      ok: false,
      reason: 'lease_mismatch',
      stopPids: [],
      refusedPids: [],
      ambiguous: false,
    };
  }

  const foreignActive = isForeignPlaySessionActive(
    readPlaySessionLease(snapshotDir, deps),
    sessionId,
    deps,
  );
  if (foreignActive) {
    return {
      ok: false,
      reason: 'foreign_play_session_active',
      stopPids: [],
      refusedPids: [],
      ambiguous: true,
    };
  }

  if (Number.isFinite(lease.game_pid) && pidIsRunning(lease.game_pid, deps)) {
    return {
      ok: false,
      reason: 'game_still_running',
      stopPids: [],
      refusedPids: [],
      ambiguous: false,
    };
  }

  const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
  const sessionPids = new Set(normalizePidList(lease.daemon_pids));
  const verifiedLive = inventory.verified.map((row) => row.pid);
  const ownership = readOwnershipRecord(snapshotDir, deps);

  const stopPids = [];
  const refusedPids = [];
  let ambiguous = false;

  if (verifiedLive.length === 0) {
    return { ok: true, reason: 'no_live_daemons', stopPids, refusedPids, ambiguous: false, inventory, lease };
  }

  if (verifiedLive.length === 1) {
    stopPids.push(verifiedLive[0]);
    return { ok: true, reason: 'single_verified_daemon', stopPids, refusedPids, ambiguous: false, inventory, lease };
  }

  const ownershipMatchesLive = ownership
    && verifiedLive.includes(ownership.pid);
  const sessionCoversAll = verifiedLive.every((pid) => sessionPids.has(pid));

  if (sessionCoversAll) {
    stopPids.push(...verifiedLive);
    return {
      ok: true,
      reason: 'split_brain_session_covered',
      stopPids,
      refusedPids,
      ambiguous: false,
      inventory,
      lease,
    };
  }

  for (const pid of verifiedLive) {
    if (sessionPids.has(pid)) {
      stopPids.push(pid);
    } else {
      refusedPids.push(pid);
      ambiguous = true;
    }
  }

  if (!ambiguous && ownershipMatchesLive && stopPids.length === 0) {
    stopPids.push(ownership.pid);
  }

  return {
    ok: !ambiguous || stopPids.length > 0,
    reason: ambiguous ? 'split_brain_ambiguous' : 'split_brain_resolved',
    stopPids: normalizePidList(stopPids),
    refusedPids: normalizePidList(refusedPids),
    ambiguous,
    inventory,
    lease,
    ownershipPid: ownership?.pid ?? null,
  };
}

/**
 * CERT-01A: the daemon's own watchdog may stop it (game exited) between shutdown planning and
 * this call. With the identity verified during planning (expected.creationMs), a daemon that is
 * no longer verified counts as already exited only when that exact identity is confirmed gone:
 *   - the pid no longer exists (a definitive process.kill(pid, 0) answer), or
 *   - the pid now belongs to a process with a different creation time (pid reuse); that
 *     process is never signalled.
 * Anything else (identity query unanswered, same identity still running but no longer
 * verified, no expected identity supplied) keeps the not_verified_for_snapshot refusal.
 */
function confirmVerifiedDaemonIdentityGone(pid, expected, deps) {
  const expectedCreationMs = Number(expected?.creationMs);
  if (!Number.isFinite(expectedCreationMs) || expectedCreationMs <= 0) {
    return { gone: false, detail: 'no_expected_identity' };
  }
  if (!pidIsRunning(pid, deps)) {
    return { gone: true, how: 'process_not_running' };
  }
  const current = getProcessCreationIdentity(pid, deps);
  if (isProcessQueryUnknownResult(current)) {
    return { gone: false, detail: `identity_query_unknown:${current?.reason ?? 'no_answer'}` };
  }
  if (current.ok === false) {
    return { gone: true, how: 'process_not_found' };
  }
  if (!Number.isFinite(current.creationMs)) {
    return { gone: false, detail: 'identity_creation_unavailable' };
  }
  if (Math.abs(current.creationMs - expectedCreationMs) > PID_CREATION_SKEW_MS) {
    return { gone: true, how: 'pid_reused_by_other_process' };
  }
  return { gone: false, detail: 'same_identity_still_running_unverified' };
}

function stopVerifiedDaemonPid(snapshotPath, pid, deps = {}, expected = null) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
  const isVerified = inventory.verified.some((row) => row.pid === pid);
  if (!isVerified) {
    const rejected = inventory.rejected?.find((row) => row.pid === pid);
    const exitCheck = confirmVerifiedDaemonIdentityGone(pid, expected, deps);
    if (exitCheck.gone) {
      const reconciled = exitCheck.how === 'pid_reused_by_other_process'
        ? { ok: false, reason: 'skipped_pid_reused' }
        : reconcileDaemonMarkersForStoppedPid(snapshotDir, snapshotPath, pid, deps);
      appendDiagnosticEvent(snapshotDir, {
        kind: 'play_session_daemon_already_exited',
        pid,
        how: exitCheck.how,
        expected_creation_ms: Number(expected.creationMs),
        reconciled: reconciled.ok,
      }, deps);
      return { ok: true, pid, stopped: false, alreadyExited: true, how: exitCheck.how, reconciled };
    }
    return {
      ok: false,
      reason: 'not_verified_for_snapshot',
      pid,
      detail: rejected?.reason ?? exitCheck.detail,
    };
  }
  const identityRow = inventory.verified.find((row) => row.pid === pid);
  const plannedCreationMs = Number(expected?.creationMs);
  const currentCreationMs = Number(identityRow?.identity?.creationMs);
  if (Number.isFinite(plannedCreationMs) && plannedCreationMs > 0 && Number.isFinite(currentCreationMs)
      && Math.abs(currentCreationMs - plannedCreationMs) > PID_CREATION_SKEW_MS) {
    // The planned daemon is gone and its pid now names another process: never signal it.
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_daemon_already_exited',
      pid,
      how: 'pid_reused_by_other_process',
      expected_creation_ms: plannedCreationMs,
      current_creation_ms: currentCreationMs,
      reconciled: false,
    }, deps);
    return {
      ok: true, pid, stopped: false, alreadyExited: true, how: 'pid_reused_by_other_process',
      reconciled: { ok: false, reason: 'skipped_pid_reused' },
    };
  }
  const commandLine = identityRow?.identity?.commandLine ?? identityRow?.identity?.process?.commandLine ?? '';
  if (!commandLine.includes(DAEMON_SCRIPT_NAME)) {
    return { ok: false, reason: 'refuse_non_daemon_command_line', pid };
  }
  const stopFn = deps.stopProcessTree ?? stopProcessTree;
  const stopped = stopFn(pid, deps);
  if (!stopped && pidIsRunning(pid, deps)) {
    return { ok: false, reason: 'stop_failed', pid, detail: 'process_still_running_after_stop' };
  }
  const reconciled = reconcileDaemonMarkersForStoppedPid(snapshotDir, snapshotPath, pid, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_daemon_stopped',
    pid,
    reconciled: reconciled.ok,
    state: DAEMON_STATE.STOPPED,
  }, deps);
  return { ok: true, pid, stopped, reconciled };
}

function reconcilePlaySessionLeaseForExitingDaemon(options = {}) {
  const snapshotPath = canonicalSnapshotPath(options.snapshotPath);
  const snapshotDir = path.dirname(snapshotPath);
  const deps = options.deps ?? {};
  const sessionId = options.sessionId;
  const daemonPid = Number(options.daemonPid ?? process.pid);
  const shutdownReason = options.shutdownReason ?? 'daemon_exit';
  const { verifyLeasedGameIdentity } = require('./on-demand-game-session.cjs');

  if (!sessionId) {
    return { ok: false, reason: 'session_id_required' };
  }

  let lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease) {
    return { ok: true, action: 'no_lease', removed: false };
  }

  if (lease.session_id !== sessionId) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_lease_reconcile_skipped',
      reason: 'lease_session_replaced',
      expected_session_id: sessionId,
      lease_session_id: lease.session_id,
      daemon_pid: daemonPid,
    }, deps);
    return { ok: true, action: 'skipped_newer_session', removed: false };
  }

  const leaseSnapshot = canonicalSnapshotPath(lease.snapshot_path || '');
  if (leaseSnapshot !== snapshotPath) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_lease_reconcile_refused',
      reason: 'snapshot_path_mismatch',
      session_id: sessionId,
      daemon_pid: daemonPid,
    }, deps);
    return { ok: false, reason: 'snapshot_path_mismatch' };
  }

  if (Number.isFinite(lease.game_pid)) {
    const gameIdentity = verifyLeasedGameIdentity(lease, deps);
    // TECH-DEBT-01: an unanswered identity query is not evidence that the game exited, so the
    // lease of a possibly running game is kept.
    const identityUnknown = gameIdentity.status === 'unknown';
    if ((gameIdentity.alive && gameIdentity.ok) || identityUnknown) {
      const reason = identityUnknown ? 'game_identity_unknown' : 'game_still_running';
      appendDiagnosticEvent(snapshotDir, {
        kind: 'play_session_lease_reconcile_deferred',
        reason,
        session_id: sessionId,
        game_pid: lease.game_pid,
        daemon_pid: daemonPid,
      }, deps);
      return { ok: false, reason, deferred: true };
    }
  }

  const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
  const liveVerifiedPids = inventory.verified.map((row) => row.pid);
  const otherLiveVerified = liveVerifiedPids.filter((pid) => pid !== daemonPid);

  lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    return { ok: true, action: 'lease_replaced_during_reconcile', removed: false };
  }

  const liveSet = new Set(liveVerifiedPids);
  const staleDaemonPids = normalizePidList(lease.daemon_pids)
    .filter((pid) => !liveSet.has(pid));

  const selfVerified = verifyDaemonProcessIdentityForPid(snapshotPath, daemonPid, deps);
  const registeredOnLease = normalizePidList(lease.daemon_pids).includes(daemonPid);
  const ownership = readOwnershipRecord(snapshotDir, deps);
  const ownsSessionViaToken = ownershipMatchesToken(ownership, options.ownershipToken)
    && ownership.pid === daemonPid;
  if (!selfVerified.ok && !registeredOnLease && !ownsSessionViaToken) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_lease_reconcile_refused',
      reason: 'daemon_not_authorized',
      session_id: sessionId,
      daemon_pid: daemonPid,
      detail: selfVerified.reason,
    }, deps);
    return { ok: false, reason: 'daemon_not_authorized_for_lease' };
  }

  if (otherLiveVerified.length > 0) {
    const prunedDaemonPids = normalizePidList(otherLiveVerified);
    updatePlaySessionLease(snapshotDir, sessionId, { daemon_pids: prunedDaemonPids }, deps);
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_lease_pruned',
      session_id: sessionId,
      daemon_pid: daemonPid,
      stale_daemon_pids: staleDaemonPids,
      live_daemon_pids: prunedDaemonPids,
      via: 'daemon_watchdog',
    }, deps);
    return {
      ok: true,
      action: 'pruned_other_live_daemon',
      removed: false,
      stale_daemon_pids: staleDaemonPids,
      other_live: otherLiveVerified,
    };
  }

  removePlaySessionLease(snapshotDir, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_shutdown_complete',
    session_id: sessionId,
    via: 'daemon_watchdog',
    shutdown_reason: shutdownReason,
    daemon_pid: daemonPid,
    stale_daemon_pids: staleDaemonPids,
    stop_pids: [daemonPid],
    refused_pids: [],
    ambiguous: false,
    errors: [],
  }, deps);

  return {
    ok: true,
    action: 'lease_removed',
    removed: true,
    stale_daemon_pids: staleDaemonPids,
  };
}

function shutdownCompanionPlaySession(options = {}) {
  const snapshotPath = canonicalSnapshotPath(options.snapshotPath);
  const snapshotDir = path.dirname(snapshotPath);
  const deps = options.deps ?? {};
  const sessionId = options.sessionId;
  const launcherPid = options.launcherPid ?? null;

  if (!sessionId) {
    return { ok: false, error: 'sessionId required', code: 'invalid_args' };
  }

  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease || lease.session_id !== sessionId) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_shutdown_refused',
      reason: 'lease_mismatch',
      session_id: sessionId,
    }, deps);
    return { ok: false, error: 'Play session lease mismatch; refusing shutdown.', code: 'lease_mismatch' };
  }

  if (launcherPid != null && Number(lease.launcher_pid) !== Number(launcherPid)) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_shutdown_refused',
      reason: 'launcher_pid_mismatch',
      session_id: sessionId,
      expected_launcher_pid: lease.launcher_pid,
      actual_launcher_pid: launcherPid,
    }, deps);
    return { ok: false, error: 'Launcher PID does not match play session lease.', code: 'launcher_mismatch' };
  }

  const discovered = discoverLiveDaemonForSnapshot(snapshotPath, deps);
  if (discovered.found) {
    const merged = normalizePidList([
      ...(lease.daemon_pids ?? []),
      ...(discovered.livePids ?? []),
    ]);
    updatePlaySessionLease(snapshotDir, sessionId, { daemon_pids: merged }, deps);
  }

  const plan = classifyShutdownTargets(snapshotPath, sessionId, deps);

  if (plan.reason === 'game_still_running') {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_shutdown_deferred',
      reason: 'game_still_running',
      game_pid: lease.game_pid,
      session_id: sessionId,
    }, deps);
    return {
      ok: false,
      error: 'Game process still running; daemon shutdown deferred.',
      code: 'game_still_running',
      deferred: true,
    };
  }

  if (plan.reason === 'foreign_play_session_active') {
    return {
      ok: false,
      error: 'Another play session is active; refusing daemon shutdown.',
      code: 'foreign_play_session_active',
      ambiguous: true,
    };
  }

  const outcomes = [];
  const errors = [];

  if (plan.ambiguous && plan.refusedPids.length > 0) {
    appendDiagnosticEvent(snapshotDir, {
      kind: 'play_session_shutdown_ambiguous',
      session_id: sessionId,
      stop_pids: plan.stopPids,
      refused_pids: plan.refusedPids,
      split_brain: Boolean(plan.inventory?.splitBrain),
    }, deps);
  }

  const plannedIdentity = new Map((plan.inventory?.verified ?? []).map((row) => [row.pid, row.identity]));
  for (const pid of plan.stopPids) {
    const outcome = stopVerifiedDaemonPid(snapshotPath, pid, deps, plannedIdentity.get(pid) ?? null);
    outcomes.push(outcome);
    if (!outcome.ok) {
      errors.push(outcome);
    }
  }

  if (plan.stopPids.length === 0 && !plan.ambiguous) {
    const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
    for (const row of inventory.verified) {
      reconcileDaemonMarkersForStoppedPid(snapshotDir, snapshotPath, row.pid, deps);
    }
    if (inventory.verified.length === 0) {
      const onDisk = discoverLiveDaemonForSnapshot(snapshotPath, deps);
      if (!onDisk.found) {
        const ownership = readOwnershipRecord(snapshotDir, deps);
        if (ownership && !pidIsRunning(ownership.pid, deps)) {
          const { removeOwnershipRecord } = require('./on-demand-daemon-ownership.cjs');
          removeOwnershipRecord(snapshotDir, deps);
        }
        const { clearStaleDaemonMarkers } = require('./on-demand-daemon-health.cjs');
        clearStaleDaemonMarkers(snapshotDir, deps);
        const { writeDaemonHealth } = require('./on-demand-daemon-health.cjs');
        writeDaemonHealth(snapshotDir, {
          pid: null,
          state: DAEMON_STATE.STOPPED,
          exit_reason: 'play_session_no_live_daemon',
        }, deps);
      }
    }
  }

  removePlaySessionLease(snapshotDir, deps);
  appendDiagnosticEvent(snapshotDir, {
    kind: 'play_session_shutdown_complete',
    session_id: sessionId,
    stop_pids: plan.stopPids,
    refused_pids: plan.refusedPids,
    ambiguous: plan.ambiguous,
    errors: errors.map((row) => row.reason || row.error),
    error_details: errors.map((row) => describeStopOutcome(row)),
    already_exited: outcomes.filter((row) => row.ok && row.alreadyExited).map((row) => row.pid),
  }, deps);

  const ok = errors.length === 0 && (!plan.ambiguous || plan.stopPids.length > 0 || plan.reason === 'no_live_daemons');
  const result = {
    ok,
    sessionId,
    stopped: outcomes.filter((row) => row.ok && !row.alreadyExited).map((row) => row.pid),
    alreadyExited: outcomes.filter((row) => row.ok && row.alreadyExited).map((row) => row.pid),
    refused: plan.refusedPids,
    ambiguous: plan.ambiguous,
    errors,
    planReason: plan.reason,
  };
  if (!ok) {
    // CERT-01A: name the nested cause so the launcher never prints a blank warning.
    result.code = errors[0]?.reason ?? (plan.ambiguous ? 'ambiguous_daemons_refused' : 'shutdown_incomplete');
    result.error = errors.length > 0
      ? `Daemon shutdown incomplete: ${errors.map((row) => describeStopOutcome(row)).join('; ')}`
      : `Daemon shutdown refused unverified daemons: ${plan.refusedPids.join(', ')}`;
  }
  return result;
}

function describeStopOutcome(row) {
  const parts = [`pid ${row.pid ?? '?'}`, row.reason ?? row.error ?? 'unknown'];
  if (row.detail) {
    parts.push(`(${row.detail})`);
  }
  return parts.join(' ');
}

module.exports = {
  PLAY_SESSION_LEASE_FILENAME,
  PLAY_SESSION_SCHEMA_VERSION,
  resolvePlaySessionLeasePath,
  readPlaySessionLease,
  writePlaySessionLease,
  removePlaySessionLease,
  beginCompanionPlaySession,
  registerPlaySessionDaemonPid,
  registerPlaySessionGamePid,
  GAME_REGISTRATION_HINTS,
  adoptDaemonIntoPlaySessionLease,
  updatePlaySessionLease,
  pidIsRunning,
  classifyShutdownTargets,
  shutdownCompanionPlaySession,
  reconcilePlaySessionLeaseForExitingDaemon,
  reconcilePlaySessionLeaseAfterFailedDaemonStart,
  stopVerifiedDaemonPid,
  isForeignPlaySessionActive,
};
