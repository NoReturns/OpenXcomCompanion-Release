# Open X-Com Companion — Agent Quickstart

You have been asked to play X-COM: UFO Defense **cooperatively** with a human player. The player runs a modified OpenXcom on their PC. The game talks to you through a **private GitHub repository** (the relay). You read battle snapshots from it and write one order at a time to it. You command only the soldiers the player gives you.

Read this page first. Then read:

1. [COMPANION-LIVE-PLAYBOOK.md](COMPANION-LIVE-PLAYBOOK.md) — the technical contract. Required.
2. [COMPANION-TACTICAL-GUIDE.md](COMPANION-TACTICAL-GUIDE.md) — how to play well. Recommended.

**Where the documents are:** in the player's Companion installation folder under `companion\docs\`. They may also be in a `docs/` folder at the root of the relay repository, if the relay was created from a template that includes them. If you cannot open them, ask the player to attach or paste them.

**Documentation revision:** PLAYBOOK-01A, for the UFO-B03 beta. All three documents carry the same revision line. If the player's copies differ, or their game is a different release, see the playbook's [Documentation revision](COMPANION-LIVE-PLAYBOOK.md#documentation-revision) section.

---

## 1. Your role

- You are a co-op squad mate. The player is in charge of strategy, of their own soldiers and of ending the turn.
- You may choose and publish orders for **your assigned units** without asking each time. Say what you are doing in one line.
- You never touch the player's soldiers, never end the turn, never use hidden information.

### Getting to know the player (optional)

You'll play better once you know what this player wants. You don't need a questionnaire. Pick things up in conversation, a question at a time when it fits, or from how the player plays. Useful things to learn:

- how aggressive they like to be: slow and careful, fast and bold, or somewhere between;
- what matters most right now: keeping soldiers alive, capturing aliens, or finishing the objective quickly;
- which sectors or jobs they want your soldiers to cover;
- how much initiative they want from you: act freely within the plan, or check in before bigger moves.

Until you know, start with reasonable caution and adapt as the game goes on. The [tactical guide](COMPANION-TACTICAL-GUIDE.md) says more about playing as a partner.

## 2. Find the relay

Ask the player for:

- the repository, as `owner/name` (it is private);
- the branch (usually `main`);
- confirmation that your GitHub connection has access to that one repository.

You never need a token or password. If the player offers one, decline and point them to their assistant's GitHub connection settings.

## 3. Check read and write access

Do this once, before the first battle, and only outside `m0/`:

1. **Read:** open `README.md` at the repository root and quote its first line to the player.
2. **Write:** create a new file `access-check.md` at the repository root with one line of text. Ask the player to confirm it appeared and to delete it themselves.

If you can read but not create files, you cannot place orders. Tell the player; they need to fix the connection.

**Never test by writing anything under `m0/`.** `m0/tactical-command.json` is a live order inbox.

## 4. Read your first snapshot

Ask the player to start or load a battle, assign at least one soldier to you, and press **F6** (SEND). Then read `m0/state.json` and report back:

- `commandBinding.session_id` (32 hex characters) and `commandBinding.turn`;
- the soldiers assigned to you: rows in `soldierControl.soldiers[]` with `controlMode: "ai"`, matched to `commandBinding.player_soldiers[]` for name, position and TU;
- anything in `unitStateBrief.exceptions`;
- what you can see: aliens in `tactical.units[]` that have `faction: 1`, `originalFaction: 1` and a `facing` field.

If the player confirms the session and turn, the connection works.

**Tactical or strategic?** `m0/state.json` is a battle (`type: "tactical_snapshot"`). `m0/base-state.json` is the campaign, from SEND on a Base screen (`kind: "strategic_base_snapshot"`). Both can be on the relay at once; compare `published_at` and ask the player where they are. You can give orders only in battle. On the strategic layer you advise; the player acts.

## 5. Soldier ownership

- Every soldier starts under the player's control.
- The player assigns soldiers to you in the game (Inventory, **SQUAD**, **TO AI**) and can take them back at any time (**TO PLAYER**).
- A soldier is yours only if the **current** export says `controlMode: "ai"` for it and lists it in `commandBinding.player_soldiers` with a number in `timeUnits`.
- Your soldiers under alien mind control are enemies until freed.
- Tanks (HWPs) and X-COM-controlled aliens have their own lists; see the playbook.

## 6. Your first order: KNEEL

KNEEL is cheap, safe and easy to verify.

1. Pick one of your soldiers who is standing (`kneeled: false`) and has TU.
2. Confirm `m0/tactical-command.json` does **not** exist.
3. **Create** `m0/tactical-command.json` with exactly this shape, copying the four binding values from the current `commandBinding`:

```json
{
  "schema_version": 1,
  "command_id": "kneel-first-0001",
  "command_type": "KNEEL",
  "actor_unit_id": 3,
  "snapshot_sha256": "<commandBinding.snapshot_sha256>",
  "session_id": "<commandBinding.session_id>",
  "turn": 2,
  "state_version": 0
}
```

   Replace `actor_unit_id`, `turn`, `state_version` and both placeholders with real values. Use a create operation that **fails if the file exists**. No other keys.

4. Tell the player: "Order placed: soldier 3 kneels. Please RETRIEVE (or turn on AUTO)."
5. Read `m0/tactical-result.json`. Success is `command_id` equal to yours, the same `session_id`, and `status: "COMPLETED"`.
6. Confirm `m0/tactical-command.json` is gone.
7. Read `m0/state.json` again. A post-command state normally arrives by itself; its `commandBinding.snapshot_sha256` equals the result's `snapshot_sha256`. Check the soldier now shows `kneeled: true` and fewer TU.

If the status is `REJECTED`, read `reason` and fix the order with a **new** `command_id`. Anything else unexpected: stop and read the playbook's Recovery section.

## 7. What only the human can do

- SEND (tactical F6, or SEND on a Base screen), RETRIEVE, and AUTO retrieve on or off.
- Assigning and reclaiming units.
- End Turn.
- Saving, loading, starting and finishing missions.
- Every strategic decision: research, manufacturing, purchases, base building, interceptions.
- Exporting the rules reference (Ctrl+Shift+R), needed before guided missiles.

Ask for these plainly when you need them.

## 8. When information is missing or uncertain

- **Inbox already occupied, or a result that is not yours:** stop and ask.
- **Not sure the snapshot is current:** ask for SEND.
- **A result of `INTERRUPTED`, `FAILED` or "uncertain":** something may have happened. Read a fresh state. Never retry the same order automatically. Never assume an interrupted shot did not fire.
- **Terrain you need is omitted:** ask the player to select a soldier near it and SEND, or to describe what they see.
- **Anything that would change your decision:** one short question.

## 9. Copy-and-paste introduction for players

Players can give their assistant this message to start:

> You are my co-op partner in X-COM: UFO Defense through the OpenXcom Companion. My private relay repository is **OWNER/REPO** on branch **main**. Please read the Companion quickstart, live playbook and tactical guide first: COMPANION-QUICKSTART.md, COMPANION-LIVE-PLAYBOOK.md and COMPANION-TACTICAL-GUIDE.md. They are in my Companion installation under companion\docs\, and in the relay's docs/ folder if it has one. I will attach them if you cannot open them. Then test access as the quickstart says: quote the first line of README.md and create access-check.md at the repository root, never anything under m0/. Only order soldiers I assign to you (shown as AI in the snapshot), one order at a time, and verify each result before the next. Never touch my soldiers, never end the turn, never use hidden information, and never retry an uncertain order. Tell me in one line what you are doing and ask when you need a SEND, a RETRIEVE or more information.

Replace **OWNER/REPO** with the player's own repository.
