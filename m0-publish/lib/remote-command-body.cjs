'use strict';

/**
 * AUD-001 (ASTER-COMPANION-REMEDIATION-P0 Stage 2): structural classification of the remote
 * inbox body (m0/tactical-command.json) before any command property is read.
 *
 * A body is a command candidate only when it is valid JSON, a plain object (not null, an array
 * or a primitive), and carries a command_id that matches the command schema's id pattern. Every
 * other body is malformed: it is never delivered, and it is keyed in the journal by an id derived
 * from its own content (the remote blob SHA), so
 *   - each distinct malformed body is rejected once and retired once, SHA-conditionally;
 *   - a replacement body (different SHA) gets its own decision and is never deleted by the
 *     recovery of the body it replaced;
 *   - a malformed body can never reuse or overwrite another command's journal record.
 * Candidates still go through parseTacticalCommand and snapshot validation as before.
 */

const crypto = require('node:crypto');
const { COMMAND_ID_PATTERN } = require('./tactical-command.cjs');

const MALFORMED_ID_PREFIX = 'malformed-';
const MALFORMED_REJECT_CODE = 'MALFORMED_JSON';
const MALFORMED_SESSION_ID = '0'.repeat(32);

const MALFORMED_PUBLIC_REASONS = Object.freeze({
  invalid_json: 'Remote command JSON is invalid.',
  not_an_object: 'Remote command must be a JSON object.',
  invalid_command_id: 'Remote command has no valid command_id.',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Journal/result id for a malformed body: derived from its blob SHA (or its content). */
function malformedRemoteCommandId(remote) {
  const sha = remote && typeof remote.sha === 'string' ? remote.sha.toLowerCase() : '';
  const digest = /^[0-9a-f]{40,64}$/.test(sha)
    ? sha.slice(0, 40)
    : crypto.createHash('sha256').update(String(remote && remote.text != null ? remote.text : '')).digest('hex').slice(0, 40);
  return `${MALFORMED_ID_PREFIX}${digest}`;
}

function isMalformedRemoteCommandId(commandId) {
  return typeof commandId === 'string' && commandId.startsWith(MALFORMED_ID_PREFIX);
}

/**
 * @param {{ text?: string, sha?: string } | null} remote
 * @returns {{ kind: 'empty' }
 *   | { kind: 'command', command: object }
 *   | { kind: 'malformed', reason: string, publicReason: string, syntheticId: string, valueType: string }}
 */
function classifyRemoteCommandBody(remote) {
  if (!remote || typeof remote.text !== 'string' || remote.text.length === 0) {
    return { kind: 'empty' };
  }
  const malformed = (reason, valueType) => ({
    kind: 'malformed',
    reason,
    publicReason: MALFORMED_PUBLIC_REASONS[reason],
    syntheticId: malformedRemoteCommandId(remote),
    valueType,
  });
  let value;
  try {
    value = JSON.parse(remote.text);
  } catch {
    return malformed('invalid_json', 'invalid');
  }
  if (!isPlainObject(value)) {
    return malformed('not_an_object', value === null ? 'null' : (Array.isArray(value) ? 'array' : typeof value));
  }
  if (typeof value.command_id !== 'string' || !COMMAND_ID_PATTERN.test(value.command_id)
    || isMalformedRemoteCommandId(value.command_id)) {
    return malformed('invalid_command_id', 'object');
  }
  return { kind: 'command', command: value };
}

/**
 * Value used for retirement decisions: the parsed command for a candidate, or a stand-in that
 * carries the content-derived id for a malformed body (so replacement detection compares ids
 * and SHAs exactly as for real commands). Null when the inbox is empty.
 */
function remoteCommandValueForRetirement(remote) {
  const body = classifyRemoteCommandBody(remote);
  if (body.kind === 'command') return body.command;
  if (body.kind === 'malformed') return { command_id: body.syntheticId, __malformed: body.reason };
  return null;
}

/** Stand-in command for the REJECTED result of a malformed body. */
function malformedRejectBaseCommand(body) {
  return {
    command_id: body.syntheticId,
    command_type: 'MOVE',
    session_id: MALFORMED_SESSION_ID,
    turn: 1,
  };
}

module.exports = {
  MALFORMED_ID_PREFIX,
  MALFORMED_REJECT_CODE,
  MALFORMED_PUBLIC_REASONS,
  classifyRemoteCommandBody,
  malformedRemoteCommandId,
  isMalformedRemoteCommandId,
  remoteCommandValueForRetirement,
  malformedRejectBaseCommand,
};
