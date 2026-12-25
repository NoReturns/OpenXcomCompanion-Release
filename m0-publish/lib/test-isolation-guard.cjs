'use strict';

/**
 * ASTER-COMPANION-REMEDIATION-P0 Stage 1 (AUD-027, AUD-009): preventive test isolation.
 *
 * Detection after the fact (TECH-DEBT-03 protected-state fingerprint) once lost
 * 120 journal records. This module refuses the two dangerous operations before
 * they happen, for every Node process that belongs to a test run:
 *
 *   1. Transport: spawning the real GitHub CLI (`gh`). Every remote read and
 *      write goes through `gh`, so this one check covers them all. A test that
 *      genuinely needs the network must set COMPANION_TEST_ALLOW_REAL_GITHUB=1
 *      itself; the standard runner removes that variable.
 *   2. State paths: writes, renames and deletions inside protected production
 *      trees (production relay state beside each companion checkout, the
 *      workspace live trees local/m0 and runtime/m0, the player's OpenXcom user
 *      folders). Default production state directories resolve to
 *      COMPANION_STATE_ROOT (which must lie under the OS temp directory).
 *
 * A process belongs to a test run when NODE_TEST_CONTEXT is set (node --test)
 * or COMPANION_TEST_ISOLATION=1 (set by the standard runner and carried into
 * every subprocess, including daemons that deliberately drop NODE_TEST_CONTEXT).
 * Production processes have neither and are unaffected: every function here is
 * a no-op for them.
 *
 * install() patches node:fs and node:child_process in the current process and
 * makes sure subprocesses inherit the contract (env markers, a --require of the
 * preload, a PATH without the real `gh`). The runner loads it through
 * NODE_OPTIONS; library modules also call ensureInstalled() so a direct
 * `node --test file.test.cjs` run is covered from the first library require.
 *
 * Limits: native code and non-Node subprocesses are not patched. Engine
 * harnesses have their own scratch-root check (companion_harness_scratch.h);
 * the runner's PATH without `gh` covers shells that would invoke it by name.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const ISOLATION_ENV = 'COMPANION_TEST_ISOLATION';
const STATE_ROOT_ENV = 'COMPANION_STATE_ROOT';
const ALLOW_REAL_GITHUB_ENV = 'COMPANION_TEST_ALLOW_REAL_GITHUB';
const EXTRA_PROTECTED_ENV = 'COMPANION_TEST_PROTECTED_PATHS';

const CODE_REAL_GITHUB_REFUSED = 'COMPANION_TEST_REAL_GITHUB_REFUSED';
const CODE_WRITE_REFUSED = 'COMPANION_TEST_PRODUCTION_WRITE_REFUSED';
const CODE_STATE_ROOT_INVALID = 'COMPANION_TEST_STATE_ROOT_INVALID';

/** Production relay state beside m0-publish (same list as test/helpers/protected-state.cjs). */
const RELAY_STATE_ENTRIES = [
  '.command-relay-sidecar-state',
  '.briefing-sidecar-state',
  '.command-relay-sidecar.lock',
  '.relay-github-rate-limit-gate.json',
  '.aster-ping-state',
];

const PRELOAD_PATH = path.join(__dirname, 'test-isolation-preload.cjs');
const ENGINE_SRC = path.join('engine', 'OpenXcom', 'src');

class TestIsolationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'TestIsolationError';
    this.code = code;
  }
}

function isTestIsolationActive(env = process.env) {
  return Boolean(env.NODE_TEST_CONTEXT) || env[ISOLATION_ENV] === '1';
}

/**
 * The `bypassGhAuth` context seam skips the real `gh auth status` readiness probe. It exists
 * only for tests; production callers never set it, and even if one did it is honoured only
 * inside a test-isolated process (AUD-027 defence in depth, Stage 2).
 */
function isGhAuthBypassAllowed(ctx, env = process.env) {
  return Boolean(ctx) && ctx.bypassGhAuth === true && isTestIsolationActive(env);
}

function isRealGitHubAllowed(env = process.env) {
  return env[ALLOW_REAL_GITHUB_ENV] === '1';
}

// --- path helpers ------------------------------------------------------------

const caseFold = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;

function normalizeKey(p) {
  return caseFold(path.resolve(p));
}

/** Real path of `p`, following junctions and links of the nearest existing ancestor. */
function realResolve(p) {
  const abs = path.resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(child, parent) {
  const c = normalizeKey(child);
  const p = normalizeKey(parent);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasEngineSource(dir) {
  try {
    return fs.statSync(path.join(dir, ENGINE_SRC)).isDirectory();
  } catch {
    return false;
  }
}

function resolveWorkspaceRootForGuard(env = process.env, startDir = __dirname) {
  for (const name of ['OPENXCOM_WORKSPACE_ROOT', 'OPENXCOM_COMPANION_WORKSPACE_ROOT']) {
    if (env[name] && hasEngineSource(path.resolve(env[name]))) {
      return path.resolve(env[name]);
    }
  }
  let dir = path.resolve(startDir);
  for (;;) {
    if (hasEngineSource(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Protected production locations for this machine and checkout.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, checkoutDir?: string, workspaceRoot?: string|null }} [options]
 * @returns {{ label: string, path: string }[]}
 */
function defaultProtectedRoots(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const checkoutDir = path.resolve(options.checkoutDir ?? path.join(__dirname, '..', '..'));
  const workspaceRoot = 'workspaceRoot' in options ? options.workspaceRoot : resolveWorkspaceRootForGuard(env);
  const roots = [];
  const seen = new Set();
  const add = (label, p) => {
    if (!p) return;
    const key = normalizeKey(p);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ label, path: path.resolve(p) });
  };
  add('OpenXcom user folder', path.join(homeDir, 'Documents', 'OpenXcom'));
  if (env.OneDrive) add('OpenXcom user folder (OneDrive)', path.join(env.OneDrive, 'Documents', 'OpenXcom'));
  if (env.APPDATA) add('OpenXcom user folder (AppData)', path.join(env.APPDATA, 'OpenXcom'));
  const companionRoots = [checkoutDir];
  if (workspaceRoot) {
    add('workspace local/m0', path.join(workspaceRoot, 'local', 'm0'));
    add('workspace runtime/m0', path.join(workspaceRoot, 'runtime', 'm0'));
    companionRoots.push(path.join(workspaceRoot, 'companion'));
  }
  for (const root of companionRoots) {
    for (const name of RELAY_STATE_ENTRIES) {
      add(`production relay state ${name}`, path.join(root, 'm0-publish', name));
    }
  }
  for (const extra of String(env[EXTRA_PROTECTED_ENV] || '').split(path.delimiter).filter(Boolean)) {
    add(`extra protected ${extra}`, extra);
  }
  return roots;
}

let cachedRoots = null;
function protectedRoots() {
  if (!cachedRoots) {
    cachedRoots = defaultProtectedRoots().map((r) => ({ ...r, real: realResolve(r.path) }));
  }
  return cachedRoots;
}

/**
 * @param {string} target
 * @param {{ destructive?: boolean, roots?: { label: string, path: string, real?: string }[] }} [options]
 *   destructive: also match when the target contains a protected root (rm -r of an ancestor).
 * @returns {{ label: string, path: string } | null}
 */
function findProtectedRoot(target, options = {}) {
  if (typeof target !== 'string' && !(target instanceof URL) && !Buffer.isBuffer(target)) {
    return null;
  }
  let p = target;
  if (target instanceof URL) {
    if (target.protocol !== 'file:') return null;
    p = require('node:url').fileURLToPath(target);
  } else if (Buffer.isBuffer(target)) {
    p = target.toString('utf8');
  }
  if (!p) return null;
  const raw = path.resolve(p);
  const real = realResolve(raw);
  for (const root of options.roots ?? protectedRoots()) {
    const rootReal = root.real ?? realResolve(root.path);
    for (const candidate of [raw, real]) {
      for (const rp of [root.path, rootReal]) {
        if (isSameOrInside(candidate, rp)) return root;
        if (options.destructive && isSameOrInside(rp, candidate)) return root;
      }
    }
  }
  return null;
}

function refuseWrite(op, target, root) {
  return new TestIsolationError(
    CODE_WRITE_REFUSED,
    `${op} refused under test isolation: ${String(target)} is inside protected ${root.label} (${root.path})`,
  );
}

/** Throws when a test process would write `target` inside a protected production tree. */
function assertTestWriteAllowed(target, op = 'write', options = {}) {
  if (!isTestIsolationActive(options.env)) return;
  const root = findProtectedRoot(target, options);
  if (root) throw refuseWrite(op, target, root);
}

function tempDirReal() {
  return realResolve(os.tmpdir());
}

/**
 * Validates COMPANION_STATE_ROOT: set, under the OS temp directory, not inside a protected tree.
 * @returns {string} absolute root
 */
function requireIsolatedStateRoot(env = process.env, purpose = 'state') {
  const raw = env[STATE_ROOT_ENV];
  if (!raw || !String(raw).trim()) {
    throw new TestIsolationError(
      CODE_STATE_ROOT_INVALID,
      `${purpose} would use a production default under test isolation and ${STATE_ROOT_ENV} is not set; `
      + 'run the suite with `npm test` (scripts/run-all-node-tests.cjs) or pass an isolated directory explicitly',
    );
  }
  const root = path.resolve(String(raw).trim());
  if (!isSameOrInside(realResolve(root), tempDirReal()) && !isSameOrInside(root, os.tmpdir())) {
    throw new TestIsolationError(CODE_STATE_ROOT_INVALID, `${STATE_ROOT_ENV}=${root} is not under the OS temp directory ${os.tmpdir()}`);
  }
  const hit = findProtectedRoot(root, { destructive: true });
  if (hit) {
    throw new TestIsolationError(CODE_STATE_ROOT_INVALID, `${STATE_ROOT_ENV}=${root} overlaps protected ${hit.label} (${hit.path})`);
  }
  return root;
}

/**
 * AUD-027 item 2: the single resolver for operational state paths.
 * Production: returns `candidate` unchanged. Test isolation: a candidate inside a
 * protected production tree resolves to COMPANION_STATE_ROOT/<basename> (throws if
 * that root is missing or unsafe); any other candidate (an explicit isolated
 * path) is returned unchanged.
 */
function resolveOperationalStatePath(candidate, options = {}) {
  const env = options.env ?? process.env;
  if (!isTestIsolationActive(env)) return candidate;
  if (!findProtectedRoot(candidate, options)) return candidate;
  const root = requireIsolatedStateRoot(env, options.purpose ?? `default state path ${candidate}`);
  return path.join(root, path.basename(candidate));
}

/**
 * Scratch-root validation (AUD-027 item 5, Node side): a scratch directory must
 * not be inside, or contain, a protected production tree.
 */
function assertScratchPathIsolated(scratch, purpose = 'scratch directory') {
  const hit = findProtectedRoot(scratch, { destructive: true });
  if (hit) {
    throw new TestIsolationError(CODE_WRITE_REFUSED, `${purpose} ${path.resolve(scratch)} overlaps protected ${hit.label} (${hit.path})`);
  }
}

// --- transport ----------------------------------------------------------------

function isGhExecutable(file) {
  if (typeof file !== 'string' || !file) return false;
  const base = path.basename(file.trim().replace(/^"|"$/g, '')).toLowerCase();
  return base === 'gh' || base === 'gh.exe' || base === 'gh.cmd' || base === 'gh.bat';
}

const SHELL_HOSTS = new Set(['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'bash', 'bash.exe', 'sh.exe']);
const GH_IN_SCRIPT = /(^|[\s;&|"'(`])gh(\.exe|\.cmd)?(?=\s|$|["';&|)])/i;

function firstToken(command) {
  const m = String(command).trim().match(/^"([^"]+)"|^(\S+)/);
  return m ? (m[1] ?? m[2]) : '';
}

/** True when a spawn of `file args` (or a shell command line) would start the real GitHub CLI. */
function spawnInvokesGh(file, args, { shell = false } = {}) {
  if (isGhExecutable(file)) return true;
  if (shell && typeof file === 'string' && (isGhExecutable(firstToken(file)) || GH_IN_SCRIPT.test(file))) return true;
  const host = typeof file === 'string' ? path.basename(file).toLowerCase() : '';
  if (SHELL_HOSTS.has(host) && Array.isArray(args)) {
    return args.some((a) => typeof a === 'string' && GH_IN_SCRIPT.test(a));
  }
  return false;
}

/** AUD-027 item 1: throws before a test process spawns the real GitHub CLI. */
function assertRealGhSpawnAllowed(file, args, options = {}) {
  const env = options.env ?? process.env;
  if (!isTestIsolationActive(env) || isRealGitHubAllowed(env)) return;
  if (!spawnInvokesGh(file, args, options)) return;
  throw new TestIsolationError(
    CODE_REAL_GITHUB_REFUSED,
    `refusing to start the real GitHub CLI under test isolation (${[file, ...(Array.isArray(args) ? args.slice(0, 4) : [])].join(' ')}); `
    + `inject execFileSync/ghApi, or set ${ALLOW_REAL_GITHUB_ENV}=1 explicitly for a deliberate network test`,
  );
}

// --- subprocess contract ----------------------------------------------------------

function directoriesContainingGh(pathValue) {
  const out = [];
  for (const dir of String(pathValue || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['gh.exe', 'gh']) {
      try {
        if (fs.statSync(path.join(dir, name)).isFile()) {
          out.push(dir);
          break;
        }
      } catch {
        // not here
      }
    }
  }
  return out;
}

const pathWithoutGhCache = new Map();

/** PATH without directories that hold the real `gh` (directories that also hold node.exe are kept). */
function pathWithoutGh(pathValue) {
  const key = String(pathValue || '');
  if (pathWithoutGhCache.has(key)) return pathWithoutGhCache.get(key);
  const result = computePathWithoutGh(key);
  pathWithoutGhCache.set(key, result);
  return result;
}

function computePathWithoutGh(pathValue) {
  const ghDirs = new Set(directoriesContainingGh(pathValue).filter((d) => {
    try {
      return !fs.existsSync(path.join(d, 'node.exe')) && !fs.existsSync(path.join(d, 'node'));
    } catch {
      return true;
    }
  }).map(normalizeKey));
  return String(pathValue || '').split(path.delimiter).filter((d) => !d || !ghDirs.has(normalizeKey(d))).join(path.delimiter);
}

function preloadNodeOption() {
  return `--require "${PRELOAD_PATH.replace(/\\/g, '/')}"`;
}

function findEnvKey(env, name) {
  if (process.platform !== 'win32') return name;
  return Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase()) ?? name;
}

/**
 * Environment for a subprocess of a test: isolation markers, preload, state root,
 * no real-GitHub opt-in unless the parent had it, PATH without `gh`.
 */
function isolatedChildEnv(baseEnv, parentEnv = process.env) {
  const env = { ...baseEnv };
  env[ISOLATION_ENV] = '1';
  if (parentEnv[STATE_ROOT_ENV] && !env[STATE_ROOT_ENV]) env[STATE_ROOT_ENV] = parentEnv[STATE_ROOT_ENV];
  if (isRealGitHubAllowed(parentEnv)) {
    env[ALLOW_REAL_GITHUB_ENV] = '1';
  } else {
    delete env[ALLOW_REAL_GITHUB_ENV];
    const pathKey = findEnvKey(env, 'PATH');
    if (env[pathKey]) env[pathKey] = pathWithoutGh(env[pathKey]);
  }
  const current = String(env.NODE_OPTIONS || '');
  if (!current.includes('test-isolation-preload.cjs')) {
    env.NODE_OPTIONS = `${current} ${preloadNodeOption()}`.trim();
  }
  return env;
}

// --- install ---------------------------------------------------------------------

let installed = false;

const WRITE_FLAG_MASK = (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT
  | fs.constants.O_TRUNC | fs.constants.O_APPEND);

function openFlagsWrite(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'number') return (flags & WRITE_FLAG_MASK) !== 0;
  return /[wa+x]/.test(String(flags));
}

function install() {
  if (installed) return false;
  installed = true;
  process.env[ISOLATION_ENV] = '1';
  if (!isRealGitHubAllowed()) {
    delete process.env[ALLOW_REAL_GITHUB_ENV];
    // process.env is case-insensitive on Windows, so PATH reaches Path too.
    if (process.env.PATH) process.env.PATH = pathWithoutGh(process.env.PATH);
  }
  const nodeOptions = String(process.env.NODE_OPTIONS || '');
  if (!nodeOptions.includes('test-isolation-preload.cjs')) {
    process.env.NODE_OPTIONS = `${nodeOptions} ${preloadNodeOption()}`.trim();
  }
  installFsGuards();
  installChildProcessGuards();
  return true;
}

function ensureInstalled() {
  if (!installed && isTestIsolationActive()) install();
}

/** spec: [argIndex, destructive] list of path arguments for each operation. */
const FS_PATH_ARGS = {
  writeFile: [[0]],
  appendFile: [[0]],
  copyFile: [[1]],
  cp: [[1]],
  rename: [[0, true], [1]],
  unlink: [[0]],
  rm: [[0, true]],
  rmdir: [[0, true]],
  mkdir: [[0]],
  mkdtemp: [[0]],
  truncate: [[0]],
  symlink: [[1]],
  link: [[1]],
  utimes: [[0]],
  lutimes: [[0]],
  chmod: [[0]],
  chown: [[0]],
  lchown: [[0]],
};

function checkFsArgs(op, spec, args) {
  for (const [index, destructive] of spec) {
    const target = args[index];
    if (typeof target === 'number') continue; // fd
    const root = findProtectedRoot(target, { destructive: Boolean(destructive) });
    if (root) return refuseWrite(`fs.${op}`, target, root);
  }
  if (op === 'open' && openFlagsWrite(args[1])) {
    const root = findProtectedRoot(args[0]);
    if (root) return refuseWrite('fs.open (write)', args[0], root);
  }
  return null;
}

function installFsGuards() {
  const specs = { ...FS_PATH_ARGS, open: [] };
  for (const [op, spec] of Object.entries(specs)) {
    const syncName = `${op}Sync`;
    if (typeof fs[syncName] === 'function') {
      const original = fs[syncName];
      fs[syncName] = function guardedSync(...args) {
        const err = checkFsArgs(op, spec, args);
        if (err) throw err;
        return original.apply(this, args);
      };
    }
    if (typeof fs[op] === 'function') {
      const original = fs[op];
      fs[op] = function guardedCallback(...args) {
        const err = checkFsArgs(op, spec, args);
        if (err) {
          const cb = args.findLast((a) => typeof a === 'function');
          if (cb) {
            process.nextTick(cb, err);
            return undefined;
          }
          throw err;
        }
        return original.apply(this, args);
      };
    }
    if (fs.promises && typeof fs.promises[op] === 'function') {
      const original = fs.promises[op];
      fs.promises[op] = function guardedPromise(...args) {
        const err = checkFsArgs(op, spec, args);
        if (err) return Promise.reject(err);
        return original.apply(this, args);
      };
    }
  }
  const originalStream = fs.createWriteStream;
  fs.createWriteStream = function guardedCreateWriteStream(target, ...rest) {
    const root = typeof target === 'number' ? null : findProtectedRoot(target);
    if (root) throw refuseWrite('fs.createWriteStream', target, root);
    return originalStream.call(this, target, ...rest);
  };
}

function splitSpawnArgs(fnName, args) {
  // Returns { file, fileArgs, optionsIndex } for the exported child_process signatures.
  const file = args[0];
  let fileArgs = [];
  let i = 1;
  if (!['exec', 'execSync'].includes(fnName) && Array.isArray(args[1])) {
    fileArgs = args[1];
    i = 2;
  }
  const optionsIndex = args[i] && typeof args[i] === 'object' && !Array.isArray(args[i]) ? i : -1;
  return { file, fileArgs, optionsIndex, insertAt: i };
}

function installChildProcessGuards() {
  for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const original = childProcess[fnName];
    if (typeof original !== 'function') continue;
    childProcess[fnName] = function guardedChildProcess(...args) {
      const { file, fileArgs, optionsIndex, insertAt } = splitSpawnArgs(fnName, args);
      const opts = optionsIndex >= 0 ? args[optionsIndex] : undefined;
      const shell = ['exec', 'execSync'].includes(fnName) || Boolean(opts && opts.shell);
      if (fnName !== 'fork') {
        assertRealGhSpawnAllowed(file, fileArgs, { shell });
      }
      if (opts && opts.env) {
        args[optionsIndex] = { ...opts, env: isolatedChildEnv(opts.env) };
      } else if (opts) {
        args[optionsIndex] = { ...opts, env: isolatedChildEnv(process.env) };
      } else {
        // No options object: insert one so the child gets the isolated env (callbacks shift right).
        args.splice(insertAt, 0, { env: isolatedChildEnv(process.env) });
      }
      return original.apply(this, args);
    };
  }
}

module.exports = {
  ISOLATION_ENV,
  STATE_ROOT_ENV,
  ALLOW_REAL_GITHUB_ENV,
  EXTRA_PROTECTED_ENV,
  CODE_REAL_GITHUB_REFUSED,
  CODE_WRITE_REFUSED,
  CODE_STATE_ROOT_INVALID,
  RELAY_STATE_ENTRIES,
  PRELOAD_PATH,
  TestIsolationError,
  isTestIsolationActive,
  isGhAuthBypassAllowed,
  isRealGitHubAllowed,
  defaultProtectedRoots,
  findProtectedRoot,
  assertTestWriteAllowed,
  requireIsolatedStateRoot,
  resolveOperationalStatePath,
  assertScratchPathIsolated,
  isGhExecutable,
  spawnInvokesGh,
  assertRealGhSpawnAllowed,
  pathWithoutGh,
  isolatedChildEnv,
  install,
  ensureInstalled,
  realResolve,
  isSameOrInside,
};
