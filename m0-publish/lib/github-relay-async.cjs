'use strict';

const { classifyGhError, readStatusLine } = require('./github-http-response.cjs');
const { assertOperationCurrent, currentOperation, resolveGhExecutable } = require('./github-transport.cjs');
const { parseGhApiIncludeStdout } = require('./github-quota-telemetry.cjs');

function createGhApiExecAsync(options) {
  const { dispatcher, execFileSync, quotaTelemetryStore, apiCallLog } = options;
  const base = async (method, apiPath, body) => {
    const args = ['api', '--method', method, apiPath, '-H', 'Accept: application/vnd.github+json', '--include'];
    if (body !== undefined) args.push('--input', '-');
    const input = body === undefined ? undefined : JSON.stringify(body);
    const log = currentOperation()?.apiCallLog ?? apiCallLog;
    try {
      const stdout = await dispatcher.run({
        resolveExecutable: resolveGhExecutable,
        step: `${method} ${apiPath}`,
        args,
        input,
        injected: execFileSync && (() => execFileSync('gh', args, {
          encoding: 'utf8', input, maxBuffer: 1024 * 1024, windowsHide: process.platform === 'win32',
        })),
      });
      const parsed = parseGhApiIncludeStdout(stdout);
      const status = readStatusLine(parsed.headerText);
      if (!execFileSync && (status === null || status < 200 || status >= 300 ||
          (!parsed.body.trim() && status !== 204))) {
        throw Object.assign(new Error('Invalid GitHub HTTP response'), { stdout, dispatched: true });
      }
      const response = parsed.body.trim() ? JSON.parse(parsed.body) : null;
      log?.record(method, apiPath, { http_status: status, outcome: 'response' });
      quotaTelemetryStore?.recordFromHeaders(parsed.headers, { method, apiPath, now: options.now?.() });
      return response;
    } catch (error) {
      const normalized = classifyGhError(error, { method, shaConditional: Boolean(body?.sha) });
      if (normalized.dispatched) {
        log?.record(method, apiPath, { http_status: normalized.httpStatus, outcome: 'error' });
      }
      quotaTelemetryStore?.recordFromGhError(normalized, options.now?.());
      throw normalized;
    }
  };
  return options.rateLimitGate?.wrapGhApiExecAsync?.(base) ?? base;
}

function checkGhAuthReadinessAsync(dispatcher, args) {
  return dispatcher.run({ resolveExecutable: resolveGhExecutable, args, timeoutCap: 5000, step: 'gh auth status' })
    .then(() => true, (error) => {
      if (error.code !== 'NETWORK_FAILED') throw error;
      assertOperationCurrent();
      return false;
    });
}

module.exports = { createGhApiExecAsync, checkGhAuthReadinessAsync };
