'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const composers = require('../lib/command-binding.cjs');
const { parseTacticalCommand } = require('../lib/tactical-command.cjs');

const soldierId = 1;
const mcId = 1000042;
const position = { x: 1, y: 2, z: 0 };
const rightHand = 'STR_RIGHT_HAND';
const binding = {
  schema_version: 3,
  snapshot_sha256: 'a'.repeat(64),
  session_id: 'b'.repeat(32),
  turn: 1,
  state_version: 0,
  map: { width: 8, height: 8, depth: 1 },
  player_soldiers: [{ id: soldierId, position: [1, 2, 0], mindProbeUseExecutionSupported: true }],
  player_hwps: [],
  player_mc_hostiles: [{
    id: mcId,
    position: [1, 2, 0],
    originalFaction: 1,
    faction: 0,
    controlMode: 'ai',
    commandExecutionSupported: false,
    mcReloadExecutionSupported: true,
    mcUnloadExecutionSupported: true,
    mcInventoryMoveExecutionSupported: true,
    mcPickupExecutionSupported: true,
    mcDropExecutionSupported: true,
  }],
};

const weaponId = ['weaponBattleItemId', 'weapon_battle_item_id'];
const itemId = ['itemBattleItemId', 'item_battle_item_id'];
const destination = { destinationSlot: 'STR_BELT', destinationX: 1, destinationY: 0 };
const specialist = { targetUnitId: 1000043, activeHand: rightHand };
const inventoryCases = [
  ['Reload', [weaponId, ['ammoBattleItemId', 'ammo_battle_item_id']], {}],
  ['Unload', [weaponId, ['loadedAmmoBattleItemId', 'loaded_ammo_battle_item_id']], {}],
  ['InventoryMove', [itemId], { ...destination, sourceSlot: rightHand }],
  ['Pickup', [itemId], { ...destination, groundPosition: position }],
  ['Drop', [itemId], { sourceSlot: rightHand }],
];
const cases = [
  ...inventoryCases.map(([name, ids, options]) => [name, ids, options, soldierId]),
  ...inventoryCases.map(([name, ids, options]) => [`Mc${name}`, ids, options, mcId]),
  ['MeleeAttack', [['meleeWeaponBattleItemId', 'melee_weapon_battle_item_id']], specialist, soldierId],
  ['MindProbeUse', [['mindProbeBattleItemId', 'mind_probe_battle_item_id']], specialist, soldierId],
  ['PsiPanic', [['psiAmpBattleItemId', 'psi_amp_battle_item_id']], specialist, soldierId],
  ['PsiMindControl', [['psiAmpBattleItemId', 'psi_amp_battle_item_id']], specialist, soldierId],
];

for (const [name, ids, options, actorUnitId] of cases) {
  const compose = composers[`compose${name}Command`];
  for (const [option, field] of ids) {
    it(`${name} requires a non-negative integer ${field} and preserves zero`, () => {
      const input = { ...options, commandId: 'item-id-zero', actorUnitId };
      for (const [idOption] of ids) {
        input[idOption] = idOption === option ? 0 : 17;
      }
      const wire = compose(binding, input);
      assert.equal(wire[field], 0);
      assert.equal(parseTacticalCommand(wire)[option], 0);

      const missingInput = { ...input };
      delete missingInput[option];
      assert.throws(() => compose(binding, missingInput), new RegExp(option));
      const missingWire = { ...wire };
      delete missingWire[field];
      assert.throws(() => parseTacticalCommand(missingWire), new RegExp(field));

      for (const invalidId of [undefined, null, -1, '0', 0.5]) {
        assert.throws(() => compose(binding, { ...input, [option]: invalidId }), new RegExp(option));
        assert.throws(() => parseTacticalCommand({ ...wire, [field]: invalidId }), new RegExp(field));
      }
    });
  }
}
