'use strict';

const { isDeepStrictEqual } = require('node:util');
const { NONCE_FIELD } = require('./relay-write-ledger.cjs');

/** Stage 4: the relay write nonce is publication metadata, not part of the result. */
function withoutWriteNonce(value) {
  if (!value || typeof value !== 'object') return value;
  const { [NONCE_FIELD]: _nonce, ...rest } = value;
  return rest;
}
const { assertOperationCurrent, runWatchPoll, stopWatchPoll } = require('./github-transport.cjs');

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { ValidationError } = require('./tactical-publish.cjs');
const {
  parseTacticalCommand,
  validateTacticalCommandAgainstSnapshotFile,
  buildResultEnvelope,
  isTerminalStatus,
  canAcceptNewCommand,
} = require('./tactical-command.cjs');
const {
  loadCommandJournal,
  persistCommandJournal,
  persistCommandJournalDurably,
  getCommandRecord,
  isTerminalRelayRecord,
  markCommandRecord,
} = require('./command-journal.cjs');
const { evaluateRemoteCommandRetirement, RETIREMENT_CLOSE_ON_SKIP } = require('./command-relay-retirement.cjs');
const { tryPublishPostCommandTacticalState } = require('./post-command-tactical-publish.cjs');
const { writeJsonAtomic, writeTextAtomic, removeFileIfExists } = require('./local-atomic.cjs');
const { appendDiagnosticEvent } = require('./on-demand-daemon-diagnostics.cjs');
const {
  RELAY_CONTENT_PATHS,
  DEFAULT_COMMAND_MAX_BYTES,
  DEFAULT_RESULT_MAX_BYTES,
} = require('./github-relay.cjs');
const {
  NOTIFICATION_CODES,
  buildNotification,
  classifySidecarReject,
  notificationFromLocalResult,
  notificationFromMoveCommand,
} = require('./companion-relay-notify.cjs');
const { buildSidecarTacticalValidationOptions } = require('./rules-reference-sidecar-consumer.cjs');
const quiescenceLib = require('./command-quiescence.cjs');
const { classifyHudCommandReject } = require('./relay-status-label.cjs');
const {
  MALFORMED_REJECT_CODE,
  classifyRemoteCommandBody,
  remoteCommandValueForRetirement,
  malformedRejectBaseCommand,
} = require('./remote-command-body.cjs');

const DEFAULT_IDLE_POLL_MS = 5000;
const DEFAULT_ACTIVE_POLL_MS = 1000;
/** @deprecated use DEFAULT_IDLE_POLL_MS */
const DEFAULT_POLL_MS = DEFAULT_IDLE_POLL_MS;

const RETIREMENT_BACKOFF_BASE_MS = 30_000;
const RETIREMENT_BACKOFF_MAX_MS = 120_000;

function localRelayPaths(snapshotPath) {
  const dir = path.dirname(snapshotPath);
  return {
    command: path.join(dir, 'tactical-command.json'),
    result: path.join(dir, 'tactical-result.json'),
  };
}

function readJsonFileIfExists(filePath, existsSync, readFileSync) {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return { __parseError: true };
  }
}

function sidecarRejectEnvelope(command, rejectCode, publicReason) {
  const baseCommand = command && typeof command === 'object'
    ? command
    : {
      command_id: 'unknown',
      command_type: (command && command.command_type) || 'MOVE',
      session_id: '00000000000000000000000000000000',
      turn: 1,
    };
  return buildResultEnvelope(baseCommand, 'REJECTED', {
    public_reason: publicReason || rejectCode,
    sidecar_reject_code: rejectCode,
  });
}

class CommandRelayWatcher {
  constructor(options) {
    this.snapshotPath = options.snapshotPath;
    this.stateDir = options.stateDir;
    this.dryRun = options.dryRun;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_IDLE_POLL_MS;
    this.activePollIntervalMs = options.activePollIntervalMs ?? DEFAULT_ACTIVE_POLL_MS;
    this.rateLimitGate = options.rateLimitGate ?? null;
    this.githubQuotaMonitor = options.githubQuotaMonitor ?? null;
    this.readRemoteCommand = options.readRemoteCommand;
    this.publishRemoteResult = options.publishRemoteResult;
    this.log = options.log ?? ((line) => console.log(line));
    this.now = options.now ?? (() => Date.now());
    this.readFileSync = options.readFileSync ?? fs.readFileSync;
    this.existsSync = options.existsSync ?? fs.existsSync;
    this.writeFileSync = options.writeFileSync ?? fs.writeFileSync;
    this.renameSync = options.renameSync ?? fs.renameSync;
    this.unlinkSync = options.unlinkSync ?? fs.unlinkSync;
    this.fetchRemoteResult = options.fetchRemoteResult ?? null;
    this.retireRemoteCommand = options.retireRemoteCommand ?? null;
    this.publishRemoteRelayState = options.publishRemoteRelayState ?? null;
    this.signal = options.signal;
    this.transactionTrace = options.transactionTrace ?? null;
    this._retrievePollIndex = 0;
    this.notify = options.notify;
    this._relayReachable = true;
    this._lastRemoteCommandSha = null;
    this._loggedRetirementBlocked = new Set();
    this._retrieveTransaction = null;
    this._lastRetrievePollSnapshot = null;
    this.assertCommandDeliveryAllowed = options.assertCommandDeliveryAllowed ?? null;
    // REMEDIATION-P0 Stage 4 (R03, §6.6 / §18.5): execution quiescence for the active command.
    // Absent: the watcher waits for the engine indefinitely, as before Stage 4.
    this.quiescence = options.quiescence ? {
      withdrawAfterMs: quiescenceLib.WITHDRAW_AFTER_MS,
      withdrawAfterPolls: quiescenceLib.WITHDRAW_AFTER_POLLS,
      ackWaitMs: quiescenceLib.ACK_WAIT_MS,
      executingLimitMs: quiescenceLib.EXECUTING_LIMIT_MS,
      ...options.quiescence,
    } : null;
    this.mkdirSync = options.mkdirSync ?? fs.mkdirSync;
    this.readdirSync = options.readdirSync ?? fs.readdirSync;
    this.observeCommand = options.observeCommand ?? null;
    this._unresolved = new Map();
    this._quiescenceLogged = new Set();

    this.local = localRelayPaths(this.snapshotPath);
    this.running = false;
    this._timer = null;
    this._inFlight = false;

    if (this.signal) {
      this.signal.addEventListener('abort', () => this.stop(), { once: true });
    }
  }

  loadJournal() {
    return loadCommandJournal(this.stateDir, this.readFileSync, this.existsSync);
  }

  persistJournal(journal) {
    assertOperationCurrent();
    persistCommandJournal(this.stateDir, journal, this.writeFileSync, this.renameSync);
  }

  async persistJournalDurably(journal) {
    assertOperationCurrent();
    await persistCommandJournalDurably(this.stateDir, journal);
    assertOperationCurrent();
  }

  _retirementBackoffMs(attempts) {
    const exponent = Math.min(Math.max(attempts - 1, 0), 2);
    return Math.min(RETIREMENT_BACKOFF_MAX_MS, RETIREMENT_BACKOFF_BASE_MS * (2 ** exponent));
  }

  _computePollIntervalMs(journal) {
    if (journal && journal.active && journal.active.command_id) {
      return this.activePollIntervalMs;
    }
    const localResult = this.readLocalResult();
    if (localResult && !localResult.__parseError) {
      const status = localResult.status;
      if (status === 'EXECUTING' || status === 'ACCEPTED') {
        return this.activePollIntervalMs;
      }
    }
    return this.pollIntervalMs;
  }

  _msUntilNextPoll(journal) {
    const interval = this._computePollIntervalMs(journal);
    const gateWait = this.rateLimitGate ? this.rateLimitGate.msUntilOpen(this.now()) : 0;
    return Math.max(interval, gateWait);
  }

  readLocalResult() {
    return readJsonFileIfExists(this.local.result, this.existsSync, this.readFileSync);
  }

  _emitNotify(event) {
    if (typeof this.notify === 'function' && event) {
      this.notify(event);
    }
  }

  _markRelayDisconnected(errorMessage) {
    if (this._relayReachable) {
      this._relayReachable = false;
      this._emitNotify(buildNotification(NOTIFICATION_CODES.RELAY_DISCONNECTED, {
        channel: 'command-relay',
        message: errorMessage,
      }));
    }
  }

  _markRelayReconnected() {
    if (!this._relayReachable) {
      this._relayReachable = true;
      this._emitNotify(buildNotification(NOTIFICATION_CODES.RELAY_RECONNECTED, {
        channel: 'command-relay',
      }));
    }
  }

  _notifyObservedLocalResult(resultValue) {
    if (!resultValue || resultValue.__parseError) {
      return;
    }
    const delivered =
      this._lastDeliveredCommand
      && this._lastDeliveredCommand.command_id === resultValue.command_id
        ? this._lastDeliveredCommand
        : null;
    const event = notificationFromLocalResult(resultValue, undefined, {
      command: delivered,
    });
    if (event) {
      this._emitNotify(event);
    }
  }

  async publishResult(result, commandId, journal) {
    const publishPostCommand = async () => {
      const record = getCommandRecord(journal, commandId);
      const deliveredCommand =
        this._lastDeliveredCommand && this._lastDeliveredCommand.command_id === commandId
          ? this._lastDeliveredCommand
          : null;
      const outcome = await tryPublishPostCommandTacticalState({
        snapshotPath: this.snapshotPath,
        result,
        commandId,
        journal,
        record,
        deliveredCommand,
        dryRun: this.dryRun,
        publishRelayState: this.publishRemoteRelayState,
        log: (line) => this.log(line),
        readFileSync: this.readFileSync,
        existsSync: this.existsSync,
        now: this.now,
      });
      if (outcome.action === 'fail_closed') {
        const detail = outcome.message ? `: ${outcome.message}` : '';
        this.log(`Post-command tactical publish blocked (${outcome.reason}${detail}).`);
      }
      if (outcome.journal) {
        this.persistJournal(outcome.journal);
      }
    };

    if (!this.dryRun && this.fetchRemoteResult) {
      try {
        const remote = await this.fetchRemoteResult();
        const published = remote && remote.value;
        if (published
          && published.command_id === commandId
          && isDeepStrictEqual(withoutWriteNonce(published), result)) {
          markCommandRecord(journal, commandId, {
            phase: 'published_terminal',
            status: result.status,
            outcome_certainty: result.outcome_certainty,
            skipped_publish: true,
          });
          journal.active = null;
          await this.persistJournalDurably(journal);
          this.log(`Remote result already ${result.status} for ${commandId.slice(0, 8)}; skipping publish.`);
          await publishPostCommand();
          this._noteRetrievePublished(result);
          await this._maybeRetireRemoteCommand(journal, commandId, result);
          return;
        }
      } catch (error) {
        this.log(`Remote result probe failed: ${error.message || String(error)}`);
      }
    }
    if (this.dryRun) {
      this.log(`Dry-run would publish result for ${commandId.slice(0, 8)} status ${result.status}.`);
      markCommandRecord(journal, commandId, {
        phase: 'published_terminal',
        status: result.status,
        outcome_certainty: result.outcome_certainty,
        dry_run: true,
      });
      journal.active = null;
      this.persistJournal(journal);
      this._noteRetrievePublished(result);
      await publishPostCommand();
      await this._maybeRetireRemoteCommand(journal, commandId, result);
      return;
    }
    await this.publishRemoteResult(result, commandId);
    markCommandRecord(journal, commandId, {
      phase: 'published_terminal',
      status: result.status,
      outcome_certainty: result.outcome_certainty,
      published_at: new Date(this.now()).toISOString(),
    });
    journal.active = null;
    await this.persistJournalDurably(journal);
    this._noteRetrievePublished(result);
    this.log(`Published result ${commandId.slice(0, 8)} status ${result.status}.`);
    this._emitTransactionTrace('remote_result_published', {
      command_id: commandId,
      status: result.status,
    });
    await publishPostCommand();
    await this._maybeRetireRemoteCommand(journal, commandId, result);
  }

  _reportRetirementBlocked(journal, commandId, record, decision) {
    const logKey = `${commandId}:${decision.reason || 'blocked'}`;
    if (!this._loggedRetirementBlocked.has(logKey)) {
      this._loggedRetirementBlocked.add(logKey);
      this.log(decision.operatorMessage || `Remote command retirement blocked (${decision.reason}).`);
    }
    if (!record.retirement_blocked_reason) {
      markCommandRecord(journal, commandId, {
        retirement_blocked_reason: decision.reason,
        retirement_operator_message: decision.operatorMessage,
      });
      this.persistJournal(journal);
    }
  }

  async _markRetiredRemote(journal, commandId, patch = {}) {
    markCommandRecord(journal, commandId, {
      phase: 'retired_remote',
      remote_retired_at: new Date(this.now()).toISOString(),
      ...patch,
    });
    journal.active = null;
    await this.persistJournalDurably(journal);
    this._noteRetrieveRetired(commandId);
  }

  _emitTransactionTrace(phase, detail = {}) {
    if (this.transactionTrace && typeof this.transactionTrace.record === 'function') {
      this.transactionTrace.record(phase, detail);
    }
  }

  beginRetrieveTransaction(transactionId) {
    this._retrieveTransaction = {
      transactionId: transactionId ?? null,
      deliveredCommandId: null,
      publishedCommandId: null,
      sidecarRejectCode: null,
      publishedResult: false,
      completedExecution: false,
      retiredRemote: false,
      completionKind: null,
    };
    this._lastRetrievePollSnapshot = null;
    this._lastRetrievePollReadError = null;
    this._retrievePollIndex = 0;
    this._emitTransactionTrace('retrieve_transaction_begin', {
      transaction_id: transactionId ?? null,
    });
  }

  getLastRetrievePollSnapshot() {
    return this._lastRetrievePollSnapshot;
  }

  _recordNeedsRetirementRetry(record) {
    if (!record || record.phase !== 'published_terminal') {
      return false;
    }
    if (record.remote_retired_at) {
      return false;
    }
    if (record.retirement_closed_at) {
      return false;
    }
    if (record.retirement_next_attempt_at) {
      const nextAt = Date.parse(record.retirement_next_attempt_at);
      if (Number.isFinite(nextAt) && this.now() < nextAt) {
        return false;
      }
    }
    return true;
  }

  _closeRetirementRecord(journal, commandId, reason) {
    markCommandRecord(journal, commandId, {
      phase: 'retirement_closed',
      retirement_closed_reason: reason,
      retirement_basis: String(reason).startsWith('replacement_') ? 'replacement' : `closed:${reason}`,
      retirement_closed_at: new Date(this.now()).toISOString(),
    });
    this.persistJournal(journal);
    this.log(`Closed retirement follow-up for ${commandId.slice(0, 8)} (${reason}).`);
  }

  _buildRemoteCommandValue(remoteCommand) {
    // AUD-001: malformed bodies map to their content-derived id, so retirement compares ids and
    // SHAs exactly as for commands and never deletes a replacement.
    return remoteCommandValueForRetirement(remoteCommand);
  }

  _noteRetrieveDelivered(commandId) {
    if (this._retrieveTransaction) {
      this._retrieveTransaction.deliveredCommandId = commandId;
    }
  }

  _noteRetrievePublished(result) {
    if (!this._retrieveTransaction) {
      return;
    }
    this._retrieveTransaction.publishedResult = true;
    if (result && result.command_id) {
      this._retrieveTransaction.publishedCommandId = result.command_id;
    }
    if (result && result.sidecar_reject_code) {
      this._retrieveTransaction.sidecarRejectCode = result.sidecar_reject_code;
      this._retrieveTransaction.sidecarHudRejectCode = classifyHudCommandReject(result);
      this._retrieveTransaction.completionKind = 'sidecar_rejected';
    } else if (result && isTerminalStatus(result.status)) {
      this._retrieveTransaction.completionKind = 'engine_reported';
    }
  }

  _noteRetrieveCompletedExecution() {
    if (this._retrieveTransaction) {
      this._retrieveTransaction.completedExecution = true;
    }
    this._emitTransactionTrace('engine_terminal_result_observed');
  }

  _noteRetrieveRetired(commandId) {
    if (!this._retrieveTransaction || !commandId) {
      return;
    }
    const journal = this.loadJournal();
    const scopeId = this._retrieveTransaction.deliveredCommandId
      ?? (journal.active && journal.active.command_id ? journal.active.command_id : null);
    if (scopeId && scopeId !== commandId) {
      return;
    }
    this._retrieveTransaction.retiredRemote = true;
  }

  _finalizeRetrievePollSnapshot(journal, remote) {
    const inboxEmpty = !remote || !remote.text;
    const localResult = this.readLocalResult();
    const openLocal = localResult && !localResult.__parseError ? localResult : null;
    const pendingRetirement = Object.values(journal.records)
      .some((record) => this._recordNeedsRetirementRetry(record));
    const localExecuting = openLocal && (openLocal.status === 'EXECUTING' || openLocal.status === 'ACCEPTED');
    const deliveredThisTx = Boolean(this._retrieveTransaction && this._retrieveTransaction.deliveredCommandId);
    const publishedThisTx = Boolean(this._retrieveTransaction && this._retrieveTransaction.publishedResult);
    const activeCommand = journal.active && journal.active.command_id ? journal.active.command_id : null;
    const pendingPublish = Boolean(
      openLocal
      && isTerminalStatus(openLocal.status)
      && activeCommand
      && openLocal.command_id === activeCommand,
    );
    const needsSecondPoll = Boolean(
      deliveredThisTx
      || localExecuting
      || pendingPublish
      || pendingRetirement
      || publishedThisTx
      || (activeCommand && !inboxEmpty),
    );
    const remoteReadFailed = Boolean(this._lastRetrievePollReadError);
    this._lastRetrievePollSnapshot = {
      inboxEmpty,
      pendingRetirement,
      needsSecondPoll,
      deliveredThisTx,
      publishedThisTx,
      completedExecutionThisTx: Boolean(this._retrieveTransaction && this._retrieveTransaction.completedExecution),
      remoteReadFailed,
      remoteReadErrorCode: remoteReadFailed ? this._lastRetrievePollReadError.code : null,
    };
  }

  async _loadRemoteRetirementContext() {
    let remoteCommand = null;
    try {
      remoteCommand = await this.readRemoteCommand();
    } catch (error) {
      throw error;
    }
    const remoteCommandValue = remoteCommandValueForRetirement(remoteCommand);
    let remoteResultValue = null;
    if (this.fetchRemoteResult) {
      try {
        const remoteResult = await this.fetchRemoteResult();
        remoteResultValue = remoteResult && remoteResult.value ? remoteResult.value : null;
      } catch (error) {
        throw error;
      }
    }
    return { remoteCommand, remoteCommandValue, remoteResultValue };
  }

  async _maybeRetireRemoteCommand(journal, commandId, result, sharedContext = null) {
    const record = getCommandRecord(journal, commandId);
    if (!record || record.phase !== 'published_terminal') {
      return;
    }
    if (!this.retireRemoteCommand && !this.dryRun) {
      return;
    }

    let context = sharedContext;
    if (!context) {
      try {
        context = await this._loadRemoteRetirementContext();
      } catch (error) {
        this.log(`Remote command retirement deferred: ${error.message || String(error)}`);
        return;
      }
    }

    const decision = evaluateRemoteCommandRetirement({
      record,
      localResult: this.readLocalResult(),
      remoteCommandMeta: context.remoteCommand,
      remoteCommandValue: context.remoteCommandValue,
      remoteResultValue: context.remoteResultValue ?? result,
    });

    if (decision.action === 'skip') {
      if (RETIREMENT_CLOSE_ON_SKIP.has(decision.reason)) {
        this._closeRetirementRecord(journal, commandId, decision.reason);
      } else if (
        decision.reason === 'missing_remote_result'
        && (!context.remoteCommand || !context.remoteCommand.text)
      ) {
        this._closeRetirementRecord(journal, commandId, 'missing_remote_result_remote_inbox_empty');
      }
      return;
    }

    if (decision.action === 'fail_closed') {
      this._reportRetirementBlocked(journal, commandId, record, decision);
      return;
    }

    if (this.dryRun) {
      if (decision.action === 'mark_retired') {
        this.log(`Dry-run would mark remote command absent (retired) for ${commandId.slice(0, 8)}; journal unchanged.`);
      } else if (decision.action === 'delete') {
        this.log(`Dry-run would retire remote command ${commandId.slice(0, 8)}; journal unchanged.`);
      }
      this._noteRetrieveRetired(commandId);
      return;
    }

    if (decision.action === 'mark_retired') {
      await this._markRetiredRemote(journal, commandId, { retirement_reason: decision.reason, retirement_basis: 'observed_absent' });
      this.log(`Remote command already absent; marked retired for ${commandId.slice(0, 8)}.`);
      this._emitTransactionTrace('remote_command_marked_retired', {
        command_id: commandId,
        reason: decision.reason,
      });
      return;
    }

    if (decision.action === 'delete') {
      if (record.retirement_next_attempt_at) {
        const nextAt = Date.parse(record.retirement_next_attempt_at);
        if (Number.isFinite(nextAt) && this.now() < nextAt) {
          return;
        }
      }
    }

    try {
      await this.persistJournalDurably(journal);
      await this.retireRemoteCommand(decision.deleteSha, commandId);
      await this._markRetiredRemote(journal, commandId, {
        retired_remote_sha256: decision.deleteSha,
        retirement_basis: 'delete_2xx',
        retirement_delete_attempts: null,
        retirement_next_attempt_at: null,
      });
      this.log(`Retired remote command ${commandId.slice(0, 8)} on GitHub.`);
      this._emitTransactionTrace('remote_command_retired', {
        command_id: commandId,
      });
    } catch (error) {
      if (decision.action === 'delete') {
        const attempts = (record.retirement_delete_attempts ?? 0) + 1;
        markCommandRecord(journal, commandId, {
          retirement_delete_attempts: attempts,
          retirement_next_attempt_at: new Date(this.now() + this._retirementBackoffMs(attempts)).toISOString(),
        });
        this.persistJournal(journal);
      }
      this.log(`Remote command retirement failed: ${error.message || String(error)}`);
    }
  }

  _buildResultForRetirementEval(record, localResult, remoteCommand, remoteResultValue) {
    const local = localResult && !localResult.__parseError && localResult.command_id === record.command_id
      ? localResult
      : null;
    const inboxEmpty = !remoteCommand || !remoteCommand.text;
    if (local) {
      return local;
    }
    if (inboxEmpty) {
      return { command_id: record.command_id, status: record.status };
    }
    if (remoteResultValue && typeof remoteResultValue === 'object') {
      return remoteResultValue;
    }
    return { command_id: record.command_id, status: record.status };
  }

  async _retryPendingRemoteRetirements(journal, inboxRemoteMeta = undefined) {
    let pending = Object.values(journal.records)
      .filter((record) => this._recordNeedsRetirementRetry(record));
    if (pending.length === 0) {
      return;
    }

    const localResult = this.readLocalResult();
    const inboxKnownEmpty = inboxRemoteMeta !== undefined
      && (!inboxRemoteMeta || !inboxRemoteMeta.text);
    if (inboxKnownEmpty) {
      for (const record of pending) {
        if (
          localResult
          && !localResult.__parseError
          && localResult.command_id !== record.command_id
        ) {
          this._closeRetirementRecord(
            journal,
            record.command_id,
            'unrelated_local_result_remote_inbox_empty',
          );
        }
      }
      journal = this.loadJournal();
      pending = Object.values(journal.records)
        .filter((record) => this._recordNeedsRetirementRetry(record));
      if (pending.length === 0) {
        return;
      }
    }

    let remoteCommand = inboxRemoteMeta;
    if (remoteCommand === undefined) {
      try {
        remoteCommand = await this.readRemoteCommand();
      } catch (error) {
        this.log(`Remote command retirement deferred: ${error.message || String(error)}`);
        return;
      }
    }

    const remoteCommandValue = this._buildRemoteCommandValue(remoteCommand);

    let remoteResultValue = null;
    const needsRemoteResult = pending.some((record) => {
      if (!remoteCommand || !remoteCommand.text) {
        return false;
      }
      if (remoteCommandValue && remoteCommandValue.command_id === record.command_id) {
        return true;
      }
      const local = localResult && !localResult.__parseError && localResult.command_id === record.command_id
        ? localResult
        : null;
      return Boolean(local);
    });

    if (needsRemoteResult && this.fetchRemoteResult) {
      try {
        const remoteResult = await this.fetchRemoteResult();
        remoteResultValue = remoteResult && remoteResult.value ? remoteResult.value : null;
      } catch (error) {
        this.log(`Remote result retirement probe deferred: ${error.message || String(error)}`);
      }
    }

    const context = { remoteCommand, remoteCommandValue, remoteResultValue };
    for (const record of pending) {
      const resultForEval = this._buildResultForRetirementEval(
        record,
        localResult,
        remoteCommand,
        remoteResultValue,
      );
      await this._maybeRetireRemoteCommand(journal, record.command_id, resultForEval, context);
      journal = this.loadJournal();
    }
  }

  async rejectRemote(command, rejectCode, publicReason, journal, remoteSha) {
    const envelope = sidecarRejectEnvelope(command, rejectCode, publicReason);
    const commandId = envelope.command_id;
    const staleCode = classifySidecarReject(rejectCode, publicReason);
    this._emitNotify(buildNotification(staleCode, {
      command_id: command && command.command_id ? command.command_id : commandId,
      session_id: envelope.session_id,
      turn: envelope.turn,
      state_version: command && command.state_version,
      remote_sha256: remoteSha,
      reason_code: rejectCode,
      message: publicReason,
    }));
    markCommandRecord(journal, commandId, {
      phase: 'published_terminal',
      status: 'REJECTED',
      sidecar_reject_code: rejectCode,
      remote_sha256: remoteSha,
    });
    journal.active = null;
    await this.publishResult(envelope, commandId, journal);
  }

  /**
   * AUD-001: a malformed inbox body is rejected once per distinct content and then retired
   * SHA-conditionally by the normal retirement pass. It never clears or overtakes an active
   * command: while one is in flight the body waits, like any other new inbox entry.
   */
  async _rejectMalformedRemote(body, remote, journal) {
    const existing = getCommandRecord(journal, body.syntheticId);
    if (isTerminalRelayRecord(existing)) {
      return;
    }
    if (journal.active && journal.active.command_id) {
      this.log(`Waiting for active command ${journal.active.command_id.slice(0, 8)} before rejecting malformed remote command (${body.reason}).`);
      return;
    }
    this.log(`Rejecting malformed remote command (${body.reason}, ${body.valueType}).`);
    try {
      appendDiagnosticEvent(path.dirname(this.snapshotPath), {
        kind: 'remote_command_malformed',
        reason: body.reason,
        value_type: body.valueType,
        synthetic_command_id: body.syntheticId,
        remote_sha256: remote.sha ?? null,
      });
    } catch {
      // diagnostics must not block rejection
    }
    markCommandRecord(journal, body.syntheticId, {
      malformed_remote: true,
      malformed_reason: body.reason,
    });
    await this.rejectRemote(
      malformedRejectBaseCommand(body),
      MALFORMED_REJECT_CODE,
      body.publicReason,
      journal,
      remote.sha ?? '',
    );
  }

  async deliverLocal(command, remoteSha, journal) {
    if (typeof this.observeCommand === 'function') {
      // Stage 4 D4: tactical-result freshness is ordered by delivery, so register the id now.
      await this.observeCommand(command.command_id);
      assertOperationCurrent();
    }
    if (typeof this.assertCommandDeliveryAllowed === 'function') {
      // Stage 4 final: the gate may await non-blocking identity queries. The operation (deadline,
      // cancellation, watcher authority) is revalidated after it; nothing awaits between this
      // check and the local inbox write below.
      const gate = await this.assertCommandDeliveryAllowed();
      assertOperationCurrent();
      if (!gate || !gate.ok) {
        const reason = gate?.reason || 'command_delivery_blocked';
        this.log(`Command delivery blocked (${reason}); refusing local inbox write.`);
        try {
          appendDiagnosticEvent(path.dirname(this.snapshotPath), {
            kind: 'command_delivery_rejected',
            reason,
            command_id: command.command_id,
          });
        } catch {
          // diagnostics must not block rejection
        }
        this._emitTransactionTrace('local_command_delivery_blocked', {
          reason,
          command_id: command.command_id,
        });
        const error = new Error(`command_delivery_blocked:${reason}`);
        error.code = 'COMMAND_DELIVERY_BLOCKED';
        throw error;
      }
    }
    if (this.quiescence) {
      // §6.6.4: evidence is kept, never deleted. A finalized command's result moves to backups/.
      const prior = this.readLocalResult();
      const priorId = prior && !prior.__parseError && typeof prior.command_id === 'string' ? prior.command_id : 'unreadable';
      assertOperationCurrent();
      quiescenceLib.moveToBackups(this._snapshotDir(), this.local.result, 'prior-result-', priorId, this.now(), this._io());
    } else {
      removeFileIfExists(this.local.result, this.existsSync, this.unlinkSync);
    }
    const serialized = `${JSON.stringify(command, null, 2)}\n`;
    const inboxSha256 = quiescenceLib.inboxDigestOf(serialized);
    assertOperationCurrent();
    writeTextAtomic(this.local.command, serialized, this.writeFileSync, this.renameSync);
    this._lastDeliveredCommand = command;
    markCommandRecord(journal, command.command_id, {
      phase: 'delivered_local',
      remote_sha256: remoteSha,
      delivered_at: new Date(this.now()).toISOString(),
      delivered_command_snapshot_sha256: command.snapshot_sha256,
      delivered_command_state_version: command.state_version,
      inbox_sha256: inboxSha256,
    });
    journal.active = {
      command_id: command.command_id,
      remote_sha256: remoteSha,
      delivered_at: new Date(this.now()).toISOString(),
      inbox_sha256: inboxSha256,
      command_type: command.command_type,
      session_id: command.session_id,
      turn: command.turn,
      engine_identity: this.quiescence ? this._currentLeaseIdentity() : null,
    };
    this.persistJournal(journal);
    this.log(`Delivered command ${command.command_id.slice(0, 8)} to local inbox.`);
    this._emitTransactionTrace('local_command_delivered', {
      command_id: command.command_id,
      command_type: command.command_type,
    });
    this._noteRetrieveDelivered(command.command_id);
    this._emitNotify(notificationFromMoveCommand(command, {
      code: NOTIFICATION_CODES.COMMAND_DELIVERED,
      remote_sha256: remoteSha,
    }));
  }

  async _resumeActive(journal) {
    const active = journal.active;
    if (!active || !active.command_id) {
      return false;
    }
    const localResult = this.readLocalResult();
    const ours = this._isResultForActive(localResult, active);
    if (ours && localResult.status && isTerminalStatus(localResult.status)) {
      this._notifyObservedLocalResult(localResult);
      await this._publishActiveTerminal(localResult, active, journal, 'engine_receipt');
      return true;
    }
    if (ours && (localResult.status === 'EXECUTING' || localResult.status === 'ACCEPTED')) {
      this._notifyObservedLocalResult(localResult);
    }
    if (this.quiescence) {
      await this._serviceQuiescence(journal, active);
    }
    return true;
  }

  // -------------------------------------------------------------------------------------------
  // REMEDIATION-P0 Stage 4 (R03): execution quiescence (§6.6 as corrected by §18.5)
  // -------------------------------------------------------------------------------------------

  _snapshotDir() {
    return path.dirname(this.snapshotPath);
  }

  _io() {
    return {
      existsSync: this.existsSync,
      readFileSync: this.readFileSync,
      readdirSync: this.readdirSync,
      mkdirSync: this.mkdirSync,
      renameSync: this.renameSync,
    };
  }

  _isResultForActive(localResult, active) {
    if (!localResult || localResult.__parseError || localResult.command_id !== active.command_id) {
      return false;
    }
    // A result carrying a different inbox digest belongs to other bytes under the same id
    // (§6.6.4: a receipt for this id and digest). Without quiescence: pre-Stage 4 behaviour.
    return !this.quiescence || !active.inbox_sha256 || !localResult.inbox_sha256 || localResult.inbox_sha256 === active.inbox_sha256;
  }

  _currentLeaseIdentity() {
    let lease = null;
    try {
      lease = this.quiescence.readLease ? this.quiescence.readLease() : null;
    } catch {
      lease = null;
    }
    if (!lease || !Number.isFinite(lease.game_pid)) {
      return null;
    }
    return {
      game_pid: lease.game_pid,
      game_creation_ms: Number.isFinite(lease.game_creation_ms) ? lease.game_creation_ms : null,
      game_executable_path: typeof lease.game_executable_path === 'string' ? lease.game_executable_path : null,
    };
  }

  /**
   * verified | terminated | unknown. A failed or ambiguous query is never an exit (§18.5.2).
   * Stage 4 final: asynchronous when the quiescence binding offers verifyIdentityAsync (the
   * production query is a non-blocking child process). Callers revalidate the slot after the
   * await (_quiescenceSlotCurrent).
   */
  async _verifyEngine(identity) {
    if (!identity) {
      return 'unknown';
    }
    // Reuse a "verified" answer briefly so a withdraw cycle does not query on every active poll.
    // "verified" is never exit or quiescence evidence. "terminated" and "unknown" are always
    // asked again (an exit is final; an unknown answer must never be extended). The entry is
    // timed from the query's start, so its age includes the query.
    const cacheKey = `${identity.game_pid}:${identity.game_creation_ms}`;
    const cached = this._identityCache && this._identityCache.get(cacheKey);
    if (cached && cached.status === 'verified' && this.now() - cached.at < (this.quiescence.verifiedCacheMs ?? 2000)) {
      return 'verified';
    }
    const queriedAt = this.now();
    let status;
    try {
      const verdict = typeof this.quiescence.verifyIdentityAsync === 'function'
        ? await this.quiescence.verifyIdentityAsync(identity)
        : this.quiescence.verifyIdentity(identity);
      status = verdict && verdict.status;
      status = status === 'verified' || status === 'terminated' ? status : 'unknown';
    } catch {
      status = 'unknown';
    }
    if (!this._identityCache) {
      this._identityCache = new Map();
    }
    if (status === 'verified') {
      this._identityCache.set(cacheKey, { status, at: queriedAt });
    } else {
      this._identityCache.delete(cacheKey);
    }
    return status;
  }

  /**
   * Stage 4 final: after an identity await, the decision may only proceed for the same operation
   * (deadline, cancellation, watcher authority: assertOperationCurrent throws otherwise), the
   * same active slot and the same recorded engine identity. Otherwise nothing is decided now;
   * the next poll re-evaluates from fresh state.
   */
  _quiescenceSlotCurrent(journal, active, identity) {
    assertOperationCurrent();
    return journal.active === active
      && Boolean(active.command_id)
      && (active.engine_identity ?? null) === (identity ?? null);
  }

  _sameEngine(a, b) {
    return Boolean(a && b) && a.game_pid === b.game_pid
      && Number.isFinite(a.game_creation_ms) && Number.isFinite(b.game_creation_ms)
      && Math.abs(a.game_creation_ms - b.game_creation_ms) <= quiescenceLib.PID_CREATION_BIND_TOLERANCE_MS;
  }

  _logQuiescenceOnce(key, line) {
    if (!this._quiescenceLogged.has(key)) {
      this._quiescenceLogged.add(key);
      this.log(line);
    }
  }

  /**
   * §6.6.5: non-terminal. Nothing is delivered, published or retired for the slot; the
   * handshake keeps evaluating every poll, so a later ack or a verified exit still finalizes.
   */
  _markRecoveryRequired(journal, active, reason) {
    if (active.recovery_required && active.recovery_required.reason === reason) {
      return;
    }
    active.recovery_required = { reason, since: new Date(this.now()).toISOString() };
    markCommandRecord(journal, active.command_id, { recovery_required_reason: reason });
    this.persistJournal(journal);
    this.log(`Command ${active.command_id.slice(0, 8)} recovery required (${reason}); nothing further is delivered until the engine answers or exits.`);
    this._emitNotify(buildNotification(NOTIFICATION_CODES.COMMAND_RECOVERY_REQUIRED, {
      command_id: active.command_id,
      command_type: active.command_type,
      session_id: active.session_id,
      inbox_sha256: active.inbox_sha256,
      error_code: 'COMMAND_RECOVERY_REQUIRED',
      reason_code: reason,
    }));
  }

  _readLocalInboxDigest(active) {
    const read = quiescenceLib.readJson(this.local.command, this._io());
    if (!read.present || read.text === null) {
      return null;
    }
    if (read.value && read.value.command_id !== active.command_id) {
      return null;
    }
    return quiescenceLib.inboxDigestOf(read.text);
  }

  async _serviceQuiescence(journal, active) {
    const q = this.quiescence;
    const now = this.now();
    const dir = this._snapshotDir();
    if (active.pending_terminal && active.pending_terminal.result) {
      await this._publishActiveTerminal(active.pending_terminal.result, active, journal, active.pending_terminal.basis);
      return;
    }
    const engineState = quiescenceLib.readEngineState(dir, this._io());
    if (active.withdraw) {
      await this._serviceWithdraw(journal, active, engineState);
      return;
    }
    // §6.6.2: deferred_storage waits for storage, it does not count toward a withdraw.
    if (engineState && engineState.command_id === active.command_id && engineState.state === 'deferred_storage') {
      this._unresolved.delete(active.command_id);
      return;
    }
    const tracker = this._unresolved.get(active.command_id) ?? { since: now, polls: 0 };
    tracker.polls += 1;
    this._unresolved.set(active.command_id, tracker);
    if (now - tracker.since < q.withdrawAfterMs || tracker.polls < q.withdrawAfterPolls) {
      return;
    }
    await this._requestWithdrawOrFinalize(journal, active);
  }

  async _requestWithdrawOrFinalize(journal, active) {
    const recorded = active.engine_identity ?? null;
    const recordedStatus = recorded ? await this._verifyEngine(recorded) : null;
    if (!this._quiescenceSlotCurrent(journal, active, recorded)) {
      return;
    }
    // Read after the await: the lease may have changed while the query ran.
    const current = this._currentLeaseIdentity();
    if (recordedStatus === 'verified') {
      await this._writeWithdrawRequest(journal, active, recorded);
      return;
    }
    if (recordedStatus === 'unknown') {
      this._markRecoveryRequired(journal, active, 'engine_identity_unknown');
      return;
    }
    // The delivery-time engine is gone (verified) or was never known: look at the current lease.
    if (!current) {
      this._markRecoveryRequired(journal, active, recorded ? 'engine_lease_absent_after_exit' : 'engine_identity_unavailable');
      return;
    }
    if (recorded && this._sameEngine(recorded, current)) {
      await this._finalizeAfterVerifiedExit(journal, active);
      return;
    }
    const currentStatus = await this._verifyEngine(current);
    if (!this._quiescenceSlotCurrent(journal, active, recorded)) {
      return;
    }
    const leaseNow = this._currentLeaseIdentity();
    if (!leaseNow || !this._sameEngine(leaseNow, current)) {
      // The lease moved on while the current engine was queried: decide on the next poll.
      return;
    }
    if (currentStatus === 'verified') {
      // Another incarnation runs now (§18.5, Q14): ask that engine, never conclude from the old one.
      active.engine_identity = current;
      await this._writeWithdrawRequest(journal, active, current);
      return;
    }
    if (currentStatus === 'terminated' && recordedStatus === 'terminated') {
      await this._finalizeAfterVerifiedExit(journal, active);
      return;
    }
    this._markRecoveryRequired(journal, active, 'engine_identity_unknown');
  }

  async _writeWithdrawRequest(journal, active, identity) {
    const inboxSha256 = active.inbox_sha256 ?? this._readLocalInboxDigest(active);
    if (!inboxSha256 || !Number.isFinite(identity.game_creation_ms)) {
      this._markRecoveryRequired(journal, active, !inboxSha256 ? 'inbox_digest_unknown' : 'engine_identity_incomplete');
      return;
    }
    const request = quiescenceLib.buildWithdrawRequest({
      commandId: active.command_id,
      inboxSha256,
      sessionId: active.session_id ?? '',
      lease: identity,
      now: this.now(),
    });
    assertOperationCurrent();
    writeJsonAtomic(quiescenceLib.enginePaths(this._snapshotDir()).withdraw, request, this.writeFileSync, this.renameSync);
    active.inbox_sha256 = inboxSha256;
    active.engine_identity = identity;
    active.withdraw = request;
    active.withdraw_requested_ms = this.now();
    delete active.executing_since_ms;
    markCommandRecord(journal, active.command_id, { withdraw_nonce: request.nonce, withdraw_requested_at: request.requested_at });
    this.persistJournal(journal);
    this.log(`Withdraw requested for ${active.command_id.slice(0, 8)} (no engine outcome yet).`);
  }

  async _serviceWithdraw(journal, active, engineState) {
    const q = this.quiescence;
    const now = this.now();
    const request = active.withdraw;
    const identity = active.engine_identity;
    const status = await this._verifyEngine(identity);
    if (!this._quiescenceSlotCurrent(journal, active, identity) || active.withdraw !== request) {
      return;
    }
    // The engine state is re-read after the await so the ack below is current.
    engineState = quiescenceLib.readEngineState(this._snapshotDir(), this._io());
    if (status === 'terminated') {
      // The engine that received the request is gone: never read its silence as an outcome.
      delete active.withdraw;
      await this._requestWithdrawOrFinalize(journal, active);
      return;
    }
    if (status !== 'verified') {
      this._markRecoveryRequired(journal, active, 'engine_identity_unknown');
      return;
    }
    const verdict = quiescenceLib.evaluateWithdrawAck(request, engineState, identity);
    if (verdict.status === 'stale' || verdict.status === 'mismatch') {
      this._logQuiescenceOnce(`ack:${request.nonce}:${verdict.reason}:${verdict.ack && verdict.ack.nonce}`,
        `Ignored withdraw ack for ${active.command_id.slice(0, 8)} (${verdict.status}: ${verdict.reason}).`);
    }
    if (verdict.status !== 'valid') {
      if (now - (active.withdraw_requested_ms ?? now) > q.ackWaitMs) {
        this._markRecoveryRequired(journal, active, 'withdraw_ack_timeout');
      }
      return;
    }
    const ack = verdict.ack;
    const disposition = ack.disposition;
    if (disposition === 'terminal' || disposition === 'terminal_uncertain' || disposition === 'not_executed_tombstoned') {
      const receipt = ack.receipt;
      if (quiescenceLib.isTerminalReceiptFor(receipt, active.command_id, active.inbox_sha256)) {
        await this._publishActiveTerminal(receipt, active, journal, `withdraw_ack_${disposition}`);
        return;
      }
      // The receipt is also in the result file; the next poll reads it. Wait, bounded.
      if (now - (active.withdraw_requested_ms ?? now) > q.ackWaitMs) {
        this._markRecoveryRequired(journal, active, 'withdraw_ack_without_receipt');
      }
      return;
    }
    if (disposition === 'persisting') {
      if (now - (active.withdraw_requested_ms ?? now) > q.ackWaitMs) {
        this._markRecoveryRequired(journal, active, 'withdraw_ack_timeout');
      }
      return;
    }
    if (disposition === 'executing') {
      if (!Number.isFinite(active.executing_since_ms)) {
        active.executing_since_ms = now;
        this.persistJournal(journal);
      } else if (now - active.executing_since_ms > q.executingLimitMs) {
        this._markRecoveryRequired(journal, active, 'executing_beyond_limit');
      }
      return;
    }
    if (disposition === 'identity_mismatch' || String(disposition).startsWith('withdraw_blocked')) {
      this._markRecoveryRequired(journal, active, disposition === 'identity_mismatch' ? 'withdraw_identity_mismatch' : disposition);
      return;
    }
    this._markRecoveryRequired(journal, active, 'withdraw_unknown_disposition');
  }

  /** §6.6.3 with §18.5.3: only with a readable, anchor-consistent engine journal. */
  async _finalizeAfterVerifiedExit(journal, active) {
    const dir = this._snapshotDir();
    const io = this._io();
    const inboxSha256 = active.inbox_sha256 ?? this._readLocalInboxDigest(active);
    const cls = quiescenceLib.classifyAfterVerifiedExit(dir, active.command_id, inboxSha256 ?? '', io);
    if (cls.kind === 'recovery_required') {
      this._markRecoveryRequired(journal, active, `engine_journal_${cls.reason}`);
      return;
    }
    if (cls.kind === 'receipt') {
      await this._publishActiveTerminal(cls.receipt, active, journal, 'engine_receipt_after_exit');
      return;
    }
    // Durable prevention first: the local inbox moves to backups/ (execution-blocking evidence).
    const inbox = quiescenceLib.readJson(this.local.command, io);
    if (inbox.present) {
      const sameBytes = inbox.text !== null && inboxSha256 && quiescenceLib.inboxDigestOf(inbox.text) === inboxSha256;
      if (!sameBytes) {
        this._markRecoveryRequired(journal, active, 'local_inbox_mismatch_after_exit');
        return;
      }
      assertOperationCurrent();
      quiescenceLib.moveToBackups(dir, this.local.command, 'withdrawn-', active.command_id, this.now(), io);
    }
    const command = {
      command_id: active.command_id,
      command_type: active.command_type,
      session_id: active.session_id,
      turn: active.turn,
    };
    const terminal = cls.kind === 'not_executed'
      ? quiescenceLib.nodeNotExecutedTerminal(command, inboxSha256 ?? undefined)
      : quiescenceLib.nodeUncertainTerminal(command, inboxSha256 ?? undefined);
    markCommandRecord(journal, active.command_id, {
      node_authored_terminal: cls.kind,
    });
    // Kept on the slot before publishing: a retry republishes it instead of reclassifying,
    // because the inbox now sits in backups/ as execution-blocking evidence.
    active.pending_terminal = { result: terminal, basis: `verified_exit_${cls.kind}` };
    await this.persistJournalDurably(journal);
    await this._publishActiveTerminal(terminal, active, journal, `verified_exit_${cls.kind}`);
  }

  /** Publishes the slot's terminal, then clears the handshake files (evidence kept in backups/). */
  async _publishActiveTerminal(result, active, journal, basis) {
    if (!this.quiescence) {
      await this.publishResult(result, active.command_id, journal);
      return;
    }
    const dir = this._snapshotDir();
    const io = this._io();
    const local = this.readLocalResult();
    if (local && (local.__parseError || !this._isResultForActive(local, active))) {
      // §6.6.4: an unreadable or wrong-id local result never blocks delivery permanently.
      assertOperationCurrent();
      quiescenceLib.moveToBackups(dir, this.local.result, 'prior-result-', local.__parseError ? 'unreadable' : local.command_id, this.now(), io);
    }
    markCommandRecord(journal, active.command_id, { outcome_basis: basis });
    await this.publishResult(result, active.command_id, journal);
    removeFileIfExists(quiescenceLib.enginePaths(dir).withdraw, this.existsSync, this.unlinkSync);
    this._unresolved.delete(active.command_id);
  }

  /**
   * §6.6.6: a verified engine receipt for a command Node already finalized as uncertain or
   * not-executed. Before retirement the certainty rank lets it replace our uncertain remote
   * result; after retirement it is kept and announced, never reopened.
   */
  async _checkLateEngineOutcome(journal) {
    const local = this.readLocalResult();
    if (!local || local.__parseError || !local.command_id || !isTerminalStatus(local.status)) {
      return;
    }
    const record = getCommandRecord(journal, local.command_id);
    if (!record || !record.node_authored_terminal || record.late_engine_receipt) {
      return;
    }
    if (quiescenceLib.isUncertainOutcome(local)) {
      return;
    }
    if (record.inbox_sha256 && local.inbox_sha256 && record.inbox_sha256 !== local.inbox_sha256) {
      return;
    }
    let upgraded = false;
    if (record.phase === 'published_terminal' && !record.remote_retired_at && !this.dryRun) {
      try {
        await this.publishRemoteResult(local, local.command_id);
        upgraded = true;
      } catch (error) {
        this.log(`Late engine outcome for ${local.command_id.slice(0, 8)} not published (${error.message || String(error)}).`);
      }
    }
    markCommandRecord(journal, local.command_id, {
      late_engine_receipt: local,
      late_engine_receipt_at: new Date(this.now()).toISOString(),
      late_engine_receipt_published: upgraded,
    });
    this.persistJournal(journal);
    this.log(`Late engine outcome for ${local.command_id.slice(0, 8)}: ${local.status}${upgraded ? ' (published)' : ' (kept in journal)'}.`);
    this._emitNotify(buildNotification(NOTIFICATION_CODES.COMMAND_LATE_OUTCOME, {
      command_id: local.command_id,
      command_type: local.command_type,
      session_id: local.session_id,
      reason_code: local.status,
      message: upgraded ? 'late engine receipt published' : 'late engine receipt kept in the relay journal',
    }));
  }

  /**
   * §18.5.4 step 5: a replacement inbox (another command id) completes retirement of a record
   * still waiting on a DELETE retry; that command can no longer be redelivered.
   */
  _closeReplacedRetirements(journal, inboxCommandId) {
    if (!this.retireRemoteCommand || this.dryRun || !inboxCommandId) {
      return;
    }
    for (const record of Object.values(journal.records || {})) {
      if (record && record.phase === 'published_terminal' && !record.remote_retired_at && !record.retirement_closed_at
        && !record.dry_run && record.command_id && record.command_id !== inboxCommandId) {
        this._closeRetirementRecord(journal, record.command_id, 'replacement_command_id');
      }
    }
  }

  /** §6.6.4 delivery preconditions and the §18.5.4 retiring slot. Returns a reason or null. */
  _deliveryBlockedReason(journal, inboxCommandId) {
    if (this.retireRemoteCommand && !this.dryRun) {
      // A replacement inbox (another command id) is itself a retirement basis (§18.5.4 step 5).
      const retiring = Object.values(journal.records || {}).find((record) => record
        && record.phase === 'published_terminal' && !record.remote_retired_at && !record.retirement_closed_at
        && !record.dry_run && record.command_id === inboxCommandId);
      if (retiring) {
        return `retiring:${retiring.command_id}`;
      }
    }
    if (!this.quiescence) {
      return null;
    }
    const paths = quiescenceLib.enginePaths(this._snapshotDir());
    if (this.existsSync(paths.withdraw)) {
      return 'withdraw_outstanding';
    }
    const engineState = quiescenceLib.readEngineState(this._snapshotDir(), this._io());
    if (engineState && engineState.state === 'recovery_required') {
      const current = this._currentLeaseIdentity();
      const writer = { game_pid: engineState.engine_pid, game_creation_ms: engineState.engine_creation_ms };
      if (current && this._sameEngine(writer, current)) {
        return 'engine_recovery_required';
      }
    }
    return null;
  }

  getRetrieveTransactionState() {
    if (!this._retrieveTransaction) {
      return null;
    }
    return { ...this._retrieveTransaction };
  }

  async _pollOnce() {
    if (this._inFlight) {
      return;
    }
    this._inFlight = true;
    let inboxRemote = undefined;
    const pollIndex = this._retrievePollIndex + 1;
    this._retrievePollIndex = pollIndex;
    this._lastRetrievePollReadError = null;
    this._emitTransactionTrace('internal_poll_start', { poll_index: pollIndex });
    let inboxPolled = false;
    try {
      let journal = this.loadJournal();
      if (await this._resumeActive(journal)) {
        journal = this.loadJournal();
      }
      if (this.quiescence && !journal.active) {
        await this._checkLateEngineOutcome(journal);
        journal = this.loadJournal();
      }

      let remote;
      try {
        remote = await this.readRemoteCommand();
        this._markRelayReconnected();
      } catch (error) {
        const message = error.message || String(error);
        if (error.code === 'RATE_LIMIT') {
          this.log(`Remote command read deferred: ${message}`);
        } else {
          this.log(`Remote command read failed: ${message}`);
        }
        this._markRelayDisconnected(message);
        inboxPolled = true;
        inboxRemote = null;
        this._lastRetrievePollReadError = {
          code: error.code || 'NETWORK_FAILED',
          message,
        };
        return;
      }
      inboxRemote = remote;
      inboxPolled = true;

      await this._retryPendingRemoteRetirements(journal, remote);
      journal = this.loadJournal();

      if (!remote || !remote.text) {
        return;
      }

      // AUD-001: classify the structure before reading any command property.
      const body = classifyRemoteCommandBody(remote);
      if (body.kind === 'empty') {
        return;
      }
      if (body.kind === 'malformed') {
        await this._rejectMalformedRemote(body, remote, journal);
        return;
      }
      const command = body.command;

      if (remote.sha && remote.sha !== this._lastRemoteCommandSha) {
        this._lastRemoteCommandSha = remote.sha;
        this._emitNotify(notificationFromMoveCommand(command, { remote_sha256: remote.sha }));
      }

      const existing = getCommandRecord(journal, command.command_id);
      if (isTerminalRelayRecord(existing)) {
        this._emitNotify(buildNotification(NOTIFICATION_CODES.COMMAND_DUPLICATE, {
          command_id: command.command_id,
          session_id: command.session_id,
          turn: command.turn,
          state_version: command.state_version,
          remote_sha256: remote.sha ?? '',
          reason_code: 'SIDECAR_TERMINAL_RECORD',
        }));
        return;
      }

      if (journal.active && journal.active.command_id !== command.command_id) {
        this.log(`Waiting for active command ${journal.active.command_id.slice(0, 8)} before accepting ${command.command_id.slice(0, 8)}.`);
        return;
      }

      const localResult = this.readLocalResult();
      const openStatus = localResult && !localResult.__parseError ? localResult.status : null;

      if (
        localResult
        && !localResult.__parseError
        && localResult.command_id === command.command_id
        && isTerminalStatus(localResult.status)
      ) {
        if (this.quiescence && journal.active && journal.active.command_id === command.command_id
          && !this._isResultForActive(localResult, journal.active)) {
          // Stage 4: the active slot's handshake decides; a receipt for other bytes is not ours.
          return;
        }
        this._notifyObservedLocalResult(localResult);
        await this.publishResult(localResult, localResult.command_id, journal);
        return;
      }

      if (existing && existing.remote_sha256 === remote.sha && existing.phase === 'delivered_local') {
        return;
      }

      if (!canAcceptNewCommand(openStatus)) {
        if (localResult && localResult.command_id && isTerminalStatus(localResult.status)) {
          this._notifyObservedLocalResult(localResult);
          await this.publishResult(localResult, localResult.command_id, journal);
        } else if (localResult && (localResult.status === 'EXECUTING' || localResult.status === 'ACCEPTED')) {
          this._notifyObservedLocalResult(localResult);
        }
        return;
      }

      this._closeReplacedRetirements(journal, command.command_id);
      const blocked = this._deliveryBlockedReason(journal, command.command_id);
      if (blocked) {
        this._logQuiescenceOnce(`blocked:${command.command_id}:${blocked}`,
          `Command ${command.command_id.slice(0, 8)} waits: delivery blocked (${blocked}).`);
        return;
      }

      try {
        parseTacticalCommand(command);
        const rulesGate = buildSidecarTacticalValidationOptions(this.snapshotPath, command, {
          existsSync: this.existsSync,
          readFileSync: this.readFileSync,
        });
        if (rulesGate.blocked) {
          const reason = rulesGate.rules.publicReason
            || rulesGate.rules.status
            || 'rules reference unavailable';
          await this.rejectRemote(command, 'SIDECAR_VALIDATION', reason, journal, remote.sha ?? '');
          return;
        }
        validateTacticalCommandAgainstSnapshotFile(
          command,
          this.snapshotPath,
          YAML,
          this.readFileSync,
          rulesGate.validationOptions,
        );
      } catch (error) {
        const message = error instanceof ValidationError ? error.message : String(error);
        await this.rejectRemote(command, 'SIDECAR_VALIDATION', message, journal, remote.sha ?? '');
        return;
      }

      try {
        await this.deliverLocal(command, remote.sha ?? '', journal);
      } catch (error) {
        if (error && error.code === 'COMMAND_DELIVERY_BLOCKED') {
          return;
        }
        throw error;
      }
    } finally {
      if (inboxPolled) {
        try {
          this._finalizeRetrievePollSnapshot(this.loadJournal(), inboxRemote);
        } catch {
          // journal unreadable; skip retrieve snapshot
        }
      }
      const snap = this._lastRetrievePollSnapshot;
      this._emitTransactionTrace('internal_poll_end', {
        poll_index: pollIndex,
        needs_second_poll: Boolean(snap && snap.needsSecondPoll),
        delivered_this_tx: Boolean(snap && snap.deliveredThisTx),
        published_this_tx: Boolean(snap && snap.publishedThisTx),
        pending_retirement: Boolean(snap && snap.pendingRetirement),
      });
      this._inFlight = false;
    }
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    this.log(`Command relay watching ${this.snapshotPath}`);
    const tick = async () => {
      if (!this.running) {
        return;
      }
      // AUD-001: an unexpected error in one poll must not end the loop.
      try {
        await runWatchPoll(this, () => this._pollOnce());
      } catch (error) {
        this.log(`Command relay poll failed: ${error && error.message ? error.message : String(error)}`);
      }
      if (this.githubQuotaMonitor && typeof this.githubQuotaMonitor.tick === 'function') {
        this.githubQuotaMonitor.tick();
      }
      if (this.running) {
        let journal;
        try {
          journal = this.loadJournal();
        } catch {
          journal = { active: null };
        }
        this._timer = setTimeout(tick, this._msUntilNextPoll(journal));
      }
    };
    this._timer = setTimeout(tick, 0);
  }

  stop() {
    this.running = false;
    stopWatchPoll(this);
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}

module.exports = {
  CommandRelayWatcher,
  localRelayPaths,
  DEFAULT_POLL_MS,
  DEFAULT_IDLE_POLL_MS,
  DEFAULT_ACTIVE_POLL_MS,
  RETIREMENT_BACKOFF_BASE_MS,
  RETIREMENT_BACKOFF_MAX_MS,
  RELAY_CONTENT_PATHS,
  DEFAULT_COMMAND_MAX_BYTES,
  DEFAULT_RESULT_MAX_BYTES,
};
