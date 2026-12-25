'use strict';

const HTTP_LINE = /^HTTP\/[1-9]\d*(?:\.\d+)? ([1-5]\d{2})(?: [^\r\n]*)?\r?(?:\n|$)/;

function readStatusLine(text) {
  const match = String(text ?? '').match(HTTP_LINE);
  return match ? Number(match[1]) : null;
}

function httpStatusFromError(error) {
  const outputStatus = readStatusLine(error?.stdout);
  if (outputStatus !== null) return outputStatus;
  const stderr = String(error?.stderr ?? '').trim();
  const diagnostic = stderr.match(/^gh: [^\r\n]+ \(HTTP ([1-5]\d{2})\)$/m);
  return diagnostic ? Number(diagnostic[1]) : readStatusLine(stderr);
}

/**
 * Stage 4 R01 outcome evidence for a remote call:
 *   not_dispatched     - nothing left the process
 *   response_2xx       - a complete success response was received (possibly late)
 *   response_rejected  - a 4xx response was received; the request did not apply
 *   dispatched_unknown - the request may have left the process and no complete
 *                        response was received (timeout, cancel, reset, 5xx, truncated)
 */
function evidenceFromStatus(dispatched, httpStatus) {
  if (!dispatched) return 'not_dispatched';
  if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus < 500) return 'response_rejected';
  return 'dispatched_unknown';
}

function splitIncludeOutput(text) {
  const separator = text.includes('\r\n\r\n') ? '\r\n\r\n' : '\n\n';
  const at = text.indexOf(separator);
  return at < 0 ? { headerText: '', body: text } : { headerText: text.slice(0, at), body: text.slice(at + separator.length) };
}

/**
 * Derives evidence for OPERATION_EXPIRED_AFTER_RESPONSE from the late transport result:
 * gh --include stdout, or an injected response object (which stands for a 2xx).
 */
function annotateExpiredResponse(error) {
  if (error.remoteEvidence) return error;
  const late = error.lateResult;
  if (late !== undefined && typeof late !== 'string') {
    return Object.assign(error, { remoteEvidence: 'response_2xx', httpStatus: error.httpStatus ?? null, response: late });
  }
  const { headerText, body } = splitIncludeOutput(String(late ?? ''));
  const status = readStatusLine(headerText);
  let response = null;
  let complete = status === 204 || (status !== null && status >= 200 && status < 300 && !body.trim());
  if (status !== null && status >= 200 && status < 300 && body.trim()) {
    try { response = JSON.parse(body); complete = true; } catch { complete = false; }
  }
  let remoteEvidence = 'dispatched_unknown';
  if (complete && status >= 200 && status < 300) remoteEvidence = 'response_2xx';
  else if (status !== null && status >= 400 && status < 500) remoteEvidence = 'response_rejected';
  return Object.assign(error, { remoteEvidence, httpStatus: status, response });
}

function classifyGhError(error, { method, shaConditional = false } = {}) {
  if (error.code === 'OPERATION_EXPIRED_AFTER_RESPONSE') return annotateExpiredResponse(error);
  if (error.httpStatus !== undefined || [
    'TRANSPORT_CLOSED', 'DEADLINE_EXHAUSTED', 'GATE_LOCK_TIMEOUT',
    'COMPANION_TEST_REAL_GITHUB_REFUSED', 'RATE_LIMIT', 'NOT_FOUND', 'SHA_CONFLICT',
    'AUTH_FAILED', 'VALIDATION_FAILED', 'OPERATION_REPLACED', 'RETRIEVE_PENDING',
  ].includes(error.code)) return error;
  const httpStatus = httpStatusFromError(error);
  const response = `${String(error.stdout ?? '')}\n${String(error.stderr ?? '')}`;
  const rateLimited = httpStatus === 429 || (httpStatus === 403 &&
    /^(?:retry-after:\s*\d+|x-ratelimit-remaining:\s*0)\s*$|\b(?:secondary |api )?rate limit exceeded\b/im.test(response));
  const shaMismatch = shaConditional && httpStatus === 422 &&
    /\b(?:sha (?:does not match|mismatch)|does not match the (?:expected|current) sha)\b/i.test(response);
  let code = 'NETWORK_FAILED';
  if (rateLimited) code = 'RATE_LIMIT';
  else if (httpStatus === 401 || httpStatus === 403) code = 'AUTH_FAILED';
  else if (httpStatus === 404) code = 'NOT_FOUND';
  else if (httpStatus === 409 || shaMismatch) code = 'SHA_CONFLICT';
  else if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) code = 'VALIDATION_FAILED';
  const dispatched = error.dispatched ?? !['ENOENT', 'EACCES'].includes(error.code);
  return Object.assign(new Error(code === 'NETWORK_FAILED' ? 'GitHub API transport failed.' : `GitHub API ${code.toLowerCase()}.`), {
    code,
    httpStatus,
    dispatched,
    ambiguous: dispatched && method !== 'GET' && code === 'NETWORK_FAILED',
    remoteEvidence: evidenceFromStatus(dispatched, httpStatus),
    reason: error.reason ?? (httpStatus >= 500 ? 'server_error' : undefined),
    stdout: error.stdout,
    stderr: error.stderr,
    cause: error,
  });
}

function remoteEvidenceOf(error) {
  if (!error) return 'not_dispatched';
  if (error.remoteEvidence) return error.remoteEvidence;
  if (error.code === 'OPERATION_EXPIRED_AFTER_RESPONSE') return annotateExpiredResponse(error).remoteEvidence;
  return evidenceFromStatus(Boolean(error.dispatched), error.httpStatus ?? httpStatusFromError(error));
}


const REMOTE_OUTCOME_BY_EVIDENCE = {
  not_dispatched: 'not_dispatched',
  response_rejected: 'not_applied',
  response_2xx: 'applied',
  dispatched_unknown: 'uncertain',
};

/**
 * Stage 4 D6: additive request-status evidence for a failed operation whose last remote
 * mutation left the process. Empty when the error carries no mutation evidence.
 */
function remoteOutcomeFields(error) {
  if (!error?.ledgerOpId && !error?.remoteEvidence) return {};
  const evidence = remoteEvidenceOf(error);
  return {
    remote_outcome: REMOTE_OUTCOME_BY_EVIDENCE[evidence] ?? 'uncertain',
    remote_outcome_source: error.code === 'OPERATION_EXPIRED_AFTER_RESPONSE' ? 'late_response' : 'transport_evidence',
    ...(error.ledgerOpId ? { remote_outcome_op: error.ledgerOpId } : {}),
  };
}

module.exports = {
  REMOTE_OUTCOME_BY_EVIDENCE,
  remoteOutcomeFields,
  annotateExpiredResponse,
  classifyGhError,
  evidenceFromStatus,
  httpStatusFromError,
  readStatusLine,
  remoteEvidenceOf,
};
