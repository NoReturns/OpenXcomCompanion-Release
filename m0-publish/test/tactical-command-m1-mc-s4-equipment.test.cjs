'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCommandBinding,
  composeMcPrimeCommand,
  composeMcThrowCommand,
  composeMcReloadCommand,
  composeMcUnloadCommand,
  composeMcInventoryMoveCommand,
  composeMcPickupCommand,
  composeMcDropCommand,
  composePrimeCommand,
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
  validateTacticalCommandAgainstSnapshot,
  parseMcPickupCommand,
  parseMcReloadCommand,
  parseMcPrimeCommand,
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
    {
      battleItemId: 9203,
      slot: 'STR_BELT',
      inventorySlotType: 'slot',
      inventoryX: 2,
      inventoryY: 0,
      itemType: 'STR_MEDI_KIT',
      battleType: 4,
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
    terrain: { memoryNote: 'mc-s4-equipment-test fixture', tiles: [] },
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

describe('MC-04 mind-controlled hostile equipment relay', () => {
  const controlJson = JSON.stringify({
    schema_version: 3,
    session_id: sessionId,
    campaign_id: campaignId,
    tactical_battle_id: tacticalBattleId,
    assignments: {},
    mc_hostile_assignments: { [MC_ID]: 'ai' },
  });

  const tactical = buildFixtureTactical(mcHostileUnit());
  const digest = sha256HexLower(Buffer.from(JSON.stringify(tactical), 'utf8'));
  const mirror = buildSoldierControlMirror(tactical, {
    soldierControlFileJson: controlJson,
    ownershipBindingContext: { campaign_id: campaignId, tactical_battle_id: tacticalBattleId },
  });
  const binding = buildCommandBinding(tactical, digest, { soldierControl: mirror });

  it('enables MC equipment execution flags when AI-owned with observation', () => {
    const row = binding.player_mc_hostiles.find((h) => h.id === MC_ID);
    assert(row);
    assert.equal(row.mcPrimeExecutionSupported, true);
    assert.equal(row.mcThrowExecutionSupported, true);
    assert.equal(row.mcReloadExecutionSupported, true);
    assert.equal(row.mcUnloadExecutionSupported, true);
    assert.equal(row.mcInventoryMoveExecutionSupported, true);
    assert.equal(row.mcDropExecutionSupported, true);
    assert.equal(row.mcPickupExecutionSupported, true);
  });

  it('composes and validates MC_PRIME and MC_THROW', () => {
    const prime = composeMcPrimeCommand(binding, {
      commandId: 'mc-prime-1',
      actorUnitId: MC_ID,
      activeHand: 'STR_RIGHT_HAND',
      fuseTimer: 12,
    });
    parseMcPrimeCommand(prime);
    validateMcPrimeAgainstSnapshot(prime, tactical, digest, { commandBinding: binding });
    assert.equal(prime.command_type, 'MC_PRIME');

    const thr = composeMcThrowCommand(binding, {
      commandId: 'mc-throw-1',
      actorUnitId: MC_ID,
      activeHand: 'STR_RIGHT_HAND',
      target: { x: 5, y: 12, z: 0 },
    });
    validateMcThrowAgainstSnapshot(thr, tactical, digest, { commandBinding: binding });
    assert.equal(thr.command_type, 'MC_THROW');
  });

  it('composes and validates MC_RELOAD', () => {
    const reload = composeMcReloadCommand(binding, {
      commandId: 'mc-reload-1',
      actorUnitId: MC_ID,
      weaponBattleItemId: 9200,
      ammoBattleItemId: 9202,
    });
    parseMcReloadCommand(reload);
    validateMcReloadAgainstSnapshot(reload, tactical, digest, { commandBinding: binding });
    validateTacticalCommandAgainstSnapshot(reload, tactical, digest, { commandBinding: binding });
    assert.equal(reload.command_type, 'MC_RELOAD');
  });

  it('composes and validates MC_PICKUP from actor groundInventory', () => {
    const pickupUnit = mcHostileUnit({
      xcomControlledHostileObservationV1: {
        ...mcHostileUnit().xcomControlledHostileObservationV1,
        groundInventory: [
          {
            battleItemId: 0,
            slot: 'STR_GROUND',
            inventorySlotType: 'ground',
            inventoryX: 0,
            inventoryY: 0,
            itemType: 'STR_PISTOL_CLIP',
            battleType: BT_AMMO,
          },
        ],
      },
    });
    const tacPickup = buildFixtureTactical(pickupUnit);
    const pickupDigest = sha256HexLower(Buffer.from(JSON.stringify(tacPickup), 'utf8'));
    const pickupMirror = buildSoldierControlMirror(tacPickup, {
      soldierControlFileJson: controlJson,
      ownershipBindingContext: { campaign_id: campaignId, tactical_battle_id: tacticalBattleId },
    });
    const pickupBinding = buildCommandBinding(tacPickup, pickupDigest, { soldierControl: pickupMirror });
    const pickup = composeMcPickupCommand(pickupBinding, {
      commandId: 'mc-pickup-1',
      actorUnitId: MC_ID,
      itemBattleItemId: 0,
      groundPosition: { x: 3, y: 12, z: 0 },
      destinationSlot: 'STR_BELT',
      destinationX: 0,
      destinationY: 0,
    });
    parseMcPickupCommand(pickup);
    validateMcPickupAgainstSnapshot(pickup, tacPickup, pickupDigest, { commandBinding: pickupBinding });
    assert.throws(
      () => validateMcPickupAgainstSnapshot(
        { ...pickup, item_battle_item_id: 9301 }, tacPickup, pickupDigest, { commandBinding: pickupBinding },
      ),
      /exactly once in exported actor groundInventory/,
    );
    assert.equal(pickup.command_type, 'MC_PICKUP');
  });

  it('composes and validates MC_INVENTORY_MOVE and MC_DROP', () => {
    const inv = composeMcInventoryMoveCommand(binding, {
      commandId: 'mc-inv-1',
      actorUnitId: MC_ID,
      itemBattleItemId: 9203,
      sourceSlot: 'STR_BELT',
      destinationSlot: 'STR_BACK_PACK',
      destinationX: 0,
      destinationY: 0,
      sourceX: 2,
      sourceY: 0,
    });
    validateMcInventoryMoveAgainstSnapshot(inv, tactical, digest, { commandBinding: binding });

    const drop = composeMcDropCommand(binding, {
      commandId: 'mc-drop-1',
      actorUnitId: MC_ID,
      itemBattleItemId: 9203,
      sourceSlot: 'STR_BELT',
      sourceX: 2,
      sourceY: 0,
    });
    validateMcDropAgainstSnapshot(drop, tactical, digest, { commandBinding: binding });
  });

  it('rejects soldier PRIME compose for MC hostile id', () => {
    assert.throws(
      () => composePrimeCommand(binding, {
        commandId: 'bad-prime',
        actorUnitId: MC_ID,
        activeHand: 'STR_RIGHT_HAND',
        fuseTimer: 0,
      }),
      /listed player_soldier/,
    );
  });

  it('loads nested observation actionCosts fixture (v5 yaml)', () => {
    const yamlPath = path.join(__dirname, 'fixtures', 'mc-hostile-nested-actioncosts-v5.yaml');
    const yaml = YAML.parse(fs.readFileSync(yamlPath, 'utf8'));
    const loaded = buildFixtureTactical({
      ...mcHostileUnit(),
      xcomControlledHostileObservationV1: {
        ...mcHostileUnit().xcomControlledHostileObservationV1,
        ...yaml.units[0].xcomControlledHostileObservationV1,
        ...sharedEquipment,
      },
    });
    const rowUnit = loaded.units.find((u) => u.id === MC_ID);
    assert(rowUnit.xcomControlledHostileObservationV1?.actionCosts?.hands?.right);
    const prime = composeMcPrimeCommand(binding, {
      commandId: 'mc-prime-yaml',
      actorUnitId: MC_ID,
      activeHand: 'STR_RIGHT_HAND',
      fuseTimer: 8,
    });
    validateMcPrimeAgainstSnapshot(prime, loaded, digest, { commandBinding: binding });
  });

  it('validates MC_UNLOAD when magazine loaded', () => {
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
        inventory: sharedEquipment.inventory,
      },
    });
    const tac = buildFixtureTactical(loadedUnit);
    const tacDigest = sha256HexLower(Buffer.from(JSON.stringify(tac), 'utf8'));
    const tacMirror = buildSoldierControlMirror(tac, {
      soldierControlFileJson: controlJson,
      ownershipBindingContext: { campaign_id: campaignId, tactical_battle_id: tacticalBattleId },
    });
    const tacBinding = buildCommandBinding(tac, tacDigest, { soldierControl: tacMirror });
    const unload = composeMcUnloadCommand(tacBinding, {
      commandId: 'mc-unload-1',
      actorUnitId: MC_ID,
      weaponBattleItemId: 9200,
      loadedAmmoBattleItemId: 9299,
    });
    validateMcUnloadAgainstSnapshot(unload, tac, tacDigest, { commandBinding: tacBinding });
  });
});
