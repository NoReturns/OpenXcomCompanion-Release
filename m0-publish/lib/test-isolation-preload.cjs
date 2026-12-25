'use strict';

/**
 * Loaded through NODE_OPTIONS (--require) by scripts/run-all-node-tests.cjs and
 * carried into every Node subprocess of a test run. Installs the preventive
 * isolation guards before any test or library code runs. See test-isolation-guard.cjs.
 */
require('./test-isolation-guard.cjs').install();
