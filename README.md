# OpenXcom Companion for X-COM: UFO Defense

**Play X-COM with an AI squad mate.** OpenXcom Companion is a modified version of [OpenXcom](https://openxcom.org/) that lets an AI assistant fight beside you. You stay the commander. You hand some of your soldiers to the assistant, it reads the battlefield, says what it plans and gives those soldiers their orders, one at a time, while you play the rest of your squad.

> **Public beta.** This is a test release for Windows. Expect rough edges, save often, and please [report what you find](#troubleshooting-and-support).

**[Download the Windows beta (UFO-B03)](https://github.com/NoReturns/OpenXcomCompanion-Release/releases/tag/ufo-b03)**

## What playing with an AI means

- **You decide who it commands.** Every soldier starts under your control. In battle, open a soldier's inventory, click SQUAD and choose TO AI. Take the soldier back at any time with TO PLAYER.
- **It sees what you see.** When you press F6 (or SEND), the game publishes a briefing of the current battle: your squad, their time units and equipment, the aliens your soldiers can actually see, and the map. Nothing hidden is shared, so the assistant plays fair.
- **It acts only through its own soldiers.** It can move, kneel, turn, shoot, throw, use a medikit, use psionics and more, but only with the soldiers you gave it. It never touches yours and never ends your turn.
- **You stay in control of the pace.** Each order waits until you click RETRIEVE, or until Auto Retrieve picks it up. You see the result in the game and the assistant checks it before its next move.
- **It is a partner, not a script.** Tell it how you like to play, careful or bold, and which part of the map it should cover. It explains its reasoning in a line and asks when it needs a fresh look at the battle.

**On the Geoscape and in your bases** you can also send a campaign briefing from a Base screen. The assistant can then advise on research, production, base building and interceptions. You make every strategic decision yourself.

## Requirements

| You need | Notes |
| --- | --- |
| Windows 10 or 11, 64-bit | Other systems are not supported in this beta. |
| X-COM: UFO Defense | Your own original, unmodified copy, for example from Steam or GOG. No original game files are included. Terror from the Deep and mods are not supported. |
| A free GitHub account | The game and the assistant talk through a private repository that you own. GitHub's free personal plan is enough. [Sign up](https://github.com/signup). |
| An AI assistant with live GitHub access | See below. AI services are separate from GitHub and have their own plans and terms. |
| Free tools | Node.js 22 (x64), GitHub CLI and the Microsoft Visual C++ x86 runtime. The guide links the official downloads. |

### Which AI assistant?

Live play needs an assistant that can, during one conversation:

1. read files in your private GitHub repository, repeatedly;
2. see the newest version of a file after the game updates it;
3. create a new file, and refuse instead of overwriting one that already exists;
4. save that file to your repository;
5. read the result the game writes back.

Uploading files into a chat, pasting text, or an assistant that only writes code for you to run is not enough for live play.

**Do I need a paid plan?** GitHub Free is enough. You may need a paid AI plan for read/write access to a private repository. Before upgrading, check that the plan and chat mode you intend to use can create files in your relay. A GitHub connection that only reads files won't let your assistant send orders.

**Tested in live play**

- **ChatGPT** played live battles with GitHub access limited to the private relay.
- **Claude** started in a fresh web chat with just the public project link. It passed all four relay checks and helped win a UFO-B03 ground assault on turn 2 with no losses. The player spotted a Sectoid and Claude fired a guided blaster bomb. Of 12 orders, 11 completed and the game correctly rejected one with `NO_LINE_OF_FIRE`.

In that test, Claude used `git push` to send orders because it couldn't create files through GitHub's Contents API. It checked for an empty inbox before sending orders. Both attempts to overwrite an existing file during the relay test were refused.

**Still unverified** — Gemini, Copilot and other assistants. Reports are welcome.

**Test before you install.** [RELAY-SETUP.md](RELAY-SETUP.md) sections R1 and R2 take about ten minutes: create your private relay from the [relay template](https://github.com/NoReturns/OpenXcom-Companion-Relay-Template), connect your assistant, and run a four-step read, create, refuse-to-overwrite and re-read test. If your assistant fails, you have lost nothing but that time.

## Installation in brief

The [full player guide](docs/PLAYER-GUIDE.md) walks through every step with a check at the end of each. In short:

1. **Create your relay and test your assistant**, [RELAY-SETUP.md](RELAY-SETUP.md) R1 and R2.
2. **Install the free tools:** Node.js 22 x64, GitHub CLI and the Visual C++ x86 runtime.
3. **Download** `OpenXcom-Companion-Windows-UFO-B03.zip` and `SHA256SUMS.txt` from the [release page](https://github.com/NoReturns/OpenXcomCompanion-Release/releases/tag/ufo-b03). Check the hash, unblock the ZIP and extract it to a folder such as `C:\Games\OXC-Companion`.
4. **Double-click `Play X-COM Companion.bat`.** The first start downloads the matching OpenXcom libraries from the official OpenXcom repository, finds your Steam or GOG copy of UFO Defense and copies its data. Your original installation is not changed. It then stops and asks for the relay.
5. **Connect the game to your relay**, [RELAY-SETUP.md](RELAY-SETUP.md) R3 to R5: sign in to GitHub CLI in your browser and write one small settings file.
6. **Double-click `Play X-COM Companion.bat` again** and play.

### Your first connection

Start or load a battle and press **F6**. Give your assistant the introduction message at the end of [docs/COMPANION-QUICKSTART.md](docs/COMPANION-QUICKSTART.md), with your own repository name. Ask it to tell you the battle session and the current turn. If it can, you are connected.

### Your first order

Assign one soldier to the assistant (SQUAD, TO AI) and press F6. Ask it to make that soldier kneel. When it says the order is placed, click **RETRIEVE**. The game shows "Order completed" and the soldier kneels. Turn on **AUTO** if you would rather not click RETRIEVE for every order.

## Privacy

- **Your relay is yours.** The briefings and orders go only to the private repository you create. The project has no server and never sees your games.
- **No passwords in chat.** The game signs in through GitHub CLI in your browser and keeps the sign-in on your PC. Your assistant uses its own GitHub connection, limited to the relay repository. Never paste a password, token or recovery code into a conversation.
- **What a briefing contains:** your soldiers' names, stats, equipment and positions, the aliens they can see and the map of the current battle, or your bases for a campaign briefing. Keep the relay private.
- Your AI provider's own privacy terms apply to what the assistant reads.

## Known beta limitations

- Stock UFO Defense on 64-bit Windows only. No Terror from the Deep, no mods, no other platforms.
- Setup is manual: a few PowerShell commands connect the game to the relay. A guided setup is planned.
- Orders work in battle only, one at a time, for assigned soldiers. End Turn and all strategic actions stay with you.
- Each order waits for RETRIEVE or Auto Retrieve.
- Very large battles can exceed the relay's size limit, which removes the whole-map view from a briefing or asks for a manual upload.
- GitHub can ask the relay to slow down during long sessions.
- An interrupted attack may already have fired. Live reliability is still being evaluated. Save often.
- The scripts and executables are not code-signed, so Windows may show warnings. The guide explains how to verify the download instead of lowering security settings.
- Only ChatGPT with a GitHub connection has been used for live play so far.

## Troubleshooting and support

- The [player guide](docs/PLAYER-GUIDE.md) has a table of messages and fixes, under "If something goes wrong".
- Start with technical detail: `Play X-COM Companion.bat -Verbose` from a Command Prompt.
- Report a problem in [Issues](https://github.com/NoReturns/OpenXcomCompanion-Release/issues). Say that you use UFO-B03, what you did and the exact message. Never post tokens, `gh auth` output, your `relay.local.json`, saves or private briefings.

## For AI assistants

Start with [docs/COMPANION-QUICKSTART.md](docs/COMPANION-QUICKSTART.md). The technical contract is [docs/COMPANION-LIVE-PLAYBOOK.md](docs/COMPANION-LIVE-PLAYBOOK.md) and the play guide is [docs/COMPANION-TACTICAL-GUIDE.md](docs/COMPANION-TACTICAL-GUIDE.md). The same files are in every relay created from the template, under `docs/`.

## Licence, credits and source

OpenXcom Companion is free software under the GNU General Public License version 3 or later; see [LICENSE](LICENSE). The game is based on [OpenXcom](https://github.com/OpenXcom/OpenXcom) by the OpenXcom developers, also under GPL version 3. Third-party components and their licences are listed in [licenses/THIRD-PARTY-NOTICES.md](licenses/THIRD-PARTY-NOTICES.md), and the changes made to OpenXcom in [MODIFICATIONS.md](MODIFICATIONS.md).

- **Corresponding source:** each release offers a source ZIP beside the Windows download. It contains the exact game and relay source, build instructions ([BUILD.md](BUILD.md)) and the build receipt.
- **Game engine source:** [NoReturns/OpenXcom-Companion-Engine](https://github.com/NoReturns/OpenXcom-Companion-Engine).
- **Relay template:** [NoReturns/OpenXcom-Companion-Relay-Template](https://github.com/NoReturns/OpenXcom-Companion-Relay-Template).

X-COM: UFO Defense is a trademark of its respective owners. This is an unofficial fan project. It is not affiliated with or endorsed by the publishers of X-COM, the OpenXcom project, GitHub, OpenAI or any other AI provider. You must own the original game to play.
