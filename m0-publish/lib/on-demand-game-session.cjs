'use strict';

const path = require('node:path');
const { appendDiagnosticEvent } = require('./on-demand-daemon-diagnostics.cjs');
const {
  getProcessCreationIdentity,
  PROCESS_QUERY_SYNC_TIMEOUT_MS,
  PID_CREATION_SKEW_MS,
  isProcessQueryUnknownResult,
  isProcessQueryUnknownReason,
} = require('./on-demand-daemon-process.cjs');
const { canonicalSnapshotPath } = require('./on-demand-daemon-ownership.cjs');
const {
  readPlaySessionLease,
  adoptDaemonIntoPlaySessionLease,
  pidIsRunning,
} = require('./on-demand-play-session.cjs');
const {
  discoverLiveDaemonForSnapshot,
  readOwnershipRecord,
} = require('./on-demand-daemon-ownership.cjs');
const {
  listVerifiedDaemonsForSnapshot,
} = require('./on-demand-daemon-health.cjs');

const GAME_INIT_GRACE_MS = 120_000;
const GAME_PID_SPAWN_GRACE_MS = 15_000;
const UNBOUND_DAEMON_MAX_MS = 180_000;
const OPENXCOM_EXE_NAME = 'openxcom.exe';
/**
 * TECH-DEBT-01: how long the game identity may stay continuously "unknown" (identity queries
 * failing or timing out while signal-0 liveness still sees the pid) before the worker gives up.
 * Transient WMI failures never shut down a healthy worker; a worker that cannot verify its game
 * for this long cannot deliver anything and could be bound to a reused pid, so it stops.
 */
const GAME_IDENTITY_UNKNOWN_MAX_MS = 600_000;

/** Process identity states (TECH-DEBT-01). */
const IDENTITY_STATUS = Object.freeze({
  VERIFIED: 'verified',
  TERMINATED: 'terminated',
  UNKNOWN: 'unknown',
});

function gameSessionGateDisabled(deps = {}) {
  const env = deps.env ?? process.env;
  if (env.COMPANION_PLAY_SESSION_GAME_GATE === '0') {
    return true;
  }
  if (deps.disableGameSessionGate === true) {
    return true;
  }
  return false;
}

function isOpenXcomExecutablePath(executablePath) {
  if (!executablePath || typeof executablePath !== 'string') {
    return false;
  }
  return path.basename(executablePath).toLowerCase() === OPENXCOM_EXE_NAME;
}

/**
 * Verify the leased game process. `status` is one of IDENTITY_STATUS:
 *   - verified:   pid alive, creation identity answered and matches the lease.
 *   - terminated: confirmed gone (signal-0 miss, or a successful query found no such process),
 *                 or confirmed not our game (pid reuse, creation/executable mismatch).
 *   - unknown:    pid alive by signal-0 but the identity query did not answer. Never an
 *                 authorization; never evidence of termination.
 * `ok` is true only for verified. `alive` keeps its earlier meaning for verified/terminated and
 * is null for unknown.
 */
function verifyOpenXcomGameProcessIdentity(gamePid, lease, deps = {}) {
  const T = IDENTITY_STATUS.TERMINATED;
  if (!Number.isFinite(gamePid) || gamePid <= 0) {
    return { ok: false, alive: false, status: T, reason: 'invalid_game_pid' };
  }
  if (!pidIsRunning(gamePid, deps)) {
    return { ok: false, alive: false, status: T, reason: 'game_not_running' };
  }
  const creation = getProcessCreationIdentity(gamePid, deps);
  if (isProcessQueryUnknownResult(creation)) {
    return {
      ok: false,
      alive: null,
      status: IDENTITY_STATUS.UNKNOWN,
      reason: 'game_identity_unknown',
      queryReason: creation?.reason ?? null,
    };
  }
  if (creation.ok === false) {
    return { ok: false, alive: false, status: T, reason: creation.reason || 'game_process_not_found' };
  }
  // AUD-010: an answered query without an executable path (for example an elevated game seen by a
  // non-elevated relay) proves nothing about the process: unknown, never terminated or verified.
  if (!creation.executablePath) {
    return {
      ok: false,
      alive: null,
      status: IDENTITY_STATUS.UNKNOWN,
      reason: 'game_identity_unknown',
      queryReason: 'game_executable_path_unavailable',
    };
  }
  if (!isOpenXcomExecutablePath(creation.executablePath)) {
    return { ok: false, alive: true, status: T, reason: 'not_openxcom_executable' };
  }
  if (lease && Number.isFinite(lease.game_creation_ms) && !Number.isFinite(creation.creationMs)) {
    // A creation time is needed to tell the leased game from a reused pid (AUD-010).
    return {
      ok: false,
      alive: null,
      status: IDENTITY_STATUS.UNKNOWN,
      reason: 'game_identity_unknown',
      queryReason: 'game_creation_time_unavailable',
    };
  }
  if (Number.isFinite(lease?.game_creation_ms) && Number.isFinite(creation.creationMs)) {
    if (creation.creationMs < lease.game_creation_ms - PID_CREATION_SKEW_MS) {
      return { ok: false, alive: true, status: T, reason: 'game_pid_reuse' };
    }
    if (Math.abs(creation.creationMs - lease.game_creation_ms) > PID_CREATION_SKEW_MS * 3) {
      return { ok: false, alive: true, status: T, reason: 'game_creation_mismatch' };
    }
  }
  if (lease?.game_executable_path && creation.executablePath) {
    const expected = String(lease.game_executable_path).toLowerCase();
    const actual = String(creation.executablePath).toLowerCase();
    if (expected !== actual) {
      return { ok: false, alive: true, status: T, reason: 'game_executable_mismatch' };
    }
  }
  return {
    ok: true,
    alive: true,
    status: IDENTITY_STATUS.VERIFIED,
    creationMs: creation.creationMs,
    executablePath: creation.executablePath,
    commandLine: creation.commandLine,
  };
}

/** True when a lease binds its game_pid to a creation time and executable path (AUD-003). */
function leaseGameIdentityComplete(lease) {
  return Boolean(lease)
    && Number.isFinite(lease.game_pid)
    && Number.isFinite(lease.game_creation_ms)
    && typeof lease.game_executable_path === 'string'
    && lease.game_executable_path.length > 0;
}

/**
 * Verify the game a lease is bound to (AUD-003; REMEDIATION-P0 Stage 2). A lease whose game_pid
 * lacks a creation time or executable path was registered without a verified identity. Negative
 * evidence still counts (the pid is gone or is not openxcom.exe: terminated), but a positive
 * answer is reported unknown, never verified, and the lease is never completed from it (that
 * answer could describe a replacement process on the same pid).
 */
function verifyLeasedGameIdentity(lease, deps = {}) {
  const gamePid = lease?.game_pid;
  const result = verifyOpenXcomGameProcessIdentity(gamePid, lease, deps);
  if (result.status === IDENTITY_STATUS.VERIFIED && !leaseGameIdentityComplete(lease)) {
    return {
      ok: false,
      alive: null,
      status: IDENTITY_STATUS.UNKNOWN,
      reason: 'game_identity_unknown',
      queryReason: 'lease_identity_incomplete',
    };
  }
  return result;
}

/**
 * Stage 4 final: verify a leased game identity without blocking the event loop. The verdict
 * rules are verifyLeasedGameIdentity's, unchanged; only the creation-identity query runs as a
 * non-blocking child process with the existing synchronous deadline (PROCESS_QUERY_SYNC_TIMEOUT_MS).
 *   - Every verification starts its own query or reuses one started after it began
 *     (single flight per pid, so concurrent checks never stack child processes).
 *   - A failed, cancelled, malformed or timed-out query is unknown, never terminated.
 *   - Liveness is re-read after the await, so a game that died meanwhile is seen as gone.
 *   - close() aborts in-flight children at shutdown; later checks answer unknown.
 */
function createAsyncGameIdentityVerifier(options = {}) {
  const { createIdentityQueryCoalescer, defaultCreationQuery } = require('./process-identity-query.cjs');
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? PROCESS_QUERY_SYNC_TIMEOUT_MS;
  const deps = options.deps ?? {};
  const queries = createIdentityQueryCoalescer({
    kind: 'creation',
    now,
    query: options.query ?? defaultCreationQuery(options.platform ?? process.platform),
  });
  async function verify(lease) {
    const notBeforeMs = now();
    const gamePid = lease?.game_pid;
    if (!Number.isFinite(gamePid) || gamePid <= 0 || !pidIsRunning(gamePid, deps)) {
      // Decided without a query (invalid pid or signal-0 miss).
      return verifyLeasedGameIdentity(lease, deps);
    }
    const answer = await queries.query(gamePid, { notBeforeMs, timeoutMs });
    return verifyLeasedGameIdentity(lease, { ...deps, getProcessCreationIdentity: () => answer });
  }
  return {
    verify,
    close: () => queries.close(),
    getStats: () => queries.getStats(),
  };
}

function noteIdentityUnknown(state, now, queryReason) {
  if (!Number.isFinite(state.identityUnknownSinceMs)) {
    state.identityUnknownSinceMs = now;
    state.identityUnknownChecks = 0;
  }
  state.identityUnknownChecks = (state.identityUnknownChecks ?? 0) + 1;
  state.identityUnknownReason = queryReason ?? null;
}

function clearIdentityUnknown(state) {
  state.identityUnknownSinceMs = null;
  state.identityUnknownChecks = 0;
  state.identityUnknownReason = null;
}

function isDaemonSupersededByForeignSession(snapshotPath, daemonPid, boundSessionId, deps = {}) {
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease) {
    return false;
  }
  if (boundSessionId && lease.session_id !== boundSessionId) {
    if (Number.isFinite(lease.game_pid) && pidIsRunning(lease.game_pid, deps)) {
      return true;
    }
    if (Number.isFinite(lease.launcher_pid) && pidIsRunning(lease.launcher_pid, deps)) {
      return true;
    }
  }
  const live = discoverLiveDaemonForSnapshot(snapshotPath, deps);
  if (live.splitBrain && Array.isArray(lease.daemon_pids)) {
    const registered = new Set(lease.daemon_pids);
    if (!registered.has(daemonPid) && live.livePids.some((pid) => registered.has(pid))) {
      return true;
    }
  }
  return false;
}

function assessDaemonGameSessionTick(state, deps = {}) {
  if (gameSessionGateDisabled(deps)) {
    return { action: 'continue', reason: 'gate_disabled' };
  }
  const now = deps.nowMs ?? Date.now();
  const snapshotDir = path.dirname(canonicalSnapshotPath(state.snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);

  if (state.shutdownRequested) {
    return { action: 'shutdown', reason: state.shutdownReason || 'shutdown_requested' };
  }

  if (isDaemonSupersededByForeignSession(
    state.snapshotPath,
    state.daemonPid,
    state.boundSessionId,
    deps,
  )) {
    return { action: 'shutdown', reason: 'foreign_play_session_active' };
  }

  if (!lease) {
    if (now - state.daemonStartedAtMs > UNBOUND_DAEMON_MAX_MS) {
      return { action: 'shutdown', reason: 'no_lease_fail_closed' };
    }
    return { action: 'grace', reason: 'awaiting_lease' };
  }

  if (!state.boundSessionId) {
    state.boundSessionId = lease.session_id;
  } else if (state.boundSessionId !== lease.session_id) {
    return { action: 'shutdown', reason: 'lease_session_replaced' };
  }

  adoptDaemonIntoPlaySessionLease(state.snapshotPath, state.daemonPid, lease.session_id, deps);

  if (!Number.isFinite(lease.game_pid)) {
    const launcherAlive = Number.isFinite(lease.launcher_pid)
      && pidIsRunning(lease.launcher_pid, deps);
    const withinInitGrace = (now - (lease.claimed_at_ms ?? state.daemonStartedAtMs)) < GAME_INIT_GRACE_MS;
    const refused = lease.game_registration_refused?.reason ?? null;
    if (launcherAlive || withinInitGrace) {
      return refused
        ? { action: 'grace', reason: 'game_registration_refused', registrationRefusal: refused }
        : { action: 'grace', reason: 'awaiting_game_pid' };
    }
    return { action: 'shutdown', reason: refused ? 'game_registration_refused' : 'game_never_registered' };
  }

  state.lastLeaseGamePid = lease.game_pid;
  const gameIdentity = verifyLeasedGameIdentity(lease, deps);
  if (gameIdentity.status === IDENTITY_STATUS.UNKNOWN) {
    // TECH-DEBT-01: a failed or timed-out identity query is not a game exit. Keep the worker
    // (and its heartbeat) running; the delivery gate refuses commands meanwhile.
    // The watchdog's injected clock (if any) times unknown episodes.
    const identityNow = typeof state.clock === 'function' ? state.clock() : now;
    noteIdentityUnknown(state, identityNow, gameIdentity.queryReason);
    const unknownForMs = identityNow - state.identityUnknownSinceMs;
    if (unknownForMs >= GAME_IDENTITY_UNKNOWN_MAX_MS) {
      return {
        action: 'shutdown',
        reason: 'game_identity_unknown_sustained',
        identity: IDENTITY_STATUS.UNKNOWN,
        unknownForMs,
      };
    }
    return {
      action: 'grace',
      reason: 'game_identity_unknown',
      identity: IDENTITY_STATUS.UNKNOWN,
      queryReason: gameIdentity.queryReason,
      unknownForMs,
    };
  }
  clearIdentityUnknown(state);
  if (!gameIdentity.alive) {
    if (state.gameEverVerified) {
      return { action: 'shutdown', reason: 'game_exited' };
    }
    const registeredAt = lease.game_registered_at_ms ?? lease.updated_at_ms ?? now;
    if (now - registeredAt < GAME_PID_SPAWN_GRACE_MS) {
      return { action: 'grace', reason: 'awaiting_game_process' };
    }
    return { action: 'shutdown', reason: 'game_exited_before_bind' };
  }

  if (!gameIdentity.ok) {
    return { action: 'shutdown', reason: gameIdentity.reason || 'game_identity_failed' };
  }

  state.gameEverVerified = true;
  state.lastVerifiedGamePid = lease.game_pid;

  const ownership = readOwnershipRecord(snapshotDir, deps);
  const inventory = listVerifiedDaemonsForSnapshot(state.snapshotPath, deps);
  if (inventory.splitBrain && ownership && ownership.pid !== state.daemonPid) {
    const registered = new Set(lease.daemon_pids ?? []);
    if (!registered.has(state.daemonPid) && registered.has(ownership.pid)) {
      return { action: 'shutdown', reason: 'unregistered_split_brain_daemon' };
    }
  }

  return {
    action: 'continue',
    reason: 'game_active',
    gamePid: lease.game_pid,
    identity: IDENTITY_STATUS.VERIFIED,
  };
}

/**
 * Delivery needs a verified daemon inventory when the deps can report one (process-query
 * cache). A failed inventory must not read as "no competing workers" (TECH-DEBT-01).
 */
function inventoryRefusalReason(snapshotPath, deps) {
  if (typeof deps.processInventoryStatus === 'function') {
    const status = deps.processInventoryStatus();
    if (!status || status.status !== IDENTITY_STATUS.VERIFIED) {
      return 'daemon_inventory_unknown';
    }
  }
  const inventory = listVerifiedDaemonsForSnapshot(snapshotPath, deps);
  if (inventory.rejected.some((row) => isProcessQueryUnknownReason(row.reason))) {
    return 'daemon_identity_unknown';
  }
  return null;
}

function assertCommandDeliveryAllowed(snapshotPath, options = {}) {
  const deps = options.deps ?? {};
  if (gameSessionGateDisabled(deps)) {
    return { ok: true, reason: 'gate_disabled' };
  }
  const watchdog = options.gameSessionWatchdog;
  if (watchdog && typeof watchdog.acceptingRequests === 'function' && !watchdog.acceptingRequests()) {
    return { ok: false, reason: 'game_session_closed' };
  }
  const snapshotDir = path.dirname(canonicalSnapshotPath(snapshotPath));
  const lease = readPlaySessionLease(snapshotDir, deps);
  if (!lease) {
    return { ok: false, reason: 'play_session_lease_missing' };
  }
  if (watchdog?.state?.boundSessionId && lease.session_id !== watchdog.state.boundSessionId) {
    return refuseDelivery(watchdog, 'lease_session_replaced');
  }
  if (!Number.isFinite(lease.game_pid)) {
    return lease.game_registration_refused?.reason
      ? { ok: false, reason: 'game_registration_refused', registrationRefusal: lease.game_registration_refused.reason }
      : { ok: false, reason: 'game_not_bound' };
  }
  const gameIdentity = verifyLeasedGameIdentity(lease, deps);
  if (gameIdentity.status === IDENTITY_STATUS.UNKNOWN) {
    // TECH-DEBT-01: only a freshly verified identity authorizes delivery. A previously verified
    // identity is never reused here: the caller refreshed the cache synchronously first and an
    // unanswered query is dropped from it.
    return { ok: false, reason: 'game_identity_unknown' };
  }
  if (!gameIdentity.alive) {
    return { ok: false, reason: gameIdentity.reason || 'game_not_running' };
  }
  if (!gameIdentity.ok) {
    return { ok: false, reason: gameIdentity.reason || 'game_identity_failed' };
  }
  const state = watchdog?.state ?? {
    snapshotPath: canonicalSnapshotPath(snapshotPath),
    daemonPid: options.daemonPid ?? process.pid,
    daemonStartedAtMs: Date.now(),
    boundSessionId: lease.session_id,
    gameEverVerified: true,
  };
  // RETRIEVE-FIX-02: only the ownership holder may deliver. Checked before the tick assessment
  // because that assessment adopts this daemon into the lease's daemon_pids, which would make a
  // refused rival pass the split-brain rule on its next delivery attempt.
  const ownership = readOwnershipRecord(snapshotDir, deps);
  if (ownership
    && Number.isFinite(ownership.pid)
    && ownership.pid !== state.daemonPid
    && pidIsRunning(ownership.pid, deps)) {
    return refuseDelivery(watchdog, 'not_ownership_holder');
  }
  const tick = assessDaemonGameSessionTick(state, deps);
  if (tick.action === 'shutdown') {
    return refuseDelivery(watchdog, tick.reason || 'game_session_shutdown');
  }
  if (tick.identity !== IDENTITY_STATUS.VERIFIED) {
    return { ok: false, reason: tick.reason || 'game_identity_unverified' };
  }
  const inventoryRefusal = inventoryRefusalReason(snapshotPath, deps);
  if (inventoryRefusal) {
    return { ok: false, reason: inventoryRefusal };
  }
  return { ok: true, reason: 'ok', gamePid: lease.game_pid, sessionId: lease.session_id };
}

/**
 * Delivery refusals that mean "this worker must not serve this session at all". On these the
 * worker also stops: a refused rival must not keep ticking and retry delivery later.
 */
const DELIVERY_REFUSAL_SHUTDOWN_REASONS = new Set([
  'not_ownership_holder',
  'unregistered_split_brain_daemon',
  'foreign_play_session_active',
  'lease_session_replaced',
]);

function refuseDelivery(watchdog, reason) {
  if (DELIVERY_REFUSAL_SHUTDOWN_REASONS.has(reason)
    && watchdog
    && typeof watchdog.requestShutdown === 'function') {
    try {
      watchdog.requestShutdown(reason);
    } catch {
      // shutdown bookkeeping must never turn a refusal into a delivery
    }
  }
  return { ok: false, reason };
}

function createGameSessionWatchdog(options = {}) {
  const snapshotPath = canonicalSnapshotPath(options.snapshotPath);
  const snapshotDir = path.dirname(snapshotPath);
  // RETRIEVE-FIX-01: with a processQueryCache the per-tick identity / split-brain checks read
  // cached WMI answers (refreshed off the event loop) and use signal-0 liveness, instead of
  // ~15 blocking PowerShell spawns per 500 ms tick.
  const processQueryCache = options.processQueryCache ?? null;
  const deps = processQueryCache ? processQueryCache.deps(options.deps ?? {}) : (options.deps ?? {});
  const now = options.now ?? (() => Date.now());
  const timing = {
    last_before_tick_ms: null,
    max_before_tick_ms: 0,
  };
  const state = {
    snapshotPath,
    daemonPid: options.daemonPid ?? process.pid,
    daemonStartedAtMs: options.startedAtMs ?? Date.now(),
    boundSessionId: options.boundSessionId ?? null,
    gameEverVerified: false,
    lastVerifiedGamePid: null,
    lastLeaseGamePid: null,
    identityUnknownSinceMs: null,
    identityUnknownChecks: 0,
    identityUnknownReason: null,
    clock: options.now ?? null,
    acceptingRequests: true,
    shutdownRequested: false,
    shutdownReason: null,
  };

  const requestShutdown = (reason) => {
    if (state.shutdownRequested) {
      return;
    }
    state.shutdownRequested = true;
    state.shutdownReason = reason;
    state.acceptingRequests = false;
    appendDiagnosticEvent(snapshotDir, {
      kind: 'game_session_shutdown_requested',
      pid: state.daemonPid,
      reason,
    }, deps);
    if (typeof options.onShutdown === 'function') {
      options.onShutdown(reason);
    }
  };

  // Identity-state transitions go to the diagnostics log once per episode (TECH-DEBT-01).
  let unknownEpisode = null;
  const noteIdentityTransition = (assessment) => {
    if (assessment.identity === IDENTITY_STATUS.UNKNOWN) {
      if (!unknownEpisode) {
        unknownEpisode = { startedAtMs: state.identityUnknownSinceMs ?? now() };
        appendDiagnosticEvent(snapshotDir, {
          kind: 'game_identity_unknown',
          pid: state.daemonPid,
          game_pid: state.lastLeaseGamePid,
          query_reason: assessment.queryReason ?? null,
          ever_verified: state.gameEverVerified,
        }, deps);
      }
      return;
    }
    if (unknownEpisode && assessment.identity === IDENTITY_STATUS.VERIFIED) {
      appendDiagnosticEvent(snapshotDir, {
        kind: 'game_identity_recovered',
        pid: state.daemonPid,
        game_pid: state.lastLeaseGamePid,
        unknown_for_ms: Math.max(0, now() - unknownEpisode.startedAtMs),
      }, deps);
    }
    unknownEpisode = null;
  };

  const assessTimed = () => {
    const startedAt = now();
    try {
      const assessment = assessDaemonGameSessionTick(state, deps);
      noteIdentityTransition(assessment);
      return assessment;
    } finally {
      const elapsed = Math.max(0, now() - startedAt);
      timing.last_before_tick_ms = elapsed;
      timing.max_before_tick_ms = Math.max(timing.max_before_tick_ms, elapsed);
    }
  };

  return {
    state,
    deps,
    processQueryCache,
    timing,
    async beforeTick() {
      if (processQueryCache) {
        // TECH-DEBT-01: synchronous fallbacks in this tick share one bounded blocking budget.
        if (typeof processQueryCache.beginBlockingWindow === 'function') {
          processQueryCache.beginBlockingWindow('tick');
        }
        // Fire-and-forget: never awaited, so slow WMI cannot hold the tick or the heartbeat.
        // The game and this worker stay tracked even after an unanswered query evicted them,
        // so a background answer can end an "unknown" episode without blocking.
        // Stage 4 final: the lease's current game pid is tracked from the first tick, so the
        // background refresh (the only identity source on the tick path) answers it promptly.
        let leaseGamePid = null;
        try {
          leaseGamePid = readPlaySessionLease(snapshotDir, deps)?.game_pid ?? null;
        } catch {
          leaseGamePid = null;
        }
        processQueryCache.refreshInBackground(
          [leaseGamePid, state.lastLeaseGamePid, state.daemonPid].filter((pid) => Number.isFinite(pid)),
        );
      }
      const assessment = assessTimed();
      if (assessment.action === 'shutdown') {
        requestShutdown(assessment.reason);
        return 'shutdown';
      }
      if (assessment.action === 'grace') {
        return 'grace';
      }
      return 'continue';
    },
    /**
     * Command delivery is the high-stakes moment: fresh identity answers before the gate.
     * Stage 4 final: asynchronous. Resolves deps that answer only from queries started after this
     * call began (process-query-cache deliveryDeps), so the event loop and heartbeat keep running
     * while WMI answers. The caller must revalidate its operation after the await and evaluate
     * the gate synchronously with the returned deps (the gate re-reads lease, session, ownership
     * and watchdog state itself). A cache without refreshForDelivery keeps the earlier
     * synchronous refresh (test doubles only).
     */
    async prepareForCommandDelivery() {
      if (!processQueryCache) {
        return deps;
      }
      const lease = readPlaySessionLease(snapshotDir, deps);
      const pids = [...new Set([lease?.game_pid, state.lastLeaseGamePid, state.daemonPid]
        .filter((pid) => Number.isFinite(pid) && pid > 0))];
      if (typeof processQueryCache.refreshForDelivery === 'function') {
        const proof = await processQueryCache.refreshForDelivery(pids);
        return processQueryCache.deliveryDeps(proof, options.deps ?? {});
      }
      processQueryCache.refreshSync(pids);
      return deps;
    },
    acceptingRequests() {
      if (gameSessionGateDisabled(deps)) {
        return true;
      }
      return state.acceptingRequests && !state.shutdownRequested;
    },
    requestShutdown,
    assess: () => assessDaemonGameSessionTick(state, deps),
  };
}

module.exports = {
  GAME_INIT_GRACE_MS,
  GAME_PID_SPAWN_GRACE_MS,
  UNBOUND_DAEMON_MAX_MS,
  GAME_IDENTITY_UNKNOWN_MAX_MS,
  IDENTITY_STATUS,
  OPENXCOM_EXE_NAME,
  gameSessionGateDisabled,
  verifyOpenXcomGameProcessIdentity,
  verifyLeasedGameIdentity,
  createAsyncGameIdentityVerifier,
  leaseGameIdentityComplete,
  assertCommandDeliveryAllowed,
  DELIVERY_REFUSAL_SHUTDOWN_REASONS,
  assessDaemonGameSessionTick,
  createGameSessionWatchdog,
  isOpenXcomExecutablePath,
};
