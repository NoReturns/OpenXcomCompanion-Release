'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const YAML = require('yaml');
const {
  FACTION_PLAYER,
  FACTION_HOSTILE,
  BT_MINDPROBE,
  loadAndValidateSnapshotFromText,
  ValidationError,
} = require('../lib/tactical-publish.cjs');
const {
  parseTacticalCommand,
  parseMindProbeTacticalCommand,
  isMindProbeUseCommandType,
  validateMindProbeUseAgainstSnapshot,
  validateMindProbeTacticalCommandAgainstSnapshot,
  COMMAND_TYPE_MIND_PROBE_USE,
} = require('../lib/tactical-command.cjs');
const {
  buildCommandBinding,
  composeMindProbeUseCommand,
  CommandBindingError,
} = require('../lib/command-binding.cjs');
const { buildSoldierControlMirror } = require('../lib/soldier-control-relay.cjs');

const SESSION = 'abcdef0123456789abcdef0123456789';
const SNAPSHOT_SHA = 'd'.repeat(64);

const PROBE_ID = 0;
const HOSTILE_ID = 1_000_043;

function mindProbeActionCosts(tuCost = 50, canAffordTu = true) {
  return {
    posture: { kneelDownTu: 4, standUpTu: 8 },
    hands: {
      left: {
        itemType: 'STR_MIND_PROBE',
        actions: [{
          id: 'use',
          actionType: 9,
          tuCost,
          canAffordTu,
          usable: true,
        }],
      },
      right: { actions: [] },
    },
  };
}

function probeActorUnit(overrides = {}) {
  return {
    id: 1,
    faction: FACTION_PLAYER,
    originalFaction: FACTION_PLAYER,
    position: [3, 3, 0],
    name: 'Scout',
    health: 50,
    timeUnits: 60,
    kneeled: false,
    activeHand: 'STR_LEFT_HAND',
    hands: {
      left: {
        battleItemId: PROBE_ID,
        itemType: 'STR_MIND_PROBE',
        battleType: BT_MINDPROBE,
        slot: 'STR_LEFT_HAND',
      },
      right: null,
    },
    inventory: [],
    actionCosts: mindProbeActionCosts(),
    facing: { direction: 2, vector: { dx: 1, dy: 0 } },
    condition: {
      energy: 50,
      maxEnergy: 60,
      maxHealth: 60,
      morale: 80,
      stunLevel: 0,
      alive: true,
      conscious: true,
      engineStatus: 'standing',
      engineStatusId: 0,
      floating: false,
      movementTypeId: 0,
      movementType: 'walk',
    },
    readiness: {
      summary: 'ready_to_act',
      engineStatus: 'standing',
      liveRosterSoldier: true,
      engineActingUnitAvailable: true,
      observationNote: 'fixture',
    },
    ...overrides,
  };
}

function visibleHostileUnit(overrides = {}) {
  return {
    id: HOSTILE_ID,
    faction: FACTION_HOSTILE,
    originalFaction: FACTION_HOSTILE,
    position: [5, 5, 0],
    kneeled: false,
    facing: { direction: 6, vector: { dx: -1, dy: 0 } },
    ...overrides,
  };
}

function tacticalBase(overrides = {}) {
  return {
    schemaVersion: 5,
    turn: 1,
    side: 0,
    selectedUnitId: 1,
    map: { width: 10, height: 10, depth: 1 },
    terrain: {
      memoryNote: 'Mind probe S1 fixture terrain.',
      tiles: [
        { p: [3, 3, 0], disc: 4, inLos: true, body: { noFloor: false, elev: 0, walkF: 4 } },
        { p: [5, 5, 0], disc: 4, inLos: true, body: { noFloor: false, elev: 0, walkF: 4 } },
      ],
    },
    eventLog: {
      sessionId: SESSION,
      oldestSeq: 0,
      latestSeq: 0,
      droppedCount: 0,
      events: [],
    },
    units: [
      probeActorUnit(),
      visibleHostileUnit(),
    ],
    ...overrides,
  };
}

function bindingWithAiSoldier(tactical) {
  const controlJson = JSON.stringify({
    schema_version: 3,
    session_id: SESSION,
    assignments: { 1: 'ai' },
  });
  const mirror = buildSoldierControlMirror(tactical, {
    soldierControlFileJson: controlJson,
  });
  return buildCommandBinding(tactical, SNAPSHOT_SHA, { soldierControl: mirror });
}

function loadTactical(overrides = {}) {
  const text = YAML.stringify(tacticalBase(overrides));
  return loadAndValidateSnapshotFromText(text, YAML);
}

describe('M1 Mind Probe S1 command contract', () => {
  it('parseTacticalCommand accepts MIND_PROBE_USE', () => {
    const parsed = parseTacticalCommand({
      schema_version: 1,
      command_id: 'm1-mind-probe-0001',
      command_type: COMMAND_TYPE_MIND_PROBE_USE,
      actor_unit_id: 1,
      target_unit_id: HOSTILE_ID,
      mind_probe_battle_item_id: PROBE_ID,
      active_hand: 'STR_LEFT_HAND',
      snapshot_sha256: SNAPSHOT_SHA,
      session_id: SESSION,
      turn: 1,
      state_version: 0,
    });
    assert.equal(parsed.commandType, COMMAND_TYPE_MIND_PROBE_USE);
    assert.equal(isMindProbeUseCommandType('MIND_PROBE_USE'), true);
    assert.equal(parseMindProbeTacticalCommand({ command_type: COMMAND_TYPE_MIND_PROBE_USE, schema_version: 1, command_id: 'x', actor_unit_id: 1, target_unit_id: 2, mind_probe_battle_item_id: 3, active_hand: 'STR_LEFT_HAND', snapshot_sha256: SNAPSHOT_SHA, session_id: SESSION, turn: 1, state_version: 0 }).targetUnitId, 2);
  });

  it('valid MIND_PROBE_USE requires the exact zero-ID probe in the declared hand', () => {
    const tactical = loadTactical();
    const binding = bindingWithAiSoldier(tactical);
    const row = binding.player_soldiers.find((s) => s.id === 1);
    assert.equal(row.mindProbeUseExecutionSupported, true);
    const command = composeMindProbeUseCommand(binding, {
      commandId: 'm1-mind-probe-0002',
      actorUnitId: 1,
      targetUnitId: HOSTILE_ID,
      mindProbeBattleItemId: PROBE_ID,
      activeHand: 'STR_LEFT_HAND',
    });
    const verdict = validateMindProbeUseAgainstSnapshot(command, tactical, SNAPSHOT_SHA, { commandBinding: binding });
    assert.equal(verdict.target.id, HOSTILE_ID);
    validateMindProbeTacticalCommandAgainstSnapshot(command, tactical, SNAPSHOT_SHA, { commandBinding: binding });
    assert.throws(
      () => validateMindProbeUseAgainstSnapshot(
        { ...command, mind_probe_battle_item_id: 501 }, tactical, SNAPSHOT_SHA, { commandBinding: binding },
      ),
      /does not match active_hand item/,
    );
  });

  it('rejects wrong hand item type', () => {
    const tactical = loadTactical();
    const binding = bindingWithAiSoldier(tactical);
    const command = composeMindProbeUseCommand(binding, {
      commandId: 'm1-mind-probe-0003',
      actorUnitId: 1,
      targetUnitId: HOSTILE_ID,
      mindProbeBattleItemId: PROBE_ID,
      activeHand: 'STR_RIGHT_HAND',
    });
    assert.throws(
      () => validateMindProbeUseAgainstSnapshot(command, tactical, SNAPSHOT_SHA, { commandBinding: binding }),
      ValidationError,
    );
  });

  it('rejects non-hostile target', () => {
    const tactical = loadTactical({
      units: [
        probeActorUnit(),
        probeActorUnit({
          id: 2,
          position: [5, 5, 0],
          name: 'Friendly',
          hands: { right: null, left: null },
          actionCosts: { posture: { kneelDownTu: 4, standUpTu: 8 }, hands: { right: { actions: [] }, left: { actions: [] } } },
        }),
      ],
    });
    const binding = bindingWithAiSoldier(tactical);
    const command = composeMindProbeUseCommand(binding, {
      commandId: 'm1-mind-probe-0004',
      actorUnitId: 1,
      targetUnitId: 2,
      mindProbeBattleItemId: PROBE_ID,
      activeHand: 'STR_LEFT_HAND',
    });
    assert.throws(
      () => validateMindProbeUseAgainstSnapshot(command, tactical, SNAPSHOT_SHA, { commandBinding: binding }),
      ValidationError,
    );
  });

  it('compose fails without mindProbeUseExecutionSupported', () => {
    const tactical = loadTactical();
    const binding = buildCommandBinding(tactical, SNAPSHOT_SHA);
    assert.equal(binding.player_soldiers[0].mindProbeUseExecutionSupported, undefined);
    assert.throws(
      () => composeMindProbeUseCommand(binding, {
        commandId: 'm1-mind-probe-0005',
        actorUnitId: 1,
        targetUnitId: HOSTILE_ID,
        mindProbeBattleItemId: PROBE_ID,
        activeHand: 'STR_LEFT_HAND',
      }),
      CommandBindingError,
    );
  });

  it('validates mindProbeObservationsV1 fair-play stats schema', () => {
    const tactical = loadTactical({
      mindProbeObservationsV1: {
        schemaVersion: 1,
        sessionId: SESSION,
        memoryNote: 'fixture',
        observations: [{
          unitId: HOSTILE_ID,
          probedTurn: 1,
          stats: {
            timeUnits: 0,
            energy: 100,
            health: 40,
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
      },
    });
    assert.equal(tactical.mindProbeObservationsV1.observations.length, 1);
    assert.throws(
      () => loadTactical({
        mindProbeObservationsV1: {
          schemaVersion: 1,
          sessionId: SESSION,
          observations: [{
            unitId: HOSTILE_ID,
            probedTurn: 1,
            stats: { hiddenRank: 1, timeUnits: 1, energy: 1, health: 1, fatalWounds: 0, bravery: 1, morale: 1, reactions: 1, firing: 1, throwing: 1, melee: 1, strength: 1 },
          }],
        },
      }),
      ValidationError,
    );
  });
});
