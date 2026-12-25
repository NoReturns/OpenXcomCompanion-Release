# OpenXcom Companion | UFO Defense public beta | UFO-B03

Public beta for testing. This unofficial fan project pairs a modified OpenXcom game with a small relay program on your PC. An AI assistant of your choice reads your battle through a private GitHub repository that you own, and gives orders to the soldiers you assign to it. You need a legitimate, unmodified X-COM: UFO Defense installation. No original game data is supplied. Only stock UFO Defense is supported. Optional mods and Terror from the Deep are excluded. Not affiliated with or endorsed by the publishers of X-COM, the OpenXcom project, GitHub or any AI provider. No warranty.

## What you need

- Windows 10 or 11, 64-bit, and an internet connection.
- X-COM: UFO Defense from Steam or GOG, or another original, unmodified copy.
- A free GitHub account. GitHub's free personal plan includes private repositories.
- An AI assistant that can read and create files in a private GitHub repository during a conversation. See "Choosing an AI assistant" below. AI services have their own sign-up, plans and terms, separate from GitHub.
- About 45 minutes for the first setup, including ten minutes to test your assistant.

## Choosing an AI assistant

Live co-op play needs an assistant with real, live GitHub access. During one conversation it must be able to:

1. read files in your private repository, again and again;
2. see the newest version of a file after the game updates it, not a copy from earlier in the chat;
3. create a new file, and refuse rather than overwrite when that file already exists;
4. save that file to your relay repository;
5. read the result the game writes back afterwards.

Uploading files into a chat, pasting briefings, or an assistant that only writes code or commands for you to run, cannot play live. Such an assistant can still help you plan between battles.

**Tested:** ChatGPT with its GitHub connection, limited to the relay repository, read briefings, placed orders and read results in live battles during development. Whether your ChatGPT account offers a GitHub connection that can create files depends on OpenAI's current product, your plan and your settings, which may change. This project does not know which plans include it.

**Not yet verified:** any other assistant, including Claude, Gemini and Copilot. One may work if it passes the capability test.

Run the capability test in companion\RELAY-SETUP.md, R1 and R2, before you install anything else. It takes about ten minutes. If your assistant fails it, you have lost nothing but that time.

## First-time setup on Windows x64

Each step ends with a check. Stop at the first check that fails and see "If something goes wrong" below.

### 0. Create your relay and test your assistant

Follow companion\RELAY-SETUP.md R1 and R2 first. If you have not downloaded the game files yet, the same guide is RELAY-SETUP.md on the project's GitHub page. R1 creates a free GitHub account if you need one and your private relay repository. R2 connects your assistant and tests it. Continue here only when all four tests pass.

### 1. Install the prerequisites

Install these three programs. The official download pages are [Node.js 22 or later, x64](https://nodejs.org/), [GitHub CLI](https://cli.github.com/) and Microsoft's [x86 Visual C++ v14 runtime](https://aka.ms/vc14/vc_redist.x86.exe), version 14.44.35230 or newer. The game is 32-bit and its relay supervisor is 64-bit, so the x86 runtime and x64 Node are both needed.

If you use winget, these commands install the same programs:

```powershell
winget install --id OpenJS.NodeJS.LTS -e
```

```powershell
winget install --id GitHub.cli -e
```

```powershell
winget install --id Microsoft.VCRedist.2015+.x86 -e
```

Close every PowerShell window and open a new one so the new programs are found. Check:

```powershell
node -p "process.versions.node + ' ' + process.arch"
```

```powershell
gh --version
```

The first line must show version 22 or higher followed by x64. The second must print a version.

### 2. Check, unblock and extract the download

Put OpenXcom-Companion-Windows-UFO-B03.zip and SHA256SUMS.txt in your Downloads folder. In PowerShell:

```powershell
cd $HOME\Downloads
```

```powershell
(Get-FileHash .\OpenXcom-Companion-Windows-UFO-B03.zip -Algorithm SHA256).Hash.ToLower()
```

```powershell
Get-Content .\SHA256SUMS.txt
```

The hash printed by the second command must equal the value beside the Windows ZIP name in SHA256SUMS.txt. If it differs, delete the ZIP and download it again. Never run anything from a ZIP whose hash does not match.

Windows marks downloaded files as coming from the internet and refuses to run scripts carrying that mark. **Only after the hash matches**, clear the mark on the ZIP itself: right-click the ZIP, choose Properties, tick **Unblock** at the bottom of the General tab and click OK. If there is no Unblock box, the ZIP is not marked. The PowerShell equivalent is:

```powershell
Unblock-File .\OpenXcom-Companion-Windows-UFO-B03.zip
```

Then right-click the ZIP, choose Extract All and extract to a new short folder you can write to, for example C:\Games\OXC-Companion. Do not extract into Program Files. Keep the folder layout intact. The ZIP creates one folder, OpenXcom-Companion-Windows-UFO-B03, which contains **Play X-COM Companion.bat**. That folder is the **installation folder** in the rest of this guide.

**Security warnings.** If double-clicking the launcher shows "Windows protected your PC" or "Open File - Security Warning", or the window reports that a script "is not digitally signed", the folder was extracted before the ZIP was unblocked. Choose Don't run or Cancel. Delete the extracted folder, unblock the verified ZIP as above and extract it again. Do not turn off SmartScreen, antivirus or PowerShell security settings to get past this.

### 3. First start: install the game files

Open the installation folder and double-click **Play X-COM Companion.bat**. A console window opens. The first time, it:

- checks the game and relay supervisor;
- downloads 16 matching OpenXcom DLLs directly from the official OpenXcom repository and verifies each one;
- finds your Steam or GOG copy of UFO Defense and copies the original data. Your original installation is never changed.

It then stops with "Private relay is not configured". That is expected before step 4. Press a key to close the window. If it reports several UFO installations or none, see "Choose the game folder yourself" under Advanced use.

### 4. Connect the game to your relay

Follow companion\RELAY-SETUP.md R3 to R5 now. You created the repository and tested your assistant in step 0. These steps sign in GitHub CLI in your browser and write the relay.local.json file that tells the game which repository to use. They use a complete fictitious example.

Those steps are typed in a PowerShell window opened in the installation folder: in File Explorer, open the installation folder, click the address bar, type powershell and press Enter. Check that you are in the right place:

```powershell
Test-Path ".\Play X-COM Companion.bat"
```

It must print True. The relay steps run no script files, so no execution policy change is needed for them.

### 5. Play

Double-click **Play X-COM Companion.bat**. A normal start looks like this, with your own repository:

```
Checking installation...
Game files verified.
Connecting to Companion relay sample-commander/oxc-relay (main)...
Companion relay ready.
Starting OpenXcom...
OpenXcom is running. Keep this window open while you play; it closes itself after you quit the game.
```

Keep the window open while you play. When you quit the game it prints "Closing Companion session..." and "Companion session closed successfully." and closes. If something is wrong, the window stays open with the message. A yellow WARNING names a real problem. Keep local\m0\companion-on-demand-daemon-diagnostics.jsonl if you report it.

### 6. Confirm your first SEND

Start or load a battle and press F6 (or click SEND, see below). Then check the relay from a PowerShell window. Replace the fictitious repository with yours:

```powershell
gh api "repos/sample-commander/oxc-relay/commits?path=m0/state.json&per_page=1" --jq ".[0].commit.committer.date"
```

The time printed (UTC) must be from the last minute. Confirm the briefing names the current battle session:

```powershell
gh api "repos/sample-commander/oxc-relay/contents/m0/state.json?ref=main" -H "Accept: application/vnd.github.raw+json" --jq ".commandBinding.session_id"
```

It prints 32 hexadecimal characters. Press F6 again later in the same battle. The commit time changes and the session stays the same. A new battle gives a new session.

### 7. Introduce your assistant and give the first order

Your assistant has three guides written for it, in companion\docs in the installation folder and in the docs folder of your relay:

- COMPANION-QUICKSTART.md, the starting point;
- COMPANION-LIVE-PLAYBOOK.md, the exact rules for reading briefings and placing orders;
- COMPANION-TACTICAL-GUIDE.md, how to play well as your partner.

Open companion\docs\COMPANION-QUICKSTART.md in Notepad and copy the introduction message at the end of it into a new conversation, with your own repository name in place of OWNER/REPO. If your assistant cannot open the guides in the relay, attach the three files.

Assign one soldier to the assistant (see "Give soldiers to your assistant" below) and press F6. Ask the assistant to tell you the session value and current turn from m0/state.json. Then ask it to make that soldier kneel, as the quickstart describes. Click RETRIEVE when it says the order is placed. The status shows "Order completed" and the soldier kneels. Setup is complete.

## In the game

### Give soldiers to your assistant, and take them back

Your assistant can only order soldiers you assign to it. Every soldier starts under your control (PLAYER).

- **During a battle:** open a soldier's Inventory and click **SQUAD** on the right of the inventory screen. The list shows each soldier with Owner PLAYER or AI. Click **TO AI** to hand a soldier over and **TO PLAYER** to take it back, then click OK.
- **At a base:** Base, Soldiers, choose a soldier, then **ASSIGN TO AI**, or **TO PLAYER** to take it back. "UNSAVED" means the change is not in your save file yet; save the game to keep it.
- **Mind-controlled aliens:** their inventory has a TO AI button that lends the alien to the assistant for the current player turn only. PLAYER takes it back.

You can take control back at any time with TO PLAYER. "Wait until this soldier finishes the current action." means try again once the soldier stops. "This soldier is AI-controlled." means you tried to move an AI soldier; take it back first.

### SEND a battle briefing (tactical)

Press **F6**, or click **SEND** in the bar at the top of the battle screen. The status text beside the buttons shows "Sending", then:

- **Published**: the new briefing is on GitHub. Ask your assistant for orders now.
- **Unchanged**: nothing has changed since your last SEND. The briefing already on GitHub is current.
- **Deferred: RATE LIMIT**: GitHub asked the relay to wait. SEND again in a minute.
- **Failed** or **Failed: AUTH**: nothing was published. Check your internet connection and gh auth status, then SEND again.
- **Manual upload required**: the briefing was too large to publish automatically. The game shows a notice about the file it saved instead.

SEND changes colour when the battle has changed since the last published briefing. Press it again before you ask for the next order.

### Bring orders into the battle: RETRIEVE and AUTO

- **RETRIEVE:** click it after your assistant says it has placed an order. The status shows "Retrieving", then the result: for example "Order completed", "Order rejected", "Order failed" or "No new orders".
- **Auto Retrieve:** click **AUTO:OFF** to switch it to **AUTO:ON**. The game then checks for a new order every 30 seconds while you are in the battle. Use **-** and **+** to change the interval between 15 and 120 seconds. Auto Retrieve is off at the start of every battle.

### SEND a strategic briefing (campaign)

Open a **Base** screen and click **SEND** there. The Geoscape globe has no SEND button, and RETRIEVE exists only in battle. The status text shows "Published" when the campaign briefing reached GitHub.

### Save names

The Load screen lists the name stored inside each save, not its file name. A save you copied or renamed keeps its original name in that list. The file name is used only for a save with no stored name, and quick saves and autosaves appear as their slots. Your saves are in local\m0\user\xcom1 in the installation folder.

## Play and recover

Assign AI control explicitly in the game. Only AI-owned, eligible soldiers may receive orders. SEND publishes a fresh briefing. Your assistant should check the session, roster, command binding, battlefield status and equipment before each order. Keep one active command at a time. Before the next order, confirm a matching result in m0/tactical-result.json and that m0/tactical-command.json is gone. Never retry an uncertain command automatically. End Turn stays human-only.

An interrupted attack may already have fired. An unknown launch state does not mean nothing happened. Live stalls and SEND reliability are still being evaluated. Save often and keep backups.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| "Windows protected your PC", "Open File - Security Warning" or "is not digitally signed" | The files still carry the download mark. Cancel, then follow "Security warnings" in step 2. Do not lower security settings. |
| "Start-Companion.ps1 was not found next to this file" | Extract the whole ZIP with Extract All and start the launcher inside the extracted folder. For a desktop icon use Send to, Desktop (create shortcut) instead of copying the file. |
| "Your organization's PowerShell policy" or "execution policy on this PC is AllSigned" | The launcher respects that policy and will not get around it. Ask your administrator, or use a PC you manage. |
| "running scripts is disabled on this system" | Only when you run the scripts yourself: see Advanced use. |
| "Node.js 22 or newer is required" or "64-bit Windows Node.js 22" | Install x64 Node.js 22 or later, open a new PowerShell window and repeat the step 1 check. |
| "GitHub CLI is required" | Install GitHub CLI, then start the launcher again. |
| "Windows transport supervisor preflight failed" | Repeat the step 1 Node check. It must show x64. Then confirm companion\m0-publish\native\win32-x64 still contains transport-supervisor.exe and transport-supervisor.sha256 from the ZIP. Antivirus quarantine can remove the exe. Restore it or extract the verified ZIP again. Never edit the checksum file. |
| "Visual C++ v14 Redistributable (x86)" | Install or repair vc_redist.x86.exe from the link in step 1, then start the launcher again. |
| "does not match the release pin" or "DLL hash mismatch" | A file is damaged or replaced. Extract the verified ZIP again into a new folder. For a single damaged DLL, move it out of runtime\m0\bin and start the launcher again to download it again. Never replace the game executable to get past this check. |
| Download of the OpenXcom archive fails | Check your internet connection and start the launcher again. |
| "Several valid UFO installations were found" or "was not found" | Choose the game folder yourself, see Advanced use. |
| "UFO data is incomplete" | Move the incomplete UFO folder in runtime\m0\bin out of the installation folder. Inspect any UFO.import-* leftovers after the launcher stops. Then choose the game folder yourself. |
| "On-demand relay daemon failed to start" | Most often GitHub CLI is not signed in on this PC. Run `gh auth status --hostname github.com` in PowerShell. If it is not logged in, repeat companion\RELAY-SETUP.md R3, then start the launcher again. Otherwise check your internet connection and the relay name in relay.local.json. The exact reason is in local\m0\companion-on-demand-daemon-diagnostics.jsonl. A play-session or lease WARNING printed with this error comes from closing the failed start; check Task Manager as in the WARNING row below. |
| "Private relay is not configured" | Finish companion\RELAY-SETUP.md. Check that relay.local.json exists in companion\m0-publish\config. |
| "Runtime compatibility preflight refused launch" | Do not delete local\m0 files. Read companion\docs\REMEDIATION-P0-STAGE4-RECOVERY.md and restore your stopped backup as one complete set. |
| WARNING after you quit, or "Companion closed, but reported the warning" | Check Task Manager for leftover openxcom.exe or node.exe started from this folder before you start again. Keep the diagnostics file named in the warning. |
| The assistant cannot find your repository or its files | Check the repository access of the assistant's GitHub connection (RELAY-SETUP.md R2) and that you gave it the exact owner/name. Repeat the capability test. |
| The assistant describes an old turn or old positions | Press F6 again, then ask it to read m0/state.json again from the repository. If it keeps quoting old values, it is not reading live; see "Choosing an AI assistant". |
| RETRIEVE says "No new orders" after the assistant said it placed one | Ask it whether m0/tactical-command.json exists in the repository now. If it does not, the order was never saved. |
| "Order rejected" | Nothing happened. The assistant reads the reason in m0/tactical-result.json and sends a corrected order with a new id. |
| "Order failed", "interrupted" or an uncertain result | Something may have happened. Press F6 and let the assistant read the new briefing before any new order. Never repeat the same order automatically. |

## Advanced use

The launcher only starts Start-Companion.ps1 in Windows PowerShell with a RemoteSigned policy for its own process. It changes no permanent setting and needs no administrator rights. Start-Companion.ps1 remains the entry point for troubleshooting.

Open PowerShell in the installation folder as in step 4. Allow signed or unblocked local scripts for this window only. Nothing changes after you close it. Do not use Unrestricted or Bypass:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
```

Answer Y if asked. **Choose the game folder yourself** if several copies or none are found, naming the folder that contains GEODATA, MAPS and UFOGRAPH:

```powershell
.\Install-Companion.ps1 -GameDataPath "D:\Games\XCOM"
```

Success ends with "Companion files and executable: verified." Running the installer again is safe. It reuses verified files. To start with technical detail (paths, hashes, process and session ids, raw relay results):

```powershell
.\Start-Companion.ps1 -Verbose
```

The launcher accepts the same switch from a Command Prompt: "Play X-COM Companion.bat" -Verbose. Exit code 0 means a clean session, 3 means it finished with warnings and 1 means an error.

## Upgrades and backups

If you already have an earlier beta installed, keep using the same private relay repository. Copy the three guides from the new companion\docs folder into a docs folder in your relay so your assistant reads the current revision.

Finish any pending command and close the game and relay first. Back up the entire installation, including local\m0, saves and relay configuration. Install the new version into a fresh folder. Move the stopped local\m0 folder over as one complete set and copy companion\m0-publish\config\relay.local.json separately. Do not mix claim logs or roll back command history independently. Read companion\docs\REMEDIATION-P0-STAGE4-RECOVERY.md before any recovery. Keep the previous installation for mod-dependent saves. Back up user data before uninstalling.

## Known beta limitations

- Stock X-COM: UFO Defense only. Terror from the Deep, optional mods and saves that depend on mods are not supported.
- Windows 10 and 11, 64-bit only. The scripts and executables are not code-signed, so Windows may warn about them; see step 2.
- Setup is manual. You type a few PowerShell commands to connect the game to your relay. A guided setup is planned.
- The assistant gives orders only in battle, one at a time, and only to soldiers you assign to it. On the Geoscape and in bases it can advise, but you act. End Turn is always yours.
- Each order waits for you to click RETRIEVE, or for Auto Retrieve, which is off at the start of every battle.
- Very large battles may exceed the relay's size limit. Then the briefing omits the whole-map view, or the game saves it for manual upload.
- GitHub may ask the relay to wait (Deferred: RATE LIMIT) during long sessions.
- An interrupted attack may already have fired. Live stalls and SEND reliability are still being evaluated. Save often and keep backups.
- Only ChatGPT with a GitHub connection has been used for live play so far.

## Getting help

Report problems on the project's GitHub page: https://github.com/NoReturns/OpenXcomCompanion-Release/issues. Say which release you use (UFO-B03), what you did, and the exact message you saw. You may attach local\m0\companion-on-demand-daemon-diagnostics.jsonl. Never attach tokens, the output of gh auth commands, relay.local.json, saves or snapshots you consider private.

## Technical notes and source

The installer verifies each DLL inside the upstream archive before staging and checks installed hashes. Every launch repeats those checks before the workspace launcher. Keep the supervisor and its checksum together. The build includes command ownership and interruption safeguards, claim recovery and corrected fire and guided-launch reporting.

Use the matching UFO-B03 source ZIP for build instructions and editable inputs. Both ZIPs include the game source and relay code. See companion\BUILD.md, licenses\ and source\RC10-build-receipt.json. RC10 in that filename is an installer compatibility convention.
