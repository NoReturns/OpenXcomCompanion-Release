'use strict';

/**
 * REMEDIATION-P0 Stage 4 (D2, design §6.4): explicit uncertain terminal.
 *
 * An uncertain result is `INTERRUPTED` with `outcome_certainty: "uncertain"` and
 * `reason_code: "EXECUTION_OUTCOME_UNCERTAIN"`. It claims neither success nor failure: the order
 * may or may not have taken effect. Consumers must not derive position, placement, hit or
 * TU claims from it, must not present it as "did not happen", and must not reissue the same
 * intent under a new command id against the same binding.
 */

const OUTCOME_UNCERTAIN_REASON_CODE = 'EXECUTION_OUTCOME_UNCERTAIN';
const OUTCOME_UNCERTAIN_CLASS = 'outcome_uncertain';
const OUTCOME_UNCERTAIN_LABEL = 'Order outcome uncertain';
const OUTCOME_UNCERTAIN_GUIDANCE =
  'Outcome uncertain: the order may or may not have been carried out. Refresh the battlefield (fresh F6 export / state.json) '
  + 'before the next order. Never assume it did not happen, and never reissue the same intent under a new command_id '
  + 'against the same binding.';

function isOutcomeUncertain(result) {
  return Boolean(result) && typeof result === 'object'
    && (result.outcome_certainty === 'uncertain' || result.reason_code === OUTCOME_UNCERTAIN_REASON_CODE);
}

module.exports = {
  OUTCOME_UNCERTAIN_CLASS,
  OUTCOME_UNCERTAIN_GUIDANCE,
  OUTCOME_UNCERTAIN_LABEL,
  OUTCOME_UNCERTAIN_REASON_CODE,
  isOutcomeUncertain,
};
