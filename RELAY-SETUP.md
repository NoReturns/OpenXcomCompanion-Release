# Set up your private GitHub relay

Each player owns a separate private GitHub repository. The game and the assistant use the player's account and permissions. No developer-owned repository, account, or service handles play data. MCP is optional.

These steps use the extracted Windows release candidate folder. Keep the whole folder together. The local candidate requires Node.js 22 or newer and GitHub CLI to be installed separately.

## 1. Create the repository

Create a GitHub account in your browser if needed. Open the [relay template](https://github.com/NoReturns/OpenXcom-Companion-Relay-Template), select **Use this template** and create a **Private** repository under your own account. You can also create a private repository manually and initialize it with a README. Record its `owner/repo` name and branch, usually `main`. Do not place game saves or credentials in it. You do not need to create the `m0` files: Companion creates them as needed.

The relay uses `m0/state.json` for the current briefing, `m0/tactical-command.json` as a one-command inbox, and `m0/tactical-result.json` for the result. Optional terrain and rules files are listed in [relay reference](m0-publish/docs/relay-github-setup.md).

## 2. Authorize the game-side relay

The game-side Node relay uses GitHub CLI (`gh`) on the Windows PC for SEND and RETRIEVE. Chat mode does not use this CLI. Install it on the game PC and use its interactive browser sign-in in PowerShell:

```powershell
gh auth login
gh auth status --hostname github.com
```

Choose GitHub.com and browser authentication. The GitHub identity must be able to read and write repository contents on the selected branch. The existing CLI documentation specifies `repo` scope if a personal token is used for a private repository; browser sign-in avoids manually handling a token. Keep credentials in the local GitHub CLI store. Never paste tokens, passwords, recovery codes, or `gh auth token` output into ChatGPT or a support message.

## 3. Point Companion to your repository

From the extracted folder's `companion` subfolder, copy `m0-publish\config\relay.local.example.json` to `m0-publish\config\relay.local.json`. Replace `YOUR_GITHUB_OWNER/YOUR_PRIVATE_RELAY` with your repository name. Set `branch` to your actual branch. This file is gitignored in source and is not part of the release archive. `OPENXCOM_COMPANION_RELAY_REPO`, if set, overrides the file, so check it when the destination looks wrong.

From the extracted folder's `companion\m0-publish` run:

```powershell
node companion-relay-launcher-cli.cjs --preflight
```

The release candidate includes the required Node package. Source users can restore it with `npm ci`. Before any real SEND, confirm that the configured destination is your `owner/repo`. A missing snapshot before the first battle is expected; it is not proof that relay publication works. After the first F6 export, rerun preflight and inspect the nonsecret status.

## 4. Connect the assistant

### Option A: Chat with the official GitHub plugin (integration test pending)

Install the official GitHub plugin in ChatGPT and connect your own GitHub account to your private relay repository. Installation may begin from Work or the plugin directory; then return to the Chat conversation you use for play. In that Chat conversation, verify that the plugin can read files and offers a create-only file action with permission for this repository. Plugin availability and actions can vary by account and surface. A plugin listing marked "Write" is not by itself a passed relay test.

If both actions are present, have Chat read `m0/state.json` after SEND. It must check `soldierControl.availability`, select an AI-owned actor from `soldierControl.soldiers[]` and `commandBinding.player_soldiers`, and run the mandatory status and equipment reviews. It can copy the current binding into a supported command shape such as KNEEL, using a new `command_id`. It must confirm `m0/tactical-command.json` is absent, then create that file only if absent on the configured branch. It must never update or overwrite the inbox. After the user presses RETRIEVE, Chat reads `m0/tactical-result.json`, matches `command_id` and `session_id`, waits for a terminal status, confirms inbox retirement, and reads fresh state before another order. If the ownership mirror is unavailable or stale, stop for operator confirmation of AI ownership. See the [live playbook](docs/COMPANION-LIVE-PLAYBOOK.md) for the complete tactical procedure.

This command shape passed local production validation, but no Chat-mode plugin create, result read, or retirement cycle was run for this document. Treat direct Chat control as conditional until a real test with a private relay succeeds. The standard GitHub connection help page describes read-only access, while the separate plugin listing advertises write capability; check the actions exposed in the actual Chat conversation.

### Optional alternative: Local Codex

For a ChatGPT Plus user with local Codex access, sign in to Codex with the ChatGPT account and open the extracted Companion workspace. Codex can use the local files and the authenticated `gh` CLI when the chosen client grants terminal access. Confirm that those tools are actually available in that conversation. The user remains signed in to GitHub on their own PC. No GitHub credential is entered into the conversation.

For local Codex, the supported command path is the Companion CLI, not a hand-written `gh api` update. Read the current `m0/state.json`, run the status and equipment reviews, confirm AI ownership and the `commandBinding`, compose one command with `m0-publish/lib/command-binding.cjs`, and run `m0-publish/publish-tactical-command-once.cjs --dry-run --path <draft>` followed by `--publish --path <draft>`. Check the structured outcome. The [live playbook](docs/COMPANION-LIVE-PLAYBOOK.md) also documents a direct GitHub create-only operation for an external agent that actually has write access. Never overwrite an occupied inbox.

### Option C: Manual assistance

If this Chat conversation has no write-capable GitHub action, Chat can guide the user through setup and inspect files the user provides. The user performs relay operations locally with the documented CLI. Do not require MCP or a plan upgrade beyond Plus.

## First-battle verification

Use a disposable test battle or save. Start the game with `Start-Companion.ps1`. Do not finish the mission for this test. These Chat plugin steps are a candidate procedure, pending a real Chat-mode integration test.

For the HUD check, confirm `AUTO:OFF` is visible on first Battlescape entry, click it to `AUTO:ON`, and click again to restore `AUTO:OFF`. Turn it on once more, open and cancel the normal options menu, and confirm the ON state remains. Change a display option that restarts Battlescape, then confirm AUTO is visible and clickable, starts OFF for the new state, and shows the default `30s` interval. Confirm SEND DATA and RETRIEVE DATA remain correctly positioned. A relay connection error is expected when this UI check runs offline; it is not a snapshot failure.

1. In the battlescape, assign one soldier to AI control with the game UI. Leave another under player control. Press F6 or SEND DATA. Confirm `local\m0\tactical-live.yaml` and your relay's `m0/state.json` update. If SEND reports manual upload required, follow the [manual upload fallback](m0-publish/docs/manual-upload-fallback-m1-p3.md) and confirm the resulting relay state.
2. Have the assistant read that exact state, identify its `session_id`, `commandBinding`, AI-owned actor, player-owned actor, current status exceptions, and equipment. The assistant must use the [mandatory reviews](docs/COMPANION-LIVE-PLAYBOOK.md#mandatory-battlefield-status-review) before planning.
3. With the AI-owned actor, choose a simple supported action such as KNEEL when legal. In Chat, create a new command ID of 1 to 64 letters, digits, hyphens, or underscores. Construct the JSON object with `schema_version: 1`, `command_type: "KNEEL"`, `actor_unit_id` from the current AI-owned soldier row, and `snapshot_sha256`, `session_id`, `turn`, and `state_version` copied exactly from the same current `commandBinding`. Do not calculate a hash from `state.json`. Confirm the inbox is absent, then use the plugin's create-only file action to create `m0/tactical-command.json` on the configured branch. If creation fails, inspect the inbox and stop on conflict. Press RETRIEVE DATA in game.
4. Read `m0/tactical-result.json`. Require a matching `command_id` and `session_id` and terminal `COMPLETED`; confirm the intended posture in the fresh state or game. Confirm `m0/tactical-command.json` is absent before another order. `ACCEPTED` and `EXECUTING` mean wait.
5. To check rejection reporting, make a second KNEEL draft from a fresh binding with a new command ID, then deliberately change only its `snapshot_sha256` to an incorrect 64-character lowercase hex value. Create it only if the inbox is empty. Press RETRIEVE DATA. Require a matching terminal `REJECTED` in `m0/tactical-result.json` and inbox retirement. Stop if identity, inbox, or result is ambiguous.

The user controls SEND, RETRIEVE, ownership, and End Turn. The assistant orders only AI-owned actors. Do not run a live campaign as part of this check. The detailed one-command lifecycle and result rules are in the [live playbook](docs/COMPANION-LIVE-PLAYBOOK.md#one-active-command).

## Common errors

| Symptom | Next step |
|---|---|
| `RELAY_CONFIG_MISSING` or wrong destination | Fill `relay.local.json`; check for an overriding relay environment variable. |
| GitHub authentication failure or `403` | Complete `gh auth login` in the browser and confirm that account can write to the private repository. |
| `404` on the relay | Check owner, repository name, branch, privacy access, and whether the branch has an initial README. |
| No snapshot in GitHub | Check the launcher, on-demand daemon, SEND status, and `briefing-ack.json`; a local YAML file alone is not a published briefing. |
| `inbox_occupied` | Wait for the matching terminal result and retirement; never overwrite the inbox. |
| Stale binding or different session | Press F6 again, reread state, and compose a new command ID from its current binding. |
| No terminal result | Press RETRIEVE, inspect local relay status, and wait; `EXECUTING` is not terminal. |
| Chat cannot create the inbox file | Check the installed plugin's actions and repository permissions in this Chat conversation. If create-only is unavailable, use local Codex or the provided CLI manually. |
| Launcher hash or executable error | Check the package and current pinned executable. Do not bypass the hash gate. |

## Release candidate limits

The package includes the pinned game executable, Companion files, and Node dependency. The installer downloads the matching native DLLs from the official upstream OpenXcom repository and verifies them against the build receipt. Node.js and GitHub CLI are separate game-PC prerequisites. The user supplies licensed X-COM game data. The direct Chat plugin command cycle has passed local payload validation but still needs a real Chat-mode integration test. A separate PC, fresh Plus account, and new private repository are required for owner acceptance.
