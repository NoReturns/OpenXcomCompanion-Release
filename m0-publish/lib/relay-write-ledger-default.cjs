'use strict';

/**
 * Stage 4 R02: where the durable mutation ledger lives.
 *
 * Production: one ledger shared by every relay process of this installation (daemon,
 * sidecar, CLI tools), under the git-ignored command-relay state directory.
 * Under test isolation the production path is redirected to COMPANION_STATE_ROOT by the
 * isolation guard; clients that are not given a ledger use an in-memory one so tests
 * cannot interfere with each other through shared ledger state.
 */

const path = require('node:path');
const isolation = require('./test-isolation-guard.cjs');
const { createRelayWriteLedger, createMemoryStorage } = require('./relay-write-ledger.cjs');

const DEFAULT_LEDGER_ROOT = path.resolve(__dirname, '../.command-relay-sidecar-state/relay-write-ledger');
const ledgers = new Map();

function resolveLedgerRoot(env = process.env) {
  if (env.COMPANION_RELAY_WRITE_LEDGER_ROOT) return path.resolve(env.COMPANION_RELAY_WRITE_LEDGER_ROOT);
  return isolation.resolveOperationalStatePath(DEFAULT_LEDGER_ROOT, { env, purpose: 'relay write ledger' });
}

/** Shared durable ledger for this process (one instance per root). */
function defaultRelayWriteLedger(options = {}) {
  const root = options.root ?? resolveLedgerRoot(options.env);
  if (!ledgers.has(root)) ledgers.set(root, createRelayWriteLedger({ root, log: options.log }));
  return ledgers.get(root);
}

/**
 * The ledger a relay client uses: an explicit one, the dispatcher's, the durable default
 * in production, or a private in-memory ledger under test isolation.
 */
function resolveRelayWriteLedger(options = {}) {
  if (options.ledger) return options.ledger;
  if (options.dispatcher?.ledger) return options.dispatcher.ledger;
  let ledger;
  if (isolation.isTestIsolationActive() && !process.env.COMPANION_RELAY_WRITE_LEDGER_ROOT) {
    ledger = createRelayWriteLedger({ storage: createMemoryStorage() });
  } else {
    ledger = defaultRelayWriteLedger();
  }
  if (options.dispatcher) options.dispatcher.ledger = ledger;
  return ledger;
}

/** Snapshot observation for state.json freshness (§7); skipped under isolation unless configured. */
function observeSnapshotForFreshness(snapshotId) {
  if (!snapshotId) return null;
  if (isolation.isTestIsolationActive() && !process.env.COMPANION_RELAY_WRITE_LEDGER_ROOT) return null;
  return defaultRelayWriteLedger().observe('tactical_snapshot', snapshotId);
}

module.exports = {
  DEFAULT_LEDGER_ROOT,
  defaultRelayWriteLedger,
  observeSnapshotForFreshness,
  resolveLedgerRoot,
  resolveRelayWriteLedger,
};
