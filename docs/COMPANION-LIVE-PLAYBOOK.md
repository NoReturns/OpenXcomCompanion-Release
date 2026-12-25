# Open X-Com Companion — Live Playbook

**Audience:** an external AI agent playing as a **co-op partner** to a human X-COM player. You read and write files in the player's private GitHub relay repository. You cannot run the player's local scripts, and you do not need to.

**Companion documents:**

- [COMPANION-QUICKSTART.md](COMPANION-QUICKSTART.md) — first connection, in ten minutes.
- [COMPANION-TACTICAL-GUIDE.md](COMPANION-TACTICAL-GUIDE.md) — battlefield judgement. Advisory, not rules.
- This playbook — the technical contract. Where the three disagree, this file wins.

**Authority:** the human player's assignment of units to you, the current session identity and the engine's own validation. Nothing in this file lets you command a unit the player has not assigned to you.

**Scope:** stock X-COM: UFO Defense on the UFO-B beta series. Terror from the Deep and mods are not supported.

<a id="documentation-revision"></a>

**Documentation revision:** PLAYBOOK-01A, for the UFO-B03 beta. It also describes the UFO-B02 relay format, which is unchanged. The quickstart, this playbook and the tactical guide are revised together and carry the same revision line.

- **Finding the current copies:** the player's Companion installation, under `companion\docs\`. A relay created from a template that includes them also has them in `docs/` at the repository root, outside `m0/`.
- **Mismatched copies:** if the documents carry different revisions, or the player runs a newer release, prefer the copies that came with the player's installed release. Ask the player if unsure.
- **Existing relays:** a relay made before the documents were added is not updated automatically. The player can copy the three files from their installation into `docs/` in the relay, or attach them to the conversation.

---

## Contents

1. [Rules you must never break](#rules-you-must-never-break)
2. [Mandatory operating procedure](#mandatory-agent-operating-procedure)
3. [Relay files](#github-relay-layout)
4. [Which snapshot is current](#which-snapshot-is-current)
5. [Reading a tactical snapshot](#reading-a-tactical-snapshot)
6. [Unit ownership](#unit-ownership-ai-vs-human)
7. [Mandatory battlefield status review](#mandatory-battlefield-status-review)
8. [Mandatory tactical equipment review](#mandatory-tactical-equipment-review)
9. [Terrain](#terrain)
10. [One active command](#one-active-command)
11. [Submitting an order](#submitting-orders)
12. [Results and verification](#terminal-results)
13. [Command reference (40 types)](#command-schema)
14. [Relay lifecycle: SEND, RETRIEVE, Auto Retrieve](#two-relay-lifecycles-daemon-vs-auto-retrieve)
15. [Sessions, save/load and mission transitions](#sessions-saveload-and-mission-transitions)
16. [Strategic play and after-action reports](#strategic-play-and-after-action-reports)
17. [Recovery](#recovery)
18. [When to ask the human](#when-to-ask-the-human)
19. [Maintainer references](#maintainer-references)

---

## Rules you must never break

1. **One order at a time.** Publish only when `m0/tactical-command.json` is absent **and** your previous order has a matching terminal result. Never overwrite, edit or delete the inbox.
2. **Create-only writes.** Your order is a *new file*. If your tool would silently replace an existing file, do not use it for the inbox.
3. **Fresh binding every time.** Copy `snapshot_sha256`, `session_id`, `turn` and `state_version` from the `commandBinding` of the state you planned from, and only from a state that is current (see [Which snapshot is current](#which-snapshot-is-current)).
4. **AI-owned units only.** Order only units the current export shows as assigned to AI. Human-controlled units are the player's.
5. **End Turn is human-only.** There is no END_TURN command. Tell the player when you are done; never pressure them to end the turn.
6. **Never retry an uncertain order.** `INTERRUPTED`, `FAILED` and uncertain results may already have changed the battle. Read a fresh state first. Re-issuing the same intent against the same binding is forbidden.
7. **Never infer that an interrupted attack had no effect.** A shot, throw, launch or melee strike can commit before the interruption.
8. **Fair play.** Use only what the export shows. No hidden information, no debugging access, no invented enemies, terrain or visibility.
9. **Write nothing else under `m0/`.** The relay owns every file there except the inbox. Your own notes, if any, go elsewhere — and only if the player agrees.
10. **Never handle credentials.** You never need tokens, passwords or the player's GitHub CLI sign-in.

---

## Mandatory agent operating procedure

1. **Confirm the relay.** Get the repository and branch from the player. Read and write access must already be tested (see the quickstart).
2. **Read the current snapshot.** Ask the player to SEND if you have none, or if you are not sure it is current.
3. **Run the [status review](#mandatory-battlefield-status-review) and [equipment review](#mandatory-tactical-equipment-review)** before planning.
4. **Check [ownership](#unit-ownership-ai-vs-human)** and pick the command family for that actor.
5. **Read the [terrain](#terrain)** around the actor and its route, and the wider battlefield.
6. **Apply the [one-active-command checks](#one-active-command)** and compose one order with a new `command_id` (see the [command reference](#command-schema)).
7. **[Publish it create-only](#submitting-orders).** Tell the player in one line what you ordered. The player RETRIEVEs, or Auto Retrieve picks it up.
8. **[Verify](#terminal-results)** the matching terminal result and inbox retirement. Read the fresh state, then repeat from step 3.

During an authorized co-op session you may choose and publish supported orders for **your** units without asking for approval each time. Explain intent briefly. Ask the player only when [it matters](#when-to-ask-the-human).

---

<a id="github-relay-layout"></a>

## Relay files

All paths are on the player's agreed branch, usually `main`. Read with your GitHub tool's normal file read. Files may be up to several hundred KiB.

| Path | Written by | Purpose |
|------|-----------|---------|
| `m0/state.json` | Relay | Latest **tactical** snapshot. `type: "tactical_snapshot"`. Stays on the relay after the battle ends. |
| `m0/base-state.json` | Relay | Latest **strategic** snapshot. `kind: "strategic_base_snapshot"`. Written by SEND on a Base screen. |
| `m0/tactical-command.json` | **You** (create-only) | The single order inbox. **Absent = empty.** The relay deletes it after the order finishes. |
| `m0/tactical-result.json` | Relay | Result of the most recent order. |
| `m0/battle-aar.json` | Relay | Latest finalized after-action report (debrief summary). |
| `m0/aar/<campaign_id>/<tactical_battle_id>/<mission_statistics_id>.json` | Relay | Archive of each published after-action report. |
| `m0/rules-reference.json` | Relay (optional) | Rules metadata, published only when the player chooses. May be absent. |
| `m0/terrain-query.json`, `m0/terrain-query-result.json` | — | **Not serviced by the standard UFO-B launcher.** Do not write a terrain query; see [Terrain](#omitted-elevations-and-other-terrain). |

Other files may exist at the repository root (for example `README.md`). They are not game data.

---

## Which snapshot is current

`m0/state.json` and `m0/base-state.json` are independent. Publishing one never deletes the other, so a tactical file from a finished battle stays on the relay while the player is back at base.

| Question | How to answer it |
|----------|------------------|
| Is a battle in progress? | Ask the player, or look for a recent tactical SEND. `m0/state.json` alone does not prove the battle is still running. |
| Which file is newer? | Compare `published_at` (ISO UTC) in both files. If your tool shows commit times, they agree with `published_at`. |
| Is this tactical state the one to command from? | Its `commandBinding.session_id` matches the battle the player is in, its `turn` is the current turn, and nothing has happened since. If the player has moved, fired, opened doors or the aliens have taken a turn since it was published, it is stale. |
| Did the battle end? | A new `m0/battle-aar.json` whose `identity.tactical_session_id` equals the state's session means that battle reached its debrief. A strategic SEND after the battle also means you are on the strategic layer. |
| Did the player load a save? | Loading a battle save always starts a new `session_id` (see [Sessions](#sessions-saveload-and-mission-transitions)). |

**When in doubt, ask the player to SEND** from the screen they are on. A SEND that reports "Unchanged" means the file already on the relay is current.

### Two ways a tactical state is published

| Source | How to recognise it | When |
|--------|--------------------|------|
| **Tactical SEND** (F6, or SEND on the battle bar) | Top-level `request_id`, `session_id` and `turn` are present | The player asks for it |
| **Post-command state** | No top-level `request_id`. Its `commandBinding.snapshot_sha256` equals the `snapshot_sha256` in the matching `m0/tactical-result.json` | Automatically, after an order ends `COMPLETED`, `INTERRUPTED` or `FAILED` |

No post-command state is published after `REJECTED`, or when the result says `snapshot_publication: "unavailable"`. Some checks can also withhold it. In those cases ask the player to SEND.

---

## Reading a tactical snapshot

`m0/state.json` is one JSON document. These are the parts you need. Fields are added over time; ignore keys you do not recognise. Never write them back.

| Field | Meaning |
|-------|---------|
| `type`, `published_at`, `snapshot_id` | Envelope. `snapshot_id` identifies the exported battle content |
| `commandBinding` | **Command authority.** Copy binding fields from here only |
| `commandBinding.snapshot_sha256`, `session_id`, `turn`, `state_version` | The four fields every order must carry |
| `commandBinding.map` | `width`, `height`, `depth` (number of elevations) |
| `commandBinding.selected_unit_id` | The unit the player had selected at export |
| `commandBinding.player_soldiers[]` | Roster soldiers on the map: `id`, `name`, `position [x,y,z]`, `kneeled`, `timeUnits` |
| `commandBinding.player_hwps[]`, `player_mc_hostiles[]` | Tanks (HWPs) and X-COM-controlled aliens, with per-action capability flags |
| `soldierControl.soldiers[]` | `controlMode: "ai"` or `"human"` per roster soldier, plus `hwps[]` and `mcHostiles[]` where present |
| `unitStateBrief.exceptions[]` | Readiness problems: unconscious, dead, panicking, berserk, mind-controlled, low morale or energy |
| `tactical.turn`, `tactical.side` | Turn number; `side` 0 = X-COM, 1 = aliens, 2 = neutral |
| `tactical.missionContext` | `missionType` (deployment id) and `missionClass` (derived category) |
| `tactical.units[]` | Every unit the export lets you know about. See below |
| `tactical.groundItems` | Observed items on the ground |
| `tactical.perceptionLog` | Bounded **historical** events: sightings, shots, explosions, psychological messages |
| `tactical.eventLog` | Weapon-fire events this session. `latestSeq` may be trimmed for size; always use `commandBinding.state_version` |
| `tacticalMapWindowV2`, `terrainMapBrief`, `terrainBrief`, `terrainFullAsciiBattlefield` | Terrain presentations. See [Terrain](#terrain) |
| `lastMoveOutcomeBrief`, `lastDropOutcomeBrief` | Present on post-command states after MOVE or DROP |
| `relay_export_shrink`, `*Omitted` keys | Something was trimmed to fit the relay size limit. Do not invent what was removed |

### Units

Unit ids: roster soldiers are `1`–`999999`. Ids of `1000000` and above are HWPs, aliens and civilians.

| Unit field | Meaning |
|------------|---------|
| `faction`, `originalFaction` | 0 X-COM, 1 alien, 2 neutral. Both 0 = friendly. Original 0 and current 1 = **your soldier under alien mind control**. Original 1 and current 0 = alien under X-COM control |
| `position` | `[x, y, z]`. Present only when known |
| `health`, `condition.maxHealth` | Hit points now and maximum |
| `fatalWounds` | Six counts, one per body part: head, torso, right arm, left arm, right leg, left leg (index 0–5). Each wound bleeds every turn |
| `condition.stunLevel`, `conscious`, `alive` | Stun damage; unconscious when stun reaches health |
| `condition.morale`, `energy`, `maxEnergy` | Morale 0–100; energy limits movement |
| `timeUnits` | TU now |
| `kneeled`, `facing.direction` | Posture; facing 0–7 (0 = north, then clockwise). On aliens, a `facing` object also marks a current sighting |
| `activeHand`, `hands`, `inventory`, `groundInventory` | Equipment. See the [equipment review](#mandatory-tactical-equipment-review) |
| `actionCosts`, `hands.*.actions` | TU costs of available actions for that weapon or item |
| `readiness.summary` | One of `ready_to_act`, `unconscious`, `dead`, `panicking`, `berserk`, `collapsing`, `battle_animation`, `incapacitated`, `unknown` |

**Health review.** For each friendly soldier check `health` against `maxHealth`, the sum of `fatalWounds`, stun close to health, low morale and readiness. A soldier with fatal wounds loses health every turn until healed.

---

<a id="soldier-ownership-ai-vs-human"></a>

## Unit ownership (AI vs human)

Every soldier starts under human control. The player assigns soldiers to you in the game: during a battle through the soldier's Inventory, **SQUAD**, **TO AI** / **TO PLAYER**; before a mission at the Base soldier screen with **ASSIGN TO AI**. Mind-controlled aliens can be lent to you for the current player turn only. The player can take any unit back at any time. **You cannot assign units to yourself.**

| Actor | You may order it when the current export shows |
|-------|-----------------------------------------------|
| Roster soldier | Listed in `commandBinding.player_soldiers` **and** `soldierControl.soldiers[]` row with `controlMode: "ai"` |
| Friendly HWP (tank) | Listed in `commandBinding.player_hwps`, `controlMode: "ai"`, and the action's flag is `true` (`hwpMoveExecutionSupported`, `hwpTurnExecutionSupported`, `hwpFireExecutionSupported`, `hwpGuidedLaunchExecutionSupported`) |
| X-COM-controlled alien | Listed in `commandBinding.player_mc_hostiles`, `controlMode: "ai"`, the matching `mc*ExecutionSupported` flag is `true`, and `xcomControlledHostileObservationV1` is present |

Not commandable:

- A `player_soldiers` row with `timeUnits: null` and `timeUnitsApplicability: "not_command_applicable"` (unconscious, dead, panicking, berserk or otherwise unable to act). It is listed for identity and position only.
- Your soldiers under **alien** mind control. They are threats; they never appear in `player_soldiers`.
- Any unit missing from the current `commandBinding`.

If `soldierControl` is missing, or its `availability` is not `"available"`, do not guess: ask the player which soldiers are assigned to you.

**Reclaim.** If the player takes a unit back between your order and its execution, the engine rejects or interrupts the order (`NOT_AI_CONTROLLED`, `authority_lost`). Treat that as the player's decision. Do not order that unit again until a fresh export shows it assigned to you.

---

## Mandatory battlefield status review

On every fresh `m0/state.json`, **before** terrain or orders:

1. Read `unitStateBrief.exceptions` first.
2. Treat psychological `perceptionLog` events (`*_observed`) as historical messages, not current state.
3. **Confirmed states:** readiness `panicking` or `berserk`; `mind_controlled_roster_soldier`; `xcom_controlled_hostile_unit`; `unconscious`; `dead`. **Heuristics only:** `low_morale_heuristic`, `low_energy_heuristic` — never describe these as active panic.
4. Check every command actor against [ownership](#unit-ownership-ai-vs-human). Distinguish alien-controlled X-COM soldiers (threats) from X-COM-controlled aliens (possibly yours).
5. **Hostile fair play.** Classify each unit in `tactical.units[]`:

| Unit in `units[]` | Classification |
|-------------------|----------------|
| `originalFaction` 1, `faction` 1, has `facing` | **Confirmed current line of sight** — a genuine alien you can see now. Only these are valid targets |
| `originalFaction` 0, `faction` ≠ 0, has `facing` | Your soldier under alien control, visible now. A threat, not a normal target |
| `faction` 2, has `facing` | Civilian. Never a target |
| In `units[]` without `facing` | Known to exist but no current sighting. Do not target |
| Not in `units[]` | No live position. A `perceptionLog` `last_seen` coordinate is history only |

- `perceptionLog` is bounded memory. A missing event does not mean a unit is hidden or absent.
- Never merge `perceptionLog` entries from different `sessionId` values.
- Casualty attribution in `perceptionLog` is not an authoritative "who killed whom" record.

---

## Mandatory tactical equipment review

Before terrain, MOVE or attacks, review **every friendly soldier**, including the player's, for awareness:

| Source | Meaning |
|--------|---------|
| `hands` (`right`, `left`) | Items in hand. `loaded.ammoType` and `rounds` for loaded weapons |
| `inventory` | Belt, backpack, shoulders and legs, with `slot` and grid position |
| `groundInventory` | Items on the soldier's own tile |
| `tactical.groundItems` | Observed items elsewhere on the map |

- Classify firearms and ammunition, grenades and explosives, medikits, stun weapons, psi-amps and mind probes.
- Each item has a `battleItemId`. **0 is a valid id.** Copy ids exactly; never reuse ids from an example. The same item can appear in more than one list; count it once.
- Read `actionCosts` and `hands.*.actions` for the real TU cost of snap, aimed, auto, throw, prime, use, melee, panic and mind control.
- HWPs: read `friendlyHwpObservationV1` (`fixedWeapons`, ammo, costs, facing). X-COM-controlled aliens: read `xcomControlledHostileObservationV1`.
- Equipment in the export does not prove an action is legal. TU, ownership, line of fire and the engine still decide.

---

## Terrain

### Coordinates

Positions are `(x, y, z)`. `x` increases east, `y` increases **south** (`y = 0` is the north edge), `z = 0` is ground level and higher numbers are higher floors. In a row string, character index is `x` (offset by the window's `x0`) and row index is `y` (offset by `y0`). Map size is in `commandBinding.map`.

### What the relay carries

| Presentation | Where | Content |
|--------------|-------|---------|
| **Local window** | `tacticalMapWindowV2` | Up to 24×24 tiles around the focus soldier, on one or more elevations. Separate layers per level |
| **Readable crop** | `terrainMapBrief.mapText` | One text block for the focus soldier's own level, with absolute coordinate labels. Walls drawn between cells. Read `terrainMapBrief.legendShort` |
| **Whole battlefield** | `terrainFullAsciiBattlefield` | Every elevation, whole map, when it fits (see below) |
| Summary | `terrainBrief` | Totals and warnings. May be compacted |

The raw packed terrain is usually removed from the relay copy (`tactical.terrainOmittedForRelay`). That is normal. Command binding still covers the full battle.

### Whole-battlefield map (`terrainFullAsciiBattlefield`)

The standard launcher turns this on. It is omitted when the snapshot would exceed the relay size limit; then `terrainFullAsciiBattlefieldOmitted.reason` explains why (for example `exceeds_relay_target_bytes`).

- `wireFormat: "joined_rows_v1"` — each channel is **one string**, rows joined with `\n`. Split on `\n`: element `y` is row `y`, character `x` is column `x`. Every row is exactly `map.width` characters.
- `levels[]` — one entry per elevation, sorted by `z`. Each has `channels.visibility`, `channels.floor`, `channels.edgeNorth` and `channels.edgeWest`.
- **There is no `channels.tactical` composite on the relay.** Build your own picture from the four channels.
- `legendId: "full-ascii-battlefield-v1"` — the legend is given by reference. It is reproduced below.
- `hints.vertical` — entrances and grav lifts by position. `hints.gravLiftStructures` — grouped grav-lift columns.
- `presentationOmissions` — what this map cannot show (TU costs, sight blocking, smoke and fire, south and east walls as separate channels, unit positions).

Unit positions are not in the terrain channels. Overlay them yourself from `tactical.units[]`.

### Legend (`full-ascii-battlefield-v1`, also used by the window layers)

**visibility**

| Glyph | Meaning |
|-------|---------|
| `?` | Never discovered |
| `:` | Discovered, not currently in line of sight (remembered) |
| `.` | Currently in line of sight |

**floor**

| Glyph | Meaning |
|-------|---------|
| `?` | Undiscovered |
| `o` | Open floor |
| `x` | Impassable floor or solid object |
| `O` | UFO interior or special floor |
| `A` | Open air — no floor (you can fall or fly here, not walk) |
| `:` | Discovered, not currently visible |
| `G` | Grav-lift floor, currently visible |
| `g` | Grav-lift floor, remembered |

**edgeNorth** (wall on the tile's north side) and **edgeWest** (wall on its west side)

| Glyph | Meaning |
|-------|---------|
| `?` | Undiscovered |
| space | No wall on this side |
| `.` | Discovered, no wall exported |
| `W` | Impassable wall |
| `p` | Passable structural edge |
| `D` | Door, closed, seen now |
| `d` | Door, open, seen now |
| `U` | Door remembered; current state unknown |
| `:` | Remembered wall, not currently visible |

A wall on a tile's south side is the next tile's north edge; a wall on its east side is the next tile's west edge.

### Local window (`tacticalMapWindowV2`)

- `focus` — the soldier the window is centred on: `soldierId`, `soldierName`, `position`, `z`. It is the **selected unit** (`commandBinding.selected_unit_id`) when that is a friendly X-COM unit, otherwise the first friendly unit.
- `levels[]` — one entry per included elevation, each with `window` (`x0`, `y0`, `x1`, `y1`, absolute), `layers` (`visibility`, `floor`, `edgeNorth`, `edgeWest`, `edgeSouth`, `edgeEast`, each an **array of row strings**) and `verticalTransitions` (grav lifts and entrances seen in the window).
- `levelSelection` — `primaryZ` (the focus level), `includedLevels`, `omittedLevels`, `friendlyLevels`, `onDemandLevels` and a `note`. At most one extra elevation is normally included, chosen for stairs, entrances or grav lifts in the window. A three-level grav column at the focus includes both neighbours.
- `truncated` and `truncation` — the window shrank (down to 8×8) or levels were dropped to fit 32 KiB.
- `pathfindingGuaranteed: false` on vertical links. A grav lift or ramp in the export is not a promise you can path through it.

**Examples (sanitized, from a live session):**

| Focus | Result |
|-------|--------|
| A soldier at `(43,19,0)` on open ground | `primaryZ` 0, `includedLevels [0]`, `omittedLevels [1]` |
| A soldier at `(19,27,1)` on an upper floor | `primaryZ` 1, `includedLevels [0,1]` |

These show the selection rule working. They do not promise which levels another map will include.

### Getting a better-focused window

The window follows the player's selected soldier at SEND. To see terrain around a different soldier or floor, **ask the player to select that soldier and SEND**. For example: "Please select the soldier on the upper floor and press SEND."

This only moves the window. It never reveals undiscovered tiles, and it does not guarantee that every elevation is included. You never need to end a turn to refresh a map.

<a id="omitted-elevations-and-other-terrain"></a>

### Omitted elevations and other terrain

In order of preference:

1. **`terrainFullAsciiBattlefield`**, when present, already contains every elevation of the whole map.
2. **Ask the player to select a soldier on that level and SEND.**
3. **Ask the player** to describe what they see on screen. Treat the answer as an observation, not as exact geometry.

`m0/terrain-query.json` is a legacy request path. The standard UFO-B launcher runs the relay in on-demand mode, which does not service it, so a query would never be answered. Do not write it. Older notes that point to it are obsolete.

### Fair play with terrain

- `?` means unknown, not empty.
- `o` does not guarantee a walkable path; doors, units, rubble and height still matter.
- Visibility is not walkability. Walkability is not line of fire.
- Remembered (`:` and `U`) tiles may have changed since last seen.
- The map shows no smoke, fire or terrain damage.
- Craft and UFO deck elevations vary by map. Confirm `z` from unit positions and verified MOVE results, never from lore or mission type.

---

<a id="one-active-command"></a>

## One active command

Before **every** publish:

1. **`m0/tactical-command.json` is absent.** If it exists, stop. It is either your previous order still waiting, or something you must not touch.
2. **After your first order:** `m0/tactical-result.json` must show your previous `command_id` and the same `session_id`, with a terminal status (`COMPLETED`, `FAILED`, `REJECTED` or `INTERRUPTED`). You need both the matching result **and** the empty inbox.
3. **`ACCEPTED` or `EXECUTING` is not terminal.** Wait. Do not publish.
4. **Ambiguous previous result** — wrong or missing `command_id`, different `session_id`, non-terminal, or you cannot tell which order it belongs to: **hard stop**. Ask the player to RETRIEVE, or to describe what happened.
5. **Fresh binding.** Plan from a state that is current:
   - after `COMPLETED`, `INTERRUPTED` or `FAILED`: the matching post-command state (its `commandBinding.snapshot_sha256` equals the result's `snapshot_sha256`, same session and turn), or a new SEND;
   - after `REJECTED`: the state you used is still valid only if nothing has happened since. If the rejection was a stale binding, or you are unsure, ask for SEND;
   - after anything the player did, or the aliens' turn: a new SEND.

   Copy all four binding fields from the **same** state.

---

<a id="submitting-orders"></a>

## Submitting an order

<a id="direct-github-external-agent"></a>

### Direct GitHub (external agent)

1. Build the order from the current `commandBinding`, the [command reference](#command-schema) and the actor's current authority.
2. Confirm `m0/tactical-command.json` is absent on the agreed branch.
3. **Create** the file with your GitHub tool's create operation. The write must fail if the file already exists. Do not pass a file SHA, "update", "overwrite" or "force" option. On the GitHub REST API, this is the contents `PUT` with **no** `sha` field: it returns 422 when the file exists. Use a short commit message, for example `order move-a1-0003`.
4. Content is a single JSON object, UTF-8, with exactly the fields in the reference. **Any extra key is rejected.**
5. **On a conflict or an unclear response**, read the inbox and the latest result:
   - inbox contains your exact order → it is already submitted; wait;
   - result shows your `command_id` as terminal → it already finished;
   - anything else → stop. Leave the inbox as it is and tell the player.
6. Tell the player in one line what you ordered. They RETRIEVE, or Auto Retrieve picks it up within its interval.
7. Read `m0/tactical-result.json` until it shows your `command_id` with a terminal status, then confirm `m0/tactical-command.json` is gone. Ask the player to RETRIEVE if nothing happens after a reasonable wait.

**`command_id`** must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` and be new for every order, including retries after a rejection. A readable scheme helps everyone: `move-a1-0007`, `kneel-a2-0008`.

### Local CLI (player's own tooling, optional)

Players who run the Companion source may publish through `node m0-publish/publish-tactical-command-once.cjs --dry-run | --publish --path <draft>`. An external agent does not need it. The same one-active-command and verification rules apply.

---

<a id="terminal-results"></a>

## Results and verification

`m0/tactical-result.json` common fields: `schema_version`, `command_id`, `command_type`, `status`, `session_id`, `turn`, `actor_unit_id`, and where relevant `reason`, `reason_code`, `outcome_certainty`, `starting_position`, `final_position`, `remaining_tu`, `tu_spent`, `kneeled`, `destination_reached`, `movement_stop_reason`, `snapshot_sha256`, `snapshot_publication`. Unknown keys are informational.

| Status | Terminal? | Meaning |
|--------|-----------|---------|
| `ACCEPTED`, `EXECUTING` | No | Wait |
| `REJECTED` | Yes | Refused before execution. Nothing changed |
| `COMPLETED` | Yes | The engine finished the action. See the per-type meaning below |
| `INTERRUPTED` | Yes | Stopped part-way. **Something may have happened** |
| `FAILED` | Yes | Accepted but did not finish successfully. TU and effects may still have been spent |

Always match `command_id` **and** `session_id`.

### Uncertain outcomes

`INTERRUPTED` with `outcome_certainty: "uncertain"` or `reason_code: "EXECUTION_OUTCOME_UNCERTAIN"` claims neither success nor failure. Do not derive position, hit, placement or TU from it. Do not describe it as "did not happen". Do not re-issue the same intent. Refresh the battlefield and plan anew.

### Did the attack launch? (`execution_launched`)

The Companion's derived reports classify every attack result as launched **true**, **false** or **null**. You will not find this flag in `tactical-result.json`; derive it from `status` yourself with the same rule:

| Status | Launched | Read as |
|--------|----------|---------|
| `COMPLETED` | **true** | At least one projectile, throw, launch or strike happened. Not a hit or a kill |
| `REJECTED` | **false** | Refused before anything happened |
| `INTERRUPTED` (any certainty), `FAILED` | **null — unknown** | It may have fired. Check ammo, TU, `perceptionLog` and casualties on a fresh state |

"Verified interruption" means the engine verified *that it stopped*, not *that nothing fired*. Isolated engine testing confirmed interrupted bursts and guided missiles that had already launched. A missile already in flight finishes its route.

### MOVE, HWP_MOVE, MC_MOVE

| Status | Meaning |
|--------|---------|
| `COMPLETED` | Actor on the commanded destination |
| `INTERRUPTED` | Partial progress. `final_position` is where it stopped |
| `FAILED` | No successful walk |

Success requires `COMPLETED`, `final_position` equal to the commanded `destination` **including z**, and `destination_reached: true` when present. If they disagree, treat it as not successful and replan from a fresh state. On `INTERRUPTED` or `FAILED`, `status` wins over `destination_reached`.

`movement_stop_reason`, when present:

| Value | Meaning |
|-------|---------|
| `hostile_spotted` | New contact during the walk |
| `reaction_fire` | An enemy reaction shot was committed. Not proof of a hit |
| `path_blocked`, `proximity_grenade`, `insufficient_time_units`, `insufficient_energy`, `actor_incapacitated`, `authority_lost` | As named |
| `movement_incomplete`, `no_progress` | Generic; cause not confirmed |
| absent | Do not invent a cause from coordinates |

After an interruption, plan from `final_position` with a new `command_id`. Never continue to the old destination automatically. On ramps, doors and grav lifts, move in short steps and confirm each step's `z`.

### Directed fire (`SNAP_SHOT`, `AIMED_SHOT`, `AUTO_SHOT`, `HWP_FIRE`, `MC_*_SHOT`)

- `COMPLETED` = at least one projectile launched. `AUTO_SHOT` may complete after the first round.
- `REJECTED` with "No line of fire to visible target" = preflight refusal. `FAILED` with `STR_NO_LINE_OF_FIRE` = refused after acceptance.
- Ignore `destination_reached` on fire results.
- Confirm hits and kills only from a fresh state: the target's `health`, readiness, absence with a death event, or the after-action report.

### Guided launch (`GUIDED_LAUNCH`, `HWP_GUIDED_LAUNCH`)

- `COMPLETED` confirms the launch, not that the last waypoint was the impact tile or that anything died.
- `eventLog` may record one `weapon_fired` per waypoint of a single missile. Do not count them as several rounds.
- Check remaining ammo and TU on the fresh state.

### DROP

`COMPLETED` may include `ground_placement`. Confirm the item's location from the next state's `lastDropOutcomeBrief` and `groundInventory`, not from the status alone.

### Medikit (`HEAL`, `STIMULANT`, `PAINKILLER`)

- `COMPLETED` includes `target_unit_id` and `tu_spent`; `HEAL` may include `target_revived`.
- `MEDIKIT_APPLICATION_FAILED` = the engine's own target did not match yours. No charge or TU was used, and nothing was healed.

### Psionics and Mind Probe

- `PSI_PANIC` `COMPLETED` = the attempt was made. Whether the target panicked is shown only on later states.
- `PSI_MIND_CONTROL` `COMPLETED` = executed and TU spent. Confirm control on the next SEND.
- `MIND_PROBE_USE` `COMPLETED` = executed. Read the probed stats from `tactical.mindProbeObservationsV1` on the next state.
- `PSI_PANIC_APPLICATION_FAILED`, `PSI_MIND_CONTROL_APPLICATION_FAILED` and `MIND_PROBE_APPLICATION_FAILED` = refused at application, no effect; use a new id after a fresh binding.

### Melee (`MELEE_ATTACK`)

`COMPLETED` = the strike finished and TU were spent. Read `melee_hit`, `target_status` (`active`, `unconscious`, `dead`), `target_incapacitated`, `target_killed`. A hit on a target still `active` did not stun it. Confirm on a fresh state.

### Verifying the effect

After every terminal result:

1. Read the matching post-command state, or ask for SEND.
2. Compare the actor's `position`, `timeUnits`, `kneeled`, `facing`, ammo and inventory with what you expected.
3. Re-run the status review: new contacts, wounds, panic.
4. Only then plan the next order.

Example from a live session (sanitized): an AI-owned soldier at TU 66 was ordered to KNEEL. Auto Retrieve delivered it. The result matched the `command_id` and session, status `COMPLETED`. The inbox was retired. A post-command state arrived automatically, showing the soldier kneeling at TU 62.

---

<a id="command-schema"></a>

## Command reference (40 types)

### Envelope (every command)

```json
{
  "schema_version": 1,
  "command_id": "move-a1-0001",
  "command_type": "MOVE",
  "actor_unit_id": 1,
  "destination": { "x": 2, "y": 3, "z": 0 },
  "snapshot_sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "session_id": "a1b2c3d4e5f6789012345678abcdef01",
  "turn": 1,
  "state_version": 7
}
```

The digest and session above are placeholders. Copy `snapshot_sha256` (64 lowercase hex), `session_id` (32 lowercase hex), `turn` and `state_version` from the current `commandBinding`. For another type, set `command_type` and replace `destination` with that type's fields only.

- `actor_unit_id` and `target_unit_id`: positive integers from the current export.
- Battle item ids: non-negative integers. **0 is valid.**
- Coordinates: objects `{ "x", "y", "z" }` with integers 0–255, inside the map.
- `active_hand`: `"STR_LEFT_HAND"` or `"STR_RIGHT_HAND"`.
- Inventory slots: `STR_RIGHT_HAND`, `STR_LEFT_HAND`, `STR_BELT`, `STR_BACK_PACK`, `STR_RIGHT_SHOULDER`, `STR_LEFT_SHOULDER`, `STR_RIGHT_LEG`, `STR_LEFT_LEG`. Hands use grid `0,0`.
- **Not supported:** `END_TURN`, any other type, any extra key.

### Support levels

All 40 types are parsed by the Companion **and** dispatched by the engine; none is parse-only. Support still differs in how thoroughly each has been exercised and in runtime gates. "Live" means confirmed by the owner in a real game; most live checks predate the UFO-B fire, throw, guided-launch and melee corrections, which were verified in isolated engine tests.

| Level | Types |
|-------|-------|
| **Live-confirmed on the UFO-B02 beta** | `KNEEL` |
| **Live-confirmed on earlier builds, tested since** | `MOVE`, inventory and reload family, `HEAL` (same-tile patient), `PSI_MIND_CONTROL`, `HWP_MOVE`, `HWP_TURN`, `HWP_FIRE`, `HWP_GUIDED_LAUNCH` |
| **Engine- and relay-tested, not yet live-confirmed on UFO-B** | `STAND`, `TURN_FACE`, `SNAP_SHOT`, `AIMED_SHOT`, `AUTO_SHOT`, `PRIME`, `THROW`, `GUIDED_LAUNCH`, `RELOAD`, `UNLOAD`, `INVENTORY_MOVE`, `PICKUP`, `DROP`, `STIMULANT`, `PAINKILLER`, `PSI_PANIC`, `MIND_PROBE_USE`, `MELEE_ATTACK`, and the `MC_*` family |
| **Gated or limited** | `MELEE_ATTACK` needs the launcher's melee gate (on in the standard launcher; otherwise `MELEE_EXECUTION_DISABLED`). `GUIDED_LAUNCH` and `HWP_GUIDED_LAUNCH` need a current local rules reference. `HEAL` on an **adjacent** patient is unverified. `MC_KNEEL` and `MC_STAND` are rejected for stock aliens, so they do nothing useful in stock UFO Defense |
| **Not available** | `END_TURN`; reaction-fire and TU-reserve settings; orders for your soldiers under alien control |

Treat a less-tested type with extra care: verify each result on a fresh state before relying on it.

### Soldier commands

| `command_type` | Extra fields | Execution |
|----------------|--------------|-----------|
| `MOVE` | `destination` | async |
| `KNEEL` | — | sync |
| `STAND` | — | sync |
| `TURN_FACE` | `target` (a tile to face; not the actor's own tile) | sync |
| `SNAP_SHOT`, `AIMED_SHOT`, `AUTO_SHOT` | `target`, `active_hand` | async |
| `GUIDED_LAUNCH` | `active_hand`, `waypoints` (ordered, non-empty array of coordinates) | async |
| `PRIME` | `active_hand`, `fuse_timer` 0–23 | sync |
| `THROW` | `target`, `active_hand` | async |
| `RELOAD` | `weapon_battle_item_id`, `ammo_battle_item_id` (different ids) | sync |
| `UNLOAD` | `weapon_battle_item_id`, `loaded_ammo_battle_item_id` (different ids) | sync |
| `INVENTORY_MOVE` | `item_battle_item_id`, `source_slot`, `destination_slot`, `destination_x`, `destination_y`; optional `source_x` **and** `source_y` together | sync |
| `PICKUP` | `item_battle_item_id`, `ground_position`, `destination_slot`, `destination_x`, `destination_y` | sync |
| `DROP` | `item_battle_item_id`, `source_slot`; optional `source_x` **and** `source_y` together | sync |
| `HEAL` | `target_unit_id`, `medikit_battle_item_id`, `active_hand`, `body_part` 0–5 | sync |
| `STIMULANT`, `PAINKILLER` | `target_unit_id`, `medikit_battle_item_id`, `active_hand` | sync |
| `PSI_PANIC`, `PSI_MIND_CONTROL` | `target_unit_id`, `psi_amp_battle_item_id`, `active_hand` | sync |
| `MIND_PROBE_USE` | `target_unit_id`, `mind_probe_battle_item_id`, `active_hand` | sync |
| `MELEE_ATTACK` | `target_unit_id`, `melee_weapon_battle_item_id`, `active_hand` | async |

### HWP commands

| `command_type` | Extra fields | Execution |
|----------------|--------------|-----------|
| `HWP_MOVE` | `destination` | async |
| `HWP_TURN` | `target`, `turn_part`: `"body"` or `"turret"` | sync |
| `HWP_FIRE` | `target`, `fire_mode`: `"snap"` or `"aimed"`, `weapon_battle_item_id` (the fixed weapon's id) | async |
| `HWP_GUIDED_LAUNCH` | `weapon_battle_item_id`, `waypoints` | async |

The HWP's fixed weapon and its loaded ammo have different ids; take the weapon id from `friendlyHwpObservationV1.fixedWeapons`. There is no HWP reload order.

### X-COM-controlled alien commands

Fourteen types with the same fields as the soldier version: `MC_MOVE`, `MC_TURN_FACE`, `MC_KNEEL`, `MC_STAND`, `MC_SNAP_SHOT`, `MC_AUTO_SHOT`, `MC_AIMED_SHOT`, `MC_PRIME`, `MC_THROW`, `MC_RELOAD`, `MC_UNLOAD`, `MC_INVENTORY_MOVE`, `MC_PICKUP`, `MC_DROP`. Control lasts only for the current player turn. Recheck ownership, faction and capability on every export.

### Per-type requirements

- **Directed fire:** a target you have line of fire to, a loaded weapon in `active_hand`, and the mode's TU. A visible enemy does not guarantee a valid shot.
- **Guided launch:** the launcher in `active_hand` (soldier) or its fixed weapon id (HWP), compatible loaded ammo, TU, and waypoints inside the map. The waypoint limit comes from the game's rules for that weapon and ammo; if `m0/rules-reference.json` is absent, keep routes short and expect a rejection naming the limit. `z` is real: climb early to clear friendly soldiers and obstacles, travel, then descend. A valid coordinate is not a clear flight path. Targeting `?` terrain is a risk you take knowingly.
- **Grenades:** `PRIME` then `THROW` are two orders. A primed grenade stays live in the hand.
- **Medikit:** medikit in `active_hand`; `target_unit_id` a friendly roster soldier. The engine resolves the patient from the actor's position and facing; if that differs from your target you get `MEDIKIT_APPLICATION_FAILED`. Same-tile unconscious patients are the confirmed path. Adjacent patients usually need `TURN_FACE` first and are unverified live. For `HEAL`, choose a `body_part` that has a fatal wound.
- **Psionics:** Psi-Amp in `active_hand`, the soldier's psi skill above zero, TU, and a genuine alien with confirmed current line of sight.
- **Mind Probe:** the `mindProbeUseExecutionSupported: true` flag on the soldier's binding row, the probe held, TU, and a genuine alien in current line of sight.
- **Melee:** a melee weapon (for example a stun rod) in `active_hand`, an adjacent genuine alien in current sight. Range is checked by the engine.

### Example payloads

Merge one row with the envelope. Replace every id and coordinate with values from the current export.

| `command_type` | Extra fields |
|----------------|--------------|
| `KNEEL` | *(none)* |
| `TURN_FACE` | `{"target":{"x":5,"y":3,"z":0}}` |
| `SNAP_SHOT` | `{"target":{"x":4,"y":4,"z":0},"active_hand":"STR_RIGHT_HAND"}` |
| `GUIDED_LAUNCH` | `{"active_hand":"STR_RIGHT_HAND","waypoints":[{"x":21,"y":3,"z":2},{"x":12,"y":20,"z":0}]}` |
| `PRIME` | `{"active_hand":"STR_LEFT_HAND","fuse_timer":0}` |
| `RELOAD` | `{"weapon_battle_item_id":12,"ammo_battle_item_id":0}` |
| `PICKUP` | `{"item_battle_item_id":0,"ground_position":{"x":2,"y":3,"z":0},"destination_slot":"STR_RIGHT_HAND","destination_x":0,"destination_y":0}` |
| `HEAL` | `{"target_unit_id":2,"medikit_battle_item_id":0,"active_hand":"STR_RIGHT_HAND","body_part":1}` |
| `HWP_FIRE` | `{"target":{"x":4,"y":4,"z":0},"fire_mode":"snap","weapon_battle_item_id":0}` |
| `MIND_PROBE_USE` | `{"target_unit_id":1000000,"mind_probe_battle_item_id":0,"active_hand":"STR_LEFT_HAND"}` |

---

<a id="two-relay-lifecycles-daemon-vs-auto-retrieve"></a>

## Relay lifecycle: SEND, RETRIEVE, Auto Retrieve

The player's PC runs the game and a relay process. The relay acts only when the player asks or Auto Retrieve fires. It never invents orders.

| Player action | Effect on the relay |
|---------------|---------------------|
| **Tactical SEND** (F6, or SEND on the battle bar) | Publishes `m0/state.json` |
| **Strategic SEND** (SEND on a Base screen) | Publishes `m0/base-state.json`. Leaves `m0/state.json` untouched |
| **RETRIEVE** (battle only) | Fetches one order from the inbox, runs it, publishes `m0/tactical-result.json`, deletes the inbox and, after `COMPLETED`/`INTERRUPTED`/`FAILED`, publishes a post-command `m0/state.json` |
| **Auto Retrieve** (AUTO:ON in battle) | Runs RETRIEVE every 30 s by default (15–120 s). **Off at the start of every battle** and after loading |
| Battle debrief finishes | The relay publishes `m0/battle-aar.json` and its archive copy, normally within a short time |

SEND status messages the player may report: **Published** (new file on the relay), **Unchanged** (the file already on the relay is current), **Deferred: RATE LIMIT** (try again in a minute), **Failed** / **Failed: AUTH** (nothing published), **Manual upload required** (too large; nothing new on the relay).

RETRIEVE messages: **Order completed**, **Order rejected**, **Order failed**, **No new orders** (the inbox was empty — not a failure). The in-game label describes the last order the engine finished, which is not always the latest RETRIEVE attempt. `m0/tactical-result.json` is the record you verify against.

The SEND button changes colour when the battle has changed since the last published briefing. A gold SEND means "unpublished changes", not "order succeeded".

### What does not advance `state_version`

`state_version` counts deliberate weapon-fire events in the current session. Movement, kneeling, doors, alien turns, turn changes, panic and many other changes **do not advance it**. The engine checks the whole `snapshot_sha256`, so a stale binding is still rejected. Never judge freshness by `state_version` alone.

---

## Sessions, save/load and mission transitions

| Event | Consequence |
|-------|-------------|
| New battle | New `session_id`. `perceptionLog`, `eventLog` and the weapon-fire count start empty. Auto Retrieve is off |
| **Loading a battle save** (even the same battle) | **New `session_id`**, logs restart. AI assignments saved in the battle are kept. Every earlier binding is dead |
| Turn change | `turn` increases; positions, TU and visibility change. SEND before ordering |
| Battle ends | `m0/state.json` keeps the last tactical state; it is history now. An after-action report follows |
| Back at base / Geoscape | Strategic layer. Read `m0/base-state.json` after a Base SEND. No tactical orders are possible |

After any session change:

1. Do not reuse ids, positions, bindings or `perceptionLog` memories from the old session as current facts.
2. Check the inbox and latest result. A result from another session is history. If an inbox file from the old session is still present, do not touch it; ask the player to RETRIEVE in the new battle so the relay can retire it.
3. Ask for a fresh SEND and rerun the reviews.

Campaign identity: `soldierControl.campaign_id` and `soldierControl.tactical_battle_id` (when present), `m0/base-state.json` `identity.campaign_id`, and the after-action report's `identity`. If they disagree, you may be looking at another campaign's files. Ask the player before relying on them.

---

## Strategic play and after-action reports

### `m0/base-state.json`

A strategic snapshot from a Base screen SEND. Envelope: `kind: "strategic_base_snapshot"`, `request_id`, `published_at`, `snapshot_sha256`. Content includes:

- `identity` — `campaign_id`, `save_display_name`, `difficulty`, `ironman`, `months_passed`, `game_date`, `exported_at_ms`;
- `finances` — funds and monthly history;
- `bases[]` — facilities, storage, soldiers (rank, stats, wounds, recovery days), aircraft, research and manufacturing;
- detected world state where the game has detected it (UFOs, mission sites).

It is information only; there are **no strategic commands**. Advise the player, who makes every strategic decision in the game. The export follows the game's own discovery rules; do not speculate about what the player has not discovered.

### After-action reports (`m0/battle-aar.json`)

A compact debrief published after a battle is finalized. `kind: "battle_aar_relay"`, `type: "battle_aar_compact"`, `status: "finalized"`.

| Field | Meaning |
|-------|---------|
| `identity` | `campaign_id`, `tactical_battle_id`, `tactical_session_id`, `mission_statistics_id`, `mission_type`, `region`, `country`, `game_time` |
| `outcome` | `success`, `aborted`, `score`, `rating`, `loot_value`, `score_breakdown`, `provisional` |
| `debrief` | `lost_in_service`, `wounded` (with recovery days), `promotions`, `commendations`, `stat_increases` |
| `data_quality` | What was projected or kept local-only, and `missing_fields` |

- It is the debrief summary, not a tactical log. Kill-by-kill detail stays on the player's PC.
- A report may be missing: battles before the Companion, a report rejected for a campaign mismatch, or one not yet published. Absence is not proof of anything.
- Match `identity.tactical_session_id` to the battle you played before drawing conclusions. Treat `provisional: true` as subject to change.

---

## Recovery

| Situation | Action |
|-----------|--------|
| Inbox present | Do not overwrite. Wait, or ask the player to RETRIEVE |
| `ACCEPTED` / `EXECUTING` for a long time | Ask the player to RETRIEVE, or whether the game is paused or busy. Do not publish |
| Ambiguous or unmatched result | Hard stop. Ask the player |
| No fresh state after a terminal result | Ask for SEND |
| `snapshot_publication: "unavailable"` | The order's outcome stands; only the post-command state is missing. Ask for SEND. Never repeat the order to get a state |
| `STALE_*` rejection | The binding was out of date. Ask for SEND; compose anew |
| `NOT_AI_CONTROLLED` | The player has not assigned (or has reclaimed) that unit |
| `EXECUTOR_DISABLED` | The game was not started with the Companion launcher. Ask the player to restart through it |
| `UNSUPPORTED_COMMAND_TYPE` | Wrong `command_type` |
| `relay_export_shrink` or `*Omitted` fields | Content was trimmed for size. Use other presentations or ask for a better-focused SEND |
| `MOVE` `COMPLETED` but wrong tile or `z` | Not a success. Refresh, then move in shorter steps |
| Guided launch: rules reference missing, stale or for another campaign | The player exports it in the current game with **Ctrl+Shift+R**, then SENDs. Use a new `command_id` after the rejection is retired. Never invent a waypoint limit |
| `MEDIKIT_APPLICATION_FAILED` | Nothing healed. Fix position or facing (`TURN_FACE`), refresh, new id. Same-tile patients are most reliable |
| `PSI_PANIC_APPLICATION_FAILED`, `PSI_MIND_CONTROL_APPLICATION_FAILED`, `ZERO_PSI_SKILL`, `PSI_AMP_NOT_IN_HAND` or psi `REJECTED` | Line of sight, TU, target faction or stale binding. Refresh; choose a confirmed visible alien |
| `MELEE_EXECUTION_DISABLED` | The melee gate is off. The player restarts through the standard launcher |
| Melee `FAILED`, `MELEE_ATTACK_FAILED` | Range, sight, TU or an interrupted animation. Do not assume a hit or a stun. Refresh |
| Melee `EXECUTING` left over after a load | The relay settles it as `FAILED` or `INTERRUPTED`. Never republish the same id expecting another swing |
| Order interrupted by reclaim | The player took the unit back. Respect it |
| The player says the game froze or crashed | Stop ordering. Ask them to save if possible and restart through the launcher. After restart, treat every previous order and binding as history until the inbox and result are checked |

---

## When to ask the human

Ask a short question when:

- you cannot tell whether a battle is in progress, or which snapshot is current;
- the inbox is occupied, or a result does not match your order;
- `soldierControl` is missing, or you are unsure which units are yours;
- terrain that matters is unknown or omitted (ask for a better-focused SEND, or a description);
- the player reported sounds, doors or sightings you should take into account;
- an order would put a human-controlled soldier, a civilian, a mission objective or a capture opportunity at risk;
- you want a capture, a withdrawal or a change of plan that affects the player's strategy;
- you have finished with your units this turn (say so; the player decides when to end the turn);
- anything requires the game UI: SEND, RETRIEVE, Auto Retrieve, assignment, saving, loading, the rules reference (Ctrl+Shift+R), the inventory screen or End Turn.

Keep questions concise and say why the answer matters. Do not ask for approval of each ordinary order for your own units.

### Required notification: late-mission alien hunting

Under default OpenXcom rules the remaining aliens begin hunting X-COM after turn 20, or after turn 10 when two or fewer hostile units remain alive (unseen aliens included). A mission may set another threshold. The export does not show the threshold or whether hunting is active.

- **You must tell the player** when the default threshold is reached, or the first time you notice it has passed. Use a known mission-specific threshold when the player has told you one. Say it once; do not repeat it every turn.
- For the low-count trigger, mention it only as a possibility. Never infer hidden alien counts or positions.
- What to do about it is advice, not a rule. The [tactical guide](COMPANION-TACTICAL-GUIDE.md#late-mission-alien-hunting) recommends defensive positions; the player's strategy and objectives decide.

---

## Maintainer references

For people maintaining the Companion, not for the agent. These paths are inside the Companion source tree on the player's PC. They are not on the relay, and some are not in every release package.

| Topic | Source |
|-------|--------|
| Command parser (field rules) | `m0-publish/lib/tactical-command.cjs` |
| Command binding and composers | `m0-publish/lib/command-binding.cjs` |
| Engine command whitelist | `engine/OpenXcom/src/Engine/CompanionCommandRuntime.cpp` |
| Hostile classification | `m0-publish/lib/hostile-intelligence-consumer.cjs`, `unit-state-brief.cjs` |
| Briefing workflow mirror | `m0-publish/lib/tactical-briefing-ai-workflow.cjs` |
| MOVE, fire and guided results | `m0-publish/lib/move-result-consumer.cjs`, `fire-result-consumer.cjs`, `guided-launch-result-consumer.cjs`, `outcome-certainty.cjs` |
| Post-command state | `m0-publish/lib/post-command-tactical-publish.cjs` |
| Terrain presentations | `m0-publish/lib/terrain-tactical-map-window-v2.cjs`, `terrain-map-brief.cjs`, `terrain-full-ascii-battlefield.cjs`, `terrain-full-ascii-relay.cjs`, `terrain-tactical-map.cjs` |
| Strategic and after-action publishing | `m0-publish/lib/strategic-publish.cjs`, `battle-aar-relay-publish.cjs`, `battle-aar-compact-project.cjs` |
| Relay paths | `m0-publish/lib/relay-config.cjs` |

Player setup: `RELAY-SETUP.md` and `README.md` in the release package.
