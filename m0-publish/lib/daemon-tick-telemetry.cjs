'use strict';

/**
 * On-demand daemon tick / heartbeat timing telemetry (RETRIEVE-FIX-01).
 *
 * Records per-tick phase durations and the gap between consecutive health heartbeat writes.
 * A gap that started from a busy heartbeat carrying retrieve_request_id is "claimed": the engine
 * honours that claim until retrieve_deadline_ms, so it is reported separately and not counted as
 * an engine-stale gap.
 *
 * Emits to the daemon diagnostics log (bounded):
 *   - daemon_tick_slow     : a tick or unclaimed heartbeat gap over slowMs (rate-limited)
 *   - daemon_tick_summary  : rolling window summary every summaryIntervalMs
 */

const DEFAULT_SLOW_MS = 1000;
/** Engine CompanionOnDemandRelayCore DAEMON_HEALTH_STALE_MS (and node DEFAULT_HEALTH_STALE_MS). */
const ENGINE_HEALTH_STALE_MS = 4000;
/*
 * RETRIEVE-FIX-02 worker/engine heartbeat timing contract. Mirrors CompanionOnDemandRelayCore.h;
 * see docs/retrieve-fix-02-timing-contract.md. Change both sides together.
 */
/** Engine waits this long after enqueue before judging worker health at all. */
const ENGINE_RELAY_OFFLINE_GRACE_MS = 2500;
/** Worker obligation: idle heartbeat interval target (a quarter of the stale budget). */
const WORKER_IDLE_HEARTBEAT_TARGET_MS = 1000;
/**
 * Worker budget: longest unclaimed event-loop block from synchronous process queries (the
 * expired-cache WMI fallback, measured ~0.3-0.5 s per query). Enforced since TECH-DEBT-01 by the
 * process-query cache: per-query timeouts clamped to the remaining budget of a per-tick blocking
 * window. A failed or timed-out identity query is "unknown", not "game not running", so the
 * timeout cannot shut down a slow-but-healthy worker. Heartbeat gaps over this budget (from any
 * other cause) are still reported (exceeds_worker_block_budget / worker_block_budget_breaches).
 */
const WORKER_MAX_UNCLAIMED_BLOCK_MS = 15_000;
/** Engine tolerance: a stale heartbeat from a live worker pid is only offline after this age. */
const ENGINE_HEALTH_OFFLINE_CONFIRM_MS = 20_000;
/** Engine bound: unclaimed retrieve requests are abandoned after this age even if healthy. */
const ENGINE_RETRIEVE_PICKUP_TIMEOUT_MS = 30_000;
const DEFAULT_SLOW_EVENT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_SUMMARY_INTERVAL_MS = 300_000;

function emptyWindow(startedAtMs) {
  return {
    started_at_ms: startedAtMs,
    ticks: 0,
    heartbeats: 0,
    max_heartbeat_gap_ms: 0,
    max_claimed_heartbeat_gap_ms: 0,
    slow_heartbeat_gaps: 0,
    engine_stale_heartbeat_gaps: 0,
    worker_block_budget_breaches: 0,
    max_watchdog_ms: 0,
    max_aar_ms: 0,
    max_request_ms: 0,
    max_tick_ms: 0,
    total_tick_ms: 0,
  };
}

function createDaemonTickTelemetry(options = {}) {
  const now = options.now ?? (() => Date.now());
  const emit = typeof options.emit === 'function' ? options.emit : () => {};
  const slowMs = options.slowMs ?? DEFAULT_SLOW_MS;
  const staleMs = options.engineStaleMs ?? ENGINE_HEALTH_STALE_MS;
  const slowEventMinIntervalMs = options.slowEventMinIntervalMs ?? DEFAULT_SLOW_EVENT_MIN_INTERVAL_MS;
  const summaryIntervalMs = options.summaryIntervalMs ?? DEFAULT_SUMMARY_INTERVAL_MS;
  const cacheStats = typeof options.cacheStats === 'function' ? options.cacheStats : null;

  let lastHeartbeat = null;
  let lastSlowEventAtMs = -Infinity;
  let window = emptyWindow(now());
  let lastTick = null;

  const safeEmit = (event) => {
    try {
      emit(event);
    } catch {
      // telemetry must never break the daemon loop
    }
  };

  const maybeEmitSlow = (detail) => {
    const at = now();
    if (at - lastSlowEventAtMs < slowEventMinIntervalMs) {
      return;
    }
    lastSlowEventAtMs = at;
    safeEmit({ kind: 'daemon_tick_slow', ...detail });
  };

  function noteHeartbeat(payload = {}) {
    const at = now();
    window.heartbeats += 1;
    if (lastHeartbeat) {
      const gap = Math.max(0, at - lastHeartbeat.atMs);
      if (lastHeartbeat.claimed) {
        window.max_claimed_heartbeat_gap_ms = Math.max(window.max_claimed_heartbeat_gap_ms, gap);
      } else {
        window.max_heartbeat_gap_ms = Math.max(window.max_heartbeat_gap_ms, gap);
        if (gap > slowMs) {
          window.slow_heartbeat_gaps += 1;
          maybeEmitSlow({
            reason: 'heartbeat_gap',
            heartbeat_gap_ms: gap,
            from_state: lastHeartbeat.state,
            to_state: payload.state ?? null,
            exceeds_engine_stale_budget: gap > staleMs,
            exceeds_worker_block_budget: gap > WORKER_MAX_UNCLAIMED_BLOCK_MS,
          });
        }
        if (gap > staleMs) {
          window.engine_stale_heartbeat_gaps += 1;
        }
        if (gap > WORKER_MAX_UNCLAIMED_BLOCK_MS) {
          window.worker_block_budget_breaches += 1;
        }
      }
    }
    lastHeartbeat = {
      atMs: at,
      state: payload.state ?? null,
      claimed: Boolean(payload.retrieve_request_id),
    };
  }

  function recordTick(phases = {}) {
    const tick = {
      watchdog_ms: phases.watchdog_ms ?? 0,
      aar_ms: phases.aar_ms ?? 0,
      request_ms: phases.request_ms ?? 0,
      total_ms: phases.total_ms ?? 0,
    };
    lastTick = tick;
    window.ticks += 1;
    window.total_tick_ms += tick.total_ms;
    window.max_watchdog_ms = Math.max(window.max_watchdog_ms, tick.watchdog_ms);
    window.max_aar_ms = Math.max(window.max_aar_ms, tick.aar_ms);
    window.max_request_ms = Math.max(window.max_request_ms, tick.request_ms);
    window.max_tick_ms = Math.max(window.max_tick_ms, tick.total_ms);
    if (tick.watchdog_ms > slowMs || tick.aar_ms > slowMs) {
      maybeEmitSlow({ reason: 'tick_phase', ...tick });
    }
    maybeEmitSummary();
    return tick;
  }

  function maybeEmitSummary(force = false) {
    const at = now();
    if (!force && at - window.started_at_ms < summaryIntervalMs) {
      return null;
    }
    const summary = {
      kind: 'daemon_tick_summary',
      window_ms: Math.max(0, at - window.started_at_ms),
      ticks: window.ticks,
      heartbeats: window.heartbeats,
      mean_tick_ms: window.ticks > 0 ? Math.round(window.total_tick_ms / window.ticks) : null,
      max_tick_ms: window.max_tick_ms,
      max_watchdog_ms: window.max_watchdog_ms,
      max_aar_ms: window.max_aar_ms,
      max_request_ms: window.max_request_ms,
      max_heartbeat_gap_ms: window.max_heartbeat_gap_ms,
      max_claimed_heartbeat_gap_ms: window.max_claimed_heartbeat_gap_ms,
      slow_heartbeat_gaps: window.slow_heartbeat_gaps,
      engine_stale_heartbeat_gaps: window.engine_stale_heartbeat_gaps,
      worker_block_budget_breaches: window.worker_block_budget_breaches,
      process_query_cache: cacheStats ? cacheStats() : null,
    };
    safeEmit(summary);
    window = emptyWindow(at);
    return summary;
  }

  return {
    noteHeartbeat,
    recordTick,
    maybeEmitSummary,
    getLastTick: () => (lastTick ? { ...lastTick } : null),
    getWindow: () => ({ ...window }),
  };
}

module.exports = {
  DEFAULT_SLOW_MS,
  ENGINE_HEALTH_STALE_MS,
  ENGINE_RELAY_OFFLINE_GRACE_MS,
  WORKER_IDLE_HEARTBEAT_TARGET_MS,
  WORKER_MAX_UNCLAIMED_BLOCK_MS,
  ENGINE_HEALTH_OFFLINE_CONFIRM_MS,
  ENGINE_RETRIEVE_PICKUP_TIMEOUT_MS,
  createDaemonTickTelemetry,
};
