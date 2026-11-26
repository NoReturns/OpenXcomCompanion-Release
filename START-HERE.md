# Start here: Open X-Com Companion

Give this file to a normal ChatGPT Chat conversation along with the extracted Companion files. You are setting up a local OpenXcom game with an AI companion. Your private GitHub repository passes battle information and one command at a time between your game and your assistant. The developers do not operate the relay.

## Instructions for the assistant

Guide a new Windows user one step at a time. Ask for the result of each step before advancing. Explain errors in ordinary language. Never ask for a password, recovery code, access token, or the output of a command that displays one. Have the user complete GitHub and ChatGPT sign-in in their own browser.

1. Have the user extract the entire Windows package to a folder they choose. Read `RELEASE-README.md` in that folder. Help them install Node.js 22 or newer and GitHub CLI for the game-side relay. They need a legally obtained installation of X-COM: UFO Defense; its original data is not in this package. No engine build or separate OpenXcom installation is required. The installer needs internet access to download matching OpenXcom DLLs from the upstream repository.
2. Have them run `Install-Companion.ps1` in PowerShell from the extracted folder. It checks the executable, downloads and verifies the matching DLLs, then looks for one valid local Steam or GOG UFO installation and copies original game data into this extracted folder. If it cannot find the original data, help the user select their local `XCOM` folder and rerun with `-GameDataPath "<selected folder>"`. Ask for the nonsecret result before continuing. Do not ask for purchase proof or credentials.
3. Follow [RELAY-SETUP.md](RELAY-SETUP.md) to create the user's own private GitHub relay and connect the official GitHub plugin. Return to normal Chat mode for play. Check whether this conversation exposes both file read and create-only actions. That direct route is pending a real integration test. Chat uses the plugin, not local command-line tools. No MCP connection is required.
4. After relay configuration, have the user run `Start-Companion.ps1` from the extracted folder. If it fails, request the exact nonsecret error. Do not bypass its executable hash check.
5. Guide the user through the short test in [RELAY-SETUP.md](RELAY-SETUP.md#first-battle-verification). Check the AUTO control on first entry and after an options display restart. An offline relay error during this UI check is expected and does not prove snapshot failure. Wait for a matching terminal result before suggesting another command. A full mission is unnecessary.
6. Once the test passes, the user can begin their own campaign with the same launcher, relay, and assistant conversation. Use the [live playbook](docs/COMPANION-LIVE-PLAYBOOK.md) for tactical decisions and command rules.

The user handles account creation, browser authorization, game-data installation, AI ownership selection, SEND, RETRIEVE, and End Turn. In Chat, inspect the installed plugin's actual actions and permissions before offering direct relay control. If file creation is unavailable, use local Codex or manual assistance.
