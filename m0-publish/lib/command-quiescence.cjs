'use strict';

/**
 * REMEDIATION-P0 Stage 4 (R03), checkpoint 4D: execution quiescence for the active command.
 *
 * Design: companion/docs/REMEDIATION-P0-STAGE4-DURABILITY-DESIGN.md §6.6 as corrected by §18.5.
 *
 * Node never concludes on its own that the engine stopped. Quiescence comes only from
 *   - a verified engine receipt (the local result for this id and digest),
 *   - a matching engine acknowledgement of a withdraw request bound to the live engine
 *     incarnation (pid + creation time), or
 *   - a verified engine exit (a successful process query showing the leased pid gone or reused),
 *     plus a read-only classification of the engine journal.
 * A failed, unanswered or ambiguous process query is never an exit: the slot becomes
 * recovery-required. Thresholds (RD-8) only decide when to ask; they never establish an outcome.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildResultEnvelope } = require('./tactical-command.cjs');

const WITHDRAW_AFTER_MS = 10_000;
const WITHDRAW_AFTER_POLLS = 5;
const ACK_WAIT_MS = 30_000;
const EXECUTING_LIMIT_MS = 120_000;
const PID_CREATION_BIND_TOLERANCE_MS = 2000;

const ENGINE_FILES = Object.freeze({
  engineState: 'tactical-command-engine-state.json',
  withdraw: 'tactical-command-withdraw.json',
  journal: 'tactical-command-journal.json',
  anchor: 'tactical-command-journal.anchor',
  claimLog: 'tactical-command-claims.log',
  claimWitness: 'tactical-command-claims.witness',
  claimAnchor: 'tactical-command-claims.anchor',
  formatTransition: 'tactical-command-claims.rollback-export.json',
  result: 'tactical-result.json',
  command: 'tactical-command.json',
  sessionRejections: 'tactical-command-session-rejections.json',
  backups: 'backups',
});

const BACKUP_EVIDENCE_PREFIXES = ['consumed-', 'foreign-session-', 'withdrawn-'];
const TERMINAL = new Set(['COMPLETED', 'REJECTED', 'INTERRUPTED', 'FAILED']);

/** sha256 of the exact inbox bytes: the engine's `inbox_sha256` (computeInboxCommandDigestHex). */
function inboxDigestOf(serialized) {
  return crypto.createHash('sha256').update(Buffer.from(serialized, 'utf8')).digest('hex');
}

function enginePaths(snapshotDir) {
  return Object.fromEntries(Object.entries(ENGINE_FILES).map(([k, v]) => [k, path.join(snapshotDir, v)]));
}

function readJson(filePath, io = {}) {
  const existsSync = io.existsSync ?? fs.existsSync;
  const readFileSync = io.readFileSync ?? fs.readFileSync;
  if (!existsSync(filePath)) return { present: false, value: null, text: null };
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { present: true, value: null, text: null, unreadable: true };
  }
  try {
    return { present: true, value: JSON.parse(text), text };
  } catch {
    return { present: true, value: null, text, unreadable: true };
  }
}

function readEngineState(snapshotDir, io = {}) {
  const read = readJson(enginePaths(snapshotDir).engineState, io);
  return read.value && typeof read.value === 'object' ? read.value : null;
}

function isTerminalReceiptFor(result, commandId, inboxSha256) {
  return Boolean(result) && typeof result === 'object'
    && result.command_id === commandId
    && TERMINAL.has(result.status)
    && (result.inbox_sha256 === inboxSha256 || result.inbox_sha256 === undefined || result.inbox_sha256 === '');
}

function isUncertainOutcome(result) {
  return Boolean(result) && (result.outcome_certainty === 'uncertain' || result.reason_code === 'EXECUTION_OUTCOME_UNCERTAIN');
}

// ---------------------------------------------------------------------------------------------
// Withdraw request and acknowledgement (§18.5.1)
// ---------------------------------------------------------------------------------------------

function buildWithdrawRequest({ commandId, inboxSha256, sessionId, lease, now, nonce = null }) {
  return {
    schema_version: 1,
    command_id: commandId,
    inbox_sha256: inboxSha256,
    session_id: sessionId,
    engine_pid: lease.game_pid,
    engine_creation_ms: lease.game_creation_ms,
    nonce: nonce ?? crypto.randomBytes(16).toString('hex'),
    requested_at: new Date(now).toISOString(),
  };
}

/**
 * An ack is accepted only if it echoes every field of the outstanding request and comes from the
 * leased engine incarnation. The caller separately requires a fresh process query to confirm that
 * identity is the live game (§18.5.1).
 */
function evaluateWithdrawAck(request, engineState, lease) {
  const ack = engineState && engineState.withdraw_ack;
  if (!ack || typeof ack !== 'object') return { status: 'none' };
  if (ack.nonce !== request.nonce) return { status: 'stale', reason: 'nonce_mismatch', ack };
  for (const field of ['command_id', 'inbox_sha256', 'session_id', 'engine_pid', 'engine_creation_ms', 'requested_at']) {
    if (ack[field] !== request[field]) return { status: 'mismatch', reason: `echo_${field}`, ack };
  }
  if (!lease || ack.acked_by_engine_pid !== lease.game_pid
    || !Number.isFinite(ack.acked_by_engine_creation_ms) || !Number.isFinite(lease.game_creation_ms)
    || Math.abs(ack.acked_by_engine_creation_ms - lease.game_creation_ms) > PID_CREATION_BIND_TOLERANCE_MS) {
    return { status: 'mismatch', reason: 'engine_incarnation', ack };
  }
  if (engineState.engine_pid !== ack.acked_by_engine_pid) {
    return { status: 'mismatch', reason: 'engine_state_writer', ack };
  }
  return { status: 'valid', ack };
}

// ---------------------------------------------------------------------------------------------
// Read-only engine journal classification after a verified exit (§6.6.3, §18.4)
// ---------------------------------------------------------------------------------------------

function parseJournal(value) {
  if (!value || value.schema_version !== 1 || !Array.isArray(value.command_ids)) return null;
  if (value.command_ids.some((id) => typeof id !== 'string')) return null;
  if (new Set(value.command_ids).size !== value.command_ids.length) return null;
  return value;
}

function readClaimAuthority(p, io) {
  const exists = io.existsSync ?? fs.existsSync;
  const read = io.readFileSync ?? fs.readFileSync;
  const failed = (reason) => ({ consistent: false, reason });
  if (exists(p.formatTransition)) return failed('format_transition_requires_review');
  if (!exists(p.claimLog) && !exists(p.claimWitness) && !exists(p.claimAnchor)) return null;
  try {
    const witness = JSON.parse(read(p.claimWitness, 'utf8'));
    if (witness.v !== 1 || !Number.isSafeInteger(witness.seq) || witness.seq < 1) {
      return failed('log_witness_unreadable');
    }
    const bytes = read(p.claimLog, 'utf8');
    if (!bytes.endsWith('\n')) return failed('log_torn_tail_ambiguous');
    const frames = bytes.slice(0, -1).split('\n');
    const identities = new Map();
    const receipts = new Map();
    let instance;
    let prefix = '';
    let offset = 0;
    let openClaim = null;
    let lastClaim = null;
    if (witness.seq > frames.length) return failed('log_witness_mismatch');
    for (const [index, frame] of frames.entries()) {
      const json = frame.slice(0, -17);
      if (frame.at(-17) !== ' ' || inboxDigestOf(json).slice(0, 16) !== frame.slice(-16)) {
        return failed('log_record_corrupt');
      }
      const r = JSON.parse(json);
      const seq = index + 1;
      if (r.v !== 1 || r.seq !== seq || typeof r.log !== 'string' || !r.log || (instance && r.log !== instance)) {
        return failed('log_sequence_or_instance_mismatch');
      }
      if (seq === 1) {
        if (r.k !== 'header') return failed('log_header_missing');
        instance = r.log;
        const legacyDigest = exists(p.journal) ? inboxDigestOf(read(p.journal, 'utf8')) : '';
        if (r.journal_sha256 !== legacyDigest) return failed('journal_diverged');
      } else if (r.k === 'import') {
        if (typeof r.id !== 'string' || !r.id) return failed('log_record_corrupt');
        identities.set(r.id, null);
      } else if (r.k === 'import_last_claim') {
        if (!identities.has(r.id)) return failed('log_last_claim_not_imported');
        identities.set(r.id, r.inbox);
        lastClaim = r;
        if (r.phase === 'claimed') openClaim = r;
      } else if (r.k === 'claim' || r.k === 'tombstone') {
        if (openClaim || identities.has(r.id) || !r.id || !r.inbox) return failed('log_overlapping_claim');
        identities.set(r.id, r.inbox);
        lastClaim = r;
        if (r.k === 'claim') openClaim = r;
      } else if (r.k === 'terminal') {
        if (openClaim?.id !== r.id || openClaim?.inbox !== r.inbox) return failed('log_terminal_without_open_claim');
        openClaim = null;
      } else if (r.k !== 'session_rejection' && r.k !== 'torn_tail_quarantined') {
        return failed('log_record_corrupt');
      }
      if (r.k === 'terminal' || r.k === 'tombstone') {
        const payload = Buffer.from(r.result_b64, 'base64');
        const digest = crypto.createHash('sha256').update(payload).digest('hex');
        const result = JSON.parse(payload.toString('utf8'));
        if (digest !== r.result_sha256 || !isTerminalReceiptFor(result, r.id, r.inbox)) {
          return failed('log_receipt_integrity');
        }
        if (seq <= witness.seq) receipts.set(r.id, { inbox: r.inbox, result });
        if (lastClaim?.id === r.id) lastClaim = { ...lastClaim, phase: 'terminal_promoted' };
      }
      prefix = inboxDigestOf(`${prefix}${frame}\n`);
      offset += Buffer.byteLength(frame) + 1;
      if (seq === witness.seq &&
          (instance !== witness.log_instance || prefix !== witness.prefix_sha256 || offset !== witness.bytes)) {
        return failed('log_witness_mismatch');
      }
    }
    const legacyAnchor = readJson(p.claimAnchor, io);
    if (legacyAnchor.present && (legacyAnchor.value?.log_instance !== instance ||
        !Number.isSafeInteger(legacyAnchor.value?.high_water_seq) || legacyAnchor.value.high_water_seq > frames.length)) {
      return failed('log_anchor_inconsistent');
    }
    return {
      consistent: true,
      reason: 'witness_verified',
      claimAuthority: { identities, receipts },
      journal: {
        command_ids: [...identities.keys()],
        journal_instance: instance,
        claim_seq: frames.length,
        last_claim: lastClaim,
      },
    };
  } catch {
    return failed('log_or_witness_unreadable');
  }
}

function listBackupEvidenceIds(backupsDir, io = {}) {
  const readdirSync = io.readdirSync ?? fs.readdirSync;
  let names = [];
  try {
    names = readdirSync(backupsDir);
  } catch {
    return [];
  }
  const ids = [];
  for (const name of names) {
    const prefix = BACKUP_EVIDENCE_PREFIXES.find((p) => name.startsWith(p));
    const match = prefix && /^(.*)-(\d+)\.json$/.exec(name.slice(prefix.length));
    if (match) ids.push(match[1]);
  }
  return ids;
}

/**
 * Mirrors the engine's classifyJournalIntegrity (§6.3.6 as corrected by §18.4) for a read-only
 * decision. Returns `{ consistent, reason, journal }`.
 */
function classifyEngineJournal(snapshotDir, io = {}) {
  const p = enginePaths(snapshotDir);
  const authority = readClaimAuthority(p, io);
  if (authority !== null) return authority;
  const anchor = readJson(p.anchor, io);
  const journal = readJson(p.journal, io);
  const result = readJson(p.result, io);
  const backups = listBackupEvidenceIds(p.backups, io);
  const rejections = readJson(p.sessionRejections, io);
  const journalText = journal.text ?? '';
  if (journal.present && journalText.length > 0 && !parseJournal(journal.value)) {
    return { consistent: false, reason: 'journal_unreadable' };
  }
  const doc = journal.present && journalText.length > 0 ? journal.value : null;
  const ids = new Set(doc ? doc.command_ids : []);
  const resultId = result.value && typeof result.value.command_id === 'string' ? result.value.command_id : null;
  if (!anchor.present) {
    if (!doc) {
      if (resultId || backups.length > 0 || rejections.present) return { consistent: false, reason: 'journal_absent_with_evidence' };
      return { consistent: true, reason: 'new', journal: { command_ids: [] } };
    }
    if (resultId && result.value.status !== 'REJECTED' && !ids.has(resultId)) {
      return { consistent: false, reason: 'adoption_contradicted_by_result' };
    }
    if (backups.some((id) => !ids.has(id))) return { consistent: false, reason: 'adoption_contradicted_by_backup' };
    return { consistent: true, reason: 'adopt', journal: doc };
  }
  const a = anchor.value;
  if (!a || a.schema_version !== 1 || typeof a.journal_instance !== 'string' || !a.journal_instance) {
    return { consistent: false, reason: 'anchor_unreadable' };
  }
  if (!doc) return { consistent: false, reason: 'journal_lost' };
  const hasHighWater = !a.high_water_command_id || ids.has(a.high_water_command_id);
  if (!doc.journal_instance) {
    return hasHighWater && ids.size >= (a.entries_at_creation ?? 0)
      ? { consistent: true, reason: 'adopt_stripped', journal: doc }
      : { consistent: false, reason: 'journal_stripped_inconsistent' };
  }
  if (doc.journal_instance !== a.journal_instance) return { consistent: false, reason: 'journal_replaced' };
  if (!hasHighWater || ids.size < (a.entries_at_creation ?? 0)) return { consistent: false, reason: 'journal_truncated' };
  if ((doc.claim_seq ?? 0) < (a.high_water_claim_seq ?? 0)) return { consistent: false, reason: 'journal_rolled_back' };
  return { consistent: true, reason: 'ok', journal: doc };
}

/**
 * §6.6.3 classification of one command after a verified engine exit.
 *   not_executed       id absent, evidence intact: the claim precedes every effect
 *   receipt            id present with a terminal receipt for this id and digest
 *   claimed_no_receipt id present without a receipt: outcome unknown
 *   recovery_required  journal unreadable or anchor-inconsistent, or other execution evidence
 */
function classifyAfterVerifiedExit(snapshotDir, commandId, inboxSha256, io = {}) {
  const p = enginePaths(snapshotDir);
  const integrity = classifyEngineJournal(snapshotDir, io);
  if (!integrity.consistent) return { kind: 'recovery_required', reason: integrity.reason };
  const result = readJson(p.result, io);
  if (integrity.claimAuthority) {
    const { identities, receipts } = integrity.claimAuthority;
    const receipt = receipts.get(commandId);
    if (receipt?.inbox === inboxSha256) return { kind: 'receipt', receipt: receipt.result, journaled: true };
    if (identities.has(commandId)) {
      const digest = identities.get(commandId);
      return digest && digest !== inboxSha256
        ? { kind: 'recovery_required', reason: 'log_inbox_digest_mismatch' }
        : { kind: 'claimed_no_receipt' };
    }
    if (result.value?.command_id === commandId) {
      return { kind: 'recovery_required', reason: 'execution_evidence_without_claim' };
    }
    if (listBackupEvidenceIds(p.backups, io).includes(commandId)) {
      return { kind: 'recovery_required', reason: 'backup_evidence_without_claim' };
    }
    return { kind: 'not_executed' };
  }
  const receipt = isTerminalReceiptFor(result.value, commandId, inboxSha256) ? result.value : null;
  const journaled = integrity.journal.command_ids.includes(commandId);
  if (receipt) return { kind: 'receipt', receipt, journaled };
  if (journaled) return { kind: 'claimed_no_receipt' };
  // Not journaled: any other execution evidence for the id blocks the "not executed" conclusion.
  if (result.value && result.value.command_id === commandId) {
    return { kind: 'recovery_required', reason: 'execution_evidence_without_claim' };
  }
  if (listBackupEvidenceIds(p.backups, io).includes(commandId)) {
    return { kind: 'recovery_required', reason: 'backup_evidence_without_claim' };
  }
  return { kind: 'not_executed' };
}

// ---------------------------------------------------------------------------------------------
// Node-authored terminals (only after an engine ack or a verified exit)
// ---------------------------------------------------------------------------------------------

function nodeNotExecutedTerminal(command, inboxSha256) {
  return buildResultEnvelope(command, 'REJECTED', {
    public_reason: 'The game closed before this order was carried out. It was not executed.',
    sidecar_reject_code: 'NOT_EXECUTED_ENGINE_EXITED',
    inbox_sha256: inboxSha256,
    outcome_certainty: 'verified',
  });
}

function nodeUncertainTerminal(command, inboxSha256) {
  return buildResultEnvelope(command, 'INTERRUPTED', {
    public_reason: 'This order may or may not have been carried out. Its outcome could not be verified. '
      + 'Refresh the battlefield before giving further orders. Do not assume it failed.',
    reason_code: 'EXECUTION_OUTCOME_UNCERTAIN',
    outcome_certainty: 'uncertain',
    sidecar_reason: 'ENGINE_EXITED_OUTCOME_UNKNOWN',
    inbox_sha256: inboxSha256,
  });
}

/** Moves a local file into backups/ (evidence kept, never deleted). Returns the new path. */
function moveToBackups(snapshotDir, filePath, prefix, commandId, now, io = {}) {
  const existsSync = io.existsSync ?? fs.existsSync;
  const mkdirSync = io.mkdirSync ?? fs.mkdirSync;
  const renameSync = io.renameSync ?? fs.renameSync;
  if (!existsSync(filePath)) return null;
  const dir = path.join(snapshotDir, ENGINE_FILES.backups);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${prefix}${commandId || 'unknown'}-${now}.json`);
  renameSync(filePath, target);
  return target;
}

module.exports = {
  ACK_WAIT_MS,
  ENGINE_FILES,
  EXECUTING_LIMIT_MS,
  PID_CREATION_BIND_TOLERANCE_MS,
  WITHDRAW_AFTER_MS,
  WITHDRAW_AFTER_POLLS,
  buildWithdrawRequest,
  classifyAfterVerifiedExit,
  classifyEngineJournal,
  enginePaths,
  evaluateWithdrawAck,
  inboxDigestOf,
  isTerminalReceiptFor,
  isUncertainOutcome,
  listBackupEvidenceIds,
  moveToBackups,
  nodeNotExecutedTerminal,
  nodeUncertainTerminal,
  readEngineState,
  readJson,
};
