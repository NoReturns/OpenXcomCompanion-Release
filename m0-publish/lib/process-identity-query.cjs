'use strict';

/**
 * Stage 4 final responsiveness remediation: asynchronous process-identity queries.
 *
 * The production identity query is a PowerShell/WMI child process (~270 ms, far longer under
 * storage contention). It used to run with execFileSync on three daemon paths (the watchdog
 * tick's expired-cache fallback, command delivery, and execution-quiescence identity checks),
 * which blocked the Node event loop and the heartbeat for the whole query.
 *
 * This module runs the same query with a non-blocking child process and adds only what callers
 * need to stay correct across the await:
 *
 *   - Always resolves; never rejects. A failed, cancelled, malformed or timed-out query resolves
 *     { ok: false, unknown: true, reason }. Unknown is never evidence of exit or of identity.
 *   - Single flight per key. At most one child process per key runs at a time, so slow WMI
 *     cannot accumulate overlapping queries. A caller reuses the in-flight query only when it
 *     started at or after the caller's `notBeforeMs` (the caller's authority context began
 *     before that query). Otherwise the caller waits for it (bounded by its own deadline) and
 *     starts a fresh one.
 *   - Every answer carries queryStartedAtMs / queryCompletedAtMs so callers can tell a fresh
 *     answer from an earlier one.
 *   - close() aborts in-flight children (subprocess cleanup at shutdown) and makes later calls
 *     answer unknown immediately.
 *
 * The deadline of each query is the caller's existing timeout; no timeout is introduced or
 * extended here.
 */

const PROCESS_QUERY_CANCELLED_REASON = 'process_query_cancelled';

function processApi() {
  return require('./on-demand-daemon-process.cjs');
}

function isAbortError(error, signal) {
  return Boolean(signal?.aborted)
    || error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR';
}

/** Resolves true when `promise` settles within `ms` (no limit when ms is not finite), else false. */
function waitAtMost(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return promise.then(() => true, () => true);
  }
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  return Promise.race([promise.then(() => true, () => true), timeout]).finally(() => clearTimeout(timer));
}

function createIdentityQueryCoalescer(options = {}) {
  const now = options.now ?? (() => Date.now());
  const runQuery = options.query;
  const kind = options.kind === 'list' ? 'list' : 'creation';
  if (typeof runQuery !== 'function') {
    throw new TypeError('createIdentityQueryCoalescer requires a query function');
  }
  /** @type {Map<string|number, {promise: Promise<object>, startedAtMs: number, controller: AbortController}>} */
  const inFlight = new Map();
  let closed = false;
  const stats = {
    started: 0,
    coalesced: 0,
    chained: 0,
    unknown: 0,
    cancelled: 0,
    in_flight_max: 0,
    ms_last: null,
    ms_max: 0,
  };

  function unknownFor(reason) {
    if (kind === 'list') {
      return { ok: false, unknown: true, reason };
    }
    return processApi().unknownQueryResult(reason);
  }

  function failureReason(error, signal) {
    const { isQueryTimeoutError, PROCESS_QUERY_TIMEOUT_REASON, PROCESS_QUERY_FAILED_REASON } = processApi();
    if (isAbortError(error, signal)) {
      return PROCESS_QUERY_CANCELLED_REASON;
    }
    const timedOut = isQueryTimeoutError(error) || error?.code === 'PROCESS_INVENTORY_TIMEOUT';
    if (kind === 'list') {
      return timedOut ? 'process_inventory_query_timeout' : 'process_inventory_query_failed';
    }
    return timedOut ? PROCESS_QUERY_TIMEOUT_REASON : PROCESS_QUERY_FAILED_REASON;
  }

  /** Malformed answers are unknown: only a well-formed answer is evidence either way. */
  function normalize(value) {
    if (kind === 'list') {
      return Array.isArray(value)
        ? { ok: true, rows: value.map((row) => ({ ...row })) }
        : unknownFor('process_inventory_query_failed');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.ok !== 'boolean') {
      return unknownFor(processApi().PROCESS_QUERY_FAILED_REASON);
    }
    if (value.ok === false && !value.unknown && !value.reason) {
      return unknownFor(processApi().PROCESS_QUERY_FAILED_REASON);
    }
    return { ...value };
  }

  function start(key, timeoutMs) {
    const controller = new AbortController();
    const startedAtMs = now();
    stats.started += 1;
    const entry = { startedAtMs, controller, promise: null };
    entry.promise = (async () => {
      let result;
      // The caller's deadline is enforced here as well as by the child process's own timeout:
      // a query that has not answered by then is aborted (its child killed) and is unknown.
      let deadlineTimer = null;
      let timedOut = false;
      const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? new Promise((resolve) => {
          deadlineTimer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            resolve(null);
          }, timeoutMs);
          if (typeof deadlineTimer.unref === 'function') {
            deadlineTimer.unref();
          }
        })
        : null;
      // Cancellation (close) resolves the caller at once, even if the query ignores its signal.
      const cancelled = new Promise((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      try {
        const work = Promise.resolve().then(() => runQuery(key, { timeoutMs, signal: controller.signal }));
        const value = await Promise.race(deadline ? [work, deadline, cancelled] : [work, cancelled]);
        if (controller.signal.aborted) {
          work.catch(() => {});
        }
        if (timedOut) {
          work.catch(() => {});
          result = unknownFor(failureReason({ code: 'ETIMEDOUT' }));
        } else {
          result = controller.signal.aborted ? unknownFor(PROCESS_QUERY_CANCELLED_REASON) : normalize(value);
        }
      } catch (error) {
        result = timedOut ? unknownFor(failureReason({ code: 'ETIMEDOUT' })) : unknownFor(failureReason(error, controller.signal));
      } finally {
        clearTimeout(deadlineTimer);
      }
      const completedAtMs = now();
      const elapsed = Math.max(0, completedAtMs - startedAtMs);
      stats.ms_last = elapsed;
      stats.ms_max = Math.max(stats.ms_max, elapsed);
      if (result.unknown) {
        stats.unknown += 1;
        if (result.reason === PROCESS_QUERY_CANCELLED_REASON) {
          stats.cancelled += 1;
        }
      }
      return { ...result, queryStartedAtMs: startedAtMs, queryCompletedAtMs: completedAtMs };
    })().finally(() => {
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    });
    inFlight.set(key, entry);
    stats.in_flight_max = Math.max(stats.in_flight_max, inFlight.size);
    return entry;
  }

  /**
   * Answer for `key`. `notBeforeMs`: only a query started at or after this time may answer.
   * `timeoutMs`: the caller's existing query deadline.
   */
  async function query(key, { notBeforeMs = Number.NEGATIVE_INFINITY, timeoutMs } = {}) {
    if (closed) {
      return { ...unknownFor(PROCESS_QUERY_CANCELLED_REASON), queryStartedAtMs: null, queryCompletedAtMs: now() };
    }
    const existing = inFlight.get(key);
    if (existing && existing.startedAtMs >= notBeforeMs) {
      stats.coalesced += 1;
      return existing.promise;
    }
    if (existing) {
      // An older query cannot answer for this caller. Wait for it rather than overlap it, but
      // never longer than this caller's own deadline: past that the answer is unknown (timeout).
      stats.chained += 1;
      const settled = await waitAtMost(existing.promise, timeoutMs);
      if (!settled) {
        stats.unknown += 1;
        return { ...unknownFor(failureReason({ code: 'ETIMEDOUT' })), queryStartedAtMs: null, queryCompletedAtMs: now() };
      }
      if (closed) {
        return { ...unknownFor(PROCESS_QUERY_CANCELLED_REASON), queryStartedAtMs: null, queryCompletedAtMs: now() };
      }
      const next = inFlight.get(key);
      if (next && next.startedAtMs >= notBeforeMs) {
        stats.coalesced += 1;
        return next.promise;
      }
      if (next) {
        // Another older caller won the race to restart; never run two at once.
        return query(key, { notBeforeMs, timeoutMs });
      }
    }
    return start(key, timeoutMs).promise;
  }

  function close() {
    closed = true;
    for (const entry of inFlight.values()) {
      entry.controller.abort();
    }
  }

  return {
    query,
    close,
    isClosed: () => closed,
    inFlightCount: () => inFlight.size,
    getStats: () => ({ ...stats, in_flight: inFlight.size }),
  };
}

/** Production creation-identity query (non-blocking child process, caller's deadline, abortable). */
function defaultCreationQuery(platform) {
  return (pid, { timeoutMs, signal } = {}) => processApi().getProcessCreationIdentityAsync(pid, {
    platform,
    processQueryTimeoutMs: timeoutMs,
    signal,
  });
}

/** Production daemon-inventory query (non-blocking child process, caller's deadline, abortable). */
function defaultListQuery(platform) {
  return (_key, { timeoutMs, signal } = {}) => processApi().listOnDemandDaemonProcessesAsync({
    platform,
    processQueryTimeoutMs: timeoutMs,
    signal,
  });
}

module.exports = {
  PROCESS_QUERY_CANCELLED_REASON,
  createIdentityQueryCoalescer,
  defaultCreationQuery,
  defaultListQuery,
};
