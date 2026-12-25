'use strict';

/**
 * Process-query cache for the on-demand daemon game-session watchdog (RETRIEVE-FIX-01,
 * TECH-DEBT-01).
 *
 * Problem (RETRIEVE-FIX-01): every 500 ms daemon tick re-ran ~15 synchronous PowerShell/WMI
 * queries (daemon inventory, per-PID creation identity, liveness). At ~300 ms each the event loop
 * stalled for ~4.5 s per tick, so the health heartbeat aged past the engine's 4 s staleness budget
 * and the engine declared a healthy worker RELAY_OFFLINE.
 *
 * Contract:
 *   - Liveness (isProcessRunning) is NOT cached: it is a cheap signal-0 probe on every call, so
 *     game exit / daemon death is still seen on the very next tick. A dead PID evicts its cached
 *     creation identity.
 *   - Expensive answers (daemon inventory, per-PID creation identity) are served from cache and
 *     refreshed in the background every `refreshMs` with non-blocking child processes, so the
 *     event loop — and therefore the heartbeat — keeps running while WMI is slow.
 *   - A cached answer is never used past `maxAgeMs`. Past that, callers fall back to a bounded
 *     synchronous query.
 *   - Failed async queries never overwrite a good cached value; failed creation lookups are not
 *     cached.
 *   - refreshSync() forces fresh answers for high-stakes moments (command delivery).
 *
 * TECH-DEBT-01 additions (bounded blocking):
 *   - Every synchronous query has a timeout (`syncQueryTimeoutMs`, default 5 s).
 *   - Synchronous queries run inside a blocking window (one per watchdog tick, one per command
 *     delivery). The aggregate time spent in synchronous queries per window is capped at
 *     `blockBudgetMs` (WORKER_MAX_UNCLAIMED_BLOCK_MS, 15 s): each query's timeout is clamped to the
 *     remaining budget and a query that cannot get `minQueryBudgetMs` is not started.
 *   - One failed or timed-out query ends the window: the remaining queries in that window answer
 *     "unknown" immediately. WMI is a shared dependency; if it is hung, every query would hang.
 *   - After a failure, synchronous fallbacks back off exponentially (shared across query kinds)
 *     from `backoffBaseMs` to `backoffMaxMs`. During backoff, expired answers are "unknown"
 *     without blocking, while background refreshes keep retrying off the event loop. Any
 *     successful query (sync or async) clears the backoff.
 *   - forced queries (refreshSync, i.e. command delivery) ignore the backoff but not the budget
 *     or the one-failure rule.
 *   - "Unknown" never comes from cache and is never cached; a creation answer is either a real
 *     answer or { ok: false, unknown: true, reason }. The inventory keeps its last good rows
 *     but reports status 'unknown' (inventoryStatus()) once they are past maxAgeMs and a refresh
 *     has failed, so callers can refuse anything that needs a verified inventory.
 *
 * Stage 4 final responsiveness remediation (no synchronous query on the event loop):
 *   - `syncFallback: false` (the daemon's setting) removes the bounded synchronous fallback:
 *     an expired answer is "unknown" (process_query_not_refreshed) until the next background
 *     refresh answers. Unknown is never exit evidence, so the watchdog keeps the worker alive and
 *     delivery refuses, exactly as for a failed query.
 *   - Background refreshes and delivery refreshes share one single-flight query per PID and one
 *     for the inventory (process-identity-query.cjs): slow WMI never accumulates children.
 *   - refreshForDelivery() is the asynchronous replacement for refreshSync(). It returns a proof
 *     whose answers all come from queries started after the call began. deliveryDeps(proof)
 *     serves only that proof (plus live signal-0 liveness), never an older cached answer and
 *     never a synchronous query. The caller revalidates its operation, lease, session and
 *     deadline after the await, and evaluates the gate synchronously from the proof.
 *   - invalidate() starts a new generation: a refresh that completes afterwards is discarded.
 *   - close() aborts in-flight children (shutdown cleanup); later queries answer unknown.
 *
 * Bounded staleness this introduces (documented trade-off):
 *   - A second daemon for the same snapshot is noticed within refreshMs + one query (was ~5 s
 *     per tick under load, unbounded under heavy load).
 *   - PID reuse for a tracked PID between refreshes is caught at the next refresh; the PID
 *     must first die and be reused, and death alone is seen immediately by liveness.
 */

const DEFAULT_REFRESH_MS = 10_000;
const DEFAULT_MAX_AGE_MS = 30_000;
const DEFAULT_MIN_QUERY_BUDGET_MS = 250;
const DEFAULT_BACKOFF_BASE_MS = 2_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;

function processApi() {
  return require('./on-demand-daemon-process.cjs');
}

function telemetryApi() {
  return require('./daemon-tick-telemetry.cjs');
}

function stripQueryTimes(value) {
  if (!value || typeof value !== 'object') {
    return value;
  }
  const { queryStartedAtMs, queryCompletedAtMs, ...rest } = value;
  void queryStartedAtMs;
  void queryCompletedAtMs;
  return { ...rest };
}

function copyRows(rows) {
  return Array.isArray(rows) ? rows.map((row) => ({ ...row })) : [];
}

function identityQueryApi() {
  return require('./process-identity-query.cjs');
}

function createProcessQueryCache(options = {}) {
  const now = options.now ?? (() => Date.now());
  const syncFallback = options.syncFallback !== false;
  const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
  const maxAgeMs = Math.max(options.maxAgeMs ?? DEFAULT_MAX_AGE_MS, refreshMs);
  const platform = options.platform ?? process.platform;
  const syncQueryTimeoutMs = options.syncQueryTimeoutMs ?? processApi().PROCESS_QUERY_SYNC_TIMEOUT_MS;
  const blockBudgetMs = options.blockBudgetMs ?? telemetryApi().WORKER_MAX_UNCLAIMED_BLOCK_MS;
  const minQueryBudgetMs = options.minQueryBudgetMs ?? DEFAULT_MIN_QUERY_BUDGET_MS;
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = Math.max(options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS, backoffBaseMs);
  const {
    PROCESS_QUERY_FAILED_REASON,
    PROCESS_QUERY_TIMEOUT_REASON,
    PROCESS_QUERY_BUDGET_REASON,
    PROCESS_QUERY_BACKOFF_REASON,
    isProcessQueryUnknownResult,
    unknownQueryResult,
    isQueryTimeoutError,
  } = processApi();

  const listSync = options.listProcessesSync
    ?? ((query = {}) => processApi().listOnDemandDaemonProcessesChecked({
      platform,
      processQueryTimeoutMs: query.timeoutMs,
    }));
  const creationSync = options.getProcessCreationIdentitySync
    ?? ((pid, query = {}) => processApi().getProcessCreationIdentity(pid, {
      platform,
      processQueryTimeoutMs: query.timeoutMs,
    }));
  const listAsync = options.listProcessesAsync
    ?? ((query = {}) => processApi().listOnDemandDaemonProcessesAsync({
      platform,
      processQueryTimeoutMs: query.timeoutMs,
      signal: query.signal,
    }));
  const creationAsync = options.getProcessCreationIdentityAsync
    ?? ((pid, query = {}) => processApi().getProcessCreationIdentityAsync(pid, {
      platform,
      processQueryTimeoutMs: query.timeoutMs,
      signal: query.signal,
    }));
  const asyncRefreshTimeoutMs = options.asyncQueryTimeoutMs ?? processApi().PROCESS_QUERY_ASYNC_TIMEOUT_MS;
  const { createIdentityQueryCoalescer } = identityQueryApi();
  const creationQueries = createIdentityQueryCoalescer({
    kind: 'creation',
    now,
    query: (pid, query) => creationAsync(pid, query),
  });
  const listQueries = createIdentityQueryCoalescer({
    kind: 'list',
    now,
    query: (_key, query) => listAsync(query),
  });
  /** Bumped by invalidate(): async answers from an older generation are discarded. */
  let generation = 0;
  const isAlive = options.isProcessRunning
    ?? ((pid) => processApi().isProcessRunning(pid, platform));

  /** @type {{ value: Array<{pid:number, commandLine:string}>, atMs: number } | null} */
  let listEntry = null;
  /** Last inventory refresh failure, cleared by any successful inventory answer. */
  let listFailure = null;
  /** @type {Map<number, { value: object, atMs: number }>} */
  const creations = new Map();
  /** @type {Promise<void> | null} */
  let refreshPromise = null;
  /** Current blocking window (TECH-DEBT-01). */
  let window = null;
  /** Shared synchronous-query backoff. */
  const backoff = { failures: 0, untilMs: null, lastReason: null };

  const stats = {
    list_hits: 0,
    creation_hits: 0,
    liveness_checks: 0,
    sync_queries: 0,
    sync_query_ms_total: 0,
    sync_query_ms_max: 0,
    sync_failures: 0,
    sync_timeouts: 0,
    budget_exhaustions: 0,
    backoff_skips: 0,
    window_skips: 0,
    window_ms_max: 0,
    async_refreshes: 0,
    async_failures: 0,
    async_refresh_ms_last: null,
    async_refresh_ms_max: 0,
    sync_fallback_refusals: 0,
    delivery_refreshes: 0,
    delivery_refresh_ms_last: null,
    delivery_refresh_ms_max: 0,
    stale_generation_discards: 0,
  };

  const isFresh = (entry, limitMs) => Boolean(entry) && (now() - entry.atMs) <= limitMs;

  function beginBlockingWindow(label = 'tick') {
    window = { label, startedAtMs: now(), spentMs: 0, queries: 0, failed: false, implicit: false };
    return getWindow();
  }

  function activeWindow() {
    // Callers outside a watchdog tick / delivery still get bounded queries: an implicit window
    // that renews once its budget period has passed.
    if (!window || (window.implicit && now() - window.startedAtMs > blockBudgetMs)) {
      window = { label: 'implicit', startedAtMs: now(), spentMs: 0, queries: 0, failed: false, implicit: true };
    }
    return window;
  }

  function getWindow() {
    return window ? { ...window, budgetMs: blockBudgetMs, remainingMs: Math.max(0, blockBudgetMs - window.spentMs) } : null;
  }

  function noteSuccess() {
    backoff.failures = 0;
    backoff.untilMs = null;
    backoff.lastReason = null;
  }

  function noteFailure(reason) {
    backoff.failures += 1;
    backoff.lastReason = reason;
    const delay = Math.min(backoffBaseMs * (2 ** (backoff.failures - 1)), backoffMaxMs);
    backoff.untilMs = now() + delay;
  }

  /**
   * Run one bounded synchronous query. Returns { ran: true, value, elapsed } on an answer,
   * { ran: true, unknown: reason } when the query failed / timed out, or
   * { ran: false, unknown: reason } when the budget, the window or the backoff refused it.
   */
  function runSync(fn, { force = false, kind = 'creation' } = {}) {
    const win = activeWindow();
    if (win.failed) {
      stats.window_skips += 1;
      return { ran: false, unknown: backoff.lastReason ?? PROCESS_QUERY_BACKOFF_REASON };
    }
    if (!force && Number.isFinite(backoff.untilMs) && now() < backoff.untilMs) {
      stats.backoff_skips += 1;
      return { ran: false, unknown: PROCESS_QUERY_BACKOFF_REASON };
    }
    const remaining = blockBudgetMs - win.spentMs;
    if (remaining < minQueryBudgetMs) {
      stats.budget_exhaustions += 1;
      return { ran: false, unknown: PROCESS_QUERY_BUDGET_REASON };
    }
    const timeoutMs = Math.max(1, Math.min(syncQueryTimeoutMs, remaining));
    const startedAt = now();
    let value;
    let error = null;
    try {
      value = fn({ timeoutMs });
    } catch (caught) {
      error = caught;
    }
    const elapsed = Math.max(0, now() - startedAt);
    win.spentMs += elapsed;
    win.queries += 1;
    stats.window_ms_max = Math.max(stats.window_ms_max, win.spentMs);
    stats.sync_queries += 1;
    stats.sync_query_ms_total += elapsed;
    stats.sync_query_ms_max = Math.max(stats.sync_query_ms_max, elapsed);

    let unknown = null;
    if (error) {
      const timedOut = isQueryTimeoutError(error) || error.code === 'PROCESS_INVENTORY_TIMEOUT';
      unknown = kind === 'list'
        ? (timedOut ? 'process_inventory_query_timeout' : 'process_inventory_query_failed')
        : (timedOut ? PROCESS_QUERY_TIMEOUT_REASON : PROCESS_QUERY_FAILED_REASON);
    } else if (kind === 'list' && !Array.isArray(value)) {
      unknown = 'process_inventory_query_failed';
    } else if (kind === 'creation' && isProcessQueryUnknownResult(value)) {
      unknown = (value && value.reason) || PROCESS_QUERY_FAILED_REASON;
    }
    if (unknown) {
      stats.sync_failures += 1;
      if (unknown === PROCESS_QUERY_TIMEOUT_REASON || unknown === 'process_inventory_query_timeout') {
        stats.sync_timeouts += 1;
      }
      win.failed = true;
      noteFailure(unknown);
      return { ran: true, unknown, elapsed };
    }
    noteSuccess();
    return { ran: true, value, elapsed };
  }

  function listQuery(force) {
    const result = runSync((query) => listSync(query), { force, kind: 'list' });
    if (result.unknown) {
      listFailure = { reason: result.unknown, atMs: now() };
      return false;
    }
    listEntry = { value: copyRows(result.value), atMs: now() };
    listFailure = null;
    return true;
  }

  /**
   * Daemon inventory rows. Fresh cache when possible, otherwise one bounded synchronous query.
   * When that query is refused or fails, the last good rows are returned (or [] when there are
   * none) and inventoryStatus() reports 'unknown'.
   */
  function listProcesses() {
    if (isFresh(listEntry, maxAgeMs)) {
      stats.list_hits += 1;
      return copyRows(listEntry.value);
    }
    if (!syncFallback) {
      stats.sync_fallback_refusals += 1;
      if (!listFailure) {
        listFailure = { reason: processApi().PROCESS_QUERY_NOT_REFRESHED_REASON, atMs: now() };
      }
      return copyRows(listEntry?.value);
    }
    listQuery(false);
    return copyRows(listEntry?.value);
  }

  /** 'verified' when the inventory has a successful answer within maxAgeMs, else 'unknown'. */
  function inventoryStatus() {
    if (isFresh(listEntry, maxAgeMs)) {
      return { status: 'verified', ageMs: Math.max(0, now() - listEntry.atMs) };
    }
    return {
      status: 'unknown',
      reason: listFailure?.reason ?? (listEntry ? 'process_inventory_expired' : 'process_inventory_never_queried'),
      ageMs: listEntry ? Math.max(0, now() - listEntry.atMs) : null,
    };
  }

  function creationQuery(key, force) {
    const result = runSync((query) => creationSync(key, query), { force, kind: 'creation' });
    if (result.unknown) {
      // Never cached, never answered from a previous value.
      creations.delete(key);
      return unknownQueryResult(result.unknown, { pid: key });
    }
    const value = result.value;
    if (value && value.ok !== false) {
      creations.set(key, { value: { ...value }, atMs: now() });
    } else {
      creations.delete(key);
    }
    return value ? { ...value } : value;
  }

  function getProcessCreationIdentity(pid) {
    const key = Number(pid);
    const entry = creations.get(key);
    if (isFresh(entry, maxAgeMs)) {
      stats.creation_hits += 1;
      return { ...entry.value };
    }
    if (!syncFallback) {
      // Never a synchronous query and never an expired answer: unknown until a refresh answers.
      stats.sync_fallback_refusals += 1;
      return unknownQueryResult(processApi().PROCESS_QUERY_NOT_REFRESHED_REASON, { pid: key });
    }
    return creationQuery(key, false);
  }

  function isProcessRunning(pid) {
    stats.liveness_checks += 1;
    const alive = Boolean(isAlive(Number(pid)));
    if (!alive) {
      creations.delete(Number(pid));
    }
    return alive;
  }

  function needsRefresh() {
    if (!isFresh(listEntry, refreshMs)) {
      return true;
    }
    for (const entry of creations.values()) {
      if (!isFresh(entry, refreshMs)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Start a non-blocking refresh when any cached answer is older than refreshMs.
   * Returns the in-flight promise (or null when nothing needed refreshing). Never rejects.
   * Pass extra pids to track (e.g. a game pid whose last sync answer was "unknown").
   */
  function refreshInBackground(extraPids = []) {
    if (refreshPromise) {
      return refreshPromise;
    }
    const wanted = new Set([...creations.keys()]);
    for (const pid of extraPids) {
      if (Number.isFinite(Number(pid)) && Number(pid) > 0) {
        wanted.add(Number(pid));
      }
    }
    const extraNeeded = [...wanted].some((pid) => !creations.has(pid));
    if (!needsRefresh() && !extraNeeded) {
      return null;
    }
    const startedAt = now();
    const trackedPids = [...wanted];
    const startedGeneration = generation;
    refreshPromise = (async () => {
      let failed = false;
      let succeeded = false;
      const [listResult, ...creationResults] = await Promise.all([
        listQueries.query('inventory', { timeoutMs: asyncRefreshTimeoutMs }),
        ...trackedPids.map((pid) => creationQueries.query(pid, { timeoutMs: asyncRefreshTimeoutMs })),
      ]);
      const completedAt = now();
      if (startedGeneration !== generation) {
        // invalidate() ran while the queries were in flight: their answers belong to a context
        // that no longer exists.
        stats.stale_generation_discards += 1;
        return;
      }
      // Entries are stamped with the query's start, the earliest moment the answer can describe,
      // so an answer that completes late is never treated as fresher than it is (Stage 4 final).
      const answeredAt = (result) => (Number.isFinite(result?.queryStartedAtMs) ? result.queryStartedAtMs : startedAt);
      if (listResult.ok) {
        listEntry = { value: copyRows(listResult.rows), atMs: answeredAt(listResult) };
        listFailure = null;
        succeeded = true;
      } else {
        failed = true;
        listFailure = { reason: 'process_inventory_refresh_failed', atMs: completedAt };
      }
      creationResults.forEach((result, index) => {
        const pid = trackedPids[index];
        if (isProcessQueryUnknownResult(result)) {
          failed = true;
          return;
        }
        succeeded = true;
        if (!isAlive(pid)) {
          // Died while the query ran; do not resurrect it.
          creations.delete(pid);
          return;
        }
        if (result && result.ok !== false) {
          creations.set(pid, { value: stripQueryTimes(result), atMs: answeredAt(result) });
        } else {
          creations.delete(pid);
        }
      });
      if (succeeded && !failed) {
        noteSuccess();
      }
      const elapsed = Math.max(0, completedAt - startedAt);
      stats.async_refreshes += 1;
      stats.async_refresh_ms_last = elapsed;
      stats.async_refresh_ms_max = Math.max(stats.async_refresh_ms_max, elapsed);
      if (failed) {
        stats.async_failures += 1;
      }
    })().catch(() => {
      stats.async_failures += 1;
    }).finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  /**
   * Force fresh synchronous answers for the inventory and every tracked PID (plus extraPids),
   * in a dedicated blocking window. Ignores the failure backoff, not the budget. Anything that
   * cannot be answered is dropped from the cache, so the caller sees "unknown", never a retained
   * earlier answer.
   */
  function refreshSync(extraPids = []) {
    beginBlockingWindow('delivery');
    const pids = new Set([...creations.keys()]);
    for (const pid of extraPids) {
      if (Number.isFinite(Number(pid)) && Number(pid) > 0) {
        pids.add(Number(pid));
      }
    }
    // Identities first: they are what delivery depends on most, and the one-failure rule would
    // otherwise let an inventory failure hide a good identity answer (or vice versa).
    for (const pid of pids) {
      creations.delete(pid);
      creationQuery(pid, true);
    }
    if (!listQuery(true)) {
      listEntry = null;
    }
    return getWindow();
  }

  /**
   * Stage 4 final: asynchronous replacement for refreshSync() at command delivery. Every answer
   * in the returned proof comes from a query that started after this call began (an in-flight
   * query is reused only then). Daemon PIDs the fresh inventory reveals are queried too, so the
   * split-brain check never needs a synchronous query. Each query keeps the existing delivery
   * deadline (syncQueryTimeoutMs); failures are unknown and are dropped from the cache.
   * Never rejects.
   */
  async function refreshForDelivery(extraPids = []) {
    const sinceMs = now();
    const startedGeneration = generation;
    stats.delivery_refreshes += 1;
    const pids = new Set([...creations.keys()]);
    for (const pid of extraPids) {
      if (Number.isFinite(Number(pid)) && Number(pid) > 0) {
        pids.add(Number(pid));
      }
    }
    const fresh = { notBeforeMs: sinceMs, timeoutMs: syncQueryTimeoutMs };
    const results = new Map();
    const queryPids = async (list) => {
      const answers = await Promise.all(list.map((pid) => creationQueries.query(pid, fresh)));
      list.forEach((pid, index) => results.set(pid, answers[index]));
    };
    const [inventory] = await Promise.all([
      listQueries.query('inventory', fresh),
      queryPids([...pids]),
    ]);
    if (inventory.ok) {
      const inventoryPids = inventory.rows
        .map((row) => Number(row.pid))
        .filter((pid) => Number.isFinite(pid) && pid > 0 && !results.has(pid));
      if (inventoryPids.length > 0) {
        await queryPids(inventoryPids);
      }
    }
    const completedAt = now();
    const elapsed = Math.max(0, completedAt - sinceMs);
    stats.delivery_refresh_ms_last = elapsed;
    stats.delivery_refresh_ms_max = Math.max(stats.delivery_refresh_ms_max, elapsed);
    const current = startedGeneration === generation;
    if (!current) {
      stats.stale_generation_discards += 1;
    } else {
      if (inventory.ok) {
        listEntry = { value: copyRows(inventory.rows), atMs: inventory.queryStartedAtMs ?? sinceMs };
        listFailure = null;
      } else {
        listFailure = { reason: inventory.reason, atMs: completedAt };
      }
      let anyUnknown = !inventory.ok;
      for (const [pid, result] of results) {
        if (isProcessQueryUnknownResult(result)) {
          anyUnknown = true;
          creations.delete(pid);
        } else if (result.ok !== false && isAlive(pid)) {
          creations.set(pid, { value: stripQueryTimes(result), atMs: result.queryStartedAtMs ?? sinceMs });
        } else {
          creations.delete(pid);
        }
      }
      if (anyUnknown) {
        noteFailure(inventory.ok ? PROCESS_QUERY_FAILED_REASON : inventory.reason);
      } else {
        noteSuccess();
      }
    }
    return {
      sinceMs,
      completedAt,
      generation: startedGeneration,
      current,
      results,
      inventory: inventory.ok
        ? { status: 'verified', rows: copyRows(inventory.rows) }
        : { status: 'unknown', reason: inventory.reason, rows: [] },
    };
  }

  /**
   * deps that answer only from a delivery proof. Nothing outside the proof is ever served (no
   * cached answer, no synchronous query): a PID the proof did not answer is unknown. Liveness
   * stays the live signal-0 probe. A proof from a discarded generation answers unknown.
   */
  function deliveryDeps(proof, base = {}) {
    const usable = Boolean(proof && proof.current && proof.generation === generation);
    const notRefreshed = (pid) => unknownQueryResult(processApi().PROCESS_QUERY_NOT_REFRESHED_REASON, { pid });
    return {
      ...base,
      listProcesses: () => (usable ? copyRows(proof.inventory.rows) : []),
      getProcessCreationIdentity: (pid) => {
        const key = Number(pid);
        if (!usable || !proof.results.has(key)) {
          return notRefreshed(key);
        }
        const answer = proof.results.get(key);
        if (!Number.isFinite(answer.queryStartedAtMs) || answer.queryStartedAtMs < proof.sinceMs) {
          return notRefreshed(key);
        }
        return stripQueryTimes(answer);
      },
      isProcessRunning: (pid) => isProcessRunning(pid),
      processInventoryStatus: () => (usable && proof.inventory.status === 'verified'
        ? { status: 'verified', ageMs: Math.max(0, now() - proof.completedAt) }
        : { status: 'unknown', reason: usable ? proof.inventory.reason : 'process_query_not_refreshed' }),
    };
  }

  function invalidate() {
    generation += 1;
    listEntry = null;
    listFailure = null;
    creations.clear();
  }

  /** Shutdown: abort in-flight query children; later queries answer unknown immediately. */
  function close() {
    generation += 1;
    creationQueries.close();
    listQueries.close();
  }

  /** deps object for the existing *ForDeps / deps.listProcesses hooks. */
  function deps(base = {}) {
    return {
      ...base,
      listProcesses: () => listProcesses(),
      getProcessCreationIdentity: (pid) => getProcessCreationIdentity(pid),
      isProcessRunning: (pid) => isProcessRunning(pid),
      processInventoryStatus: () => inventoryStatus(),
    };
  }

  function getBackoff() {
    return {
      failures: backoff.failures,
      untilMs: backoff.untilMs,
      remainingMs: Number.isFinite(backoff.untilMs) ? Math.max(0, backoff.untilMs - now()) : 0,
      lastReason: backoff.lastReason,
    };
  }

  function getStats() {
    return {
      ...stats,
      refresh_ms: refreshMs,
      max_age_ms: maxAgeMs,
      sync_query_timeout_ms: syncQueryTimeoutMs,
      block_budget_ms: blockBudgetMs,
      list_age_ms: listEntry ? Math.max(0, now() - listEntry.atMs) : null,
      inventory_status: inventoryStatus().status,
      tracked_pids: creations.size,
      refresh_in_flight: Boolean(refreshPromise),
      backoff_failures: backoff.failures,
      backoff_remaining_ms: getBackoff().remainingMs,
      sync_fallback: syncFallback,
      generation,
      creation_queries: creationQueries.getStats(),
      inventory_queries: listQueries.getStats(),
    };
  }

  return {
    listProcesses,
    inventoryStatus,
    getProcessCreationIdentity,
    isProcessRunning,
    needsRefresh,
    refreshInBackground,
    refreshSync,
    refreshForDelivery,
    deliveryDeps,
    close,
    beginBlockingWindow,
    getWindow,
    getBackoff,
    invalidate,
    deps,
    getStats,
  };
}

module.exports = {
  DEFAULT_REFRESH_MS,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MIN_QUERY_BUDGET_MS,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  createProcessQueryCache,
};
