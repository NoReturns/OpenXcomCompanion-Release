'use strict';

const BT_MINDPROBE = 8;

const MIND_PROBE_USE_ACTION_ID = 'use';

const NON_COMMAND_APPLICABLE_READINESS = new Set([
  'unconscious',
  'dead',
  'panicking',
  'berserk',
  'incapacitated',
  'collapsing',
]);

function isCommandApplicableForBinding(unit) {
  const summary = unit.readiness?.summary;
  if (summary && NON_COMMAND_APPLICABLE_READINESS.has(summary)) {
    return false;
  }
  if (unit.readiness && unit.readiness.engineActingUnitAvailable === false) {
    return false;
  }
  if (unit.condition?.conscious === false && unit.condition?.alive === true) {
    return false;
  }
  return true;
}

function resolveSoldierAiOwned(soldierId, soldierControlMirror) {
  if (!soldierControlMirror || soldierControlMirror.availability !== 'available') {
    return false;
  }
  const row = (soldierControlMirror.soldiers ?? []).find((s) => s && s.id === soldierId);
  return row?.controlMode === 'ai';
}

function handHasUsableMindProbeUse(unit, handKey) {
  const hand = unit?.actionCosts?.hands?.[handKey];
  if (!hand || !Array.isArray(hand.actions)) {
    return false;
  }
  const useAction = hand.actions.find((a) => a && a.id === MIND_PROBE_USE_ACTION_ID);
  return useAction != null && useAction.usable !== false;
}

function findMindProbeHand(unit) {
  const right = unit?.hands?.right;
  const left = unit?.hands?.left;
  if (right && right.battleType === BT_MINDPROBE && handHasUsableMindProbeUse(unit, 'right')) {
    return 'STR_RIGHT_HAND';
  }
  if (left && left.battleType === BT_MINDPROBE && handHasUsableMindProbeUse(unit, 'left')) {
    return 'STR_LEFT_HAND';
  }
  return null;
}

function mindProbeUseSupportedOnUnit(unit) {
  if (!unit || !isCommandApplicableForBinding(unit)) {
    return false;
  }
  return findMindProbeHand(unit) != null;
}

function enrichPlayerSoldierBindingRow(unit, row, soldierControlMirror) {
  if (!resolveSoldierAiOwned(unit.id, soldierControlMirror)) {
    return row;
  }
  if (!mindProbeUseSupportedOnUnit(unit)) {
    return row;
  }
  return { ...row, mindProbeUseExecutionSupported: true };
}

module.exports = {
  MIND_PROBE_USE_ACTION_ID,
  resolveSoldierAiOwned,
  mindProbeUseSupportedOnUnit,
  findMindProbeHand,
  enrichPlayerSoldierBindingRow,
};