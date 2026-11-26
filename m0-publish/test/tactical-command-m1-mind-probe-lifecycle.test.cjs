'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const YAML = require('yaml');
const { ValidationError, loadAndValidateSnapshotFromText } = require('../lib/tactical-publish.cjs');

const SESSION_A = 'abcdef0123456789abcdef0123456789';
const SESSION_B = 'fedcba0987654321fedcba0987654321';

function tacticalFixture(overrides = {}) {
  return {
    schemaVersion: 5,
    turn: 2,
    side: 0,
    selectedUnitId: 0,
    map: { width: 10, height: 10, depth: 1 },
    terrain: {
      memoryNote: 'Mind probe lifecycle fixture.',
      tiles: [
        { p: [0, 0, 0], disc: 4, inLos: true, body: { noFloor: false, elev: 0, walkF: 4 } },
      ],
    },
    eventLog: {
      sessionId: SESSION_A,
      oldestSeq: 0,
      latestSeq: 0,
      droppedCount: 0,
      events: [],
    },
    units: [],
    ...overrides,
  };
}

function mindProbeBlock(sessionId, health) {
  return {
    schemaVersion: 1,
    sessionId,
    memoryNote: 'Frozen at successful MIND_PROBE_USE execution.',
    observations: [{
      unitId: 1_000_043,
      probedTurn: 2,
      stats: {
        timeUnits: 50,
        energy: 80,
        health,
        fatalWounds: 0,
        bravery: 80,
        morale: 100,
        reactions: 50,
        firing: 48,
        throwing: 50,
        melee: 33,
        strength: 35,
        armor: { front: 8, left: 6, right: 6, rear: 4, under: 4 },
      },
    }],
  };
}

function loadSnapshot(overrides) {
  const text = YAML.stringify(tacticalFixture(overrides));
  return loadAndValidateSnapshotFromText(text, YAML);
}

describe('M1 mind probe observation lifecycle (relay)', () => {
  it('accepts repeated F6 payloads with identical frozen probe stats', () => {
    const block = mindProbeBlock(SESSION_A, 40);
    const first = loadSnapshot({ mindProbeObservationsV1: block });
    const second = loadSnapshot({ mindProbeObservationsV1: block });
    assert.equal(first.mindProbeObservationsV1.observations[0].stats.health, 40);
    assert.deepEqual(
      second.mindProbeObservationsV1.observations[0].stats,
      first.mindProbeObservationsV1.observations[0].stats,
    );
  });

  it('rejects mindProbeObservationsV1 when sessionId differs from eventLog (no cross-battle inherit)', () => {
    assert.throws(
      () => loadSnapshot({
        eventLog: {
          sessionId: SESSION_A,
          oldestSeq: 0,
          latestSeq: 0,
          droppedCount: 0,
          events: [],
        },
        mindProbeObservationsV1: mindProbeBlock(SESSION_B, 40),
      }),
      ValidationError,
    );
  });

  it('accepts lower health only when relay carries a new frozen observation block', () => {
    const before = loadSnapshot({ mindProbeObservationsV1: mindProbeBlock(SESSION_A, 40) });
    const after = loadSnapshot({ mindProbeObservationsV1: mindProbeBlock(SESSION_A, 25) });
    assert.equal(before.mindProbeObservationsV1.observations[0].stats.health, 40);
    assert.equal(after.mindProbeObservationsV1.observations[0].stats.health, 25);
  });
});