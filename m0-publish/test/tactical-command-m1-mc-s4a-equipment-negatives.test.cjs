'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const YAML = require('yaml');
const {
  buildCommandBinding,
  composeMcPrimeCommand,
  composeMcThrowCommand,
  composeMcReloadCommand,
  composeMcUnloadCommand,
  composeMcInventoryMoveCommand,
  composeMcPickupCommand,
  composeMcDropCommand,
  composeReloadCommand,
  composeSnapShotCommand,
} = require('../lib/command-binding.cjs');
const { buildSoldierControlMirror } = require('../lib/soldier-control-relay.cjs');
const {
  validateMcPrimeAgainstSnapshot,
  validateMcThrowAgainstSnapshot,
  validateMcReloadAgainstSnapshot,
  validateMcUnloadAgainstSnapshot,
  validateMcInventoryMoveAgainstSnapshot,
  validateMcPickupAgainstSnapshot,
  validateMcDropAgainstSnapshot,
} = require('../lib/tactical-command.cjs');
const {
  loadAndValidateSnapshotFromText,
  BT_FIREARM,
  BT_AMMO,
  BT_GRENADE,
} = require('../lib/tactical-publish.cjs');
const { sha256HexLower } = require('../lib/briefing-snapshot.cjs');

const sessionId = 'a1b2c3d4e5f6789012345678abcdef01';
const campaignId = '0123456789abcdef0123456789abcdef';
const tacticalBattleId = 'fedcba9876543210fedcba9876543210';
const MC_ID = 1000042;
const HWP_ID = 1_000_001;
const SOLDIER_ID = 1;

const sharedEquipment = {
  hands: {
    right: {
      battleItemId: 9100,
      itemType: 'STR_GRENADE',
      battleType: BT_GRENADE,
      inventorySlotType: 'hand',
      slot: 'STR_RIGHT_HAND',
      hand: 'right',
      primed: false,
    },
    left: {
      battleItemId: 9200,
      itemType: 'STR_ALIEN_RIFLE',
      battleType: BT_FIREARM,
      inventorySlotType: 'hand',
      slot: 'STR_LEFT_HAND',
      hand: 'left',
      noMagazineInserted: true,
    },
  },
  inventory: [
    {
      battleItemId: 9202,
      slot: 'STR_BELT',
      inventorySlotType: 'slot',
      inventoryX: 1,
      inventoryY: 0,
      itemType: 'STR_ALIEN_RIFLE_CLIP',
      battleType: BT_AMMO,
    },
  ],
  groundInventory: [
    {
      battleItemId: 9301,
      slot: 'STR_GROUND',
      inventorySlotType: 'ground',
      inventoryX: 0,
      inventoryY: 0,
      itemType: 'STR_PISTOL_CLIP',
      battleType: BT_AMMO,
    },
  ],
  actionCosts: {
    hands: {
      right: {
        actions: [
          { id: 'prime', tuCost: 10, usable: true, canAffordTu: true },
          { id: 'throw', tuCost: 20, usable: true, canAffordTu: true },
        ],
      },
    },
  },
};

function mcHostileUnit(overrides = {}) {
  return {
    id: MC_ID,
    faction: 0,
    originalFaction: 1,
    position: [3, 12, 0],
    kneeled: false,
    xcomControlledHostileObservationV1: {
      schemaVersion: 1,
      unitId: MC_ID,
      unitType: 'STR_SECTOID_SOLDIER',
      originalFaction: 1,
      faction: 0,
      position: { x: 3, y: 12, z: 0 },
      health: 30,
      timeUnits: 80,
      ...sharedEquipment,
    },
    ...overrides,
  };
}

function buildFixtureTactical(unit) {
  return loadAndValidateSnapshotFromText(YAML.stringify({
    schemaVersion: 5,
    turn: 3,
    side: 0,
    selectedUnitId: MC_ID,
    map: { width: 40, height: 40, depth: 1 },
    terrain: { memoryNote: 'mc-s4a-equipment-negatives', tiles: [] },
    units: [unit],
    eventLog: {
      sessionId,
      oldestSeq: 0,
      latestSeq: 0,
      droppedCount: 0,
      events: [],
    },
  }), YAML);
}

function aiBinding(tactical) {
  const digest = sha256HexLower(Buffer.from(JSON.stringify(tactical), 'utf8'));
  const controlJson = JSON.stringify({
    schema_version: 3,
    session_id: sessionId,
    campaign_id: campaignId,
    tactical_battle_id: tacticalBattleId,
    assignments: {},
    mc_hostile_assignments: { [MC_ID]: 'ai' },
  });
  const mirror = buildSoldierControlMirror(tactical, {
    soldierControlFileJson: controlJson,
    ownershipBindingContext: { campaign_id: campaignId, tactical_battle_id: tacticalBattleId },
  });
  return { tactical, digest, binding: buildCommandBinding(tactical, digest, { soldierControl: mirror }) };
}

function humanMcBinding(tactical) {
  const digest = sha256HexLower(Buffer.from(JSON.stringify(tactical), 'utf8'));
  const controlJson = JSON.stringify({
    schema_version: 3,
    session_id: sessionId,
    campaign_id: campaignId,
    tactical_battle_id: tacticalBattleId,
    assignments: {},
    mc_hostile_assignments: { [MC_ID]: 'human' },
  });
  const mirror = buildSoldierControlMirror(tactical, {
    soldierControlFileJson: controlJson,
    ownershipBindingContext: { campaign_id: campaignId, tactical_battle_id: tacticalBattleId },
  });
  const binding = buildCommandBinding(tactical, digest, { soldierControl: mirror });
  const mc = binding.player_mc_hostiles.find((h) => h.id === MC_ID);
  for (const key of Object.keys(mc)) {
    if (key.startsWith('mc') && key.endsWith('ExecutionSupported')) {
      mc[key] = false;
    }
  }
  return { tactical, digest, binding };
}

describe('MC-04A mind-controlled hostile equipment negatives', () => {
  const { tactical, digest, binding } = aiBinding(buildFixtureTactical(mcHostileUnit()));

  const cases = [
    {
      label: 'MC_PRIME',
      compose: () => composeMcPrimeCommand(binding, {
        commandId: 'neg-prime',
        actorUnitId: MC_ID,
        activeHand: 'STR_RIGHT_HAND',
        fuseTimer: 8,
      }),
      validate: (cmd, tac, dig, opt) => validateMcPrimeAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_THROW',
      compose: () => composeMcThrowCommand(binding, {
        commandId: 'neg-throw',
        actorUnitId: MC_ID,
        activeHand: 'STR_RIGHT_HAND',
        target: { x: 5, y: 12, z: 0 },
      }),
      validate: (cmd, tac, dig, opt) => validateMcThrowAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_RELOAD',
      compose: () => composeMcReloadCommand(binding, {
        commandId: 'neg-reload',
        actorUnitId: MC_ID,
        weaponBattleItemId: 9200,
        ammoBattleItemId: 9202,
      }),
      validate: (cmd, tac, dig, opt) => validateMcReloadAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_UNLOAD',
      compose: () => {
        const loadedUnit = mcHostileUnit({
          xcomControlledHostileObservationV1: {
            ...mcHostileUnit().xcomControlledHostileObservationV1,
            hands: {
              right: null,
              left: {
                battleItemId: 9200,
                itemType: 'STR_ALIEN_RIFLE',
                battleType: BT_FIREARM,
                slot: 'STR_LEFT_HAND',
                inventorySlotType: 'hand',
                hand: 'left',
                nestedAmmo: { battleItemId: 9299, ammoType: 'STR_ALIEN_RIFLE_CLIP', rounds: 25 },
              },
            },
          },
        });
        const tac = buildFixtureTactical(loadedUnit);
        const { digest: d, binding: b } = aiBinding(tac);
        const cmd = composeMcUnloadCommand(b, {
          commandId: 'neg-unload',
          actorUnitId: MC_ID,
          weaponBattleItemId: 9200,
          loadedAmmoBattleItemId: 9299,
        });
        return { cmd, tac, digest: d, binding: b };
      },
      validate: (cmd, tac, dig, opt) => validateMcUnloadAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_INVENTORY_MOVE',
      compose: () => composeMcInventoryMoveCommand(binding, {
        commandId: 'neg-inv',
        actorUnitId: MC_ID,
        itemBattleItemId: 9202,
        sourceSlot: 'STR_BELT',
        destinationSlot: 'STR_BACK_PACK',
        sourceX: 1,
        sourceY: 0,
        destinationX: 0,
        destinationY: 0,
      }),
      validate: (cmd, tac, dig, opt) => validateMcInventoryMoveAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_PICKUP',
      compose: () => composeMcPickupCommand(binding, {
        commandId: 'neg-pickup',
        actorUnitId: MC_ID,
        itemBattleItemId: 9301,
        groundPosition: { x: 3, y: 12, z: 0 },
        destinationSlot: 'STR_BELT',
        destinationX: 0,
        destinationY: 0,
      }),
      validate: (cmd, tac, dig, opt) => validateMcPickupAgainstSnapshot(cmd, tac, dig, opt),
    },
    {
      label: 'MC_DROP',
      compose: () => composeMcDropCommand(binding, {
        commandId: 'neg-drop',
        actorUnitId: MC_ID,
        itemBattleItemId: 9202,
        sourceSlot: 'STR_BELT',
        sourceX: 1,
        sourceY: 0,
      }),
      validate: (cmd, tac, dig, opt) => validateMcDropAgainstSnapshot(cmd, tac, dig, opt),
    },
  ];

  for (const row of cases) {
    it(`${row.label}: rejects stale state_version and snapshot_sha256`, () => {
      const composed = row.compose();
      const cmd = composed.cmd || composed;
      const tac = composed.tac || tactical;
      const dig = composed.digest || digest;
      const opt = { commandBinding: composed.binding || binding };
      cmd.state_version = tac.eventLog.latestSeq + 5;
      assert.throws(() => row.validate(cmd, tac, dig, opt), /state_version/);
      cmd.state_version = tac.eventLog.latestSeq;
      cmd.snapshot_sha256 = 'f'.repeat(64);
      assert.throws(() => row.validate(cmd, tac, dig, opt), /snapshot_sha256 mismatch/);
    });

    it(`${row.label}: rejects wrong turn`, () => {
      const composed = row.compose();
      const cmd = composed.cmd || composed;
      const tac = composed.tac || tactical;
      const dig = composed.digest || digest;
      const opt = { commandBinding: composed.binding || binding };
      cmd.turn = tac.turn + 2;
      assert.throws(() => row.validate(cmd, tac, dig, opt), /turn mismatch/);
    });
  }

  it('human-owned MC: compose fails when mc*ExecutionSupported is false', () => {
    const human = humanMcBinding(buildFixtureTactical(mcHostileUnit()));
    assert.throws(
      () => composeMcPrimeCommand(human.binding, {
        commandId: 'human-prime',
        actorUnitId: MC_ID,
        activeHand: 'STR_RIGHT_HAND',
        fuseTimer: 4,
      }),
      /AI-owned|mcPrimeExecutionSupported/,
    );
    assert.throws(
      () => composeMcReloadCommand(human.binding, {
        commandId: 'human-reload',
        actorUnitId: MC_ID,
        weaponBattleItemId: 9200,
        ammoBattleItemId: 9202,
      }),
      /AI-owned|mcReloadExecutionSupported/,
    );
  });

  it('rejects roster soldier id and HWP id at compose for MC equipment', () => {
    assert.throws(
      () => composeReloadCommand(binding, {
        commandId: 'soldier-reload-on-mc',
        actorUnitId: MC_ID,
        weaponBattleItemId: 9200,
        ammoBattleItemId: 9202,
      }),
      /player_soldier/,
    );
    assert.throws(
      () => composeMcReloadCommand(binding, {
        commandId: 'mc-on-soldier',
        actorUnitId: SOLDIER_ID,
        weaponBattleItemId: 9200,
        ammoBattleItemId: 9202,
      }),
      /mind-controlled hostile unit id|player_mc_hostile/,
    );
    assert.throws(
      () => composeMcDropCommand(binding, {
        commandId: 'mc-on-hwp',
        actorUnitId: HWP_ID,
        itemBattleItemId: 9202,
        sourceSlot: 'STR_BELT',
        sourceX: 1,
        sourceY: 0,
      }),
      /mind-controlled hostile unit id|player_mc_hostile/,
    );
    assert.throws(
      () => composeSnapShotCommand(binding, {
        commandId: 'snap-on-mc',
        actorUnitId: MC_ID,
        activeHand: 'STR_RIGHT_HAND',
        target: { x: 1, y: 1, z: 0 },
      }),
      /player_soldier/,
    );
  });

  it('MC_PRIME rejects insufficient TU from actionCosts', () => {
    const lowTu = buildFixtureTactical(mcHostileUnit({
      xcomControlledHostileObservationV1: {
        ...mcHostileUnit().xcomControlledHostileObservationV1,
        actionCosts: {
          hands: {
            right: {
              actions: [{ id: 'prime', tuCost: 10, usable: true, canAffordTu: false }],
            },
          },
        },
      },
    }));
    const pack = aiBinding(lowTu);
    const cmd = composeMcPrimeCommand(pack.binding, {
      commandId: 'no-tu-prime',
      actorUnitId: MC_ID,
      activeHand: 'STR_RIGHT_HAND',
      fuseTimer: 5,
    });
    assert.throws(
      () => validateMcPrimeAgainstSnapshot(cmd, pack.tactical, pack.digest, { commandBinding: pack.binding }),
      /insufficient TU/,
    );
  });

  it('MC_THROW rejects insufficient TU from actionCosts', () => {
    const lowTu = buildFixtureTactical(mcHostileUnit({
      xcomControlledHostileObservationV1: {
        ...mcHostileUnit().xcomControlledHostileObservationV1,
        actionCosts: {
          hands: {
            right: {
              actions: [{ id: 'throw', tuCost: 20, usable: true, canAffordTu: false }],
            },
          },
        },
      },
    }));
    const pack = aiBinding(lowTu);
    const cmd = composeMcThrowCommand(pack.binding, {
      commandId: 'no-tu-throw',
      actorUnitId: MC_ID,
      activeHand: 'STR_RIGHT_HAND',
      target: { x: 4, y: 12, z: 0 },
    });
    assert.throws(
      () => validateMcThrowAgainstSnapshot(cmd, pack.tactical, pack.digest, { commandBinding: pack.binding }),
      /insufficient TU/,
    );
  });

  it('MC_RELOAD rejects missing ammo equipment in snapshot', () => {
    const cmd = composeMcReloadCommand(binding, {
      commandId: 'missing-ammo',
      actorUnitId: MC_ID,
      weaponBattleItemId: 9200,
      ammoBattleItemId: 99999,
    });
    assert.throws(
      () => validateMcReloadAgainstSnapshot(cmd, tactical, digest, { commandBinding: binding }),
      /ammo_battle_item_id/,
    );
  });

  it('MC_PICKUP rejects missing ground item', () => {
    const cmd = composeMcPickupCommand(binding, {
      commandId: 'missing-ground',
      actorUnitId: MC_ID,
      itemBattleItemId: 8888,
      groundPosition: { x: 3, y: 12, z: 0 },
      destinationSlot: 'STR_BELT',
      destinationX: 0,
      destinationY: 0,
    });
    assert.throws(
      () => validateMcPickupAgainstSnapshot(cmd, tactical, digest, { commandBinding: binding }),
      /groundInventory/,
    );
  });

  it('MC_DROP rejects missing carried item', () => {
    const cmd = composeMcDropCommand(binding, {
      commandId: 'missing-drop',
      actorUnitId: MC_ID,
      itemBattleItemId: 8888,
      sourceSlot: 'STR_BELT',
      sourceX: 1,
      sourceY: 0,
    });
    assert.throws(
      () => validateMcDropAgainstSnapshot(cmd, tactical, digest, { commandBinding: binding }),
      /exactly one carried item/,
    );
  });

  it('duplicate command_id: Node layer has no journal — documented skip', () => {
    assert.ok(true, 'duplicate inbox enforced in engine journal/CLI; not unit-tested here');
  });
});