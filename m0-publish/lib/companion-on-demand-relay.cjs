'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { BriefingWatcher } = require('./briefing-watcher.cjs');
const { createTacticalRelaySidecar } = require('./tactical-relay-sidecar.cjs');
const { assertCommandDeliveryAllowed } = require('./on-demand-game-session.cjs');
const { resolvePaths } = require('./companion-relay-launcher.cjs');
const {
  buildObservedRelayPayload,
  loadAndValidateSnapshotFromText,
  ValidationError,
} = require('./tactical-publish.cjs');
const {
  checkGhAuthReadiness,
  createRelayPublisher,
} = require('./github-relay.cjs');
const { resolveFullAsciiRelayEnabled } = require('./terrain-full-ascii-relay.cjs');
const { createRelayRateLimitGate, resolveSharedRelayRateLimitGatePath } = require('./relay-rate-limit-gate.cjs');
const { createGithubQuotaTelemetryStore } = require('./github-quota-telemetry.cjs');
const { createGithubQuotaConsoleMonitor } = require('./github-quota-console.cjs');
const { resolveCompanionGithubQuotaHudPath } = require('./github-quota-hud-file.cjs');
const { writeJsonAtomic } = require('./local-atomic.cjs');
const { writeBriefingAckAtomic } = require('./briefing-ack.cjs');
const {
  publishRelayWithManualFallback,
  BRIEFING_ACK_STATUS_MANUAL_UPLOAD_REQUIRED,
  JOURNAL_STATUS_MANUAL_UPLOAD_REQUIRED,
  manualUploadRequiredAckMessage,
  writeDeferredBriefingAck,
} = require('./briefing-relay-publish.cjs');
const { loadJournal, getRecord, isTerminalRecord } = require('./briefing-journal.cjs');
const {
  RELAY_OUTCOME,
  buildOnDemandStatusPayload,
  writeOnDemandStatus,
  mapBriefingAckToSendFields,
  mapDirectPublishToSendFields,
} = require('./companion-on-demand-status.cjs');
const {
  createBriefingDiagnosticsEmitter,
  sanitizeBriefingReason,
  basenameArtifact,
} = require('./companion-briefing-diagnostics.cjs');
const { RELAY_SHRINK_EXHAUSTED } = require('./relay-payload-adaptive-shrink.cjs');
const { localRelayPaths } = require('./command-relay-watcher.cjs');
const { isTerminalStatus } = require('./tactical-command.cjs');
const { readSnapshotByteBuffer, sha256HexLower } = require('./briefing-snapshot.cjs');
const { createGhApiCallLog } = require('./github-api-instrumentation.cjs');
const { assertCommandRelayStateDirForTests } = require('./relay-test-isolation.cjs');
const { resolveOperationalStatePath, isGhAuthBypassAllowed } = require('./test-isolation-guard.cjs');
const { createAsyncHealthWriter, DAEMON_STATE } = require('./on-demand-daemon-health.cjs');
const { createDaemonTickTelemetry } = require('./daemon-tick-telemetry.cjs');
const { appendDiagnosticEvent } = require('./on-demand-daemon-diagnostics.cjs');
const {
  createRelayTransactionTrace,
  bindTransactionScopeToContext,
  readTuResultEvidence,
} = require('./relay-transaction-trace.cjs');
const { classifyHudCommandReject } = require('./relay-status-label.cjs');
const {
  BASE_INTELLIGENCE_FILENAME,
  BASE_INTELLIGENCE_SEND_FILENAME,
  STRATEGIC_SEND_MARKER_FILENAME,
  assessStrategicSendReadiness,
  publishStrategicBaseState,
} = require('./strategic-publish.cjs');
const { processBattleAarRelayTick } = require('./battle-aar-relay-publish.cjs');
const { readOwnershipRecord, ownershipMatchesToken } = require('./on-demand-daemon-ownership.cjs');
const { readPlaySessionLease } = require('./on-demand-play-session.cjs');
const {
  CLEANUP_GRACE_MS, assertOperationCurrent, authorityCode, createOperationBudget, createTransportDispatcher,
  currentOperation, operationScope, transportError,
} = require('./github-transport.cjs');
const { remoteOutcomeFields } = require('./github-http-response.cjs');

const M0_PUBLISH_ROOT = path.resolve(__dirname, '..');
const REQUEST_FILENAME = 'companion-on-demand-request.json';
const STATUS_FILENAME = 'companion-on-demand-status.json';
const TACTICAL_SEND_MARKER_FILENAME = 'companion-tactical-send-marker.json';
const DEFAULT_LOCAL_DAEMON_POLL_MS = 500;
const DEFAULT_RETRIEVE_LOCAL_WAIT_MS = 8000;
const DEFAULT_RETRIEVE_LOCAL_POLL_MS = 100;
const DEFAULT_RETRIEVE_FOLLOWUP_POLL_MS = 400;
const DEFAULT_RETRIEVE_MAX_FOLLOWUP_POLLS = 12;
const DEFAULT_RETRIEVE_TOTAL_BUDGET_MS = 30_000;

const SEND_PHASE = {
  SENDING: 'sending',
  SENT: 'sent',
  FAILED: 'failed',
  NOT_READY: 'not_ready',
  MANUAL_UPLOAD_REQUIRED: 'manual_upload_required',
};

const RETRIEVE_PHASE = {
  RETRIEVING: 'retrieving',
  COMPLETED: 'completed',
  NO_NEW_ORDERS: 'no_new_orders',
  FAILED: 'failed',
};

function resolveOnDemandPaths(snapshotPath) {
  const layout = resolvePaths(snapshotPath);
  const dir = path.dirname(snapshotPath);
  return {
    ...layout,
    requestPath: path.join(dir, REQUEST_FILENAME),
    statusPath: path.join(dir, STATUS_FILENAME),
    tacticalSendMarkerPath: path.join(dir, TACTICAL_SEND_MARKER_FILENAME),
    baseIntelligencePath: path.join(dir, BASE_INTELLIGENCE_FILENAME),
    baseIntelligenceSendPath: path.join(dir, BASE_INTELLIGENCE_SEND_FILENAME),
    strategicSendMarkerPath: path.join(dir, STRATEGIC_SEND_MARKER_FILENAME),
    snapshotDir: dir,
    localRelay: localRelayPaths(snapshotPath),
  };
}

/**
 * TECH-DEBT-03: the briefing journal follows the isolation boundary. An explicit
 * command-relay state dir (tests / isolated runs) also isolates the briefing journal;
 * before this, isolated runs still wrote the production .briefing-sidecar-state.
 * Production (no overrides) keeps paths.briefingStateDir.
 */
function resolveOnDemandBriefingStateDir(options, paths) {
  if (options.briefingStateDir) {
    return path.resolve(options.briefingStateDir);
  }
  if (options.commandRelayStateDir) {
    return path.join(path.resolve(options.commandRelayStateDir), 'briefing-sidecar-state');
  }
  return paths.briefingStateDir;
}

function loadTacticalSendMarker(markerPath, io = {}) {
  const parsed = readJsonIfExists(markerPath, io);
  if (!parsed || !parsed.value || parsed.parseError) {
    return null;
  }
  return parsed.value;
}

function briefingAckIndicatesSent(ack) {
  if (!ack || !ack.value || !ack.value.status) {
    return false;
  }
  return ['published', 'skipped_unchanged', 'dry_run'].includes(ack.value.status);
}

function readJsonIfExists(filePath, io = {}) {
  const existsSync = io.existsSync ?? fs.existsSync;
  const readFileSync = io.readFileSync ?? fs.readFileSync;
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return { value: JSON.parse(readFileSync(filePath, 'utf8')) };
  } catch {
    return { value: null, parseError: true };
  }
}

function writeStatus(statusPath, payload, io = {}) {
  writeJsonAtomic(statusPath, payload, io.writeFileSync ?? fs.writeFileSync, io.renameSync ?? fs.renameSync);
}

function resolveStatusSanitize(ctx) {
  return ctx.briefingDiagnostics?.sanitizeBriefingReason ?? sanitizeBriefingReason;
}

function sendPhaseFromMappedFields(fields) {
  if (fields.outcome === RELAY_OUTCOME.DEFERRED) {
    return SEND_PHASE.SENDING;
  }
  if (fields.outcome === RELAY_OUTCOME.MANUAL_UPLOAD_REQUIRED) {
    return SEND_PHASE.MANUAL_UPLOAD_REQUIRED;
  }
  if (fields.outcome === RELAY_OUTCOME.FAILED) {
    return SEND_PHASE.FAILED;
  }
  if (fields.outcome === RELAY_OUTCOME.PUBLISHED || fields.outcome === RELAY_OUTCOME.SKIPPED_UNCHANGED) {
    return SEND_PHASE.SENT;
  }
  return SEND_PHASE.SENDING;
}

function buildSendRunOutcome(mappedFields, extra = {}) {
  const phase = sendPhaseFromMappedFields(mappedFields);
  return {
    phase,
    message: mappedFields.message ?? '',
    error_code: mappedFields.error_code,
    outcome: mappedFields.outcome,
    terminal: mappedFields.terminal !== undefined ? mappedFields.terminal : phase !== SEND_PHASE.SENDING,
    briefing_request_id: extra.briefing_request_id,
    ...pickRemoteOutcome(mappedFields),
  };
}

function pickRemoteOutcome(source) {
  if (!source || !source.remote_outcome) return {};
  return {
    remote_outcome: source.remote_outcome,
    remote_outcome_source: source.remote_outcome_source,
    remote_outcome_op: source.remote_outcome_op,
  };
}

function writeOnDemandStatusForCtx(ctx, fields, io = {}) {
  const payload = buildOnDemandStatusPayload({
    request_id: fields.request_id,
    action: fields.action,
    phase: fields.phase,
    message: fields.message,
    updated_at_ms: fields.updated_at_ms ?? ctx.now(),
    terminal: fields.terminal,
    outcome: fields.outcome,
    error_code: fields.error_code,
    briefing_request_id: fields.briefing_request_id,
    last_command_id: fields.last_command_id,
    last_command_status: fields.last_command_status,
    last_command_reject_code: fields.last_command_reject_code,
    retrieve_outcome: fields.retrieve_outcome,
    remote_outcome: fields.remote_outcome,
    remote_outcome_source: fields.remote_outcome_source,
    remote_outcome_op: fields.remote_outcome_op,
  });
  return writeOnDemandStatus(ctx.paths.statusPath, payload, io);
}

function relayOutcomeToConsoleOutcome(outcome) {
  if (!outcome) {
    return null;
  }
  if (outcome === RELAY_OUTCOME.SKIPPED_UNCHANGED) {
    return 'skipped_unchanged';
  }
  if (outcome === RELAY_OUTCOME.PUBLISHED) {
    return 'published';
  }
  if (outcome === RELAY_OUTCOME.DEFERRED) {
    return 'deferred';
  }
  if (outcome === RELAY_OUTCOME.MANUAL_UPLOAD_REQUIRED) {
    return 'manual_upload_required';
  }
  if (outcome === RELAY_OUTCOME.FAILED) {
    return 'failed';
  }
  return null;
}

function emitSendOutcomeDiagnostics(ctx, pending, outcome) {
  const consoleOutcome = relayOutcomeToConsoleOutcome(outcome.outcome);
  if (!consoleOutcome || !ctx.briefingDiagnostics) {
    return;
  }
  const briefingRequestId = pending.briefing_request_id || pending.request_id;
  const event = {
    outcome: consoleOutcome,
    request_id: briefingRequestId,
    error_code: outcome.error_code,
    reason: outcome.message,
    turn: pending.turn,
  };
  if (consoleOutcome === 'manual_upload_required' && outcome.message) {
    const match = /File:\s*(.+)$/m.exec(outcome.message);
    if (match) {
      event.artifact_filename = basenameArtifact(match[1].trim());
    }
  }
  ctx.briefingDiagnostics.emit(event);
}

function createOnDemandRelayContext(options = {}) {
  assertCommandRelayStateDirForTests(options);
  const snapshotPath = options.snapshotPath;
  const paths = resolveOnDemandPaths(snapshotPath);
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const briefingDiagnostics = options.briefingDiagnostics
    ?? createBriefingDiagnosticsEmitter({ log: (line) => log(line), now });
  // AUD-027 item 2: the shared production gate resolves to COMPANION_STATE_ROOT under test isolation.
  const gatePath = resolveOperationalStatePath(resolveSharedRelayRateLimitGatePath(M0_PUBLISH_ROOT));
  const rateLimitGate = options.rateLimitGate
    ?? createRelayRateLimitGate({ gatePath, now });
  const hudPath = resolveCompanionGithubQuotaHudPath({ snapshotPathEnv: snapshotPath });
  const quotaTelemetryStore = options.quotaTelemetryStore
    ?? createGithubQuotaTelemetryStore({ now, persistPath: hudPath });
  const quotaConsoleMonitor = options.quotaConsoleMonitor
    ?? createGithubQuotaConsoleMonitor({
      store: quotaTelemetryStore,
      rateLimitGate,
      log: (line) => log(line),
      now,
      hudPath,
      snapshotPathEnv: snapshotPath,
    });

  const relayOptions = {
    ...(options.relayOptions ?? {}),
    dispatcher: options.dispatcher ?? options.relayOptions?.dispatcher,
    includeTerrainFullAsciiBattlefield: resolveFullAsciiRelayEnabled({
      includeTerrainFullAsciiBattlefield: options.includeTerrainFullAsciiBattlefield
        ?? options.relayOptions?.includeTerrainFullAsciiBattlefield,
    }),
    relayIsolationContract: options.relayIsolationContract
      ?? options.relayOptions?.relayIsolationContract
      ?? null,
    rateLimitGate,
    quotaTelemetryStore,
    now,
    dryRun,
    log: (line) => log(line),
    apiCallLog: options.apiCallLog,
    transactionId: options.transactionId,
  };

  const sessionBindings = {
    gameSessionWatchdog: options.gameSessionWatchdog ?? null,
    testSupervisorWatchdog: options.testSupervisorWatchdog ?? null,
  };
  const resolveCommandDeliveryGate = options.assertCommandDeliveryAllowed
    ?? (async () => {
      const watchdog = sessionBindings.gameSessionWatchdog;
      // RETRIEVE-FIX-01: reuse the watchdog's process-query cache, refreshed first, so delivery
      // keeps full identity verification without ~15 extra spawns. Stage 4 final: the refresh is
      // awaited (non-blocking queries); the gate below is evaluated synchronously afterwards, so
      // lease, session, ownership and watchdog state are read after the await.
      const watchdogDeps = watchdog && typeof watchdog.prepareForCommandDelivery === 'function'
        ? await watchdog.prepareForCommandDelivery()
        : null;
      return assertCommandDeliveryAllowed(snapshotPath, {
        gameSessionWatchdog: watchdog,
        deps: options.deps ?? options.io ?? watchdogDeps ?? undefined,
        daemonPid: process.pid,
      });
    });

  const sidecar = createTacticalRelaySidecar({
    snapshotPath,
    stateDir: options.commandRelayStateDir ?? paths.commandRelayStateDir,
    dryRun,
    rateLimitGate,
    quotaTelemetryStore,
    quotaConsoleMonitor,
    relayOptions,
    log: (line) => log(line),
    now,
    notify: options.notify,
    contentClient: options.contentClient,
    relayPublisher: options.relayPublisher,
    assertCommandDeliveryAllowed: resolveCommandDeliveryGate,
  });

  const publisher = options.relayPublisher
    ?? createRelayPublisher(relayOptions);

  const briefingStateDir = resolveOnDemandBriefingStateDir(options, paths);
  const briefingWatcher = new BriefingWatcher({
    requestPath: paths.briefingRequest,
    snapshotPath,
    stateDir: briefingStateDir,
    dryRun,
    publishRelayState: (relay) => publisher.publishRelayState(relay),
    rateLimitGate,
    githubQuotaMonitor: quotaConsoleMonitor,
    log: (line) => log(line),
    now,
    readFileSync: options.readFileSync,
    existsSync: options.existsSync,
    notify: options.notify,
    briefingDiagnostics,
    manualUploadIo: options.manualUploadIo,
  });

  const ctx = {
    paths,
    dryRun,
    now,
    log,
    notify: options.notify,
    briefingDiagnostics,
    rateLimitGate,
    quotaConsoleMonitor,
    briefingWatcher,
    ownershipToken: options.ownershipToken ?? null,
    commandWatcher: sidecar.commandWatcher,
    publisher,
    relayPublisher: options.relayPublisher ?? null,
    relayContentClient: options.relayContentClient ?? null,
    bypassGhAuth: isGhAuthBypassAllowed(options),
    dispatcher: relayOptions.dispatcher,
    relayOptions,
    relayIsolationContract: options.relayIsolationContract
      ?? relayOptions.relayIsolationContract
      ?? null,
    requireRelayIsolation: options.requireRelayIsolation === true,
    apiCallLog: options.apiCallLog ?? null,
    quotaTelemetryStore: sidecar.quotaTelemetryStore,
    assertCommandDeliveryAllowed: resolveCommandDeliveryGate,
  };
  Object.defineProperty(ctx, 'gameSessionWatchdog', {
    enumerable: true,
    get: () => sessionBindings.gameSessionWatchdog,
    set: (value) => {
      sessionBindings.gameSessionWatchdog = value;
    },
  });
  if (options.gameSessionWatchdog) {
    ctx.gameSessionWatchdog = options.gameSessionWatchdog;
  }
  Object.defineProperty(ctx, 'testSupervisorWatchdog', {
    enumerable: true,
    get: () => sessionBindings.testSupervisorWatchdog,
    set: (value) => {
      sessionBindings.testSupervisorWatchdog = value;
    },
  });
  if (options.testSupervisorWatchdog) {
    ctx.testSupervisorWatchdog = options.testSupervisorWatchdog;
  }
  return ctx;
}

async function publishSnapshotDirect(ctx, pending = null) {
  const { paths, dryRun, publisher, log } = ctx;
  const inputPath = paths.snapshotPath;
  if (!fs.existsSync(inputPath)) {
    return { ok: false, reason: 'snapshot_missing' };
  }
  const text = fs.readFileSync(inputPath, 'utf8');
  let tactical;
  try {
    tactical = loadAndValidateSnapshotFromText(text, YAML);
  } catch (error) {
    const message = error instanceof ValidationError ? error.message : String(error);
    const code = error instanceof ValidationError ? 'SNAPSHOT_VALIDATION' : 'SNAPSHOT_ERROR';
    return { ok: false, reason: message, code };
  }
  const publishedAt = new Date(ctx.now()).toISOString();
  const snapshotBytes = readSnapshotByteBuffer(fs.readFileSync, inputPath);
  const digest = sha256HexLower(snapshotBytes);
  const marker = loadTacticalSendMarker(paths.tacticalSendMarkerPath);
  const onDemandRequestId = pending && pending.request_id ? pending.request_id : null;
  const briefingRequestId = pending && pending.briefing_request_id
    ? pending.briefing_request_id
    : (marker && marker.briefing_request_id ? marker.briefing_request_id : null);
  const relayRequestId = briefingRequestId || onDemandRequestId;
  const briefingMeta = relayRequestId
    ? {
      request_id: relayRequestId,
      session_id: marker?.session_id ?? tactical.eventLog?.sessionId,
      turn: marker?.turn ?? tactical.turn,
    }
    : null;
  const relay = await buildObservedRelayPayload(tactical, publishedAt, briefingMeta, {
    snapshotSha256: digest,
    snapshotPath: inputPath,
  });
  if (dryRun) {
    log(`Dry-run snapshot publish ${relay.snapshot_id.slice(0, 12)}.`);
    return { ok: true, dryRun: true };
  }
  if (!isGhAuthBypassAllowed(ctx) && !await checkGhAuthReadiness(ctx.dispatcher)) {
    return { ok: false, reason: 'GitHub CLI not authenticated.', code: 'AUTH_FAILED' };
  }

  const publishOutcome = await publishRelayWithManualFallback({
    relay,
    publishRelayState: (payload) => publisher.publishRelayState(payload),
    snapshotDir: paths.snapshotDir,
    requestId: relayRequestId,
    sessionId: briefingMeta?.session_id ?? tactical.eventLog?.sessionId,
    turn: briefingMeta?.turn ?? tactical.turn,
    snapshotSha256: digest,
    now: ctx.now,
    log,
    notify: ctx.notify,
    briefingDiagnostics: ctx.briefingDiagnostics,
    writeDeferredAck: relayRequestId
      ? (message, code) => writeDeferredBriefingAck(
        (ack) => writeBriefingAckAtomic(path.dirname(paths.briefingAck), {
          ...ack,
          acked_at: new Date(ctx.now()).toISOString(),
        }),
        { request_id: relayRequestId, turn: briefingMeta?.turn ?? tactical.turn },
        message,
        code,
      )
      : undefined,
  });

  assertOperationCurrent();
  if (publishOutcome.kind === 'published' || publishOutcome.kind === 'skipped') {
    return { ok: true, skipped: publishOutcome.kind === 'skipped' };
  }
  if (publishOutcome.kind === 'defer') {
    return { ok: false, reason: publishOutcome.error.message || 'Rate limited.', code: 'RATE_LIMIT' };
  }
  if (publishOutcome.kind === 'hard_error') {
    return { ok: false, reason: publishOutcome.error.message || 'Publish failed.', code: publishOutcome.code,
      ...remoteOutcomeFields(publishOutcome.error) };
  }
  if (publishOutcome.kind === 'retryable') {
    return { ok: false, reason: publishOutcome.error.message || 'Publish failed.', code: publishOutcome.code,
      ...remoteOutcomeFields(publishOutcome.error) };
  }
  if (publishOutcome.kind === 'manual_export_failed') {
    return {
      ok: false,
      reason: publishOutcome.writeError?.message || 'Manual artifact write failed.',
      code: publishOutcome.errorCode ?? 'MANUAL_EXPORT_WRITE_FAILED',
    };
  }
  if (publishOutcome.kind === 'manual_upload_required') {
    const artifactPath = publishOutcome.exportResult.path;
    if (relayRequestId) {
      writeBriefingAckAtomic(path.dirname(paths.briefingAck), {
        request_id: relayRequestId,
        status: BRIEFING_ACK_STATUS_MANUAL_UPLOAD_REQUIRED,
        snapshot_id: relay.snapshot_id,
        snapshot_sha256: digest,
        error_code: RELAY_SHRINK_EXHAUSTED,
        artifact_path: artifactPath,
        artifact_sha256: publishOutcome.exportResult.sha256,
        message: manualUploadRequiredAckMessage(artifactPath),
        acked_at: new Date(ctx.now()).toISOString(),
      });
    }
    return {
      ok: false,
      code: BRIEFING_ACK_STATUS_MANUAL_UPLOAD_REQUIRED,
      error_code: RELAY_SHRINK_EXHAUSTED,
      reason: manualUploadRequiredAckMessage(artifactPath),
      artifact_path: artifactPath,
      artifact_sha256: publishOutcome.exportResult.sha256,
      manualUpload: true,
    };
  }
  return { ok: false, reason: 'Publish failed.', code: 'PUBLISH_FAILED' };
}

const SEND_OUTCOME_POLL_MS = 100;
/** Without an operation budget (direct callers), the wait is bounded by this instead. */
const SEND_OUTCOME_UNBUDGETED_WAIT_MS = 5000;
/** Budget left for the caller to write the terminal UI status after the wait gives up. */
const SEND_OUTCOME_RESERVE_MS = 1000;

/** Ack statuses that report a publication; every in-tree writer gives them the snapshot digest. */
const BRIEFING_SUCCESS_ACK_STATUSES = new Set([
  'published', 'skipped_unchanged', 'dry_run', BRIEFING_ACK_STATUS_MANUAL_UPLOAD_REQUIRED,
]);

function briefingAckForRequest(ack, requestId, digest) {
  const value = ack?.value;
  if (!value || value.request_id !== requestId) return null;
  if (digest && value.snapshot_sha256 && value.snapshot_sha256 !== digest) return null;
  // Fail closed: request ids are not a guaranteed-unique contract and acks carry no session,
  // so a publication ack without the current digest is not evidence of this request's outcome.
  if (!value.snapshot_sha256 && BRIEFING_SUCCESS_ACK_STATUSES.has(value.status)) {
    return { unverified: true };
  }
  return ack;
}

/**
 * A10-07: the ack of a terminal journal record whose ack file is missing or was overwritten.
 * A published or manual record must carry the current request's digest; otherwise the outcome
 * cannot be verified and is reported as such, never as PUBLISHED.
 */
function reconstructBriefingAck(watcher, requestId, digest) {
  let journal;
  try {
    journal = loadJournal(watcher.stateDir, watcher.readFileSync, watcher.existsSync);
  } catch {
    return null;
  }
  const record = getRecord(journal, requestId);
  if (!isTerminalRecord(record)) return null;
  let ack;
  if (record.status === 'published' || record.status === JOURNAL_STATUS_MANUAL_UPLOAD_REQUIRED) {
    if (!digest || record.snapshot_sha256 !== digest) return { unverified: true };
    ack = record.status === 'published'
      ? {
        request_id: requestId,
        status: record.skipped_remote ? 'skipped_unchanged' : 'published',
        snapshot_id: record.snapshot_id ?? null,
        snapshot_sha256: record.snapshot_sha256,
        message: 'Reconstructed from the terminal briefing journal record.',
      }
      : {
        request_id: requestId,
        status: BRIEFING_ACK_STATUS_MANUAL_UPLOAD_REQUIRED,
        snapshot_id: record.snapshot_id ?? null,
        snapshot_sha256: record.snapshot_sha256,
        error_code: 'RELAY_SHRINK_EXHAUSTED',
        artifact_sha256: record.manual_artifact_sha256 ?? null,
        message: 'Reconstructed from the terminal briefing journal record.',
      };
  } else {
    ack = {
      request_id: requestId,
      status: 'error',
      snapshot_id: record.snapshot_id ?? null,
      error_code: record.error_code || 'BRIEFING_FAILED',
      message: record.message || 'Briefing publish failed.',
    };
  }
  ack.reconstructed_from_journal = true;
  watcher.writeAck(ack);
  return { value: ack };
}

/**
 * A10-07: wait, within the Send operation's own deadline, for evidence that belongs to this
 * briefing request (request_id and snapshot digest): its ack, its terminal journal record, or
 * the watcher's retryable failure for it. A previous request's ack is never this request's
 * outcome. Each watcher poll is the existing one; a request whose outcome is already recorded is
 * never polled again, so no remote write is repeated because an ack is missing.
 */
async function awaitBriefingOutcome(ctx, request, sanitize) {
  const { briefingWatcher: watcher, paths } = ctx;
  const requestId = request.request_id;
  const digest = request.snapshot_sha256;
  const priorRetryable = watcher.lastRetryableOutcome;
  const budget = currentOperation();
  const waitMs = budget
    ? Math.max(0, budget.remaining() - SEND_OUTCOME_RESERVE_MS)
    : (ctx.sendOutcomeWaitMs ?? SEND_OUTCOME_UNBUDGETED_WAIT_MS);
  const pollMs = ctx.sendOutcomePollMs ?? SEND_OUTCOME_POLL_MS;
  const startedMs = performance.now();
  const failed = (code, message) => ({
    phase: SEND_PHASE.FAILED,
    message: sanitize(message),
    outcome: RELAY_OUTCOME.FAILED,
    error_code: code,
    terminal: true,
    briefing_request_id: requestId,
  });

  let watcherPolled = false;
  for (let polls = 0; ; polls += 1) {
    assertOperationCurrent();
    let current;
    try {
      current = watcher.readRequest();
    } catch {
      current = null;
    }
    if (!current || current.request_id !== requestId || current.snapshot_sha256 !== digest) {
      return failed('BRIEFING_SUPERSEDED', 'Briefing request superseded; retry SEND.');
    }
    let evidence = briefingAckForRequest(readJsonIfExists(paths.briefingAck), requestId, digest);
    const ackUnverified = Boolean(evidence?.unverified);
    if (ackUnverified) evidence = null;
    if (!evidence) {
      const rebuilt = reconstructBriefingAck(watcher, requestId, digest);
      if (rebuilt?.unverified) {
        return failed('BRIEFING_OUTCOME_UNVERIFIED',
          'Briefing journal records this request as finished but its snapshot digest does not match; retry SEND.');
      }
      if (!rebuilt && ackUnverified) {
        // No verified journal record either: report it, and never poll (no further remote write).
        return failed('BRIEFING_OUTCOME_UNVERIFIED',
          'Briefing acknowledgment for this request has no snapshot digest; retry SEND.');
      }
      evidence = rebuilt;
    }
    const mapped = mapBriefingAckToSendFields(evidence, requestId, { sanitizeReason: sanitize });
    if (mapped) {
      return buildSendRunOutcome(mapped, { briefing_request_id: requestId });
    }
    const retryable = watcher.lastRetryableOutcome;
    if (retryable && retryable !== priorRetryable && retryable.request_id === requestId) {
      return failed(retryable.code || 'PUBLISH_FAILED', `Briefing publish failed: ${retryable.message}; retry SEND.`);
    }
    if (polls > 0) {
      // Dry-run keeps its earlier result, but only once the watcher has actually run for it.
      if (ctx.dryRun && watcherPolled) {
        return buildSendRunOutcome({
          outcome: RELAY_OUTCOME.PUBLISHED,
          terminal: true,
          message: sanitize('Dry-run briefing publish.'),
        }, { briefing_request_id: requestId });
      }
      if (performance.now() - startedMs >= waitMs) {
        return failed('BRIEFING_OUTCOME_UNAVAILABLE',
          'No outcome for this briefing request before the Send deadline; retry SEND.');
      }
      await sleepMs(pollMs);
      assertOperationCurrent();
    }
    if (!watcher.publishInFlight) {
      watcherPolled = true;
      await watcher._pollOnce();
      if (ctx.quotaConsoleMonitor && typeof ctx.quotaConsoleMonitor.tick === 'function') {
        ctx.quotaConsoleMonitor.tick();
      }
    }
  }
}

async function runSendOnce(ctx, pending = null) {
  const { briefingWatcher, paths, log } = ctx;
  const sanitize = resolveStatusSanitize(ctx);
  ctx.transactionTrace?.record('send_processing_started', {
    send_scope: pending && pending.send_scope ? pending.send_scope : 'tactical',
  });
  const sendScope = pending && pending.send_scope ? pending.send_scope : 'tactical';
  const expectedBriefingId = pending && pending.briefing_request_id ? pending.briefing_request_id : null;

  if (sendScope === 'strategic') {
    const requestId = pending?.request_id ?? null;
    const readiness = assessStrategicSendReadiness(paths, requestId);
    if (!readiness.ok) {
      return {
        phase: SEND_PHASE.NOT_READY,
        message: sanitize(readiness.message),
        outcome: RELAY_OUTCOME.FAILED,
        error_code: readiness.error_code ?? 'NOT_READY',
        terminal: true,
      };
    }
    const direct = await publishStrategicBaseState(ctx, pending);
    if (ctx.quotaConsoleMonitor && typeof ctx.quotaConsoleMonitor.tick === 'function') {
      ctx.quotaConsoleMonitor.tick();
    }
    const mapped = mapDirectPublishToSendFields(direct, { sanitizeReason: sanitize });
    if (mapped) {
      return buildSendRunOutcome(mapped, { briefing_request_id: expectedBriefingId });
    }
    return {
      phase: SEND_PHASE.FAILED,
      message: sanitize(direct.reason || 'Publish failed.'),
      outcome: RELAY_OUTCOME.FAILED,
      error_code: direct.code || 'PUBLISH_FAILED',
      terminal: true,
    };
  }

  let request;
  try {
    request = briefingWatcher.readRequest();
  } catch {
    request = null;
  }
  if (request && expectedBriefingId && request.request_id !== expectedBriefingId) {
    return {
      phase: SEND_PHASE.FAILED,
      message: sanitize('Briefing request superseded; retry SEND.'),
      outcome: RELAY_OUTCOME.FAILED,
      error_code: 'BRIEFING_SUPERSEDED',
      terminal: true,
      briefing_request_id: expectedBriefingId,
    };
  }

  if (request && (!expectedBriefingId || request.request_id === expectedBriefingId)) {
    return awaitBriefingOutcome(ctx, request, sanitize);
  }

  const direct = await publishSnapshotDirect(ctx, pending);
  if (ctx.quotaConsoleMonitor && typeof ctx.quotaConsoleMonitor.tick === 'function') {
    ctx.quotaConsoleMonitor.tick();
  }
  const directMapped = mapDirectPublishToSendFields(direct, { sanitizeReason: sanitize });
  if (directMapped) {
    return buildSendRunOutcome(directMapped, { briefing_request_id: expectedBriefingId });
  }
  return {
    phase: SEND_PHASE.FAILED,
    message: sanitize(direct.reason || 'Publish failed.'),
    outcome: RELAY_OUTCOME.FAILED,
    error_code: direct.code || 'PUBLISH_FAILED',
    terminal: true,
    briefing_request_id: expectedBriefingId,
    ...pickRemoteOutcome(direct),
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLocalTerminalResult(localResultPath, options = {}) {
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_RETRIEVE_LOCAL_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_RETRIEVE_LOCAL_POLL_MS;
  const now = options.now ?? (() => Date.now());
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? fs.readFileSync;
  const deadline = now() + maxWaitMs;
  while (now() <= deadline) {
    const parsed = readJsonIfExists(localResultPath, { existsSync, readFileSync });
    if (parsed && parsed.value && parsed.value.status && isTerminalStatus(parsed.value.status)) {
      return parsed.value;
    }
    await sleepMs(pollMs);
    assertOperationCurrent();
  }
  return null;
}

function openNonTerminalResultForActive(commandWatcher, paths) {
  const openResult = readJsonIfExists(paths.localRelay.result);
  if (!openResult || !openResult.value || openResult.parseError) {
    return null;
  }
  const journal = commandWatcher.loadJournal();
  const activeId = journal.active && journal.active.command_id ? journal.active.command_id : null;
  if (!activeId || openResult.value.command_id !== activeId) {
    return null;
  }
  if (isTerminalStatus(openResult.value.status)) {
    return null;
  }
  return openResult.value;
}

function withHudCommandRejectCode(fields, code) {
  return code ? { ...fields, last_command_reject_code: code } : fields;
}

function resolveRetrieveCommandOutcome(commandWatcher, tx) {
  if (!tx || !commandWatcher) {
    return null;
  }
  const commandId = tx.deliveredCommandId || tx.publishedCommandId;
  if (!commandId) {
    return null;
  }
  if (tx.completionKind === 'sidecar_rejected') {
    return withHudCommandRejectCode({
      last_command_id: commandId,
      last_command_status: 'REJECTED',
      retrieve_outcome: 'command_rejected',
    }, tx.sidecarHudRejectCode);
  }
  const local = commandWatcher.readLocalResult();
  if (local && !local.__parseError && local.command_id === commandId && local.status) {
    return withHudCommandRejectCode({
      last_command_id: commandId,
      last_command_status: local.status,
      retrieve_outcome: isTerminalStatus(local.status) ? 'command_terminal' : 'relay_complete',
    }, classifyHudCommandReject(local));
  }
  const journal = commandWatcher.loadJournal();
  const record = journal.records && journal.records[commandId] ? journal.records[commandId] : null;
  if (record && record.status) {
    // Stage 4 §6.4: a Node-authored uncertain terminal has no local result; the record carries it.
    return withHudCommandRejectCode({
      last_command_id: commandId,
      last_command_status: record.status,
      retrieve_outcome: 'command_terminal',
    }, record.status === 'INTERRUPTED' && record.outcome_certainty === 'uncertain' ? 'EXECUTION_OUTCOME_UNCERTAIN' : null);
  }
  return null;
}

function withRetrieveCommandOutcome(outcome, commandWatcher, tx) {
  const commandFields = resolveRetrieveCommandOutcome(commandWatcher, tx);
  if (!commandFields) {
    return outcome;
  }
  return { ...outcome, ...commandFields };
}

function isRetrieveEndToEndComplete(tx) {
  if (!tx) {
    return false;
  }
  if (tx.completionKind === 'sidecar_rejected') {
    return false;
  }
  if (tx.deliveredCommandId) {
    return Boolean(tx.publishedResult && tx.retiredRemote);
  }
  if (tx.publishedResult && tx.completionKind === 'engine_reported') {
    return Boolean(tx.retiredRemote);
  }
  return false;
}

function retrieveHasPendingRelayWork(tx, snap) {
  if (!tx) {
    return false;
  }
  if (tx.deliveredCommandId && (!tx.publishedResult || !tx.retiredRemote)) {
    return true;
  }
  if (tx.publishedResult && !tx.retiredRemote) {
    return true;
  }
  if (snap && snap.pendingRetirement) {
    return true;
  }
  if (snap && snap.needsSecondPoll) {
    return true;
  }
  return false;
}

function shouldRunEngineWaitForRetrieve(tx, commandWatcher, paths, engineWaitDoneForCommandId) {
  if (tx && tx.deliveredCommandId) {
    if (tx.publishedResult || tx.completedExecution) {
      return false;
    }
    if (engineWaitDoneForCommandId === tx.deliveredCommandId) {
      return false;
    }
    return true;
  }
  if (openNonTerminalResultForActive(commandWatcher, paths)) {
    if (engineWaitDoneForCommandId) {
      return false;
    }
    return true;
  }
  return false;
}

async function runRetrieveEngineWait(ctx, commandWatcher, paths, options, engineWaitDoneForCommandId) {
  const tx = commandWatcher.getRetrieveTransactionState();
  if (!shouldRunEngineWaitForRetrieve(tx, commandWatcher, paths, engineWaitDoneForCommandId)) {
    return { waited: false, engineWaitDoneForCommandId };
  }
  const waitTargetId = tx && tx.deliveredCommandId
    ? tx.deliveredCommandId
    : (commandWatcher.loadJournal().active?.command_id ?? 'active');
  ctx.transactionTrace?.record('local_engine_wait_start', {
    max_wait_ms: options.localWaitMs ?? DEFAULT_RETRIEVE_LOCAL_WAIT_MS,
  });
  const terminal = await waitForLocalTerminalResult(paths.localRelay.result, {
    maxWaitMs: options.localWaitMs,
    pollMs: options.localPollMs,
    now: ctx.now,
    existsSync: options.existsSync,
    readFileSync: options.readFileSync,
  });
  if (terminal && terminal.command_id) {
    commandWatcher._noteRetrieveCompletedExecution();
    ctx.transactionTrace?.record('local_engine_wait_terminal', {
      command_id: terminal.command_id,
      status: terminal.status,
    });
  } else {
    ctx.transactionTrace?.record('local_engine_wait_timeout', {
      reason: 'local_terminal_not_observed_within_wait',
    });
  }
  return { waited: true, engineWaitDoneForCommandId: waitTargetId };
}

async function runRetrieveOnce(ctx, options = {}) {
  const { commandWatcher, paths } = ctx;
  const transactionId = options.transactionId ?? options.request_id ?? null;
  commandWatcher.beginRetrieveTransaction(transactionId);

  const maxFollowUpPolls = options.maxFollowUpPolls ?? DEFAULT_RETRIEVE_MAX_FOLLOWUP_POLLS;
  const followUpPollMs = options.followUpPollMs ?? DEFAULT_RETRIEVE_FOLLOWUP_POLL_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_RETRIEVE_TOTAL_BUDGET_MS;
  const budget = currentOperation();
  const deadline = budget?.wallDeadlineMs ?? ctx.now() + totalBudgetMs;
  await options.onRetrieveStarted?.(transactionId, deadline);
  let engineWaitDoneForCommandId = null;
  let pollCount = 0;

  const tickQuota = () => {
    if (ctx.quotaConsoleMonitor && typeof ctx.quotaConsoleMonitor.tick === 'function') {
      ctx.quotaConsoleMonitor.tick();
    }
  };

  await commandWatcher._pollOnce();
  pollCount += 1;
  tickQuota();

  let enginePass = await runRetrieveEngineWait(ctx, commandWatcher, paths, options, engineWaitDoneForCommandId);
  if (enginePass.waited) {
    engineWaitDoneForCommandId = enginePass.engineWaitDoneForCommandId;
  }

  while (pollCount < maxFollowUpPolls && (budget ? budget.remaining() > 0 : ctx.now() <= deadline)) {
    const tx = commandWatcher.getRetrieveTransactionState();
    const snap = commandWatcher.getLastRetrievePollSnapshot();
    if (isRetrieveEndToEndComplete(tx)) {
      break;
    }
    if (!retrieveHasPendingRelayWork(tx, snap)) {
      break;
    }

    ctx.transactionTrace?.record('follow_up_poll_scheduled', {
      poll_index: pollCount + 1,
      poll_snapshot: snap ?? null,
      retrieve_tx: tx ?? null,
    });
    await sleepMs(followUpPollMs);
    assertOperationCurrent();
    await commandWatcher._pollOnce();
    pollCount += 1;
    tickQuota();

    enginePass = await runRetrieveEngineWait(ctx, commandWatcher, paths, options, engineWaitDoneForCommandId);
    if (enginePass.waited) {
      engineWaitDoneForCommandId = enginePass.engineWaitDoneForCommandId;
    }

    if (isRetrieveEndToEndComplete(commandWatcher.getRetrieveTransactionState())) {
      break;
    }
  }

  const tx = commandWatcher.getRetrieveTransactionState();
  if (isRetrieveEndToEndComplete(tx)) {
    ctx.transactionTrace?.record('retrieve_disposition', { disposition: 'completed', retrieve_tx: tx });
    return withRetrieveCommandOutcome({
      phase: RETRIEVE_PHASE.COMPLETED,
      message: 'Retrieve complete.',
      terminal: true,
      outcome: RELAY_OUTCOME.RETRIEVE_COMPLETE,
    }, commandWatcher, tx);
  }

  const touched = Boolean(
    tx && (tx.deliveredCommandId || tx.publishedResult || tx.completedExecution),
  );

  if (touched && !isRetrieveEndToEndComplete(tx)) {
    const sidecarReject = tx && tx.completionKind === 'sidecar_rejected';
    const dispositionCommandId = tx
      ? (tx.deliveredCommandId || tx.publishedCommandId || null)
      : null;
    ctx.transactionTrace?.record('retrieve_disposition', {
      disposition: sidecarReject ? 'sidecar_rejected' : 'incomplete',
      retrieve_tx: tx,
      ...(dispositionCommandId ? { command_id: dispositionCommandId } : {}),
      ...(tx && tx.sidecarRejectCode ? { sidecar_reject_code: tx.sidecarRejectCode } : {}),
    });
    return withRetrieveCommandOutcome({
      phase: RETRIEVE_PHASE.FAILED,
      message: sidecarReject
        ? 'Sidecar rejected command before execution; cooperative retrieve incomplete.'
        : 'Retrieve incomplete; press RETRIEVE again to finish relay.',
      error_code: sidecarReject ? (tx.sidecarRejectCode || 'SIDECAR_REJECTED') : 'RETRIEVE_INCOMPLETE',
      terminal: true,
      outcome: RELAY_OUTCOME.FAILED,
      retryable: !sidecarReject,
    }, commandWatcher, tx);
  }

  const snap = commandWatcher.getLastRetrievePollSnapshot();
  if (!touched && snap && snap.remoteReadFailed) {
    ctx.transactionTrace?.record('retrieve_disposition', {
      disposition: 'retrieval_error',
      retrieve_tx: tx,
      poll_snapshot: snap,
      error_code: snap.remoteReadErrorCode,
    });
    return {
      phase: RETRIEVE_PHASE.FAILED,
      message: 'Remote inbox check failed.',
      error_code: snap.remoteReadErrorCode || 'RETRIEVAL_ERROR',
      terminal: true,
      outcome: RELAY_OUTCOME.FAILED,
    };
  }
  const openLocalNonTerminal =
    openNonTerminalResultForActive(commandWatcher, paths)
    || (() => {
      const localResult = commandWatcher.readLocalResult();
      if (!localResult || localResult.__parseError || !localResult.status) {
        return null;
      }
      return isTerminalStatus(localResult.status) ? null : localResult;
    })();
  if (!touched && openLocalNonTerminal) {
    ctx.transactionTrace?.record('retrieve_disposition', {
      disposition: 'incomplete',
      retrieve_tx: tx,
      poll_snapshot: snap ?? null,
      command_id: openLocalNonTerminal.command_id,
      status: openLocalNonTerminal.status,
    });
    return {
      phase: RETRIEVE_PHASE.FAILED,
      message: 'Retrieve incomplete; press RETRIEVE again to finish relay.',
      error_code: 'RETRIEVE_INCOMPLETE',
      terminal: true,
      outcome: RELAY_OUTCOME.FAILED,
      retryable: true,
    };
  }

  ctx.transactionTrace?.record('retrieve_disposition', { disposition: 'no_new_orders', retrieve_tx: tx });
  return {
    phase: RETRIEVE_PHASE.NO_NEW_ORDERS,
    message: 'No new orders.',
    terminal: true,
    outcome: RELAY_OUTCOME.NO_NEW_ORDERS,
  };
}

function isNonTerminalUiPhase(phase) {
  return phase === SEND_PHASE.SENDING
    || phase === RETRIEVE_PHASE.RETRIEVING;
}

function isNonTerminalUiOutcome(outcome) {
  if (outcome?.outcome === RELAY_OUTCOME.DEFERRED) {
    return true;
  }
  if (outcome?.terminal === false) {
    return true;
  }
  return isNonTerminalUiPhase(outcome?.phase);
}

async function processPendingRequest(ctx, io = {}, onRetrieveStarted) {
  if (ctx.gameSessionWatchdog && typeof ctx.gameSessionWatchdog.acceptingRequests === 'function') {
    if (!ctx.gameSessionWatchdog.acceptingRequests()) {
      return { processed: false, reason: 'game_session_closed' };
    }
  }
  if (ctx.testSupervisorWatchdog && typeof ctx.testSupervisorWatchdog.acceptingRequests === 'function') {
    if (!ctx.testSupervisorWatchdog.acceptingRequests()) {
      return { processed: false, reason: 'test_supervisor_closed' };
    }
  }
  const { paths } = ctx;
  const pending = readJsonIfExists(paths.requestPath, io);
  if (!pending || !pending.value || pending.value.status !== 'pending') {
    return { processed: false };
  }

  const { request_id: requestId, action } = pending.value;

  const apiCallLog = createGhApiCallLog({ transactionId: requestId });
  const budget = currentOperation();
  if (budget) budget.apiCallLog = apiCallLog;
  const trace = createRelayTransactionTrace({
    requestId,
    action,
    snapshotDir: paths.snapshotDir,
    now: ctx.now,
    getQuotaStore: () => ctx.quotaTelemetryStore,
    io,
  });
  trace.record('request_dequeued', { status: pending.value.status });
  trace.record('daemon_processing_started');

  const releaseScope = bindTransactionScopeToContext(ctx, {
    requestId,
    apiCallLog,
    trace,
    quotaTelemetryStore: ctx.quotaTelemetryStore,
    execFileSync: io.execFileSync,
    preserveWatcherIo: io.preserveWatcherIo !== false,
  });

  if (action === 'send') {
    const briefingRequestId = pending.value.briefing_request_id || requestId;
    ctx.briefingDiagnostics?.emit({
      outcome: 'received',
      request_id: briefingRequestId,
      turn: pending.value.turn,
    });
    ctx.briefingDiagnostics?.emit({
      outcome: 'sending',
      request_id: briefingRequestId,
      turn: pending.value.turn,
    });
  }

  writeOnDemandStatusForCtx(ctx, {
    request_id: requestId,
    action,
    phase: action === 'send' ? SEND_PHASE.SENDING : RETRIEVE_PHASE.RETRIEVING,
    message: action === 'send' ? 'Sending…' : 'Retrieving…',
    updated_at_ms: ctx.now(),
    terminal: false,
    outcome: action === 'send' ? RELAY_OUTCOME.SENDING : undefined,
    briefing_request_id: pending.value.briefing_request_id,
  }, io);
  trace.record('ui_status_written', { terminal: false, phase: action === 'send' ? SEND_PHASE.SENDING : RETRIEVE_PHASE.RETRIEVING });

  let outcome;
  try {
    if (action === 'send') {
      outcome = await runSendOnce(ctx, pending.value);
    } else if (action === 'retrieve') {
      outcome = await runRetrieveOnce(ctx, {
        ...io,
        transactionId: requestId,
        request_id: requestId,
        onRetrieveStarted: onRetrieveStarted && ((id, deadline) => {
          const published = onRetrieveStarted(id, deadline);
          trace.record('retrieve_daemon_claimed', { deadline_ms: deadline });
          return published;
        }),
      });
    } else {
      outcome = { phase: SEND_PHASE.FAILED, message: `Unknown action ${action}` };
    }
  } catch (error) {
    outcome = {
      phase: action === 'retrieve' ? RETRIEVE_PHASE.FAILED : SEND_PHASE.FAILED,
      message: error.message || String(error),
    };
  } finally {
    releaseScope();
  }

  assertOperationCurrent();
  const uiTerminal = outcome.terminal !== undefined
    ? Boolean(outcome.terminal)
    : !isNonTerminalUiOutcome(outcome);
  const statusWrite = writeOnDemandStatusForCtx(ctx, {
    request_id: requestId,
    action,
    phase: outcome.phase,
    message: outcome.message || '',
    updated_at_ms: ctx.now(),
    terminal: uiTerminal,
    outcome: outcome.outcome,
    error_code: outcome.error_code,
    briefing_request_id: pending.value.briefing_request_id ?? outcome.briefing_request_id,
    last_command_id: outcome.last_command_id,
    last_command_status: outcome.last_command_status,
    last_command_reject_code: outcome.last_command_reject_code,
    retrieve_outcome: outcome.retrieve_outcome,
    remote_outcome: outcome.remote_outcome,
    remote_outcome_source: outcome.remote_outcome_source,
    remote_outcome_op: outcome.remote_outcome_op,
  }, io);
  const uiStatusPreserved = statusWrite && statusWrite.written === false;
  if (action === 'send') {
    emitSendOutcomeDiagnostics(ctx, pending.value, outcome);
  }
  trace.record('ui_status_written', { terminal: uiTerminal, phase: outcome.phase });

  const tuResultEvidence = action === 'retrieve'
    ? readTuResultEvidence(paths.snapshotDir, io)
    : null;
  trace.finish({
    outcomePhase: outcome.phase,
    outcomeMessage: outcome.message,
    uiStatusTerminal: uiTerminal,
    uiStatusPreserved,
    apiCallLog,
    retrieveTx: action === 'retrieve' ? ctx.commandWatcher.getRetrieveTransactionState() : null,
    pollSnapshot: action === 'retrieve' ? ctx.commandWatcher.getLastRetrievePollSnapshot() : null,
    tuResultEvidence,
  });

  const retainPendingRequest = action === 'send' && outcome.outcome === RELAY_OUTCOME.DEFERRED;
  if (!retainPendingRequest) {
    writeJsonAtomic(paths.requestPath, {
      ...pending.value,
      status: 'completed',
      completed_at_ms: ctx.now(),
    }, io.writeFileSync ?? fs.writeFileSync, io.renameSync ?? fs.renameSync);

    try {
      (io.unlinkSync ?? fs.unlinkSync)(paths.requestPath);
    } catch {
      // leave completed marker if unlink fails
    }
  }

  return { processed: true, outcome, retainPendingRequest };
}

function createOnDemandRelayDaemon(options = {}) {
  const pollMs = options.pollIntervalMs ?? DEFAULT_LOCAL_DAEMON_POLL_MS;
  const io = options.io ?? {};
  const dispatcher = options.dispatcher ?? createTransportDispatcher();
  const ctx = createOnDemandRelayContext({ ...options, dispatcher });
  const clock = options.clock ?? (() => Date.now());
  let running = false;
  let timer = null;
  let heartbeatTimer = null;
  let inFlight = false;
  let active = null;
  let fault = null;
  let lastTickTiming = null;
  const healthIo = { ...io, ownershipToken: ctx.ownershipToken ?? undefined };
  const tickTelemetry = options.tickTelemetry !== undefined
    ? options.tickTelemetry
    : createDaemonTickTelemetry({
      now: clock,
      emit: (event) => appendDiagnosticEvent(ctx.paths.snapshotDir, { pid: process.pid, ...event }),
      cacheStats: () => options.gameSessionWatchdog?.processQueryCache?.getStats?.() ?? null,
    });

  // R04-01: heartbeats are published asynchronously (single flight, latest wins) so a stalled
  // drive never blocks the event loop. Outcomes keep their previous meaning: ownership loss stops
  // serving with OPERATION_REPLACED, and a failed write stops serving with its error.
  const healthWriter = createAsyncHealthWriter(ctx.paths.snapshotDir, healthIo, {
    onWritten: (payload) => tickTelemetry?.noteHeartbeat(payload),
    onOwnershipLost: () => failClosed(transportError('OPERATION_REPLACED', 'Relay daemon ownership changed')),
    onError: (error) => failClosed(error),
  });

  function writeHealth(payload) {
    return healthWriter.write({ pid: process.pid, ...payload });
  }

  function stopTimers() {
    running = false;
    clearTimeout(timer);
    clearInterval(heartbeatTimer);
    timer = null;
    heartbeatTimer = null;
  }

  function failClosed(error) {
    if (fault) return;
    fault = error;
    stopTimers();
    active?.budget.abort(error);
    ctx.log(`On-demand relay stopped serving: ${error.message}`);
    healthWriter.writeTerminal({ pid: process.pid, state: DAEMON_STATE.EXITED_UNEXPECTED, exit_reason: error.code });
    options.onTransportFault?.(error);
  }

  function heartbeat() {
    if (!running) return undefined;
    if (dispatcher.failure) {
      failClosed(dispatcher.failure);
      return;
    }
    if (active) {
      try {
        active.validate(false);
      } catch (error) {
        active.budget.abort(error);
        active.invalidatedAt ??= performance.now();
      }
      if (performance.now() >= Math.min(
        active.budget.deadlineMono, active.invalidatedAt ?? Infinity,
      ) + CLEANUP_GRACE_MS) {
        failClosed(transportError('TRANSPORT_CLOSED', 'Active relay operation did not unwind'));
        return;
      }
    }
    const budget = active?.budget;
    return writeHealth({
      state: budget || inFlight ? DAEMON_STATE.BUSY : DAEMON_STATE.READY,
      ...(budget && {
        operation_id: budget.id,
        operation_kind: budget.kind,
        operation_deadline_ms: budget.wallDeadlineMs,
        operation_step: budget.step,
        operation_last_progress_ms: budget.lastProgressMs,
      }),
      ...(active?.retrieve && {
        retrieve_request_id: active.retrieve.id,
        retrieve_deadline_ms: active.retrieve.deadline,
      }),
      ...(lastTickTiming && {
        last_tick_ms: lastTickTiming.total_ms,
        last_watchdog_ms: lastTickTiming.watchdog_ms,
      }),
    });
  }

  function pendingRequest() {
    const request = readJsonIfExists(ctx.paths.requestPath, io)?.value;
    return request?.status === 'pending' ? request : null;
  }

  function sessionIdentity(lease) {
    return [lease?.session_id, lease?.game_pid, lease?.game_creation_ms, lease?.game_executable_path];
  }

  async function runOperation(kind, deadlineMs, work, request = null) {
    const lease = readPlaySessionLease(ctx.paths.snapshotDir, io);
    const identity = JSON.stringify(sessionIdentity(lease));
    function validate(checkQueue = true) {
      if (!running || fault) throw transportError('OPERATION_REPLACED', 'Relay daemon stopped');
      if (ctx.ownershipToken && !ownershipMatchesToken(
        readOwnershipRecord(ctx.paths.snapshotDir, io), ctx.ownershipToken,
      )) throw transportError('OPERATION_REPLACED', 'Relay daemon ownership changed');
      if (JSON.stringify(sessionIdentity(readPlaySessionLease(ctx.paths.snapshotDir, io))) !== identity) {
        throw transportError('OPERATION_REPLACED', 'Relay game session changed');
      }
      if (Number.isFinite(lease?.game_pid) && lease.game_pid > 0) {
        const isGameRunning = options.isGameProcessRunning ?? ctx.gameSessionWatchdog?.deps?.isProcessRunning;
        if (isGameRunning) {
          if (!isGameRunning(lease.game_pid)) {
            throw transportError('OPERATION_REPLACED', 'Relay game process exited');
          }
        } else {
          try { process.kill(lease.game_pid, 0); } catch {
            throw transportError('OPERATION_REPLACED', 'Relay game process exited');
          }
        }
      }
      if (ctx.gameSessionWatchdog?.acceptingRequests?.() === false ||
          ctx.testSupervisorWatchdog?.acceptingRequests?.() === false) {
        throw transportError('OPERATION_REPLACED', 'Relay session stopped accepting requests');
      }
      if (checkQueue) {
        const pending = pendingRequest();
        if (request && pending?.request_id !== request.request_id) {
          throw transportError('OPERATION_REPLACED', 'Relay request changed');
        }
        if (!request && pending?.action === 'retrieve') {
          throw transportError('RETRIEVE_PENDING', 'Yielding to pending Retrieve request');
        }
      }
    }

    const budget = createOperationBudget({ kind, deadlineMs, validate });
    const operation = { budget, validate, retrieve: null, done: null };
    active = operation;
    const expiryGuard = setTimeout(() => {
      if (active === operation && running) {
        failClosed(transportError('TRANSPORT_CLOSED', 'Expired relay operation did not unwind'));
      }
    }, deadlineMs + CLEANUP_GRACE_MS);
    expiryGuard.unref();
    heartbeat();
    try {
      budget.assertCanStart(0);
      operation.done = operationScope.run(budget, async () => {
        if (kind === 'retrieve' && dispatcher.active) {
          await dispatcher.run({ injected: () => undefined, step: 'waiting for transport' }, budget);
        }
        return work((id, deadline) => {
          budget.assertCanStart(0);
          operation.retrieve = { id, deadline };
          // R04-01: the claim is published before remote I/O starts (awaited by the caller).
          return heartbeat();
        });
      });
      await operation.done;
    } catch (error) {
      // Stage 4 R01: a response that arrived after expiry is handled like the expiry itself;
      // its remote evidence is reported additively and never marks the request complete (D6).
      const code = authorityCode(error);
      if (dispatcher.failure) {
        failClosed(dispatcher.failure);
      } else if (code === 'OPERATION_REPLACED' && running) {
        try { validate(false); } catch (authorityError) { failClosed(authorityError); }
      } else if (code === 'DEADLINE_EXHAUSTED' && request && running) {
        try {
          validate();
          writeOnDemandStatusForCtx(ctx, {
            request_id: request.request_id, action: request.action, phase: 'failed', terminal: true,
            message: error.message, error_code: code,
            ...remoteOutcomeFields(error),
          }, io);
          (io.unlinkSync ?? fs.unlinkSync)(ctx.paths.requestPath);
        } catch (authorityError) {
          if (authorityError.code !== 'OPERATION_REPLACED') throw authorityError;
        }
      } else if (code !== 'OPERATION_REPLACED' && code !== 'RETRIEVE_PENDING') {
        throw error;
      }
    } finally {
      clearTimeout(expiryGuard);
      budget.close();
      active = null;
    }
  }

  async function tick() {
    if (!running || inFlight) return;
    inFlight = true;
    const tickStartedAt = clock();
    let watchdogDoneAt = tickStartedAt;
    let aarDoneAt = tickStartedAt;
    try {
      for (const watchdog of [ctx.gameSessionWatchdog, ctx.testSupervisorWatchdog]) {
        if (!running) return;
        if (await watchdog?.beforeTick?.() === 'shutdown') {
          stopTimers();
          return;
        }
      }
      if (!running) return;
      watchdogDoneAt = clock();
      const first = pendingRequest();
      if (first?.action !== 'retrieve') {
        await runOperation('aar', 20_000, () => processBattleAarRelayTick(ctx, { io }));
      }
      aarDoneAt = clock();
      const request = pendingRequest();
      if (running && request) {
        const retrieve = request.action === 'retrieve';
        await runOperation(
          retrieve ? 'retrieve' : 'send',
          retrieve ? DEFAULT_RETRIEVE_TOTAL_BUDGET_MS : 25_000,
          (claim) => processPendingRequest(ctx, io, claim),
          request,
        );
      }
    } finally {
      inFlight = false;
      try {
        ctx.quotaConsoleMonitor?.tick?.();
      } catch (error) {
        ctx.log(`Quota monitor tick error: ${error.message || String(error)}`);
      }
      const finishedAt = clock();
      lastTickTiming = {
        watchdog_ms: Math.max(0, watchdogDoneAt - tickStartedAt),
        aar_ms: Math.max(0, aarDoneAt - watchdogDoneAt),
        request_ms: Math.max(0, finishedAt - aarDoneAt),
        total_ms: Math.max(0, finishedAt - tickStartedAt),
      };
      tickTelemetry?.recordTick(lastTickTiming);
      // R04-01: the idle heartbeat (claim cleared) is published before the tick completes.
      await heartbeat();
    }
  }

  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      try { heartbeat(); } catch (error) { failClosed(error); }
    }, 1_000);
    heartbeat();
  }

  return {
    ctx,
    start() {
      if (running || inFlight || fault) return;
      running = true;
      startHeartbeat();
      const loop = () => {
        if (!running) return;
        tick().catch((error) => {
          ctx.log(`On-demand relay tick failed: ${error.message || String(error)}`);
        }).finally(() => {
          if (running) timer = setTimeout(loop, pollMs);
        });
      };
      timer = setTimeout(loop, 0);
    },
    async stop() {
      const operation = active;
      stopTimers();
      // Stage 4 final: abort in-flight identity query children (subprocess cleanup). Their
      // callers answer unknown, and the aborted operation below refuses anything after the await.
      try { ctx.commandWatcher?.quiescence?.close?.(); } catch { /* cleanup only */ }
      try { ctx.gameSessionWatchdog?.processQueryCache?.close?.(); } catch { /* cleanup only */ }
      if (operation) {
        operation.budget.abort(transportError('OPERATION_REPLACED', 'Relay daemon stopped'));
        let grace;
        try {
          await Promise.race([
            operation.done?.catch(() => {}),
            new Promise((resolve) => { grace = setTimeout(resolve, CLEANUP_GRACE_MS); }),
          ]);
        } finally {
          clearTimeout(grace);
        }
      }
      // R04-01: no heartbeat may land after the caller's final (synchronous) health record.
      await healthWriter.drain();
    },
    async runTickOnce() {
      if (running) return tick();
      if (fault) return;
      running = true;
      startHeartbeat();
      try { await tick(); } finally { stopTimers(); await healthWriter.drain(); }
    },
    getLastTickTiming() {
      return lastTickTiming ? { ...lastTickTiming } : null;
    },
    tickTelemetry,
  };
}

module.exports = {
  REQUEST_FILENAME,
  resolveOnDemandBriefingStateDir,
  STATUS_FILENAME,
  DEFAULT_LOCAL_DAEMON_POLL_MS,
  DEFAULT_RETRIEVE_LOCAL_WAIT_MS,
  DEFAULT_RETRIEVE_FOLLOWUP_POLL_MS,
  DEFAULT_RETRIEVE_MAX_FOLLOWUP_POLLS,
  DEFAULT_RETRIEVE_TOTAL_BUDGET_MS,
  SEND_PHASE,
  RETRIEVE_PHASE,
  TACTICAL_SEND_MARKER_FILENAME,
  STRATEGIC_SEND_MARKER_FILENAME,
  resolveOnDemandPaths,
  loadTacticalSendMarker,
  assessStrategicSendReadiness,
  publishStrategicBaseState,
  briefingAckIndicatesSent,
  createOnDemandRelayContext,
  runSendOnce,
  runRetrieveOnce,
  processPendingRequest,
  createOnDemandRelayDaemon,
  isNonTerminalUiPhase,
  isNonTerminalUiOutcome,
  writeOnDemandStatusForCtx,
  buildSendRunOutcome,
  sanitizeBriefingReason,
  isRetrieveEndToEndComplete,
  retrieveHasPendingRelayWork,
  resolveRetrieveCommandOutcome,
  createGhApiCallLog,
  createRelayTransactionTrace,
  bindTransactionScopeToContext,
};
