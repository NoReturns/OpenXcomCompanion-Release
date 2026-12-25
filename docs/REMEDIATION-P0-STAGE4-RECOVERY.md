# Command recovery

## 1. Publication routes and their guarantees

| Guarantee | Local CLI (`publish-tactical-command-once.cjs`) | Direct GitHub create-only (external agent, live playbook) |
| --- | --- | --- |
| Durable write-ahead record before the PUT; nonce attribution of an unknown response | Yes (CLI publish ledger, §18.6) | **No** — the agent's own tooling decides |
| A lost response is never reported as "not published" | Yes (`remote_outcome: applied \| uncertain`, never "unapplied" or "safe to retry") | The agent must re-read the inbox and treat a matching `command_id` as published |
| An occupied inbox is never overwritten | Yes (`inbox_occupied` is a hard failure) | Yes, by the create-only operation itself |
| A command id executes at most once | Yes — engine single-use id (journal claim before any effect) | Yes — same engine guarantee |
| Binding (`snapshot_sha256`, `state_version`, `session_id`, `turn`) checked before execution | Yes — sidecar validation and engine checks | Yes — same checks |
| Duplicate delivery of a terminal command | Never redelivered (Node journal terminal record) | Same |
| Outcome after an engine crash or hang | Verified receipt, or explicit `EXECUTION_OUTCOME_UNCERTAIN`, or recovery-required; never a guessed failure | Same (the result side is shared) |

Rule for both routes: before the next order, verify a terminal result with matching `command_id` **and** `session_id`, and inbox retirement. A result with `outcome_certainty: "uncertain"` means the order **may or may not** have taken effect: refresh the battlefield, never assume it did not happen, and never reissue the same intent under a new `command_id` against the same binding.

## 2. States that stop the relay on purpose

| State | Where it shows | Meaning | Clears when |
| --- | --- | --- | --- |
| `COMMAND_RECOVERY_REQUIRED` (notification, `error_code`), Node slot `recovery_required` | Sidecar log, notifications, `relay-recovery-status` | Node cannot establish whether the engine executed the active command (no ack within 30 s, `withdraw_blocked_*`, executing beyond 120 s, failed process query, inconsistent engine journal after exit) | The engine acks, or exits with a verified exit and a consistent journal, or the owner restarts the game (§3) |
| Engine state `recovery_required` | `tactical-command-engine-state.json` | The engine journal is unreadable, lost, replaced, truncated or rolled back; the engine executes nothing | Owner restores the journal and anchor from backup or starts a new battle session (§3 step 4) |
| Ledger path `quarantined` | `relay-recovery-status` → `ledger.keys[].pathState` | Corrupt record, unidentified corrupt scope, too many unresolved mutations or capacity; writes to that path stop | Owner-reviewed manual action outside Stage 4 automation (§3 step 3) |
| Slot `retiring` | `relay-recovery-status` → `node_slot.retiring` | Terminal published, remote inbox not yet retired (DELETE 2xx, replacement inbox, or observed absence) | Automatically, once a retirement basis is observed |

## 3. Owner recovery procedure (manual; RD-7)

Stop the game, the on-demand daemon and the sidecar first.

1. **Inspect.** Run:

   ```
   node m0-publish/scripts/relay-recovery-status.cjs
   ```

   Optional: `--snapshot-dir <dir>`, `--state-dir <dir>`, `--ledger-root <dir>`. The tool is read-only: every write is refused, including the ledger's own corrupt-record quarantine, which it reports instead (`would_quarantine_corrupt`). It reports ledger classes and reasons, unresolved and dormant mutations, high-water records, corrupt records, the Node slot (active command, recovery reason, withdraw request, retiring records, late engine receipts), engine journal and anchor consistency, `last_claim`, engine state with the withdraw ack, the session-rejection ledger, `backups/` evidence ids and the local inbox and result.

2. **Blocked command slot.** Compare the reported engine evidence (`last_claim`, engine state, `local_result`) with the battlefield. Decide whether the command took effect. Stage 4 provides no forced finalization. Restart the game: the restarted engine resolves an unfinished claim itself (§6.3.7), and Node finalizes through the handshake (verified receipt, engine ack, or verified exit with a consistent journal).

3. **Quarantined ledger path.** Inspect the remote file history in the GitHub UI. Lifting a quarantine is an owner-reviewed manual action outside Stage 4 automation. The tool lists exactly which records would have to be moved aside (`owner_review_move_aside`); it never moves them.

4. **Engine journal loss** (`journal_integrity.consistent: false`). Restore `tactical-command-journal.json` **and** `tactical-command-journal.anchor` together from backup, or start a new battle session. Never delete the anchor alone: an anchor without its journal is exactly the evidence that stops a lost journal from re-executing old command ids.

Evidence is never deleted by Stage 4: superseded local results and quarantined inboxes move to `backups/` (`prior-result-*`, `withdrawn-*`, `consumed-*`, `foreign-session-*`). The `withdrawn-`, `consumed-` and `foreign-session-` copies are execution-blocking evidence for the engine (§18.4.1).

## 4. What Stage 4 does not cover

- External agents publishing directly are not protected by the CLI publish ledger (§1).
- Process identity false negatives (R05, R04) are handled defensively by the late-receipt path (§6.6.6), not prevented.
- Lifting quarantines and resetting journals stay manual.
