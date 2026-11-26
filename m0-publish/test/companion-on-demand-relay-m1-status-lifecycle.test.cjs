'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const YAML = require('yaml');
const {
  createOnDemandRelayDaemon,
  createOnDemandRelayContext,
  DEFAULT_RETRIEVE_TOTAL_BUDGET_MS,
  processPendingRequest,
  runRetrieveOnce,
  RETRIEVE_PHASE,
  resolveOnDemandPaths,
  resolveRetrieveCommandOutcome,
} = require('../lib/companion-on-demand-relay.cjs');
const { readDaemonHealth } = require('../lib/on-demand-daemon-health.cjs');
const { classifyHudCommandReject, formatRelayStatusLabel } = require('../lib/relay-status-label.cjs');
const {
  shouldWriteOnDemandStatus,
  writeOnDemandStatus,
  RELAY_OUTCOME,
} = require('../lib/companion-on-demand-status.cjs');
const { writeJsonAtomic, writeTextAtomic } = require('../lib/local-atomic.cjs');
const { loadAndValidateSnapshotFromText } = require('../lib/tactical-publish.cjs');
const {
  fingerprintProductionCommandRelayJournal,
  assertProductionCommandRelayJournalUnchanged,
  isolatedCommandRelayStateDir,
} = require('../lib/relay-test-isolation.cjs');
const { allowIsolatedRetrieveCommandDelivery } = require('./helpers/on-demand-retrieve-harness.cjs');

function sha256HexLower(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'm1-status-lifecycle-'));
}

function buildCommandFixture(snapshotPath, commandId) {
  const fixtureText = fs.readFileSync(snapshotPath, 'utf8');
  const tactical = loadAndValidateSnapshotFromText(fixtureText, YAML);
  const digest = sha256HexLower(Buffer.from(fixtureText, 'utf8'));
  return {
    command: {
      schema_version: 1,
      command_id: commandId,
      command_type: 'KNEEL',
      actor_unit_id: 1,
      snapshot_sha256: digest,
      session_id: tactical.eventLog.sessionId,
      turn: tactical.turn,
      state_version: tactical.eventLog.latestSeq,
    },
    remoteSha: `sha-${commandId.slice(0, 8)}`,
  };
}

describe('M1 retrieval status lifecycle', () => {
  let root;
  let snapshotPath;
  let relayStateDir;
  let productionBefore;

  beforeEach(() => {
    productionBefore = fingerprintProductionCommandRelayJournal();
    root = makeRoot();
    snapshotPath = path.join(root, 'tactical-live.yaml');
    fs.writeFileSync(
      snapshotPath,
      fs.readFileSync(path.join(__dirname, 'fixtures', 'valid-v5.yaml'), 'utf8'),
      'utf8',
    );
    relayStateDir = isolatedCommandRelayStateDir(root, 'relay-state');
  });

  afterEach(() => {
    assertProductionCommandRelayJournalUnchanged(
      productionBefore,
      fingerprintProductionCommandRelayJournal(),
    );
  });

  it('empty poll does not erase terminal completed retrieve with command outcome', () => {
    const statusPath = path.join(root, 'companion-on-demand-status.json');
    writeOnDemandStatus(statusPath, {
      request_id: 'req-complete',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      outcome: RELAY_OUTCOME.RETRIEVE_COMPLETE,
      last_command_id: 'cccccccccccccccccccccccccccccccc',
      last_command_status: 'COMPLETED',
      updated_at_ms: 5000,
    });
    const write = writeOnDemandStatus(statusPath, {
      request_id: 'req-empty',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.NO_NEW_ORDERS,
      terminal: true,
      outcome: RELAY_OUTCOME.NO_NEW_ORDERS,
      updated_at_ms: 6000,
    });
    assert.equal(write.written, false);
    const kept = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(kept.phase, RETRIEVE_PHASE.COMPLETED);
    assert.equal(kept.last_command_status, 'COMPLETED');
    assert.equal(
      shouldWriteOnDemandStatus(kept, {
        action: 'retrieve',
        phase: RETRIEVE_PHASE.NO_NEW_ORDERS,
        terminal: true,
        updated_at_ms: 7000,
        request_id: 'req-empty-2',
      }),
      false,
    );
  });

  it('successful retrieve records authoritative command status COMPLETED', async () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const commandId = 'dddddddddddddddddddddddddddddddd';
    const { command, remoteSha } = buildCommandFixture(snapshotPath, commandId);
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      assertCommandDeliveryAllowed: allowIsolatedRetrieveCommandDelivery(),
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    ctx.commandWatcher.readRemoteCommand = async () => ({
      text: `${JSON.stringify(command, null, 2)}\n`,
      sha: remoteSha,
    });
    ctx.commandWatcher.fetchRemoteResult = async () => null;
    ctx.commandWatcher.retireRemoteCommand = async () => {};
    const deliverLocalOrig = ctx.commandWatcher.deliverLocal.bind(ctx.commandWatcher);
    ctx.commandWatcher.deliverLocal = (cmd, sha, journal) => {
      deliverLocalOrig(cmd, sha, journal);
      writeTextAtomic(
        paths.localRelay.result,
        `${JSON.stringify({ command_id: cmd.command_id, status: 'COMPLETED' }, null, 2)}\n`,
        fs.writeFileSync,
        fs.renameSync,
      );
    };

    const outcome = await runRetrieveOnce(ctx, {
      transactionId: 'tx-success',
      localWaitMs: 200,
      localPollMs: 5,
      followUpPollMs: 5,
      maxFollowUpPolls: 4,
    });
    assert.equal(outcome.phase, RETRIEVE_PHASE.COMPLETED);
    assert.equal(outcome.last_command_id, commandId);
    assert.equal(outcome.last_command_status, 'COMPLETED');
  });

  it('engine FAILED still completes relay but labels command status FAILED', async () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const commandId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const { command, remoteSha } = buildCommandFixture(snapshotPath, commandId);
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      assertCommandDeliveryAllowed: allowIsolatedRetrieveCommandDelivery(),
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    ctx.commandWatcher.readRemoteCommand = async () => ({
      text: `${JSON.stringify(command, null, 2)}\n`,
      sha: remoteSha,
    });
    ctx.commandWatcher.fetchRemoteResult = async () => null;
    ctx.commandWatcher.retireRemoteCommand = async () => {};
    const deliverLocalOrig = ctx.commandWatcher.deliverLocal.bind(ctx.commandWatcher);
    ctx.commandWatcher.deliverLocal = (cmd, sha, journal) => {
      deliverLocalOrig(cmd, sha, journal);
      writeTextAtomic(
        paths.localRelay.result,
        `${JSON.stringify({ command_id: cmd.command_id, status: 'FAILED' }, null, 2)}\n`,
        fs.writeFileSync,
        fs.renameSync,
      );
    };

    const outcome = await runRetrieveOnce(ctx, {
      transactionId: 'tx-failed-cmd',
      localWaitMs: 200,
      localPollMs: 5,
      followUpPollMs: 5,
      maxFollowUpPolls: 4,
    });
    assert.equal(outcome.phase, RETRIEVE_PHASE.COMPLETED);
    assert.equal(outcome.last_command_status, 'FAILED');
  });

  it('remote inbox read failure is retrieval error not empty poll', async () => {
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    const err = new Error('network down');
    err.code = 'NETWORK_FAILED';
    ctx.commandWatcher.readRemoteCommand = async () => {
      throw err;
    };

    const outcome = await runRetrieveOnce(ctx, { transactionId: 'tx-net-fail' });
    assert.equal(outcome.phase, RETRIEVE_PHASE.FAILED);
    assert.equal(outcome.error_code, 'NETWORK_FAILED');
    assert.notEqual(outcome.phase, RETRIEVE_PHASE.NO_NEW_ORDERS);
  });

  it('claims RETRIEVE before remote I/O and clears the claim when idle', async () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const requestId = '8'.repeat(32);
    writeJsonAtomic(paths.requestPath, { request_id: requestId, action: 'retrieve', status: 'pending' });
    const daemon = createOnDemandRelayDaemon({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: { paths: {} },
    });
    let claimedHealth;
    daemon.ctx.commandWatcher.readRemoteCommand = async () => {
      claimedHealth = readDaemonHealth(root);
      return null;
    };
    daemon.start();
    try {
      await daemon.runTickOnce();
      assert.equal(claimedHealth.state, 'busy');
      assert.equal(claimedHealth.retrieve_request_id, requestId);
      const remainingMs = claimedHealth.retrieve_deadline_ms - claimedHealth.updated_at_ms;
      assert.ok(remainingMs > 0 && remainingMs <= DEFAULT_RETRIEVE_TOTAL_BUDGET_MS);
      const ready = readDaemonHealth(root);
      assert.equal(ready.state, 'ready');
      assert.equal(ready.retrieve_request_id, undefined);
      assert.equal(fs.existsSync(paths.requestPath), false);
      const [trace] = fs.readFileSync(path.join(root, 'companion-on-demand-relay-transactions.jsonl'), 'utf8')
        .trim().split(/\r?\n/).map(JSON.parse);
      assert.equal(trace.request_id, requestId);
      const claim = trace.events.find((event) => event.phase === 'retrieve_daemon_claimed');
      assert.equal(claim.deadline_ms, claimedHealth.retrieve_deadline_ms);
    } finally {
      daemon.stop();
    }
  });

  it('preserves transport and rate-limit errors and recovers on a later request', async () => {
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: { paths: {} },
    });
    let readCount = 0;
    let failureCode = 'NETWORK_FAILED';
    ctx.commandWatcher.readRemoteCommand = async () => {
      readCount += 1;
      if (failureCode) {
        throw Object.assign(new Error('Simulated inbox read failure'), { code: failureCode });
      }
      return null;
    };

    for (const code of ['NETWORK_FAILED', 'RATE_LIMIT']) {
      failureCode = code;
      const before = readCount;
      const outcome = await runRetrieveOnce(ctx, { transactionId: code });
      assert.equal(readCount, before + 1);
      assert.equal(outcome.error_code, code);
      assert.equal(formatRelayStatusLabel({ ...outcome, action: 'retrieve' }), 'Retrieve error');
    }
    failureCode = null;
    const recovered = await runRetrieveOnce(ctx, { transactionId: 'recovered' });
    assert.equal(recovered.phase, RETRIEVE_PHASE.NO_NEW_ORDERS);
    assert.equal(ctx.commandWatcher.getLastRetrievePollSnapshot().remoteReadFailed, false);
  });

  it('precedence B: Order FAILED terminal survives empty auto-poll', () => {
    const existing = {
      request_id: 'fail-1',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.FAILED,
      terminal: true,
      last_command_id: 'a'.repeat(32),
      last_command_status: 'FAILED',
      updated_at_ms: 1000,
    };
    const emptyPoll = {
      request_id: 'poll-1',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.NO_NEW_ORDERS,
      terminal: true,
      updated_at_ms: 2000,
    };
    assert.equal(shouldWriteOnDemandStatus(existing, emptyPoll), false);
  });

  it('precedence C: new completed command supersedes prior sticky outcome', () => {
    const existing = {
      request_id: 'old',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      last_command_id: 'a'.repeat(32),
      last_command_status: 'COMPLETED',
      updated_at_ms: 1000,
    };
    const newer = {
      request_id: 'new',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      last_command_id: 'b'.repeat(32),
      last_command_status: 'COMPLETED',
      updated_at_ms: 2000,
    };
    assert.equal(shouldWriteOnDemandStatus(existing, newer), true);
  });

  it('precedence E: RETRIEVE_INCOMPLETE may be superseded by later completed retrieve', () => {
    const incomplete = {
      request_id: 'inc',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.FAILED,
      terminal: true,
      error_code: 'RETRIEVE_INCOMPLETE',
      updated_at_ms: 1000,
    };
    const done = {
      request_id: 'done',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      last_command_id: 'c'.repeat(32),
      last_command_status: 'COMPLETED',
      updated_at_ms: 3000,
    };
    assert.equal(shouldWriteOnDemandStatus(incomplete, done), true);
  });

  it('precedence F: resolveRetrieveCommandOutcome correlates by command id only', () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    const idA = 'a'.repeat(32);
    const idB = 'b'.repeat(32);
    writeTextAtomic(
      paths.localRelay.result,
      `${JSON.stringify({ command_id: idB, status: 'COMPLETED' }, null, 2)}\n`,
      fs.writeFileSync,
      fs.renameSync,
    );
    const fields = resolveRetrieveCommandOutcome(ctx.commandWatcher, {
      deliveredCommandId: idA,
      publishedCommandId: idA,
      completionKind: 'engine_reported',
    });
    assert.equal(fields, null);
    writeTextAtomic(
      paths.localRelay.result,
      `${JSON.stringify({ command_id: idA, status: 'FAILED' }, null, 2)}\n`,
      fs.writeFileSync,
      fs.renameSync,
    );
    const matched = resolveRetrieveCommandOutcome(ctx.commandWatcher, {
      deliveredCommandId: idA,
      completionKind: 'engine_reported',
    });
    assert.equal(matched.last_command_id, idA);
    assert.equal(matched.last_command_status, 'FAILED');
  });

  it('resolveRetrieveCommandOutcome attaches whitelisted reject_code for HUD', () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    const idA = 'a'.repeat(32);
    writeTextAtomic(
      paths.localRelay.result,
      `${JSON.stringify({
        command_id: idA,
        status: 'REJECTED',
        reject_code: 'INVALID_ACTIVE_HAND',
        public_reason: 'Active hand must be STR_LEFT_HAND or STR_RIGHT_HAND.',
      }, null, 2)}\n`,
      fs.writeFileSync,
      fs.renameSync,
    );
    const matched = resolveRetrieveCommandOutcome(ctx.commandWatcher, {
      deliveredCommandId: idA,
      completionKind: 'engine_reported',
    });
    assert.equal(matched.last_command_status, 'REJECTED');
    assert.equal(matched.last_command_reject_code, 'INVALID_ACTIVE_HAND');
    writeTextAtomic(
      paths.localRelay.result,
      `${JSON.stringify({
        command_id: idA,
        status: 'REJECTED',
        reject_code: 'STR_NO_LINE_OF_FIRE',
        public_reason: 'No line of fire',
      }, null, 2)}\n`,
      fs.writeFileSync,
      fs.renameSync,
    );
    const generic = resolveRetrieveCommandOutcome(ctx.commandWatcher, {
      deliveredCommandId: idA,
      completionKind: 'engine_reported',
    });
    assert.equal(generic.last_command_status, 'REJECTED');
    assert.equal(generic.last_command_reject_code, undefined);
  });

  it('publishes an HWP hash rejection and preserves its actionable status after an empty RETRIEVE', async () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    writeOnDemandStatus(paths.statusPath, {
      request_id: 'previous-order',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      last_command_id: 'b1'.repeat(16),
      last_command_status: 'COMPLETED',
      updated_at_ms: Date.now() - 1000,
    });
    const { command, remoteSha } = buildCommandFixture(snapshotPath, 'a1'.repeat(16));
    command.command_type = 'HWP_MOVE';
    command.actor_unit_id = 1000000;
    command.destination = { x: 9, y: 9, z: 0 };
    command.snapshot_sha256 = '0'.repeat(64);
    let remote = { text: JSON.stringify(command), sha: remoteSha };
    const publications = [];
    let retireCount = 0;
    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      contentClient: { paths: {} },
    });
    ctx.commandWatcher.readRemoteCommand = async () => remote;
    ctx.commandWatcher.fetchRemoteResult = async () => null;
    ctx.commandWatcher.publishRemoteResult = async (result) => publications.push(result);
    ctx.commandWatcher.retireRemoteCommand = async () => {
      retireCount += 1;
      remote = null;
    };
    ctx.commandWatcher.deliverLocal = () => assert.fail('rejected command must never be delivered');
    const retrieve = (requestId) => {
      writeJsonAtomic(paths.requestPath, { request_id: requestId, action: 'retrieve', status: 'pending' });
      return processPendingRequest(ctx, { followUpPollMs: 5, maxFollowUpPolls: 2 });
    };

    const { outcome } = await retrieve('hwp-stale');
    assert.equal(outcome.phase, RETRIEVE_PHASE.FAILED);
    assert.equal(outcome.retryable, false);
    assert.equal(publications.length, 1);
    assert.equal(publications[0].status, 'REJECTED');
    assert.equal(publications[0].sidecar_reject_code, 'SIDECAR_VALIDATION');
    assert.equal(publications[0].public_reason, 'snapshot_sha256 mismatch');
    assert.equal(retireCount, 1);

    const status = JSON.parse(fs.readFileSync(paths.statusPath, 'utf8'));
    assert.equal(status.request_id, 'hwp-stale');
    assert.equal(status.terminal, true);
    assert.equal(status.last_command_id, command.command_id);
    assert.equal(status.last_command_status, 'REJECTED');
    assert.equal(status.last_command_reject_code, 'STALE_SNAPSHOT');
    assert.equal(status.public_reason, undefined);
    assert.equal(formatRelayStatusLabel(status), 'Snapshot mismatch - SEND new snapshot');

    const empty = await retrieve('empty-after-hwp-stale');
    assert.equal(empty.outcome.phase, RETRIEVE_PHASE.NO_NEW_ORDERS);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')), status);
    assert.equal(publications.length, 1);
    assert.equal(retireCount, 1);
  });

  it('accepts only allowlisted rejection classifications for the status label', () => {
    const sidecar = { status: 'REJECTED', sidecar_reject_code: 'SIDECAR_VALIDATION' };
    for (const publicReason of ['session_id mismatch', 'snapshot_sha256 mismatch extra', 'SNAPSHOT_SHA256 mismatch']) {
      assert.equal(classifyHudCommandReject({ ...sidecar, public_reason: publicReason }), null);
      assert.equal(formatRelayStatusLabel({
        phase: 'failed', action: 'retrieve', last_command_status: 'REJECTED', public_reason: publicReason,
      }), 'Order rejected');
    }
    assert.equal(classifyHudCommandReject({
      ...sidecar, status: 'FAILED', public_reason: 'snapshot_sha256 mismatch',
    }), null);
    assert.equal(classifyHudCommandReject({
      ...sidecar, sidecar_reject_code: 'MALFORMED_JSON', public_reason: 'snapshot_sha256 mismatch',
    }), null);
    assert.equal(classifyHudCommandReject({ status: 'REJECTED', reject_code: 'STALE_SNAPSHOT' }), 'STALE_SNAPSHOT');
    assert.equal(classifyHudCommandReject({ status: 'REJECTED', reject_code: 'INVALID_ACTIVE_HAND' }), 'INVALID_ACTIVE_HAND');
    assert.equal(classifyHudCommandReject({ status: 'REJECTED', reject_code: 'toString' }), null);
  });

  it('last_command_reject_code does not carry over to a newer completed command write', () => {
    const statusPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm1-reject-carry-')), 'status.json');
    writeOnDemandStatus(statusPath, {
      request_id: 'r1',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      updated_at_ms: 1000,
      last_command_id: 'a'.repeat(32),
      last_command_status: 'REJECTED',
      last_command_reject_code: 'INVALID_ACTIVE_HAND',
    });
    writeOnDemandStatus(statusPath, {
      request_id: 'r2',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      updated_at_ms: 2000,
      last_command_id: 'b'.repeat(32),
      last_command_status: 'COMPLETED',
    });
    const onDisk = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(onDisk.last_command_id, 'b'.repeat(32));
    assert.equal(onDisk.last_command_status, 'COMPLETED');
    assert.equal(onDisk.last_command_reject_code, undefined);
  });

  it('precedence H: SEND pending status is not blocked by sticky retrieve outcome', () => {
    const existing = {
      request_id: 'r1',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      last_command_id: 'd'.repeat(32),
      last_command_status: 'COMPLETED',
      updated_at_ms: 1000,
    };
    const sendBusy = {
      request_id: 's1',
      action: 'send',
      phase: 'sending',
      terminal: false,
      updated_at_ms: 2000,
    };
    assert.equal(shouldWriteOnDemandStatus(existing, sendBusy), true);
  });

  it('processPendingRequest preserves status on auto no_new_orders after completed', async () => {
    const paths = resolveOnDemandPaths(snapshotPath);
    const commandId = 'ffffffffffffffffffffffffffffffff';
    writeOnDemandStatus(paths.statusPath, {
      request_id: 'prev',
      action: 'retrieve',
      phase: RETRIEVE_PHASE.COMPLETED,
      terminal: true,
      outcome: RELAY_OUTCOME.RETRIEVE_COMPLETE,
      last_command_id: commandId,
      last_command_status: 'COMPLETED',
      updated_at_ms: Date.now() - 1000,
    });

    writeJsonAtomic(paths.requestPath, {
      request_id: 'new-auto',
      action: 'retrieve',
      status: 'pending',
      created_at_ms: Date.now(),
    }, fs.writeFileSync, fs.renameSync);

    const ctx = createOnDemandRelayContext({
      snapshotPath,
      commandRelayStateDir: relayStateDir,
      dryRun: true,
      contentClient: {
        paths: {},
        readFile: () => null,
        publishFile: async () => {},
        deleteFile: async () => {},
      },
    });
    ctx.commandWatcher.readRemoteCommand = async () => null;

    const result = await processPendingRequest(ctx, { preserveWatcherIo: true });
    assert.equal(result.outcome.phase, RETRIEVE_PHASE.NO_NEW_ORDERS);
    const kept = JSON.parse(fs.readFileSync(paths.statusPath, 'utf8'));
    assert.equal(kept.phase, RETRIEVE_PHASE.COMPLETED);
    assert.equal(kept.last_command_id, commandId);
  });
});
