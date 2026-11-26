'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
describe('retrieve pending work disposition (stale local inbox)', () => {
  it('non-terminal local result is not classified as no_new_orders', () => {
    const { isTerminalStatus } = require('../lib/tactical-command.cjs');
    const localResult = { command_id: '4edcb66798fd0c658d6e4a284d226aba', status: 'EXECUTING' };
    assert.equal(isTerminalStatus(localResult.status), false);
  });
});
