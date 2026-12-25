'use strict';

const { isDeepStrictEqual } = require('node:util');
const { execFileSyncHidden } = require('./exec-file-sync.cjs');
const { assertRealGhSpawnAllowed } = require('./test-isolation-guard.cjs');
const { classifyGhError, httpStatusFromError, readStatusLine, remoteEvidenceOf } = require('./github-http-response.cjs');
const { newWriteNonce, publicationDigest, NONCE_FIELD } = require('./relay-write-ledger.cjs');
const { resolveRelayWriteLedger } = require('./relay-write-ledger-default.cjs');
const { createGhApiExecAsync, checkGhAuthReadinessAsync } = require('./github-relay-async.cjs');
const { PER_CALL_TIMEOUT_MS, assertOperationCurrent, currentOperation, transportError } = require('./github-transport.cjs');
const { parseGhApiIncludeStdout } = require('./github-quota-telemetry.cjs');
const {
  prepareRelayPayloadForPublish,
  RELAY_SHRINK_EXHAUSTED,
  RELAY_PUBLISH_TARGET_BYTES,
} = require('./relay-payload-adaptive-shrink.cjs');
const { resolveFullAsciiRelayEnabled } = require('./terrain-full-ascii-relay.cjs');
const {
  resolveRelayDefaults,
  tryResolveRelayDefaults,
} = require('./relay-config.cjs');

function relayDefaultsOrThrow() {
  return resolveRelayDefaults();
}

function tryCooperativeRelaySurface(env = process.env) {
  return tryResolveRelayDefaults(env);
}

const RELAY_CONTENT_PATHS = {
  tacticalCommand: 'm0/tactical-command.json',
  tacticalResult: 'm0/tactical-result.json',
  terrainQuery: 'm0/terrain-query.json',
  terrainQueryResult: 'm0/terrain-query-result.json',
  rulesReference: 'm0/rules-reference.json',
  battleAar: 'm0/battle-aar.json',
};

const DEFAULT_RULES_REFERENCE_MAX_BYTES = 256 * 1024;

const DEFAULT_COMMAND_MAX_BYTES = 8 * 1024;
const DEFAULT_RESULT_MAX_BYTES = 16 * 1024;
const DEFAULT_TERRAIN_QUERY_MAX_BYTES = 4 * 1024;
const DEFAULT_TERRAIN_QUERY_RESULT_MAX_BYTES = 32 * 1024;

function createGhApiExecSync(options = {}) {
  // AUD-027 item 1: the transport choke point. Without an injected implementation a
  // test process may not reach the real GitHub CLI (checked per call, before spawning).
  const realTransport = !options.execFileSync;
  let execFileSyncImpl = options.execFileSync ?? execFileSyncHidden;
  if (options.apiCallLog && typeof options.apiCallLog.wrapExecFileSync === 'function') {
    execFileSyncImpl = options.apiCallLog.wrapExecFileSync(execFileSyncImpl);
  }
  const rateLimitGate = options.rateLimitGate ?? null;
  const quotaTelemetryStore = options.quotaTelemetryStore ?? null;
  const nowFn = options.now ?? (() => Date.now());
  const apiCallLog = options.apiCallLog ?? null;
  const baseGhApi = function ghApi(method, apiPath, body) {
    const args = ['api', '--method', method, apiPath, '-H', 'Accept: application/vnd.github+json', '--include'];
    if (realTransport) {
      assertRealGhSpawnAllowed('gh', args);
    }
    if (body !== undefined) {
      args.push('--input', '-');
    }
    try {
      const stdout = execFileSyncImpl('gh', args, {
        encoding: 'utf8',
        input: body === undefined ? undefined : JSON.stringify(body),
        maxBuffer: 1024 * 1024,
        timeout: PER_CALL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const parsed = parseGhApiIncludeStdout(stdout);
      const status = readStatusLine(parsed.headerText);
      if (realTransport && (status === null || status < 200 || status >= 300 ||
          (!parsed.body.trim() && status !== 204))) {
        throw Object.assign(new Error('Incomplete GitHub HTTP response'), { stdout, dispatched: true });
      }
      if (quotaTelemetryStore && typeof quotaTelemetryStore.recordFromHeaders === 'function') {
        quotaTelemetryStore.recordFromHeaders(parsed.headers, { method, apiPath, now: nowFn() });
      }
      if (!parsed.body.trim()) {
        return null;
      }
      return JSON.parse(parsed.body);
    } catch (error) {
      const normalized = classifyGhError(error, { method, shaConditional: Boolean(body?.sha) });
      if (quotaTelemetryStore && typeof quotaTelemetryStore.recordFromGhError === 'function') {
        quotaTelemetryStore.recordFromGhError(normalized, nowFn());
      }
      throw normalized;
    }
  };
  if (rateLimitGate && typeof rateLimitGate.wrapGhApiExec === 'function') {
    return rateLimitGate.wrapGhApiExec(baseGhApi);
  }
  return baseGhApi;
}

function normalizeGhApiExecError(error, request) {
  return classifyGhError(error, request);
}

function isNotFoundError(error) {
  return error?.code === 'NOT_FOUND' || httpStatusFromError(error) === 404;
}

function checkGhAuthReadiness(dispatcher) {
  const args = ['auth', 'status', '--hostname', 'github.com'];
  if (dispatcher?.run) return checkGhAuthReadinessAsync(dispatcher, args);
  try {
    execFileSyncHidden('gh', args, {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    return true;
  } catch {
    return false;
  }
}

function resolveGhApi(options, apiOptions) {
  if (!options.dispatcher) return options.ghApi ?? createGhApiExecSync(apiOptions);
  if (!options.ghApi) return createGhApiExecAsync({ ...apiOptions, dispatcher: options.dispatcher });
  const injected = (method, apiPath, body) => options.dispatcher.run({
    step: `${method} ${apiPath}`,
    injected: (transport) => options.ghApi(method, apiPath, body, { budget: currentOperation(), ...transport }),
  });
  return apiOptions.rateLimitGate?.wrapGhApiExecAsync?.(injected) ?? injected;
}

function settle(operation, onSuccess, onError = (error) => { throw error; }) {
  let result;
  try {
    result = operation();
  } catch (error) {
    return onError(error);
  }
  return result && typeof result.then === 'function' ? result.then(onSuccess, onError) : onSuccess(result);
}

function readRemoteStateMeta(deps) {
  return readRemoteContentMeta(deps, deps.statePath);
}

function decodeRemoteFileContent(meta, maxRemoteBytes, label = 'remote file') {
  if (!meta || meta.type !== 'file' || meta.encoding !== 'base64') {
    throw new Error(`Unexpected ${label} metadata`);
  }
  const bytes = Buffer.from(meta.content.replace(/\s/g, ''), 'base64');
  if (bytes.length > maxRemoteBytes) {
    throw new Error(`${label} exceeds local size limit`);
  }
  return { sha: meta.sha, bytes, text: bytes.toString('utf8') };
}

function decodeRemoteState(meta, maxRemoteBytes) {
  const decoded = decodeRemoteFileContent(meta, maxRemoteBytes, 'remote state.json');
  return { sha: decoded.sha, value: JSON.parse(decoded.text) };
}

function readRemoteContentMeta(deps, contentPath) {
  const { ghApi, repo, branch } = deps;
  return settle(
    () => ghApi('GET', `repos/${repo}/contents/${contentPath}?ref=${encodeURIComponent(branch)}`),
    (meta) => meta,
    (error) => {
      if (error?.code === 'OPERATION_EXPIRED_AFTER_RESPONSE') throw classifyGhError(error, { method: 'GET' });
      if (isNotFoundError(error)) return null;
      throw classifyGhError(error, { method: 'GET' });
    },
  );
}

function readRemoteContentFile(deps, contentPath, maxRemoteBytes) {
  return settle(
    () => readRemoteContentMeta(deps, contentPath),
    (meta) => meta ? decodeRemoteFileContent(meta, maxRemoteBytes, contentPath) : null,
  );
}

function normalizeRemoteContentPutError(error, contentPath, shaConditional = false) {
  return classifyGhError(error, { method: 'PUT', shaConditional });
}

function contentWriteBody(deps, contentPath, serializedUtf8, commitMessage) {
  assertRelayMutationAllowed(deps, contentPath);
  if (Buffer.byteLength(serializedUtf8, 'utf8') > deps.maxRemoteBytes) {
    throw new Error(`Remote payload for ${contentPath} exceeds size limit`);
  }
  return {
    message: commitMessage,
    content: Buffer.from(serializedUtf8, 'utf8').toString('base64'),
    branch: deps.branch,
  };
}

function writeKey(deps, contentPath) {
  return `${deps.repo}@${deps.branch}:${contentPath}`;
}

function decodeForLedger(remote, maxRemoteBytes) {
  if (!remote || remote.type !== 'file' || remote.encoding !== 'base64' || typeof remote.content !== 'string') return null;
  const bytes = Buffer.from(remote.content.replace(/\s/g, ''), 'base64');
  return { sha: remote.sha, text: bytes.length > maxRemoteBytes ? null : bytes.toString('utf8') };
}

const maintenance = new WeakMap();

function scheduleLedgerMaintenance(ledger, key, log) {
  let waiting = maintenance.get(ledger);
  if (!waiting) {
    waiting = new Set();
    maintenance.set(ledger, waiting);
  }
  if (waiting.has(key)) return;
  waiting.add(key);
  const timer = setTimeout(() => {
    void ledger.runForKey(key, () => ledger.prune(key, { maxArchives: 1 }))
      .catch((error) => log?.('[relay-ledger] maintenance failed: ' + error.message))
      .finally(() => waiting.delete(key));
  }, 1000);
  timer.unref();
}

async function recordEvidence(deps, tx, evidence, fields, key = null) {
  try {
    await tx.record(evidence, fields);
  } catch (error) {
    // A surviving write-ahead remains unknown. Let reconciliation attribute a later remote read.
    deps.log?.('[relay-ledger] evidence for ' + tx.opId + ' not persisted: ' + error.message);
    if (evidence === 'response_2xx') {
      throw Object.assign(new Error('Remote mutation succeeded but ledger evidence could not be persisted'), {
        code: 'RELAY_LEDGER_WRITE_FAILED', cause: error, ambiguous: true, dispatched: true, ledgerOpId: tx.opId,
      });
    }
    return;
  }
  if (key && evidence === 'response_2xx') scheduleLedgerMaintenance(ledgerOf(deps), key, deps.log);
}

async function authorizeLedgerDispatch(ledger, key, tx, identity, remoteIdentity) {
  try {
    if (ledger.storage.kind === 'fs') {
      const current = await ledger.analyze(key);
      const own = current.views.get(tx.opId);
      if (!own || current.pathState === 'quarantined') {
        throw Object.assign(new Error('Ledger state changed after write-ahead'), { code: 'RELAY_PATH_QUARANTINED' });
      }
      const stale = await ledger.checkFreshness(key, identity, current, remoteIdentity);
      if (stale) throw stale;
    }
    assertOperationCurrent();
  } catch (error) {
    await tx.abandon('authority_recheck_after_write_ahead');
    throw error;
  }
}

function confirmMutationAuthority(tx, response, remoteEvidence = 'response_2xx') {
  try {
    assertOperationCurrent();
  } catch (expiry) {
    throw transportError('OPERATION_EXPIRED_AFTER_RESPONSE', 'Operation expired while persisting a mutation response', {
      dispatched: true,
      ambiguous: false,
      expiry,
      expiryCode: expiry.code,
      response,
      remoteEvidence,
      ledgerOpId: tx.opId,
    });
  }
}

/** Callers that build deps by hand still get the process ledger (never an unledgered write). */
function ledgerOf(deps) {
  if (!deps.ledger) deps.ledger = resolveRelayWriteLedger(deps);
  return deps.ledger;
}

/**
 * Stage 4 R01/R02: every conditional write goes through the durable ledger.
 *   1. attribution from the observed remote document (nonce)
 *   2. content-equality skip (the wanted publication is already present)
 *   3. quarantine and freshness checks; write-ahead persisted with fsync
 *   4. authority recheck after persistence, then dispatch
 *   5. outcome evidence persisted, including late responses after expiry
 */
function putContent(deps, contentPath, body, outcome, remote, publication = {}) {
  if (publication.untracked) {
    return settle(
      () => {
        assertOperationCurrent();
        return deps.ghApi('PUT', `repos/${deps.repo}/contents/${contentPath}`, body);
      },
      () => outcome,
      (error) => { throw normalizeRemoteContentPutError(error, contentPath, Boolean(body.sha)); },
    );
  }
  const ledger = ledgerOf(deps);
  const key = writeKey(deps, contentPath);
  return ledger.runForKey(key, async () => {
    publication = await publication;
    assertOperationCurrent();
    const serialized = Buffer.from(body.content, 'base64').toString('utf8');
    const decoded = decodeForLedger(remote, deps.maxRemoteBytes);
    let analysis = await ledger.analyze(key);
    const hadUnresolved = analysis.unfenced.length > 0;
    if (decoded && await ledger.observeRemote(key, decoded, analysis)) analysis = await ledger.analyze(key);
    assertOperationCurrent();
    if (decoded?.text != null && publicationDigest(decoded.text) === publicationDigest(serialized)) {
      return { skipped: true, reason: hadUnresolved ? 'verified_after_ambiguous_write' : 'remote_unchanged' };
    }
    // D4: without a freshness identity, remote content that diverges from our recorded lineage for
    // this path (not produced by one of our confirmed or attributed writes) is never overwritten,
    // unless the caller opts in. With no lineage at all (first write after install or ledger loss)
    // the sha-conditioned PUT keeps the pre-Stage-4 compare-and-swap behaviour.
    if (!publication.identity && !publication.overwriteUnidentified && decoded
        && await ledger.hasLineage(key, analysis) && !await ledger.explains(key, decoded.sha, analysis)) {
      throw Object.assign(new Error(`Remote content changed while reconciling ${contentPath}`), {
        code: 'REMOTE_STATE_CHANGED', dispatched: false, ambiguous: false, remoteEvidence: 'not_dispatched',
      });
    }
    let remoteIdentity = null;
    if (publication.remoteIdentityOf && decoded?.text) {
      try { remoteIdentity = await publication.remoteIdentityOf(JSON.parse(decoded.text)); } catch { remoteIdentity = null; }
    }
    assertOperationCurrent();
    const tx = await ledger.begin({
      key,
      path: contentPath,
      method: body.sha ? 'PUT' : 'CREATE',
      precondition: body.sha ?? null,
      serialized,
      identity: publication.identity ?? null,
      remoteIdentity,
    }, analysis);
    await authorizeLedgerDispatch(ledger, key, tx, publication.identity, remoteIdentity);
    return settle(
      () => deps.ghApi('PUT', `repos/${deps.repo}/contents/${contentPath}`, body),
      async (response) => {
        await recordEvidence(deps, tx, 'response_2xx', { resultSha: response?.content?.sha ?? null, httpStatus: 200 }, key);
        confirmMutationAuthority(tx, response);
        return outcome;
      },
      async (error) => {
        const failure = normalizeRemoteContentPutError(error, contentPath, Boolean(body.sha));
        const evidence = remoteEvidenceOf(failure);
        await recordEvidence(deps, tx, evidence, {
          httpStatus: failure.httpStatus ?? null,
          resultSha: failure.response?.content?.sha ?? null,
          expired: failure.code === 'OPERATION_EXPIRED_AFTER_RESPONSE',
          errorCode: failure.code,
        });
        throw Object.assign(failure, { remoteEvidence: evidence, ledgerOpId: tx.opId });
      },
    );
  });
}

function putRemoteContentFileCreate(deps, contentPath, serializedUtf8, commitMessage) {
  // The command inbox is create-only and belongs to the external agent or CLI. The CLI keeps
  // its own durable publish ledger (§6.5.6), so this create is not tracked here.
  const body = contentWriteBody(deps, contentPath, serializedUtf8, commitMessage);
  return putContent(deps, contentPath, body, { created: true }, null, { untracked: true });
}

function publishRemoteContentFile(deps, contentPath, serializedUtf8, commitMessage, publication = {}) {
  const body = contentWriteBody(deps, contentPath, serializedUtf8, commitMessage);
  return settle(() => readRemoteContentMeta(deps, contentPath), (remote) => {
    if (remote?.sha) body.sha = remote.sha;
    return putContent(deps, contentPath, body, { skipped: false }, remote, publication);
  });
}

function deleteRemoteContentFile(deps, contentPath, sha, commitMessage) {
  assertRelayMutationAllowed(deps, contentPath);
  if (!sha) throw new Error(`Cannot delete ${contentPath} without content SHA`);
  const body = { message: commitMessage, sha, branch: deps.branch };
  const key = writeKey(deps, contentPath);
  const ledger = ledgerOf(deps);
  return ledger.runForKey(key, async () => {
    assertOperationCurrent();
    const tx = await ledger.begin({ key, path: contentPath, method: 'DELETE', precondition: sha });
    await authorizeLedgerDispatch(ledger, key, tx, null, null);
    return settle(
      () => deps.ghApi('DELETE', `repos/${deps.repo}/contents/${contentPath}`, body),
      async (response) => {
        await recordEvidence(deps, tx, 'response_2xx', { httpStatus: 200 }, key);
        confirmMutationAuthority(tx, response);
        return { deleted: true };
      },
      async (error) => {
        const failure = classifyGhError(error, { method: 'DELETE', shaConditional: true });
        const evidence = remoteEvidenceOf(failure);
        await recordEvidence(deps, tx, evidence, {
          httpStatus: failure.httpStatus ?? null,
          expired: failure.code === 'OPERATION_EXPIRED_AFTER_RESPONSE',
          errorCode: failure.code,
        });
        Object.assign(failure, { remoteEvidence: evidence, ledgerOpId: tx.opId });
        // A late response is evidence only: the expired operation may not treat it as current success.
        if (failure.code !== 'OPERATION_EXPIRED_AFTER_RESPONSE' && isNotFoundError(failure)) {
          confirmMutationAuthority(tx, failure.response, evidence);
          return { deleted: false, alreadyAbsent: true };
        }
        throw failure;
      },
    );
  });
}

/** Adds the per-op unique nonce (§6.5.3) to a Node-authored JSON document. */
function withWriteNonce(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...value, [NONCE_FIELD]: newWriteNonce() };
}

function resolveRelayContentPaths(options = {}) {
  const override = options.contentPaths ?? options.content_paths;
  if (!override) {
    return { ...RELAY_CONTENT_PATHS };
  }
  const merged = { ...RELAY_CONTENT_PATHS, ...override };
  for (const key of Object.keys(RELAY_CONTENT_PATHS)) {
    if (typeof merged[key] !== 'string' || !merged[key].trim()) {
      throw new Error(`Invalid relay contentPaths.${key}`);
    }
  }
  return merged;
}

function assertRelayMutationAllowed(deps, contentPath) {
  if (!deps || deps.isolationEnforced !== true) {
    assertRelayIsolationContract(deps, contentPath);
    return;
  }
  const defaults = tryCooperativeRelaySurface();
  const repo = String(deps.repo || (defaults && defaults.repo) || '').trim();
  const branch = String(deps.branch || (defaults && defaults.branch) || '').trim();
  if (defaults && repo === defaults.repo && branch === defaults.branch) {
    throw new Error(
      `Refusing isolated-enforced GitHub mutation on production cooperative branch for ${contentPath}`,
    );
  }
  const productionPathSet = new Set(Object.values(RELAY_CONTENT_PATHS));
  if (defaults && repo === defaults.repo && productionPathSet.has(contentPath)) {
    throw new Error(
      `Refusing isolated-enforced GitHub mutation on production relay path ${contentPath}`,
    );
  }
  assertRelayIsolationContract(deps, contentPath);
}

function assertRelayIsolationContract(deps, contentPath) {
  const contract = deps && deps.relayIsolationContract;
  if (!contract) {
    return;
  }
  const defaults = tryCooperativeRelaySurface();
  const repo = String(deps.repo || (defaults && defaults.repo) || '').trim();
  const branch = String(deps.branch || (defaults && defaults.branch) || '').trim();
  if (repo !== contract.repo || branch !== contract.branch) {
    const err = new Error(
      `RELAY_ISOLATION_CONTRACT_VIOLATION: mutation on ${repo}@${branch} `
      + `does not match contract ${contract.repo}@${contract.branch} (${contentPath})`,
    );
    err.code = 'RELAY_ISOLATION_CONTRACT_VIOLATION';
    throw err;
  }
  const paths = resolveRelayContentPaths(deps);
  for (const key of Object.keys(contract.contentPaths)) {
    if (paths[key] !== contract.contentPaths[key]) {
      const err = new Error(
        `RELAY_ISOLATION_CONTRACT_VIOLATION: content path ${key}=${paths[key]} `
        + `does not match contract ${contract.contentPaths[key]}`,
      );
      err.code = 'RELAY_ISOLATION_CONTRACT_VIOLATION';
      throw err;
    }
  }
}

function createRelayContentClient(options = {}) {
  const contentPaths = resolveRelayContentPaths(options);
  const defaults = relayDefaultsOrThrow();
  const deps = {
    dispatcher: options.dispatcher,
    ledger: resolveRelayWriteLedger(options),
    log: options.log,
    repo: options.repo ?? defaults.repo,
    branch: options.branch ?? defaults.branch,
    maxRemoteBytes: options.maxRemoteBytes ?? defaults.maxRemoteBytes,
    contentPaths,
    isolationEnforced: options.isolationEnforced === true,
    relayIsolationContract: options.relayIsolationContract ?? null,
    ghApi: resolveGhApi(options, {
      rateLimitGate: options.rateLimitGate,
      quotaTelemetryStore: options.quotaTelemetryStore,
      execFileSync: options.execFileSync,
      now: options.now,
      apiCallLog: options.apiCallLog,
      transactionId: options.transactionId,
    }),
  };

  return {
    deps,
    paths: contentPaths,
    readFile: (contentPath, maxBytes = deps.maxRemoteBytes) =>
      readRemoteContentFile(deps, contentPath, maxBytes),
    publishFile: (contentPath, value, commitMessage, maxBytes = deps.maxRemoteBytes, publication = {}) => {
      const serialized = typeof value === 'string' ? value : `${JSON.stringify(withWriteNonce(value), null, 2)}\n`;
      return publishRemoteContentFile({ ...deps, maxRemoteBytes: maxBytes }, contentPath, serialized, commitMessage, publication);
    },

    deleteFile: (contentPath, sha, commitMessage) =>
      deleteRemoteContentFile(deps, contentPath, sha, commitMessage),
  };
}

function buildRelayPublishPrepareOptions(deps) {
  return {
    maxBytes: deps.maxRemoteBytes,
    targetBytes: deps.relayPublishTargetBytes ?? RELAY_PUBLISH_TARGET_BYTES,
    includeTerrainFullAsciiBattlefield: resolveFullAsciiRelayEnabled({
      includeTerrainFullAsciiBattlefield: deps.includeTerrainFullAsciiBattlefield,
    }),
  };
}

/**
 * Freshness identity for m0/state.json (§7, §18.6). Ordered by the durable
 * first-observation sequence of snapshot_id, which follows engine export order. A restored
 * save (same session, lower state_version) is therefore ordered after the state it replaced,
 * while an older payload, however it is rewrapped, keeps its original position.
 */
async function tacticalStatePublication(ledger, relay) {
  if (!relay?.snapshot_id) return {};
  const seq = await ledger.observe('tactical_snapshot', relay.snapshot_id);
  return {
    identity: { stream: 'tactical_state', order: [seq], tag: `${relay.snapshot_id}:${relay.request_id ?? ''}` },
    async remoteIdentityOf(value) {
      const remoteSeq = value?.snapshot_id ? await ledger.lookupObservation('tactical_snapshot', value.snapshot_id) : null;
      return remoteSeq === null ? null : { stream: 'tactical_state', order: [remoteSeq] };
    },
  };
}

/**
 * Stage 4 D4 helper: freshness identity ordered by the durable first-observation sequence of
 * an existing source identity (report id, export digest, rules revision, command id, query
 * id). `rank` orders publications of the same source (e.g. result certainty).
 */
async function observedPublication(ledger, stream, id, remoteIdOf, { rank = null, remoteRankOf = null } = {}) {
  if (!ledger || id === undefined || id === null || id === '') return {};
  const seq = await ledger.observe(stream, id);
  const order = rank === null ? [seq] : [seq, rank];
  return {
    identity: { stream, order, tag: String(id) },
    async remoteIdentityOf(value) {
      const remoteId = remoteIdOf(value);
      const remoteSeq = remoteId ? await ledger.lookupObservation(stream, remoteId) : null;
      if (remoteSeq === null) return null;
      return { stream, order: rank === null ? [remoteSeq] : [remoteSeq, remoteRankOf ? remoteRankOf(value) : 0] };
    },
  };
}

/**
 * Stage 4 D4: tactical-result freshness. Ordered by the first observation of the command id
 * (registered at local delivery, in delivery order), then by certainty: an uncertain result
 * may be replaced by the verified receipt for the same command, never the reverse.
 */
function certaintyRank(result) {
  return result?.outcome_certainty === 'uncertain' ? 0 : 1;
}

function tacticalResultPublication(ledger, commandId, result) {
  return observedPublication(ledger, 'tactical_command', commandId, (value) => value?.command_id ?? null, {
    rank: certaintyRank(result),
    remoteRankOf: certaintyRank,
  });
}

/** Terrain query responses: one per query, in the order queries were taken up. */
function terrainQueryPublication(ledger, queryKey) {
  return observedPublication(ledger, 'terrain_query', queryKey, () => null);
}

function createRelayPublisher(options = {}) {
  const contentPaths = resolveRelayContentPaths(options);
  const defaults = relayDefaultsOrThrow();
  const deps = {
    dispatcher: options.dispatcher,
    ledger: resolveRelayWriteLedger(options),
    log: options.log,
    repo: options.repo ?? defaults.repo,
    branch: options.branch ?? defaults.branch,
    statePath: options.statePath ?? defaults.statePath,
    maxRemoteBytes: options.maxRemoteBytes ?? defaults.maxRemoteBytes,
    relayPublishTargetBytes: options.relayPublishTargetBytes ?? RELAY_PUBLISH_TARGET_BYTES,
    includeTerrainFullAsciiBattlefield: options.includeTerrainFullAsciiBattlefield,
    contentPaths,
    isolationEnforced: options.isolationEnforced === true,
    ghApi: resolveGhApi(options, {
      rateLimitGate: options.rateLimitGate,
      quotaTelemetryStore: options.quotaTelemetryStore,
      execFileSync: options.execFileSync,
      now: options.now,
      apiCallLog: options.apiCallLog,
      transactionId: options.transactionId,
    }),
  };

  async function publishRelayState(relayJson) {
    assertRelayMutationAllowed(deps, deps.statePath);
    let prepared;
    try {
      prepared = prepareRelayPayloadForPublish(withWriteNonce(relayJson), buildRelayPublishPrepareOptions(deps));
    } catch (error) {
      if (error.code === RELAY_SHRINK_EXHAUSTED) {
        const sizeError = new Error(
          `Relay payload exceeds ${deps.maxRemoteBytes} byte cap after adaptive shrink.`
        );
        sizeError.code = RELAY_SHRINK_EXHAUSTED;
        sizeError.initialBytes = error.initialBytes;
        sizeError.finalBytes = error.finalBytes;
        sizeError.steps = error.steps;
        throw sizeError;
      }
      throw error;
    }
    const publishRelay = prepared.relay;
    const serialized = prepared.serialized;

    const remote = await readRemoteStateMeta(deps);
    if (remote && !await ledgerOf(deps).hasUnresolved(writeKey(deps, deps.statePath))) {
      const { value } = decodeRemoteState(remote, deps.maxRemoteBytes);
      if (value && value.snapshot_id === publishRelay.snapshot_id) {
        if (!publishRelay.request_id) {
          return { skipped: true, reason: 'remote_unchanged' };
        }
        if (value.request_id === publishRelay.request_id) {
          return { skipped: true, reason: 'remote_unchanged' };
        }
      }
    }

    const messageSuffix = publishRelay.request_id
      ? ` req ${publishRelay.request_id.slice(0, 8)}`
      : '';
    const body = {
      message: `M1 tactical snapshot ${publishRelay.snapshot_id.slice(0, 12)} turn ${publishRelay.source.turn}${messageSuffix}`,
      content: Buffer.from(serialized, 'utf8').toString('base64'),
      branch: deps.branch,
    };
    if (remote && remote.sha) {
      body.sha = remote.sha;
    }

    return putContent(deps, deps.statePath, body, { skipped: false }, remote,
      tacticalStatePublication(ledgerOf(deps), publishRelay));
  }

  async function publishRelayDocument(documentJson, options = {}) {
    const statePath = options.statePath ?? deps.statePath;
    const maxBytes = options.maxBytes ?? deps.maxRemoteBytes;
    const prefix = options.commitMessagePrefix ?? 'M1 relay document';
    assertRelayMutationAllowed(deps, statePath);
    const serialized = `${JSON.stringify(withWriteNonce(documentJson), null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > maxBytes) {
      const sizeError = new Error(`Relay document exceeds ${maxBytes} byte cap.`);
      sizeError.code = 'RELAY_DOCUMENT_TOO_LARGE';
      throw sizeError;
    }
    const readDeps = { ...deps, statePath };
    const remote = await readRemoteStateMeta(readDeps);
    const snapshotId = documentJson.snapshot_id ?? null;
    const requestId = documentJson.request_id ?? null;
    if (remote && !await ledgerOf(deps).hasUnresolved(writeKey(deps, statePath))) {
      const { value } = decodeRemoteState(remote, maxBytes);
      if (value && snapshotId && value.snapshot_id === snapshotId) {
        if (!requestId) {
          return { skipped: true, reason: 'remote_unchanged' };
        }
        if (value.request_id === requestId) {
          return { skipped: true, reason: 'remote_unchanged' };
        }
      }
    }
    const messageSuffix = requestId ? ` req ${requestId.slice(0, 8)}` : '';
    const body = {
      message: `${prefix} ${String(snapshotId ?? 'doc').slice(0, 12)}${messageSuffix}`,
      content: Buffer.from(serialized, 'utf8').toString('base64'),
      branch: deps.branch,
    };
    if (remote && remote.sha) {
      body.sha = remote.sha;
    }
    return putContent({ ...deps, maxRemoteBytes: maxBytes }, statePath, body, { skipped: false }, remote,
      options.publication ?? {});
  }

  return {
    deps,
    publishRelayState,
    publishRelayDocument,
    readRemoteStateMeta: () => readRemoteStateMeta(deps),
  };
}

module.exports = {
  RELAY_SHRINK_EXHAUSTED,
  get DEFAULTS() {
    return relayDefaultsOrThrow();
  },
  resolveRelayDefaults: relayDefaultsOrThrow,
  tryResolveRelayDefaults: tryCooperativeRelaySurface,
  RELAY_CONTENT_PATHS,
  resolveRelayContentPaths,
  DEFAULT_COMMAND_MAX_BYTES,
  DEFAULT_RESULT_MAX_BYTES,
  DEFAULT_TERRAIN_QUERY_MAX_BYTES,
  DEFAULT_TERRAIN_QUERY_RESULT_MAX_BYTES,
  DEFAULT_RULES_REFERENCE_MAX_BYTES,
  checkGhAuthReadiness,
  createGhApiExec: createGhApiExecSync,
  createGhApiExecSync,
  createGhApiExecAsync,
  buildRelayPublishPrepareOptions,
  createRelayPublisher,
  createRelayContentClient,
  readRemoteStateMeta,
  readRemoteContentMeta,
  readRemoteContentFile,
  publishRemoteContentFile,
  putRemoteContentFileCreate,
  normalizeRemoteContentPutError,
  tacticalStatePublication,
  observedPublication,
  tacticalResultPublication,
  terrainQueryPublication,
  withWriteNonce,
  deleteRemoteContentFile,
  assertRelayMutationAllowed,
  assertRelayIsolationContract,
  decodeRemoteState,
  decodeRemoteFileContent,
  isNotFoundError,
  normalizeGhApiExecError,
  execFileSyncHidden,
};
