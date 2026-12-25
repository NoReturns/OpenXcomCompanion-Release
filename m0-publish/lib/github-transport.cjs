'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const isolation = require('./test-isolation-guard.cjs');

isolation.ensureInstalled();
const { spawn } = require('node:child_process');

const PER_CALL_TIMEOUT_MS = 8_000;
const MIN_CALL_START_MS = 2_000;
const CLEANUP_GRACE_MS = 1_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const operationScope = new AsyncLocalStorage();

function transportError(code, message, fields = {}) {
  return Object.assign(new Error(message), { code, dispatched: false, ambiguous: false, ...fields });
}

function createOperationBudget({ kind, deadlineMs, now = () => performance.now(), validate = () => {} }) {
  const controller = new AbortController();
  const startedMono = now();
  const deadlineMono = startedMono + deadlineMs;
  const deadlineError = () => transportError('DEADLINE_EXHAUSTED', `${kind} deadline expired`);
  const timer = setTimeout(() => controller.abort(deadlineError()), deadlineMs);
  timer.unref();
  const budget = {
    id: randomUUID(),
    kind,
    startedMono,
    deadlineMono,
    wallDeadlineMs: Date.now() + deadlineMs,
    step: 'starting',
    lastProgressMs: Date.now(),
    signal: controller.signal,
    remaining: () => Math.max(0, deadlineMono - now()),
    abort: (reason) => controller.abort(reason),
    close: () => clearTimeout(timer),
    assertCanStart(minimum = MIN_CALL_START_MS) {
      controller.signal.throwIfAborted();
      if (budget.remaining() <= 0 || budget.remaining() < minimum) throw deadlineError();
      validate();
    },
  };
  return budget;
}

/**
 * Stage 4 R01: an operation that expired (deadline, cancellation or loss of authority)
 * after its transport call returned. `expiryCode` is the code the expiry would have had
 * (DEADLINE_EXHAUSTED, OPERATION_REPLACED, ...); `lateResult` is the transport's return
 * value (gh stdout, or the injected response object).
 */
function expiredAfterResponse(budget, result, expiry) {
  return transportError(
    'OPERATION_EXPIRED_AFTER_RESPONSE',
    `${budget.kind} operation expired after the transport returned a response`,
    {
      dispatched: true,
      ambiguous: false,
      expiryCode: expiry?.code ?? 'DEADLINE_EXHAUSTED',
      expiry,
      lateResult: result,
      stdout: typeof result === 'string' ? result : undefined,
    },
  );
}

/** The code an expiry stands for, so authority handling treats late responses like the expiry. */
function authorityCode(error) {
  return error?.code === 'OPERATION_EXPIRED_AFTER_RESPONSE' ? error.expiryCode : error?.code;
}

function currentOperation() {
  return operationScope.getStore();
}

function assertOperationCurrent() {
  currentOperation()?.assertCanStart(0);
}

async function runWatchPoll(watcher, work) {
  if (watcher._transportBudget) return;
  const budget = createOperationBudget({
    kind: 'watch',
    deadlineMs: 20_000,
    validate() {
      if (!watcher.running || watcher.signal?.aborted) {
        throw transportError('OPERATION_REPLACED', 'Relay watcher stopped');
      }
    },
  });
  watcher._transportBudget = budget;
  try {
    await operationScope.run(budget, work);
  } finally {
    watcher._transportBudget = null;
    budget.close();
  }
}

function stopWatchPoll(watcher) {
  watcher._transportBudget?.abort(transportError('OPERATION_REPLACED', 'Relay watcher stopped'));
}

function resolveGhExecutable() {
  isolation.assertRealGhSpawnAllowed('gh', []);
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.resolve(entry.replace(/^"|"$/g, ''), process.platform === 'win32' ? 'gh.exe' : 'gh');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching configured PATH entries.
    }
  }
  throw transportError('NETWORK_FAILED', 'GitHub CLI was not found on PATH');
}

function packagedSupervisor() {
  if (process.arch !== 'x64') {
    throw transportError('TRANSPORT_CLOSED', 'Windows supervised transport requires the x64 relay package');
  }
  const directory = path.join(__dirname, '../native/win32-x64');
  const executable = path.join(directory, 'transport-supervisor.exe');
  let expected;
  let actual;
  try {
    expected = fs.readFileSync(path.join(directory, 'transport-supervisor.sha256'), 'utf8').trim();
    actual = createHash('sha256').update(fs.readFileSync(executable)).digest('hex');
  } catch (cause) {
    throw transportError('TRANSPORT_CLOSED', 'Windows transport supervisor package is unreadable', { cause });
  }
  if (actual !== expected) {
    throw transportError('TRANSPORT_CLOSED', 'Windows transport supervisor integrity check failed');
  }
  return executable;
}

function superviseChild({ executable, args, input, timeout, signal, synthetic }) {
  const windows = process.platform === 'win32';
  const nonce = randomBytes(16).toString('hex');
  const body = Buffer.from(input ?? '');
  if (body.length > MAX_INPUT_BYTES) {
    throw transportError('TRANSPORT_INPUT_TOO_LARGE', 'Transport input exceeds 2 MiB');
  }
  if (synthetic) {
    if (!isolation.isTestIsolationActive() || executable !== process.execPath) {
      throw transportError('TRANSPORT_CLOSED', 'Synthetic transport requires isolated Node');
    }
  } else {
    isolation.assertRealGhSpawnAllowed(executable, args);
  }
  const command = windows ? packagedSupervisor() : executable;
  const commandArgs = windows
    ? [String(process.pid), String(timeout), String(body.length), nonce, executable, ...args]
    : args;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let diagnosticTail = '';
    let terminationError;
    let cleanupTimer;
    let finished = false;
    const timeoutTimer = setTimeout(() => cancel('transport_timeout'), timeout);

    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(cleanupTimer);
      signal?.removeEventListener('abort', onAbort);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(error);
      else resolve(result);
    }

    function cancel(reason) {
      if (terminationError || finished) return;
      terminationError = reason;
      if (windows) child.stdin.end();
      else child.kill('SIGKILL');
      cleanupTimer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(transportError('TRANSPORT_CLOSED', 'Transport termination could not be confirmed', {
          dispatched: Boolean(child.pid),
          ambiguous: Boolean(child.pid),
        }));
      }, CLEANUP_GRACE_MS);
    }

    function onAbort() {
      cancel('transport_cancelled');
    }

    function collect(target, chunk) {
      outputBytes += chunk.length;
      if (outputBytes <= MAX_OUTPUT_BYTES) target.push(chunk);
      else cancel('transport_output_limit');
    }

    child.stdout.on('data', (chunk) => collect(stdout, chunk));
    child.stderr.on('data', (chunk) => {
      diagnosticTail = (diagnosticTail + chunk.toString('utf8')).slice(-256);
      collect(stderr, chunk);
    });
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') cancel('transport_input_failure');
    });
    child.once('error', (error) => {
      if (child.pid) cancel('transport_child_error');
      else if (windows) {
        finish(transportError('TRANSPORT_CLOSED', 'Windows transport supervisor could not start', { cause: error }));
      }
      else finish(transportError('NETWORK_FAILED', error.message));
    });
    child.once('close', (code) => {
      const confirmation = windows && diagnosticTail.match(
        new RegExp(`\\nCOMPANION_JOB_EMPTY ${nonce} (exit|cancelled) (\\d+)\\n$`),
      );
      if (windows && (code !== 0 || !confirmation)) {
        finish(transportError('TRANSPORT_CLOSED', 'Windows job did not confirm zero active processes', {
          dispatched: Boolean(child.pid),
          ambiguous: Boolean(child.pid),
        }));
        return;
      }
      const stderrText = Buffer.concat(stderr).toString('utf8');
      const result = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: confirmation ? stderrText.replace(confirmation[0], '') : stderrText,
        status: windows ? Number(confirmation[2]) : code,
      };
      const reason = terminationError || (confirmation?.[1] === 'cancelled' ? 'transport_cancelled' : null);
      if (reason || result.status !== 0) {
        finish(transportError('NETWORK_FAILED', reason || 'GitHub CLI returned a failure', {
          ...result, reason, dispatched: true, ambiguous: true,
        }));
      } else {
        finish(null, result.stdout);
      }
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (!terminationError) {
      if (windows) child.stdin.write(body);
      else child.stdin.end(body);
    }
  });
}

function createTransportDispatcher({ execute = superviseChild, onClosed = () => {} } = {}) {
  const pending = [];
  let active = false;
  let failure = null;

  function dispatchNext() {
    if (active || !pending.length) return;
    const entry = pending.shift();
    active = true;
    entry.budget.signal.removeEventListener('abort', entry.abortQueued);
    run(entry);
  }

  async function run({ budget, request, resolve, reject }) {
    try {
      if (failure) throw failure;
      budget.assertCanStart();
      const timeout = Math.min(request.timeoutCap ?? PER_CALL_TIMEOUT_MS, Math.floor(budget.remaining()));
      budget.step = request.step ?? 'transport';
      const signal = request.injected ? AbortSignal.any([budget.signal, AbortSignal.timeout(timeout)]) : budget.signal;
      const result = request.injected
        ? await request.injected({ timeout, signal })
        : await execute({ ...request, executable: request.executable ?? request.resolveExecutable?.(), timeout, signal });
      try {
        signal.throwIfAborted();
        budget.assertCanStart(0);
      } catch (expiry) {
        // Stage 4 R01: the request left the process and a response came back. The
        // operation may no longer advance local state, but the response is evidence
        // of what the remote did and must not be reported as undispatched.
        throw expiredAfterResponse(budget, result, expiry);
      }
      budget.lastProgressMs = Date.now();
      resolve(result);
    } catch (error) {
      if (error.code === 'TRANSPORT_CLOSED' && !failure) {
        failure = error;
        onClosed(error);
      }
      reject(error);
    } finally {
      active = false;
      dispatchNext();
    }
  }

  return {
    ambiguousWrites: new Map(),
    run(request, budget = currentOperation()) {
      if (failure) return Promise.reject(failure);
      if (!budget) return Promise.reject(transportError('DEADLINE_EXHAUSTED', 'Transport requires an operation budget'));
      return new Promise((resolve, reject) => {
        budget.assertCanStart();
        const entry = { budget, request, resolve, reject, abortQueued: () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
          reject(budget.signal.reason);
        } };
        pending.push(entry);
        budget.signal.addEventListener('abort', entry.abortQueued, { once: true });
        dispatchNext();
      });
    },
    get failure() { return failure; },
    get active() { return active; },
  };
}

module.exports = {
  CLEANUP_GRACE_MS,
  MIN_CALL_START_MS,
  PER_CALL_TIMEOUT_MS,
  assertOperationCurrent,
  authorityCode,
  createOperationBudget,
  createTransportDispatcher,
  currentOperation,
  operationScope,
  resolveGhExecutable,
  packagedSupervisor,
  runWatchPoll,
  stopWatchPoll,
  transportError,
};
