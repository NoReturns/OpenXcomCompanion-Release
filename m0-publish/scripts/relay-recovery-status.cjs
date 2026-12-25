#!/usr/bin/env node
'use strict';

/**
 * REMEDIATION-P0 Stage 4 (RD-7, design §18.7): read-only relay recovery status.
 *
 * Reports, for the owner's manual recovery procedure (game, daemon and sidecar stopped):
 *   - relay write ledger: per-path class (clear | pending | quarantined) with reasons, fence
 *     counts, unresolved mutations, dormant records, high-water records, corrupt records, and
 *     exactly which records an owner-reviewed manual action would have to move aside;
 *   - Node command slot: active command, recovery-required reason, withdraw state, retiring
 *     records (published but not retired);
 *   - engine: journal and anchor consistency, last_claim, engine state with the withdraw ack,
 *     the session-rejection ledger, backups/ evidence ids, and the local inbox/result.
 *
 * It never writes: every file-system call that could mutate is refused, including the
 * ledger's own corrupt-record quarantine (reported as "would quarantine" instead). It never
 * lifts a quarantine, resets a journal or finalizes a command.
 *
 * Usage: node m0-publish/scripts/relay-recovery-status.cjs
 *          [--snapshot-dir <dir>] [--state-dir <dir>] [--ledger-root <dir>]
 */

const fs = require('node:fs');
const path = require('node:path');

const { createRelayWriteLedger } = require('../lib/relay-write-ledger.cjs');
const q = require('../lib/command-quiescence.cjs');

const M0_PUBLISH = path.resolve(__dirname, '..');
const DEFAULT_STATE_DIR = path.join(M0_PUBLISH, '.command-relay-sidecar-state');
const DEFAULT_SNAPSHOT_DIR = path.resolve(M0_PUBLISH, '..', '..', 'local', 'm0');

function readOnlyError(name) {
  const error = new Error(`relay-recovery-status is read-only (refused ${name})`);
  error.code = 'READ_ONLY';
  return error;
}

/** fs facade that can only read. */
function readOnlyIo(base = fs) {
  return {
    readdirSync: (...args) => base.readdirSync(...args),
    readFileSync: (...args) => base.readFileSync(...args),
    existsSync: (...args) => base.existsSync(...args),
    statSync: (...args) => base.statSync(...args),
    mkdirSync: () => { throw readOnlyError('mkdirSync'); },
    openSync: () => { throw readOnlyError('openSync'); },
    writeSync: () => { throw readOnlyError('writeSync'); },
    writeFileSync: () => { throw readOnlyError('writeFileSync'); },
    renameSync: () => { throw readOnlyError('renameSync'); },
    unlinkSync: () => { throw readOnlyError('unlinkSync'); },
    rmSync: () => { throw readOnlyError('rmSync'); },
    fsyncSync: () => { throw readOnlyError('fsyncSync'); },
    closeSync: () => { throw readOnlyError('closeSync'); },
  };
}

function readOnlyStorage(root, io) {
  const list = (rel) => {
    try { return io.readdirSync(path.join(root, rel)); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const read = (rel) => {
    try { return io.readFileSync(path.join(root, rel), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const refused = (name) => () => { throw readOnlyError(`storage.${name}`); };
  return {
    kind: 'fs-read-only',
    root,
    list,
    read,
    writeDurable: refused('writeDurable'),
    createExclusive: refused('createExclusive'),
    move: refused('move'),
    remove: refused('remove'),
  };
}

async function ledgerStatus(ledgerRoot, io) {
  if (!io.existsSync(ledgerRoot)) {
    return { present: false, root: ledgerRoot };
  }
  const wouldQuarantine = [];
  const ledger = createRelayWriteLedger({
    storage: readOnlyStorage(ledgerRoot, io),
    log: (line) => {
      const match = /could not quarantine corrupt record (\S+)/.exec(line);
      if (match) wouldQuarantine.push(match[1]);
    },
  });
  const status = await ledger.status();
  const storage = readOnlyStorage(ledgerRoot, io);
  const keys = status.keys.map((entry) => {
    const hw = storage.list(path.join('hw', entry.kh)).map((name) => {
      const text = storage.read(path.join('hw', entry.kh, name));
      try { return { name, record: JSON.parse(text) }; } catch { return { name, unreadable: true }; }
    });
    const moveAside = [];
    if (entry.pathState === 'quarantined') {
      for (const op of entry.unresolved ?? []) moveAside.push(path.join('ops', entry.kh, `${op.op_id}*`));
    } else if (entry.pathState === 'unknown') {
      // No readable write-ahead names this scope's path: every record needs owner review.
      for (const name of storage.list(path.join('ops', entry.kh))) moveAside.push(path.join('ops', entry.kh, name));
    }
    return { ...entry, high_water: hw, owner_review_move_aside: moveAside };
  });
  return {
    present: true,
    root: ledgerRoot,
    summary: {
      clear: keys.filter((k) => k.pathState === 'clear').length,
      pending: keys.filter((k) => k.pathState === 'pending').length,
      quarantined: keys.filter((k) => k.pathState === 'quarantined').length,
      unknown: keys.filter((k) => k.pathState === 'unknown').length,
    },
    keys,
    corrupt: status.corrupt,
    would_quarantine_corrupt: [...new Set(wouldQuarantine)],
  };
}

function nodeSlotStatus(stateDir, io) {
  const file = path.join(stateDir, 'command-relay-journal.json');
  const read = q.readJson(file, io);
  if (!read.present) return { present: false, file };
  if (!read.value) return { present: true, file, unreadable: true };
  const journal = read.value;
  const records = journal.records && typeof journal.records === 'object' ? journal.records : {};
  const retiring = Object.values(records).filter((r) => r && r.phase === 'published_terminal'
    && !r.remote_retired_at && !r.retirement_closed_at).map((r) => ({
    command_id: r.command_id, status: r.status, outcome_certainty: r.outcome_certainty ?? null,
    retirement_blocked_reason: r.retirement_blocked_reason ?? null,
    retirement_delete_attempts: r.retirement_delete_attempts ?? 0,
  }));
  const late = Object.values(records).filter((r) => r && r.late_engine_receipt).map((r) => ({
    command_id: r.command_id, late_status: r.late_engine_receipt.status, published: r.late_engine_receipt_published === true,
  }));
  const active = journal.active ?? null;
  return {
    present: true,
    file,
    slot: active ? (active.recovery_required ? 'recovery_required' : (active.withdraw ? 'withdraw_requested' : 'delivered')) : (retiring.length ? 'retiring' : 'free'),
    active,
    retiring,
    late_engine_receipts: late,
    records: Object.keys(records).length,
  };
}

function engineStatus(snapshotDir, io) {
  const p = q.enginePaths(snapshotDir);
  const integrity = q.classifyEngineJournal(snapshotDir, io);
  const journal = q.readJson(p.journal, io);
  const anchor = q.readJson(p.anchor, io);
  const result = q.readJson(p.result, io);
  const inbox = q.readJson(p.command, io);
  const withdraw = q.readJson(p.withdraw, io);
  const rejections = q.readJson(p.sessionRejections, io);
  return {
    snapshot_dir: snapshotDir,
    journal_integrity: { consistent: integrity.consistent, reason: integrity.reason },
    journal: journal.present ? {
      unreadable: Boolean(journal.unreadable),
      entries: Array.isArray(journal.value?.command_ids) ? journal.value.command_ids.length : null,
      journal_instance: journal.value?.journal_instance ?? null,
      claim_seq: journal.value?.claim_seq ?? null,
      last_claim: journal.value?.last_claim ?? null,
    } : null,
    anchor: anchor.present ? (anchor.value ?? { unreadable: true }) : null,
    engine_state: q.readEngineState(snapshotDir, io),
    withdraw_request: withdraw.present ? (withdraw.value ?? { unreadable: true }) : null,
    session_rejections: rejections.present ? (rejections.value ?? { unreadable: true }) : null,
    backups_evidence_ids: q.listBackupEvidenceIds(p.backups, io),
    local_inbox: inbox.present ? {
      command_id: inbox.value?.command_id ?? null,
      inbox_sha256: inbox.text !== null ? q.inboxDigestOf(inbox.text) : null,
      unreadable: Boolean(inbox.unreadable),
    } : null,
    local_result: result.present ? {
      command_id: result.value?.command_id ?? null,
      status: result.value?.status ?? null,
      outcome_certainty: result.value?.outcome_certainty ?? null,
      unreadable: Boolean(result.unreadable),
    } : null,
  };
}

async function collectRecoveryStatus(options = {}) {
  const io = options.io ?? readOnlyIo();
  const snapshotDir = path.resolve(options.snapshotDir ?? DEFAULT_SNAPSHOT_DIR);
  const stateDir = path.resolve(options.stateDir ?? DEFAULT_STATE_DIR);
  const ledgerRoot = path.resolve(options.ledgerRoot ?? path.join(stateDir, 'relay-write-ledger'));
  return {
    tool: 'relay-recovery-status',
    read_only: true,
    generated_at: new Date().toISOString(),
    procedure: 'companion/docs/REMEDIATION-P0-STAGE4-RECOVERY.md (game, daemon and sidecar stopped)',
    ledger: await ledgerStatus(ledgerRoot, io),
    node_slot: nodeSlotStatus(stateDir, io),
    engine: engineStatus(snapshotDir, io),
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--snapshot-dir') out.snapshotDir = argv[++i];
    else if (arg === '--state-dir') out.stateDir = argv[++i];
    else if (arg === '--ledger-root') out.ledgerRoot = argv[++i];
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

if (require.main === module) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (args.help) {
    console.log('Usage: node m0-publish/scripts/relay-recovery-status.cjs [--snapshot-dir <dir>] [--state-dir <dir>] [--ledger-root <dir>]');
    process.exit(0);
  }
  collectRecoveryStatus(args).then(
    (status) => console.log(JSON.stringify(status, null, 2)),
    (error) => { console.error(error.message); process.exitCode = 1; },
  );
}

module.exports = { collectRecoveryStatus, readOnlyIo };
