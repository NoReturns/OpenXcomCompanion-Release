'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULTS,
  DEFAULT_COMMAND_MAX_BYTES,
  DEFAULT_RESULT_MAX_BYTES,
  RELAY_CONTENT_PATHS,
  checkGhAuthReadiness,
  createRelayContentClient,
  readRemoteContentFile,
  putRemoteContentFileCreate,
} = require('./github-relay.cjs');
const { ValidationError } = require('./tactical-publish.cjs');
const { isTerminalStatus, parseTacticalCommand } = require('./tactical-command.cjs');
const { buildRelayOptionsFromConfig } = require('./relay-isolation-config.cjs');
const { createCommandPublishLedger } = require('./command-publish-ledger.cjs');

class TacticalCommandPublishError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'TacticalCommandPublishError';
    this.code = code;
    Object.assign(this, meta);
  }
}

function assertTestPublishSurface(relayOptions) {
  if (process.env.NODE_TEST_CONTEXT && relayOptions.isolationEnforced !== true) {
    throw new TacticalCommandPublishError(
      'test_surface_forbidden',
      'Node tests must publish tactical commands through relay isolation config (isolationEnforced).',
    );
  }
}

function canonicalCommandJson(command) {
  return `${JSON.stringify(command, null, 2)}\n`;
}

function loadLocalTacticalCommandFromFile(localPath, readFileSync = fs.readFileSync) {
  const resolved = path.resolve(String(localPath));
  if (!fs.existsSync(resolved)) {
    throw new TacticalCommandPublishError('missing_local_command', `Local tactical command not found: ${resolved}`);
  }
  const bytes = readFileSync(resolved);
  if (bytes.length > DEFAULT_COMMAND_MAX_BYTES) {
    throw new TacticalCommandPublishError('size_cap_exceeded', 'Local tactical command exceeds 8 KiB limit.');
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new TacticalCommandPublishError('invalid_json', 'Local tactical command is not valid JSON.');
  }
  try {
    parseTacticalCommand(parsed);
  } catch (error) {
    const message = error instanceof ValidationError ? error.message : String(error.message || error);
    throw new TacticalCommandPublishError('invalid_command', message);
  }
  return { resolved, command: parsed, serialized: canonicalCommandJson(parsed) };
}

function parseRemoteInboxCommand(remote) {
  if (!remote || !remote.text) {
    return null;
  }
  try {
    return JSON.parse(remote.text);
  } catch {
    throw new TacticalCommandPublishError('remote_malformed', 'Remote tactical-command.json is not valid JSON.');
  }
}

function resolveRelayOptions(options = {}) {
  if (options.relayOptions) {
    return options.relayOptions;
  }
  if (options.relayIsolationConfig) {
    return buildRelayOptionsFromConfig(options.relayIsolationConfig);
  }
  return {
    repo: options.repo ?? DEFAULTS.repo,
    branch: options.branch ?? DEFAULTS.branch,
    contentPaths: options.contentPaths ?? { ...RELAY_CONTENT_PATHS },
    isolationEnforced: options.isolationEnforced === true,
    maxRemoteBytes: options.maxRemoteBytes ?? DEFAULT_COMMAND_MAX_BYTES,
    ghApi: options.ghApi,
    apiCallLog: options.apiCallLog,
    rateLimitGate: options.rateLimitGate,
    quotaTelemetryStore: options.quotaTelemetryStore,
    execFileSync: options.execFileSync,
    relayIsolationContract: options.relayIsolationContract ?? null,
  };
}

function resolveTacticalCommandRemotePath(relayOptions) {
  const paths = relayOptions.contentPaths ?? RELAY_CONTENT_PATHS;
  return paths.tacticalCommand ?? RELAY_CONTENT_PATHS.tacticalCommand;
}

function evaluateInboxBeforeCreate(remote, command, serialized) {
  if (!remote || !remote.text) {
    return { action: 'create' };
  }
  const existing = parseRemoteInboxCommand(remote);
  if (!existing || typeof existing.command_id !== 'string') {
    throw new TacticalCommandPublishError(
      'inbox_occupied',
      'Remote tactical-command.json exists but has no command_id; refusing to overwrite.',
      { remote_command_id: null },
    );
  }
  if (existing.command_id === command.command_id) {
    const remoteCanonical = `${JSON.stringify(existing, null, 2)}\n`;
    if (remoteCanonical === serialized) {
      return { action: 'skip', reason: 'remote_unchanged', remote_command_id: existing.command_id };
    }
    throw new TacticalCommandPublishError(
      'inbox_occupied',
      'Remote inbox already holds the same command_id with different content; refusing to overwrite.',
      { remote_command_id: existing.command_id },
    );
  }
  throw new TacticalCommandPublishError(
    'inbox_occupied',
    `Remote inbox occupied by command ${existing.command_id}; refusing to overwrite.`,
    { remote_command_id: existing.command_id },
  );
}

function putCreateWithSafety(deps, contentPath, serialized, commitMessage, commandId) {
  try {
    putRemoteContentFileCreate(deps, contentPath, serialized, commitMessage);
    return { created: true, verified: false, retried: false };
  } catch (error) {
    if (error.code === 'RATE_LIMIT' || error.code === 'AUTH_FAILED') {
      throw new TacticalCommandPublishError(error.code.toLowerCase(), error.message, { cause: error });
    }
    if (error.code !== 'SHA_CONFLICT' && !error.ambiguous) throw error;

    try {
      const remote = readRemoteContentFile(deps, contentPath, DEFAULT_COMMAND_MAX_BYTES);
      if (remote) {
        const decision = evaluateInboxBeforeCreate(remote, JSON.parse(serialized), serialized);
        if (decision.action === 'skip') {
          return { created: false, verified: true, retried: false, reason: 'verified_after_put_failure' };
        }
      }
      if (error.code === 'SHA_CONFLICT') {
        throw new TacticalCommandPublishError('sha_conflict', error.message, { cause: error });
      }
      const receipt = readRemoteContentFile(
        deps, deps.contentPaths?.tacticalResult ?? RELAY_CONTENT_PATHS.tacticalResult, DEFAULT_RESULT_MAX_BYTES,
      );
      const value = receipt && JSON.parse(receipt.text);
      const command = JSON.parse(serialized);
      if (value?.command_id === commandId && value.session_id === command.session_id && isTerminalStatus(value.status)) {
        return { created: false, verified: true, retried: false, reason: 'verified_terminal_receipt' };
      }
    } catch (verificationError) {
      if (verificationError instanceof TacticalCommandPublishError) throw verificationError;
      if (!error.ambiguous) throw verificationError;
    }
    throw new TacticalCommandPublishError(
      'ambiguous_unverified', 'Command delivery could not be verified. Retain the original command identity.',
      { command_id: commandId, cause: error },
    );
  }
}

function readTerminalReceipt(deps, commandId, sessionId) {
  try {
    const receipt = readRemoteContentFile(
      deps, deps.contentPaths?.tacticalResult ?? RELAY_CONTENT_PATHS.tacticalResult, DEFAULT_RESULT_MAX_BYTES,
    );
    const value = receipt && JSON.parse(receipt.text);
    return Boolean(value?.command_id === commandId && value.session_id === sessionId && isTerminalStatus(value.status));
  } catch {
    return false;
  }
}

/**
 * Canonical GitHub publish for AI-issued m0/tactical-command.json (inbox create-only).
 */
async function publishTacticalCommandOnce(options = {}) {
  const dryRun = options.dryRun !== false && options.publish !== true;
  const relayOptions = resolveRelayOptions(options);
  assertTestPublishSurface(relayOptions);

  const localPath = options.localPath;
  if (!localPath) {
    throw new TacticalCommandPublishError('missing_local_path', 'localPath is required.');
  }

  const { command, serialized } = loadLocalTacticalCommandFromFile(localPath, options.readFileSync);
  const remotePath = resolveTacticalCommandRemotePath(relayOptions);
  const commitMessage = options.commitMessage
    ?? `Companion tactical command ${command.command_id.slice(0, 8)} ${command.command_type} turn ${command.turn}`;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      remotePath,
      command_id: command.command_id,
      command_type: command.command_type,
      githubApiCalls: 0,
      githubOps: [],
    };
  }

  if (options.requireGhAuth !== false && !relayOptions.ghApi && !checkGhAuthReadiness()) {
    throw new TacticalCommandPublishError('auth_unavailable', 'GitHub CLI authentication is not ready.');
  }

  const client = createRelayContentClient({
    ...relayOptions,
    apiCallLog: options.apiCallLog,
    maxRemoteBytes: DEFAULT_COMMAND_MAX_BYTES,
  });
  const deps = client.deps;

  // Stage 4 §6.5.6: durable CLI publish ledger (identity and ambiguous-create protection
  // across separate invocations and restarts).
  const publishLedger = options.publishLedger ?? createCommandPublishLedger(options);
  const blocking = await publishLedger.findBlockingPrior(command);
  if (blocking) {
    const receipt = readTerminalReceipt(deps, blocking.command_id, blocking.session_id);
    if (receipt) {
      await publishLedger.settle(blocking.command_id, 'verified_receipt');
    } else {
      throw new TacticalCommandPublishError(
        'ambiguous_prior_command',
        `Command ${blocking.command_id} for the same binding may still be applied by GitHub; `
          + 'refresh state from a new export before publishing a different command.',
        { prior_command_id: blocking.command_id, command_id: command.command_id },
      );
    }
  }
  const started = await publishLedger.begin(command, serialized);
  if (started.conflict) {
    throw new TacticalCommandPublishError('command_id_reused',
      'This command_id was published earlier with different content; command ids are single-use.',
      { command_id: command.command_id });
  }
  const wasUnresolved = Boolean(started.existing && ['dispatching', 'ambiguous'].includes(started.existing.state));
  const settleWithoutDispatch = () => publishLedger.settle(command.command_id, wasUnresolved ? 'ambiguous' : 'not_dispatched');

  let remote;
  try {
    remote = readRemoteContentFile(deps, remotePath, DEFAULT_COMMAND_MAX_BYTES);
  } catch (error) {
    await settleWithoutDispatch();
    if (error.code === 'RATE_LIMIT') {
      throw new TacticalCommandPublishError('rate_limit', error.message, { cause: error });
    }
    if (error.code === 'AUTH_FAILED') {
      throw new TacticalCommandPublishError('auth_failed', error.message, { cause: error });
    }
    throw error;
  }

  let inboxDecision;
  try {
    inboxDecision = evaluateInboxBeforeCreate(remote, command, serialized);
  } catch (error) {
    await settleWithoutDispatch();
    throw error;
  }
  if (inboxDecision.action === 'skip') {
    await publishLedger.settle(command.command_id, 'verified_present');
    return {
      ok: true,
      dryRun: false,
      skipped: true,
      reason: inboxDecision.reason,
      remotePath,
      command_id: command.command_id,
      githubApiCalls: options.apiCallLog?.countApiCalls?.() ?? null,
      githubOps: options.apiCallLog?.entries ?? [],
    };
  }

  if (wasUnresolved) {
    // An earlier create of this command may still apply; absence does not authorize a retry.
    if (readTerminalReceipt(deps, command.command_id, command.session_id)) {
      await publishLedger.settle(command.command_id, 'verified_receipt');
      return {
        ok: true, dryRun: false, skipped: true, reason: 'verified_terminal_receipt', remotePath,
        command_id: command.command_id, githubApiCalls: options.apiCallLog?.countApiCalls?.() ?? null,
        githubOps: options.apiCallLog?.entries ?? [],
      };
    }
    await publishLedger.settle(command.command_id, 'ambiguous');
    throw new TacticalCommandPublishError(
      'ambiguous_unverified', 'An earlier create of this command is unresolved and the inbox is empty; it is not re-sent. '
        + 'Wait for its result, or refresh state from a new export and compose a new command.',
      { command_id: command.command_id },
    );
  }

  // Another invocation may have installed write-ahead while this one awaited storage.
  const concurrent = await publishLedger.findBlockingPrior(command);
  if (concurrent) {
    await settleWithoutDispatch();
    throw new TacticalCommandPublishError('ambiguous_prior_command',
      'Another command for this binding is unresolved.', { prior_command_id: concurrent.command_id });
  }

  let putOutcome;
  try {
    putOutcome = putCreateWithSafety(deps, remotePath, serialized, commitMessage, command.command_id);
  } catch (error) {
    let state = 'ambiguous';
    if (error.code === 'sha_conflict' || error.code === 'rate_limit' || error.code === 'auth_failed') state = 'rejected';
    else if (error.dispatched === false && error.code !== 'ambiguous_unverified') state = 'not_dispatched';
    await publishLedger.settle(command.command_id, state, { last_error_code: error.code ?? null });
    throw error;
  }
  let settledState = 'verified_present';
  if (putOutcome.created) settledState = 'created_confirmed';
  else if (putOutcome.reason === 'verified_terminal_receipt') settledState = 'verified_receipt';
  await publishLedger.settle(command.command_id, settledState);

  const githubOps = options.apiCallLog?.entries ? [...options.apiCallLog.entries] : [];
  const putStatuses = githubOps
    .filter((entry) => entry.method === 'PUT')
    .map((entry) => entry.http_status)
    .filter((status) => status != null);
  const createdViaPut = putStatuses.some((status) => status === 200 || status === 201);

  return {
    ok: true,
    dryRun: false,
    skipped: putOutcome.verified && !putOutcome.created,
    reason: putOutcome.reason ?? (putOutcome.created ? 'created' : 'verified'),
    remotePath,
    command_id: command.command_id,
    command_type: command.command_type,
    created: putOutcome.created,
    verified_idempotent: putOutcome.verified,
    retried_put: putOutcome.retried,
    github_api_put_success: createdViaPut || putOutcome.verified,
    githubApiCalls: options.apiCallLog?.countApiCalls?.() ?? null,
    githubOps,
  };
}

module.exports = {
  TacticalCommandPublishError,
  publishTacticalCommandOnce,
  loadLocalTacticalCommandFromFile,
  evaluateInboxBeforeCreate,
  putCreateWithSafety,
  resolveTacticalCommandRemotePath,
};
