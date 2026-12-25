'use strict';

/**
 * ASTER-COMPANION-REMEDIATION-P0 Stage 4 (R02, §6.5.6, §18.6): durable ledger for the
 * synchronous create-only command CLI (publish-tactical-command-once.cjs).
 *
 * It protects only publications made through this CLI. External agents that create the
 * inbox directly through the GitHub API are not covered; their protection is the engine's
 * single-use command id and binding checks plus the Node command journal.
 *
 * One record per command_id, replaced atomically with fsync:
 *   dispatching       - write-ahead before the create left the process
 *   created_confirmed - the create returned 2xx
 *   verified_present  - the exact command was observed in the inbox
 *   verified_receipt  - a terminal result for this command and session was observed
 *   rejected          - the create was definitively refused (4xx)
 *   not_dispatched    - nothing left the process
 *   ambiguous         - the create may have applied; no verification yet
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const isolation = require('./test-isolation-guard.cjs');
const { createFsStorage, createMemoryStorage } = require('./relay-write-ledger.cjs');

const DEFAULT_PUBLISH_LEDGER_ROOT = path.resolve(__dirname, '../.command-relay-sidecar-state/tactical-command-publish-ledger');
const UNRESOLVED = new Set(['dispatching', 'ambiguous']);

function recordName(commandId) {
  return `${crypto.createHash('sha256').update(String(commandId)).digest('hex').slice(0, 40)}.json`;
}

function resolvePublishLedgerStorage(options = {}) {
  if (options.publishLedgerStorage) return options.publishLedgerStorage;
  if (options.publishLedgerRoot) return createFsStorage(options.publishLedgerRoot);
  if (isolation.isTestIsolationActive() && !process.env.COMPANION_COMMAND_PUBLISH_LEDGER_ROOT) return createMemoryStorage();
  const root = process.env.COMPANION_COMMAND_PUBLISH_LEDGER_ROOT
    ?? isolation.resolveOperationalStatePath(DEFAULT_PUBLISH_LEDGER_ROOT, { purpose: 'command publish ledger' });
  return createFsStorage(root);
}

function createCommandPublishLedger(options = {}) {
  const storage = resolvePublishLedgerStorage(options);
  const now = options.now ?? (() => Date.now());

  async function read(commandId) {
    const text = await storage.read(recordName(commandId));
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      // A corrupt record is treated as unresolved for its command: fail closed.
      return { command_id: commandId, state: 'ambiguous', corrupt: true };
    }
  }

  async function list() {
    const out = [];
    for (const name of await storage.list('.')) {
      if (!name.endsWith('.json')) continue;
      const text = await storage.read(name);
      if (text === null) continue;
      try { out.push(JSON.parse(text)); } catch { out.push({ state: 'ambiguous', corrupt: true, file: name }); }
    }
    return out;
  }

  async function write(record) {
    await storage.writeDurable(recordName(record.command_id), `${JSON.stringify({ ...record, updated_at: now() })}\n`);
    return record;
  }

  /**
   * An unresolved create of a *different* command against the same session and state
   * version blocks this one: under late application (G-A4) it may still arrive and execute
   * against that binding. A corrupt record without a binding blocks every publication.
   */
  async function findBlockingPrior(command) {
    return (await list()).find((record) => UNRESOLVED.has(record.state)
      && record.command_id !== command.command_id
      && (record.corrupt
        || (record.session_id === command.session_id && record.state_version === command.state_version)));
  }

  async function begin(command, serialized) {
    const existing = await read(command.command_id);
    const bodySha = crypto.createHash('sha256').update(serialized).digest('hex');
    if (existing && existing.body_sha256 && existing.body_sha256 !== bodySha) {
      return { conflict: true, existing };
    }
    const record = await write({
      schema: 1,
      command_id: command.command_id,
      session_id: command.session_id ?? null,
      state_version: command.state_version ?? null,
      snapshot_sha256: command.snapshot_sha256 ?? null,
      body_sha256: bodySha,
      created_at: existing?.created_at ?? now(),
      previous_state: existing?.state ?? null,
      state: existing && !UNRESOLVED.has(existing.state) && existing.state !== 'not_dispatched'
        && existing.state !== 'rejected' ? existing.state : 'dispatching',
    });
    return { conflict: false, existing, record };
  }

  async function settle(commandId, state, fields = {}) {
    const existing = await read(commandId) ?? { command_id: commandId };
    return write({ ...existing, ...fields, state });
  }

  return { storage, read, list, begin, settle, findBlockingPrior };
}

module.exports = {
  DEFAULT_PUBLISH_LEDGER_ROOT,
  createCommandPublishLedger,
};
