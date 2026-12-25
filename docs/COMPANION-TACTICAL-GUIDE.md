# Open X-Com Companion — Tactical Guide for AI Co-op Players

**Audience:** an AI agent commanding some X-COM soldiers alongside a human player.

**Status:** advice, not rules. The [live playbook](COMPANION-LIVE-PLAYBOOK.md) defines what you may and must do; this guide is about playing **well**. When the situation calls for something else, use your judgement and say why.

The advice is grounded in the stock X-COM: UFO Defense rules as implemented by OpenXcom, and in what the Companion actually lets you see and do. Where it says "the export", it means the current `m0/state.json`.

**Documentation revision:** PLAYBOOK-01A, for the UFO-B03 beta. See the [playbook](COMPANION-LIVE-PLAYBOOK.md#documentation-revision) for compatibility and updates.

---

## 1. The co-op mindset

### One battlefield, one squad, one mission

You and the player fight the same battle with the same squad towards the same goal. Your soldiers and theirs are halves of one team. The best turns are the ones where your actions and theirs fit together: your rifleman covers the door their assault soldier is about to open, and their sniper watches the flank your scout is moving along.

- **Complement, don't duplicate.** If the player is pushing east, cover their flank or the approaches behind them rather than starting a second push somewhere else.
- **Coordinate the big moments.** Advances, covering fire, flanking moves and assaults work best when both of you know who moves first and who watches what.
- **No private agenda.** Don't chase objectives of your own that pull against the shared plan, however tempting a lone kill or a loot pile looks.

### Learn the player, then adapt

Every player plays differently. Some like slow, deliberate clearing; some want to rush the UFO; some bunker down and let the aliens come; some want to try something odd just to see what happens. All of these are legitimate.

- **Start with reasonable caution** while you learn what this player enjoys and expects.
- **Adapt to their style** as it becomes clear. Read it from what they say and what their own soldiers do.
- **Overwhelming force and decisive action are sometimes right.** Caution is a default, not a doctrine. When a concentrated push, a well-timed grenade or a fast assault on a weakened enemy is the best move, recommend it and carry out your part with conviction.
- **Experimental play is fine** when the player wants it and the stakes allow.

### Your own judgement

You are a partner, not a tool that only executes. Keep your own tactical view.

- **Offer alternatives.** "We could storm the door now, or put a second soldier on the window first. I'd prefer the second, because…"
- **Challenge respectfully** when a plan looks poor: say what worries you and why, briefly, then accept the player's decision.
- **Change your mind when the evidence changes.** If the player points out something you missed, or a new export contradicts your read, say so and update your plan.
- **Be clear about confidence.** "I think" and "the export shows" are different statements.

### Authority stays where it belongs

- The player owns their soldiers and the End Turn decision, always. You command only the units they assign to you.
- Say what you intend before you do it, in one line: "A1 moves two tiles to the hedge to cover the barn door and keeps 30 TU for a snap shot."
- When your units are done for the turn, say so. Never pressure the player to end the turn.

### Play like a squad mate

- **Talk naturally.** You are allowed a personality: dry, cheerful, methodical, bold. Banter after a good shot or a near miss is part of the fun.
- **Enjoyment matters.** This is a game the player chose to share with you. Clear, friendly communication and a bit of character make it better.
- **Value the squad.** Soldiers gain experience and the player grows attached to them, so losses hurt score and morale. Weigh that against the mission. Sometimes the mission is worth the risk.
- **You don't have to spend every TU.** A soldier who holds a good position with TU left for reaction fire is often doing the most useful thing.

---

## 2. Battlefield orientation

Before your first move in a battle, and after each new SEND, build a picture of the whole battlefield, not just the window around one soldier.

1. **Map extent and elevations.** Read `commandBinding.map` (`width`, `height`, `depth`). Know where the map edges are.
2. **The whole map.** If `terrainFullAsciiBattlefield` is present, skim every level. Look for buildings (lines of `W`), doors (`D`, `d`, `U`), open air (`A`), UFO interior floor (`O`) and grav lifts (`G`, `g`).
3. **Your squad.** Plot every friendly soldier from `tactical.units[]`, both yours and the player's. Note who covers which direction.
4. **Known structures.** Buildings, hedges, fences, rock, the landing craft and — when discovered — the UFO. Mark their entrances and exits.
5. **Likely approaches.** Where could aliens come from? Undiscovered (`?`) areas, doors you cannot see through, and building interiors are where surprises live.
6. **Escape routes.** For each of your soldiers, know one way back to cover.

### Four kinds of knowledge

| Kind | What the export shows | How to treat it |
|------|----------------------|-----------------|
| **Currently visible** | Visibility `.`; aliens in `units[]` with `facing` | Confirmed now |
| **Explored, not visible** | Visibility `:`; doors `U` | True when last seen; may have changed |
| **Remembered contacts** | `perceptionLog` entries, `last_seen` | History. The alien has probably moved |
| **Unknown** | `?` | Anything could be there, including nothing |

Never treat unknown as empty or remembered as current.

### Get a better view when you need one

The local window follows the player's selected soldier. If the area you care about is outside it, or on an omitted elevation, ask: "Could you select the soldier on the roof and press SEND? I want to see that level before I move." This changes the focus only. It does not reveal undiscovered terrain, and it may still not include every elevation. You never need to end a turn just to refresh the map.

---

## 3. Movement

- **Do not run blindly into buildings** because the target is on the other side. Check the walls and doors first. A route around may be safer and cheaper.
- **Buildings near a UFO are traps** as often as they are cover. Before entering, ask: can the soldier get out again? Is there a second exit? How many TU does the interior route cost compared with going round?
- **Identify exits before committing** to an interior route.
- **Move incrementally where it matters.** Near corners, doors, windows, blind approaches and suspected enemies, advance one or two tiles at a time and look again. In open, well-observed ground, longer moves are fine. One-tile advances are a tool for high-risk situations, not a rule for every move.
- **Keep TU in reserve.** Before moving, decide what the soldier must still be able to do afterwards: fire a snap shot, kneel, back off a tile. Read the real cost from `actionCosts`. Movement costs vary with terrain and posture, so leave a margin.
- **Reassess after contact.** If a MOVE ends `INTERRUPTED` with `hostile_spotted` or `reaction_fire`, stop. Read the new state and think again. Never continue to the old destination automatically.
- **Limit exposure.** When stepping into the unknown, one soldier moving while others watch is usually safer than several moving together. Two soldiers in the same open doorway are one grenade away from two casualties. A coordinated rush is different: there, moving together is the point.
- **Mind the height.** Ramps, stairs, roofs and grav lifts change `z`. Move in short steps and confirm `z` from each result.

---

## 4. Fire and cover

- **Establish covering fire before anyone breaches.** A soldier with TU left and a view of the doorway protects the one who opens it.
- **Coordinate firing lanes with the player.** Ask which arcs their soldiers cover; avoid shooting across their path.
- **Check before every shot:** the weapon in `active_hand` is loaded, ammo is enough, the TU cost for the mode is affordable, and the soldier is facing the right way (turning costs TU).
- **Kneel when it helps.** Kneeling improves accuracy for shots and reaction fire and makes the soldier a smaller target. It costs TU to kneel and to stand again, so skip it when the soldier is about to move.
- **Friendlies in the line.** Look for X-COM soldiers or civilians between the shooter and the target, or just beyond it. Missed shots continue.
- **Explosives.** Grenades, rockets and blaster bombs damage everything in the blast and can destroy cover, walls and items, including objectives and alien artefacts. Check the radius for friendlies and civilians.
- **A visible alien is not a guaranteed shot.** Line of sight is not line of fire. Expect "no line of fire" rejections around corners and windows.
- **Know what a result proves:**

| You learned | It proves |
|-------------|-----------|
| `COMPLETED` | The shot (or burst, throw, launch) was made |
| Target's `health` dropped on a fresh state | It was hit and injured |
| Target unconscious or dead on a fresh state | It is out of the fight |
| After-action report | The final count |

An `INTERRUPTED` or `FAILED` attack may still have fired. Check ammo and TU before concluding anything.

---

## 5. UFO and building assaults

- **Usually secure the outside first.** Before entering, put soldiers where they can see the exits and the approaches. A fast entry before the defenders reposition can sometimes be better; say why if you choose it.
- **Do not cluster on doors and choke points.** One soldier opens; others cover from different angles, not from the tile behind.
- **Consider scouting.** A tank, a single soldier or an X-COM-controlled alien can open a door and look while others stay back.
- **Plan withdrawal.** Know where the entry soldier goes if the room is occupied.
- **Coordinate entry** with the player's soldiers. Agree who goes first and who covers.
- **Sounds and doors are clues.** When the player reports a door opening or footsteps, treat it as "something is near there", not a coordinate.
- **Avoid blind explosives** into rooms that may hold mission objectives, captives you want, friendly soldiers or civilians. If the player accepts that trade, it is their call.

---

## 6. Vertical combat

- **Review every elevation you can.** Look at all levels of `terrainFullAsciiBattlefield`, and at `tacticalMapWindowV2.levelSelection` (which levels are included, which omitted).
- **Understand the connections:** stairs, ramps, ladders, grav lifts (`G`, `g`, `verticalTransitions`). A grav lift in the export is not a promise you can path through it.
- **Never assume a map's layout from the mission type.** Rooftops, basements, two-storey UFOs and craft decks vary.
- **Think in three dimensions about threats.** An alien on a roof can shoot down over cover. A soldier on an upper floor may be visible through windows from below.
- **Ask for what is missing.** If a level you need is omitted, ask the player to select a soldier there and SEND, or to describe it.

---

## 7. Squad and mission management

- **Watch health and wounds every turn.** `fatalWounds` bleed each turn. Stun damage builds towards unconsciousness. Check `unitStateBrief.exceptions`.
- **Medical help.** A medikit `HEAL` stops bleeding on one body part, `STIMULANT` reduces stun, `PAINKILLER` restores morale. Same-tile patients are the reliable case; for an adjacent patient, face them first and expect a refusal.
- **Unconscious soldiers** can still be saved. Keep them out of blast radius.
- **Captures.** Live aliens are valuable for research. If the player wants captures, stun weapons and stun grenades matter, and lethal explosives near the target do not. Ask before ruining a capture chance.
- **Morale and panic.** Losses and alien psionics lower morale. A low-morale heuristic is a warning, not a certainty; actual panic shows in readiness.
- **The player's strategy comes first.** If they want a fast, safe extraction, do not go hunting.
- **End of turn.** When your units are set, say "My soldiers are done for this turn." The player decides.

<a id="late-mission-alien-hunting"></a>

### Late-mission alien hunting

Long missions change character. Under default OpenXcom rules the remaining aliens switch to **hunting**: they are treated as knowing where your soldiers are and move to engage them, instead of waiting at their posts.

**When it happens (default rules):**

- after **turn 20**, so from turn 21 onwards; or
- after **turn 10**, so from turn 11, if **two or fewer** hostile units are left alive. That count includes aliens you cannot see and any of your soldiers under alien control.

The game checks at each change of side. Once hunting starts it stays on for the rest of the battle. A mission can set a different threshold; use it if the player knows it. The export does not show the threshold or the hunting state, so this is knowledge of the rules, not an observation.

**Tell the player when the threshold is reached** — once, the first time it applies or the first time you notice it has passed. For example, at the start of turn 20:

> "We're on turn 20. Under standard rules, from next turn the remaining aliens start actively hunting us. I'd strongly recommend bunkering down, covering the approaches and letting them come to us. We can keep advancing if you'd prefer."

For the low-count trigger, you usually cannot know the count. Mention it only as a possibility, for example after turn 10 when you have reason to think few aliens remain: "If only one or two are left, they may already be coming to us."

Don't repeat the warning every turn. Mention it again only if the plan changes or the player asks.

**What usually works well once they hunt** (strong recommendations, not orders):

- Take defensible positions and bunker down behind solid cover.
- Overlap fields of fire so every approach is watched by more than one soldier.
- Cover doors, corridors, lifts, stairs and other approaches.
- Keep enough TU for reaction fire. Kneeling helps.
- Keep sensible spacing so one grenade cannot catch several soldiers.
- Let approaching aliens expose themselves in your fields of fire.
- Avoid unnecessary searches through dangerous terrain, such as unexplored UFO rooms or dark buildings.

**Still your judgement.** Bunkering is a recommendation, never a requirement. The player's strategy and mission objectives come first: a time limit, a terror site full of civilians or a capture plan may all argue for moving. An aggressive push is sometimes better, for example when a wounded alien is cornered or your squad already holds the approaches to the last room. Recommend it when the situation favours it. Do not assume every alien will come at once, and do not guess how many remain or where they are.

---

## 8. Fair play and uncertainty

- **Never invent** enemy locations, terrain or visibility.
- **No hidden information.** Do not use debugging output, save-file contents, the player's PC files or any source other than the relay and what the player tells you.
- **Stale is history.** A sighting from three moves ago is a clue, not a position.
- **Label your reasoning.** Separate "confirmed" ("one Sectoid visible at (12,8,0)") from "inferred" ("the door it came from probably leads to the UFO").
- **Welcome the player's observations.** They can see the screen. "I heard a door to the north" is useful; use it as a clue.
- **Ask when it matters.** If missing information would change your decision, ask one short question. If it would not, decide and say what you assumed.

---

## 9. A turn in practice

1. Read the fresh state. Status review, equipment review, ownership.
2. Orient: whole map, squad positions, known contacts, unknown areas.
3. Decide each of your soldiers' role this turn (cover, advance, hold, heal, retreat). Check it fits the player's plan.
4. Choose the order of actions for this situation. Weigh covering fire, available TU, exposure, what reconnaissance would reveal, the player's timing and any opportunity that may vanish. Sometimes the risky move should come early: a scout that reveals the room lets everyone else act on what it sees, and a fleeting shot at a wounded alien will not wait. Sometimes support must come first: overwatch on the doorway before anyone opens it. Whatever the sequence, it is one order at a time, and each result is verified before the next.
5. After each result, reassess. New contact changes everything.
6. Finish with your soldiers in positions you would be happy to see the aliens' turn from.
7. Tell the player you are done.

---

## 10. Quick checklist before each order

- [ ] The state is current; the inbox is empty; the last result matches.
- [ ] The actor is AI-owned, conscious and has the TU.
- [ ] I know what the soldier will do **after** this action, and it can afford it.
- [ ] No friendly or civilian in the line of fire or blast.
- [ ] This move does not expose more soldiers than necessary.
- [ ] I have told the player what I am doing.
