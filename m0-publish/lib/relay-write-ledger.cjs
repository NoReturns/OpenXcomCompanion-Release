'use strict';

/**
 * ASTER-COMPANION-REMEDIATION-P0 Stage 4 (R01/R02): durable per-operation mutation ledger.
 *
 * Design: companion/docs/REMEDIATION-P0-STAGE4-DURABILITY-DESIGN.md §6.5, §7, §8.2, §18.2, §18.3.
 *
 * Every remote mutation is recorded before it is dispatched (write-ahead, fsync), and its
 * outcome evidence is recorded afterwards. Records are immutable files with unique names,
 * so several relay processes (daemon, sidecar, CLI) can share one ledger without locks.
 *
 * Per operation three things are kept apart:
 *   history - did this request apply?  not_dispatched | applied_confirmed | applied_attributed |
 *             rejected_confirmed | never_applied_proven | not_applied_before_supersession | unknown
 *   fence   - can it still apply?       fenced | dormant | unfenced
 *   path    - may new writes proceed?   clear | pending | quarantined
 *
 * Fencing uses only confirmed responses and attribution (a document carrying the op's unique
 * nonce). A GET that shows a different SHA never fences anything: under G-A5 it may predate
 * the operation (§18.2).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LEDGER_SCHEMA = 1;
const QUARANTINE_UNFENCED_THRESHOLD = 3; // RD-8
const SOFT_RECORD_LIMIT = 256; // D9 target, resolved diagnostics only
const SOFT_RETENTION_MS = 24 * 60 * 60 * 1000;
const HARD_RECORD_LIMIT = 4096;
const NONCE_FIELD = 'relay_write_nonce';
const APPLIED = new Set(['applied_confirmed', 'applied_attributed']);
const POSSIBLY_APPLIED = new Set(['applied_confirmed', 'applied_attributed', 'unknown']);

function ledgerError(code, message, fields = {}) {
  return Object.assign(new Error(message), { code, dispatched: false, ambiguous: false, ...fields });
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function keyHash(key) {
  return sha256(String(key)).slice(0, 24);
}

function compareOrder(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const x = left[i] ?? -Infinity;
    const y = right[i] ?? -Infinity;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

/**
 * Publication digest: the content with the write nonce and wrapper timestamp removed, so a
 * rewrapped payload has the same digest as the original (§7.3) and equality checks ignore
 * the nonce (§6.5.3).
 */
function publicationDigest(serializedUtf8) {
  try {
    const value = JSON.parse(serializedUtf8);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const { [NONCE_FIELD]: _nonce, published_at: _publishedAt, ...rest } = value;
      return sha256(JSON.stringify(sortDeep(rest)));
    }
  } catch {
    // Non-JSON content is compared byte for byte.
  }
  return sha256(String(serializedUtf8));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

function readNonce(serializedUtf8) {
  try {
    const value = JSON.parse(serializedUtf8);
    return value && typeof value === 'object' && typeof value[NONCE_FIELD] === 'string' ? value[NONCE_FIELD] : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------
// Storage: durable file system, or an in-memory equivalent for isolated tests.
// ---------------------------------------------------------------------------------------

function createFsStorage(root, io = fs.promises) {
  const full = (rel) => path.join(root, rel);

  async function syncFile(file) {
    const handle = await io.open(file, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
  }

  async function syncDirectory(directory) {
    if (process.platform === 'win32') return;
    const handle = await io.open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }

  async function install(rel, text, exclusive) {
    const target = full(rel);
    const directory = path.dirname(target);
    await io.mkdir(directory, { recursive: true });
    const temp = target + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      const handle = await io.open(temp, 'wx');
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (exclusive) {
        try { await io.link(temp, target); } catch (error) {
          if (error.code === 'EEXIST') {
            await syncFile(target);
            await syncDirectory(directory);
            return false;
          }
          throw error;
        }
      } else {
        await io.rename(temp, target);
      }
      await syncFile(target);
      await syncDirectory(directory);
      return true;
    } finally {
      await io.unlink(temp).catch(() => {});
    }
  }

  return {
    kind: 'fs',
    root,
    async list(rel) {
      try { return await io.readdir(full(rel)); } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async read(rel) {
      try { return await io.readFile(full(rel), 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    writeDurable: (rel, text) => install(rel, text, false),
    createExclusive: (rel, text) => install(rel, text, true),
    async move(fromRel, toRel) {
      const dest = full(toRel);
      await io.mkdir(path.dirname(dest), { recursive: true });
      await io.rename(full(fromRel), dest);
      await syncFile(dest);
      await syncDirectory(path.dirname(dest));
    },
    async remove(rel) {
      try { await io.unlink(full(rel)); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
  };
}

function createMemoryStorage() {
  const files = new Map();
  const norm = (rel) => rel.split(path.sep).join('/');
  return {
    kind: 'memory',
    files,
    faults: {},
    list(rel) {
      const prefix = rel === '.' || rel === '' ? '' : `${norm(rel)}/`;
      const names = new Set();
      for (const name of files.keys()) {
        if (name.startsWith(prefix)) names.add(name.slice(prefix.length).split('/')[0]);
      }
      return [...names];
    },
    read(rel) { return files.has(norm(rel)) ? files.get(norm(rel)) : null; },
    writeDurable(rel, text) {
      if (this.faults.writeDurable) this.faults.writeDurable(rel);
      files.set(norm(rel), text);
    },
    createExclusive(rel, text) {
      if (files.has(norm(rel))) return false;
      files.set(norm(rel), text);
      return true;
    },
    move(fromRel, toRel) {
      const value = files.get(norm(fromRel));
      files.delete(norm(fromRel));
      files.set(norm(toRel), value);
    },
    remove(rel) { files.delete(norm(rel)); },
  };
}

// ---------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------

function createRelayWriteLedger(options = {}) {
  const storage = options.storage ?? (options.root ? createFsStorage(options.root, options.io) : createMemoryStorage());
  const now = options.now ?? (() => Date.now());
  const owner = options.owner ?? `pid:${process.pid}`;
  const log = options.log ?? (() => {});

  const paths = new Map();

  function runForKey(key, fn) {
    const previous = paths.get(key) ?? Promise.resolve();
    const result = previous.then(fn);
    const tail = result.catch(() => {});
    paths.set(key, tail);
    void tail.then(() => {
      if (paths.get(key) === tail) paths.delete(key);
    });
    return result;
  }

  function opsDir(kh) { return path.join('ops', kh); }
  function hwDir(kh) { return path.join('hw', kh); }
  function historyDir(kh) { return path.join('history', kh); }
  function archivePath(kh, opId) { return path.join(historyDir(kh), opId + '.json'); }
  function resultEvidencePath(kh, sha) { return path.join(historyDir(kh), 'by-result', sha256(sha) + '.json'); }

  async function historicalResult(kh, sha) {
    if (!sha) return null;
    const text = await storage.read(resultEvidencePath(kh, sha));
    if (text === null) return null;
    const record = JSON.parse(text);
    if (record.resultSha !== sha || typeof record.opId !== 'string') {
      throw ledgerError('RELAY_PATH_QUARANTINED', 'Archived result evidence is inconsistent');
    }
    return record;
  }

  async function quarantineCorrupt(dir, name, reason) {
    const kh = dir.split(/[\\/]/)[1] ?? 'unknown';
    const target = path.join('corrupt', `${kh}--${name}--${crypto.randomBytes(4).toString('hex')}`);
    try {
      await storage.move(path.join(dir, name), target);
      log(`[relay-ledger] corrupt record quarantined: ${dir}/${name} (${reason})`);
    } catch (error) {
      log(`[relay-ledger] could not quarantine corrupt record ${dir}/${name}: ${error.message}`);
    }
  }

  async function corruptState(kh) {
    const names = await storage.list('corrupt');
    const own = names.filter((name) => name.startsWith(`${kh}--`));
    const scope = names.filter((name) => name.startsWith('unknown--') || name.startsWith('ops--'));
    return { own, scope };
  }

  async function readRecords(key) {
    const kh = keyHash(key);
    const dir = opsDir(kh);
    const ops = new Map();
    const attempts = [];
    const attributions = [];
    const notDispatched = new Set();
    const files = new Map();
    const archives = new Map();
    for (const name of await storage.list(dir)) {
      if (name.endsWith('.tmp')) continue;
      const text = await storage.read(path.join(dir, name));
      if (text !== null) {
        files.set(name, text);
        continue;
      }
      // Active records are copied durably to immutable history before removal.
      const opId = name.split('.')[0];
      if (!archives.has(opId)) {
        const archived = await storage.read(archivePath(kh, opId));
        if (archived === null) {
          throw ledgerError('RELAY_PATH_QUARANTINED', 'An active record disappeared without archived evidence');
        }
        const bundle = JSON.parse(archived);
        if (bundle.opId !== opId || bundle.key !== key || !Array.isArray(bundle.parts)) {
          throw ledgerError('RELAY_PATH_QUARANTINED', 'Archived operation identity is inconsistent');
        }
        archives.set(opId, bundle);
        for (const [partName, partText] of bundle.parts) files.set(partName, partText);
      }
    }
    for (const [name, text] of files) {
      let record;
      try {
        record = JSON.parse(text);
      } catch {
        await quarantineCorrupt(dir, name, 'unparsable');
        continue;
      }
      if (!record || typeof record !== 'object' || typeof record.op_id !== 'string') {
        await quarantineCorrupt(dir, name, 'missing op_id');
        continue;
      }
      if (record.kind === 'write_ahead') {
        const valid = record.key === key && typeof record.method === 'string'
          && 'precondition' in record && 'nonce' in record && typeof record.publication_digest === 'string';
        if (!valid) {
          await quarantineCorrupt(dir, name, 'incomplete write-ahead');
          continue;
        }
        ops.set(record.op_id, { ...record, file: name });
      } else if (record.kind === 'attempt') {
        attempts.push(record);
      } else if (record.kind === 'attribution') {
        attributions.push(record);
      } else if (record.kind === 'not_dispatched') {
        notDispatched.add(record.op_id);
      } else {
        await quarantineCorrupt(dir, name, 'unknown record kind');
      }
    }
    return { kh, ops, attempts, attributions, notDispatched, files };
  }

  /**
   * Pure derivation of history / fence / path state from durable records (§18.2).
   */
  async function analyze(key) {
    const { kh, ops, attempts, attributions, notDispatched, files } = await readRecords(key);
    const views = new Map();
    for (const op of ops.values()) {
      views.set(op.op_id, {
        op,
        history: notDispatched.has(op.op_id) ? 'not_dispatched' : 'unknown',
        resultSha: null,
        evidence: [],
        fence: 'unfenced',
        fenceBasis: null,
      });
    }
    for (const attempt of attempts) {
      const view = views.get(attempt.op_id);
      if (!view) continue;
      view.evidence.push(attempt.evidence);
      if (attempt.evidence === 'response_2xx') {
        view.history = 'applied_confirmed';
        view.resultSha = attempt.result_sha ?? view.resultSha;
      } else if (attempt.evidence === 'response_rejected' && view.history !== 'applied_confirmed') {
        view.history = 'rejected_confirmed';
      } else if (attempt.evidence === 'not_dispatched' && view.history === 'unknown' && view.evidence.length === 1) {
        view.history = 'not_dispatched';
      }
    }
    for (const attribution of attributions) {
      const view = views.get(attribution.op_id);
      if (!view || view.history === 'applied_confirmed') continue;
      view.history = 'applied_attributed';
      view.resultSha = attribution.observed_sha ?? view.resultSha;
    }
    // A SHA is non-recurring only if it is the confirmed or attributed result of a
    // nonce-bearing Node write: those bytes are never produced again (§18.2).
    const nonRecurring = new Set();
    for (const view of views.values()) {
      if (APPLIED.has(view.history) && view.resultSha && view.op.nonce) nonRecurring.add(view.resultSha);
    }
    const applied = [...views.values()].filter((view) => APPLIED.has(view.history));
    for (const view of views.values()) {
      if (view.history !== 'unknown') {
        view.fence = 'fenced';
        view.fenceBasis = view.history;
        continue;
      }
      const base = view.op.precondition;
      const archivedBase = base && !nonRecurring.has(base) ? await historicalResult(kh, base) : null;
      const recurring = base === null || (!nonRecurring.has(base) && !archivedBase?.nonce);
      const sameBase = applied.find((other) => other !== view && other.op.precondition === base);
      const later = applied.find((other) => other !== view
        && Array.isArray(other.op.known_ops) && other.op.known_ops.includes(view.op.op_id));
      if (sameBase) {
        view.fence = recurring ? 'dormant' : 'fenced';
        view.history = recurring ? 'not_applied_before_supersession' : 'never_applied_proven';
        view.fenceBasis = { rule: 'F-S', by: sameBase.op.op_id };
      } else if (later) {
        view.fence = recurring ? 'dormant' : 'fenced';
        view.fenceBasis = { rule: 'F-S-causal', by: later.op.op_id };
      } else if (view.op.method === 'DELETE') {
        // §18.2: an inbox DELETE can apply only to bytes identical to a command that is
        // terminal in the Node journal and consumed in the engine journal.
        view.fence = 'dormant';
        view.fenceBasis = { rule: 'harmless_if_applied' };
      }
    }
    const unfenced = [...views.values()].filter((view) => view.fence === 'unfenced');
    const corrupt = await corruptState(kh);
    let pathState = unfenced.length ? 'pending' : 'clear';
    const reasons = [];
    if (corrupt.own.length) reasons.push('corrupt_record');
    if (corrupt.scope.length) reasons.push('corrupt_record_unidentified_scope');
    if (unfenced.length >= QUARANTINE_UNFENCED_THRESHOLD) reasons.push('unresolved_mutation_limit');
    const retained = views.size;
    if (retained >= HARD_RECORD_LIMIT) reasons.push('ledger_capacity');
    if (reasons.length) pathState = 'quarantined';
    return { key, kh, views, unfenced, pathState, reasons, corrupt, files };
  }

  async function highWater(key, stream, analysis = null) {
    analysis ??= await analyze(key);
    let best = null;
    for (const name of await storage.list(hwDir(analysis.kh))) {
      const text = await storage.read(path.join(hwDir(analysis.kh), name));
      if (text === null) continue;
      let marker;
      try { marker = JSON.parse(text); } catch {
        await quarantineCorrupt(hwDir(analysis.kh), name, 'unparsable high-water');
        continue;
      }
      if (marker.stream === stream && (best === null || compareOrder(marker.order, best) > 0)) best = marker.order;
    }
    for (const view of analysis.views.values()) {
      const identity = view.op.identity;
      if (!identity || identity.stream !== stream || !POSSIBLY_APPLIED.has(view.history)) continue;
      if (best === null || compareOrder(identity.order, best) > 0) best = identity.order;
    }
    return best;
  }

  async function writeHighWater(key, identity) {
    if (!identity) return;
    const kh = keyHash(key);
    const order = identity.order.map((part) => String(part).padStart(16, '0')).join('_');
    const name = `${sha256(identity.stream).slice(0, 12)}-${order}.json`;
    await storage.createExclusive(path.join(hwDir(kh), name), `${JSON.stringify({
      schema: LEDGER_SCHEMA, stream: identity.stream, order: identity.order, tag: identity.tag ?? null, at: now(),
    })}\n`);
  }

  /**
   * Freshness check (§7, §18.6). Returns null when eligible, or an error to throw.
   */
  async function checkFreshness(key, identity, analysis, remoteIdentity) {
    if (!identity) return null;
    const hw = await highWater(key, identity.stream, analysis);
    if (hw !== null && compareOrder(identity.order, hw) < 0) {
      return ledgerError('STALE_PUBLICATION', `Publication for ${key} is older than its durable high-water`, {
        identity, highWater: hw,
      });
    }
    if (remoteIdentity && remoteIdentity.stream === identity.stream
        && compareOrder(remoteIdentity.order, identity.order) > 0) {
      return ledgerError('REMOTE_NEWER', `Remote ${key} carries a newer publication`, {
        identity, remoteIdentity,
      });
    }
    return null;
  }

  /**
   * Record attribution: the remote document carries an op's unique nonce, so that op applied.
   * Valid even for stale reads: content can only be observed if it was written (§18.2).
   */
  async function observeRemote(key, remote, analysis = null) {
    if (!remote?.sha || typeof remote.text !== 'string') return null;
    const nonce = readNonce(remote.text);
    if (!nonce) return null;
    analysis ??= await analyze(key);
    for (const view of analysis.views.values()) {
      if (view.op.nonce === nonce && view.history !== 'applied_confirmed' && view.history !== 'applied_attributed') {
        await storage.writeDurable(path.join(opsDir(analysis.kh), `${view.op.op_id}.r-${crypto.randomBytes(6).toString('hex')}.json`),
          `${JSON.stringify({ schema: LEDGER_SCHEMA, kind: 'attribution', op_id: view.op.op_id, observed_sha: remote.sha, at: now() })}\n`);
        return view.op.op_id;
      }
    }
    return null;
  }

  /**
   * Prepares a mutation: checks quarantine and freshness, then persists the write-ahead
   * record durably. Throws (nothing dispatched) if any step fails.
   */
  async function begin({ key, path: contentPath, method, precondition, serialized, identity = null, remoteIdentity = null }, analysis = null) {
    analysis ??= await analyze(key);
    if (analysis.pathState === 'quarantined') {
      throw ledgerError('RELAY_PATH_QUARANTINED', `Relay path ${key} is quarantined (${analysis.reasons.join(', ')})`, {
        key, reasons: analysis.reasons, unresolved_ops: analysis.unfenced.map((view) => view.op.op_id),
      });
    }
    const stale = await checkFreshness(key, identity, analysis, remoteIdentity);
    if (stale) throw stale;
    const opId = `${now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      schema: LEDGER_SCHEMA,
      kind: 'write_ahead',
      op_id: opId,
      key,
      path: contentPath,
      method,
      precondition: precondition ?? null,
      body_sha256: serialized === undefined ? null : sha256(serialized),
      publication_digest: serialized === undefined ? sha256(`${method}:${precondition}`) : publicationDigest(serialized),
      nonce: serialized === undefined ? null : readNonce(serialized),
      identity,
      known_ops: [...analysis.views.values()]
        .filter((view) => view.fence !== 'fenced')
        .map((view) => view.op.op_id),
      owner,
      created_at: now(),
    };
    try {
      await storage.writeDurable(path.join(opsDir(analysis.kh), `${opId}.wa.json`), `${JSON.stringify(record)}\n`);
    } catch (cause) {
      throw ledgerError('RELAY_LEDGER_WRITE_FAILED', `Write-ahead record for ${key} could not be persisted`, { cause });
    }
    return {
      opId,
      key,
      record,
      /** Recheck failed after write-ahead: record that nothing was dispatched. */
      async abandon(reason) {
        try {
          await storage.writeDurable(path.join(opsDir(analysis.kh), `${opId}.n.json`),
            `${JSON.stringify({ schema: LEDGER_SCHEMA, kind: 'not_dispatched', op_id: opId, reason, at: now() })}\n`);
        } catch (error) {
          log(`[relay-ledger] not-dispatched record for ${opId} failed: ${error.message}`);
        }
      },
      /** Persist outcome evidence. Authority-free: an expired continuation still records it (§18.3 step 3). */
      async record(evidence, fields = {}) {
        await storage.writeDurable(path.join(opsDir(analysis.kh), `${opId}.a-${crypto.randomBytes(6).toString('hex')}.json`),
          `${JSON.stringify({
            schema: LEDGER_SCHEMA,
            kind: 'attempt',
            op_id: opId,
            evidence,
            http_status: fields.httpStatus ?? null,
            result_sha: fields.resultSha ?? null,
            expired: Boolean(fields.expired),
            error_code: fields.errorCode ?? null,
            at: now(),
          })}\n`);
        
      },
    };
  }

  /**
   * Retention (§8.2, RD-6): only fenced records that no retained record depends on are
   * pruned, oldest first, beyond the soft limits. High-water markers are never pruned.
   */
  async function prune(key, { force = false, maxArchives = Infinity } = {}) {
    const analysis = await analyze(key);
    const views = [...analysis.views.values()];
    // Retained: every op that is not fenced (unresolved or dormant), plus the records its
    // fence state depends on: the op that superseded it, and the applied op whose result is
    // its precondition (proof that the precondition cannot recur). Applied ops are fenced by
    // their own evidence, so no further dependency is needed.
    const open = views.filter((view) => view.fence !== 'fenced');
    const keep = new Set(open.map((view) => view.op.op_id));
    for (const view of open) {
      for (const other of views) {
        const basis = (view.fenceBasis && view.fenceBasis.by === other.op.op_id)
          || (other.resultSha && other.resultSha === view.op.precondition);
        if (basis) keep.add(other.op.op_id);
      }
    }
    const candidates = views
      .filter((view) => !keep.has(view.op.op_id) &&
        (APPLIED.has(view.history) || view.history === 'rejected_confirmed' || view.history === 'not_dispatched'))
      .sort((a, b) => a.op.created_at - b.op.created_at);
    const excess = Math.max(0, views.length - SOFT_RECORD_LIMIT);
    let removed = 0;
    const gone = new Set();
    const dependsOn = (dependent, basis) => (dependent.fenceBasis && dependent.fenceBasis.by === basis.op.op_id)
      || (dependent.history !== 'applied_confirmed' && dependent.history !== 'applied_attributed'
        && basis.resultSha && basis.resultSha === dependent.op.precondition);
    for (const [index, view] of candidates.entries()) {
      if (removed >= maxArchives) break;
      const old = now() - view.op.created_at > SOFT_RETENTION_MS;
      if (!force && !old && index >= excess) break;
      // Never remove a record that a still-retained record's fence depends on (§18.3 step 6).
      if (views.some((other) => other !== view && !gone.has(other.op.op_id) && dependsOn(other, view))) continue;
      gone.add(view.op.op_id);
      if (view.op.identity && POSSIBLY_APPLIED.has(view.history)) await writeHighWater(key, view.op.identity);
      const prefix = view.op.op_id + '.';
      const parts = [...analysis.files].filter(([name]) => name.startsWith(prefix));
      if (!parts.some(([name]) => name === view.op.op_id + '.wa.json')) continue;
      const bundle = { key, opId: view.op.op_id, parts };
      const bundlePath = archivePath(analysis.kh, view.op.op_id);
      const bundleText = JSON.stringify(bundle);
      if (!await storage.createExclusive(bundlePath, bundleText) && await storage.read(bundlePath) !== bundleText) continue;
      if (view.resultSha && APPLIED.has(view.history)) {
        const evidence = { resultSha: view.resultSha, opId: view.op.op_id, nonce: view.op.nonce };
        await storage.createExclusive(resultEvidencePath(analysis.kh, view.resultSha), JSON.stringify(evidence));
      }
      // A durable marker keeps lineage conservative even when every active op is archived.
      await storage.createExclusive(path.join(historyDir(analysis.kh), 'lineage'), key);
      // The write-ahead is removed last. If another reader saw an older listing it can
      // recover the complete bundle even if one of the evidence records disappeared.
      for (const [name] of parts.filter(([name]) => !name.endsWith('.wa.json'))) {
        await storage.remove(path.join(opsDir(analysis.kh), name));
      }
      await storage.remove(path.join(opsDir(analysis.kh), view.op.op_id + '.wa.json'));
      removed += 1;
    }
    return { removed, retained: views.length - removed };
  }

  // -------------------------------------------------------------------------------------
  // Observation registry: a cross-process, durable, monotonic order of first observation
  // (§7.2 as refined in the completion report). Used to order publications whose source
  // identity has no reliable sequence of its own (snapshot ids after a save reload, AAR
  // report ids, terrain query ids, command ids).
  // -------------------------------------------------------------------------------------

  function observationName(stream, id) {
    return path.join('observed', sha256(stream).slice(0, 12), `${sha256(String(id)).slice(0, 32)}.json`);
  }

  async function lookupObservation(stream, id) {
    if (id === undefined || id === null) return null;
    const text = await storage.read(observationName(stream, id));
    if (text === null) return null;
    try {
      const value = JSON.parse(text);
      return Number.isInteger(value.seq) ? value.seq : null;
    } catch {
      return null;
    }
  }

  async function allocateSequence(stream) {
    const dir = path.join('sequence', sha256(stream).slice(0, 12));
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const used = (await storage.list(dir)).map((name) => Number.parseInt(name, 10)).filter(Number.isInteger);
      const next = (used.length ? Math.max(...used) : 0) + 1;
      if (await storage.createExclusive(path.join(dir, String(next).padStart(12, '0')), `${now()}\n`)) {
        for (const value of used) {
          if (value < next - 8) await storage.remove(path.join(dir, String(value).padStart(12, '0')));
        }
        return next;
      }
    }
    throw ledgerError('RELAY_LEDGER_WRITE_FAILED', `Could not allocate an observation sequence for ${stream}`);
  }

  function observe(stream, id) {
    return runForKey('observation:' + stream, () => observeInOrder(stream, id));
  }

  async function observeInOrder(stream, id) {
    const existing = await lookupObservation(stream, id);
    if (existing !== null) return existing;
    const seq = await allocateSequence(stream);
    const created = await storage.createExclusive(observationName(stream, id),
      `${JSON.stringify({ schema: LEDGER_SCHEMA, stream, id: String(id), seq, at: now() })}\n`);
    if (created) return seq;
    const concurrent = await lookupObservation(stream, id);
    if (concurrent === null) throw ledgerError('RELAY_LEDGER_WRITE_FAILED', 'Observation cannot be verified');
    return concurrent;
  }

  async function status() {
    const keys = [];
    for (const kh of await storage.list('ops')) {
      const names = (await storage.list(opsDir(kh))).filter((name) => name.endsWith('.wa.json'));
      const first = names.length ? await storage.read(path.join(opsDir(kh), names[0])) : null;
      let key = null;
      try { key = first ? JSON.parse(first).key : null; } catch { key = null; }
      if (!key) {
        keys.push({ kh, key: null, records: names.length, pathState: 'unknown' });
        continue;
      }
      const analysis = await analyze(key);
      const counts = {};
      let oldestUnresolved = null;
      for (const view of analysis.views.values()) {
        counts[view.fence] = (counts[view.fence] ?? 0) + 1;
        if (view.fence !== 'fenced' && (oldestUnresolved === null || view.op.created_at < oldestUnresolved)) {
          oldestUnresolved = view.op.created_at;
        }
      }
      keys.push({
        kh,
        key,
        records: analysis.views.size,
        pathState: analysis.pathState,
        reasons: analysis.reasons,
        fences: counts,
        oldest_unresolved_at: oldestUnresolved,
        unresolved: analysis.unfenced.map((view) => ({
          op_id: view.op.op_id, method: view.op.method, precondition: view.op.precondition,
          evidence: view.evidence, created_at: view.op.created_at,
        })),
        dormant: [...analysis.views.values()].filter((view) => view.fence === 'dormant').map((view) => ({
          op_id: view.op.op_id, basis: view.fenceBasis, history: view.history,
        })),
      });
    }
    return { schema: LEDGER_SCHEMA, storage: storage.kind, root: storage.root ?? null, keys, corrupt: await storage.list('corrupt') };
  }

  return {
    storage,
    runForKey,
    analyze,
    begin,
    observeRemote,
    highWater,
    checkFreshness,
    prune,
    observe,
    lookupObservation,
    status,
    hasUnresolved: async (key) => (await analyze(key)).unfenced.length > 0,
    /** True when the ledger holds any write of ours for `key` (a lineage to compare remote content against). */
    hasLineage: async (key, analysis = null) => (analysis ?? await analyze(key)).views.size > 0 ||
      (await storage.read(path.join(historyDir(keyHash(key)), 'lineage'))) === key,
    /** True when `sha` is the confirmed or attributed result of one of our writes to `key`. */
    async explains(key, sha, analysis = null) {
      if (!sha) return false;
      for (const view of (analysis ?? await analyze(key)).views.values()) {
        if (APPLIED.has(view.history) && view.resultSha === sha) return true;
      }
      return Boolean(await historicalResult(keyHash(key), sha));
    },
  };
}

function newWriteNonce() {
  return crypto.randomBytes(16).toString('hex');
}

module.exports = {
  HARD_RECORD_LIMIT,
  NONCE_FIELD,
  QUARANTINE_UNFENCED_THRESHOLD,
  SOFT_RECORD_LIMIT,
  SOFT_RETENTION_MS,
  compareOrder,
  createFsStorage,
  createMemoryStorage,
  createRelayWriteLedger,
  keyHash,
  newWriteNonce,
  publicationDigest,
};
