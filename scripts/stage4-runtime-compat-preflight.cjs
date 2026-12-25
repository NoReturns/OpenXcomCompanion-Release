'use strict';

const fs = require('node:fs');
const { stat } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { parseArgs } = require('node:util');

const log = 'tactical-command-claims.log';
const witness = 'tactical-command-claims.witness';
const anchor = 'tactical-command-claims.anchor';
const transfer = 'tactical-command-claims.rollback-export.json';

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function verifyRuntimeCompatibility({ relayDir, runtimePath, expectedSha256, format }) {
  if (!relayDir || !runtimePath || !/^[a-f0-9]{64}$/i.test(expectedSha256 || '') ||
      (format !== 'legacy' && format !== 'claim-log')) {
    throw new Error('A relay directory, reviewed runtime path, SHA-256 pin and target format are required.');
  }
  const directory = await stat(relayDir);
  if (!directory.isDirectory()) return { ok: false, reason: 'relay_directory_required' };

  const [hasLog, hasWitness, hasAnchor, hasTransition] = await Promise.all(
    [log, witness, anchor, transfer].map((name) => exists(join(relayDir, name))),
  );
  if (hasTransition) return { ok: false, reason: 'format_transition_requires_review' };
  if (format === 'legacy' && (hasLog || hasWitness || hasAnchor)) {
    return { ok: false, reason: 'legacy_runtime_cannot_own_claim_history' };
  }
  if (format === 'claim-log' && (hasLog !== hasWitness || (hasAnchor && !hasLog))) {
    return { ok: false, reason: 'claim_history_requires_recovery' };
  }

  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(runtimePath)) hash.update(chunk);
  const actualSha256 = hash.digest('hex');
  return actualSha256 === expectedSha256.toLowerCase()
    ? { ok: true, format, sha256: actualSha256 }
    : { ok: false, reason: 'runtime_pin_mismatch', sha256: actualSha256 };
}

async function main() {
  try {
    const { values } = parseArgs({
      options: {
        check: { type: 'boolean' },
        'relay-dir': { type: 'string' },
        runtime: { type: 'string' },
        'expected-sha256': { type: 'string' },
        'target-format': { type: 'string' },
      },
    });
    if (!values.check) throw new Error('Use --check with the reviewed runtime pin and format.');
    const result = await verifyRuntimeCompatibility({
      relayDir: values['relay-dir'],
      runtimePath: values.runtime,
      expectedSha256: values['expected-sha256'],
      format: values['target-format'],
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, reason: 'preflight_failed', message: error.message })}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { verifyRuntimeCompatibility };
