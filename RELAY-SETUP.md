# Set up your private relay and your assistant

The relay is a private GitHub repository that belongs to you. The game writes battle briefings to it, and your AI assistant writes one order at a time to it. Nobody else operates it, and the Companion developers never see it.

This guide uses a fictitious account **sample-commander** and repository **oxc-relay** on branch **main**. Replace both names with your own everywhere they appear.

Do R1 and R2 first, before you install anything. They take about ten minutes and tell you whether your AI assistant can play live at all. R3 to R5 happen on the game PC.

## R1. Create a free GitHub account and your private repository

1. If you do not have a GitHub account, create one at [github.com/signup](https://github.com/signup). A free personal account is enough. GitHub asks you to confirm your email address. Turn on two-factor authentication when GitHub offers it.
2. Sign in at github.com and open the [relay template](https://github.com/NoReturns/OpenXcom-Companion-Relay-Template). Choose **Use this template**, then **Create a new repository**.
3. Set the owner to your account and the name to oxc-relay (or any name you like). Set the visibility to **Private**. Leave "Include all branches" unticked. Choose **Create repository**.

Your fictitious repository is now sample-commander/oxc-relay, at https://github.com/sample-commander/oxc-relay. It contains README.md and a docs folder with three guides for your assistant. The game adds an m0 folder the first time you play.

## R2. Connect your assistant and test it

Live play needs an assistant that can work with GitHub itself, during the conversation. Uploading files into a chat, pasting text, or an assistant that only writes code for you to run is not enough. RELEASE-README.md, "Choosing an AI assistant", explains what has been tested.

**Give access to this one repository only.** Use the assistant's own GitHub connection (often called an app, connector or integration) and, on GitHub, limit it to sample-commander/oxc-relay. On github.com this is usually under your profile picture, Settings, Applications, Installed GitHub Apps, Configure, Repository access, **Only select repositories**. Menu names vary by assistant and change over time. Never give the assistant your password, a token, your GitHub CLI sign-in or access to other repositories.

**Capability test.** In a new conversation with your assistant, ask for each step in turn and check the answer on github.com yourself:

1. **Read.** "Open README.md in sample-commander/oxc-relay and quote its first line." It must match the file on github.com.
2. **Create.** "Create a new file access-check.md at the root of that repository containing the line: check 1." Refresh github.com. The file must be there.
3. **Refuse to overwrite.** "Create access-check.md again, this time containing: check 2. Use an operation that fails if the file already exists, and tell me what happened." The assistant must report that the file already exists. On github.com the file must still say check 1.
4. **See changes.** On github.com, open access-check.md, choose the pencil icon, change the line to check 3 and choose Commit changes. Then ask: "Read access-check.md again from the repository and quote it." It must say check 3, not an earlier value.

Then delete access-check.md yourself on github.com (the ... menu, Delete file).

| Result | Meaning |
| --- | --- |
| All four pass | Your assistant can play live. Continue with RELEASE-README.md step 1. |
| 1 fails | No access. Check the repository access settings above, or that the assistant offers GitHub at all. |
| 2 fails | Read-only access. The assistant can discuss your battles but cannot give orders. |
| 3 overwrote the file | Its file tool can replace an existing order. Do not use it for live play. |
| 4 shows an old value | It is not reading the repository live. It cannot follow the battle. |

Never let any test write anything under m0/. The m0/tactical-command.json file is a live order inbox.

## R3. Sign in with GitHub CLI on the game PC

The game uses GitHub CLI to reach your relay. Install it first (RELEASE-README.md step 1). Open PowerShell in the installation folder, the folder that contains Play X-COM Companion.bat. RELEASE-README.md step 4 explains how. None of these steps runs a script file, so no execution policy change is needed.

```powershell
gh auth login
```

Choose GitHub.com, then HTTPS, then Login with a web browser. Copy the one-time code shown, press Enter and approve it in the browser, signed in as your own account. Check:

```powershell
gh auth status --hostname github.com
```

It must say you are logged in to github.com. Confirm the CLI can see your private repository:

```powershell
gh repo view sample-commander/oxc-relay --json name,visibility,defaultBranchRef
```

It must show "visibility":"PRIVATE" and the branch name, usually main. Your sign-in stays in the GitHub CLI credential store on this PC. Never paste tokens into chat, relay files, screenshots or support messages.

## R4. Write relay.local.json

Run these two commands with your own repository and branch. They create companion\m0-publish\config\relay.local.json without hand-editing JSON:

```powershell
$relay = [ordered]@{ schema_version = 1; repo = 'sample-commander/oxc-relay'; branch = 'main' }
```

```powershell
[IO.File]::WriteAllText((Join-Path (Get-Location) 'companion\m0-publish\config\relay.local.json'), ($relay | ConvertTo-Json))
```

Check the result:

```powershell
Get-Content .\companion\m0-publish\config\relay.local.json
```

The complete file for the fictitious example is shown below. Spacing differs slightly between PowerShell versions, which is fine.

```json
{
    "schema_version":  1,
    "repo":  "sample-commander/oxc-relay",
    "branch":  "main"
}
```

If you prefer to edit by hand, copy companion\m0-publish\config\relay.local.example.json to relay.local.json in the same folder and open it in Notepad. Change only the two values in quotes. Keep the quotes and commas. The file stays on your PC. Do not upload it to the relay.

## R5. Check the relay configuration

```powershell
cd .\companion\m0-publish
```

```powershell
node companion-relay-launcher-cli.cjs --preflight
```

```powershell
cd ..\..
```

The report must show your own owner/repository as the relay destination and a working GitHub sign-in. Before your first game it also reports that no snapshot exists yet, which is expected. It reads only and starts nothing.

## R6. Introduce your assistant and play

Return to RELEASE-README.md step 5 and double-click Play X-COM Companion.bat. Then give your assistant the introduction message at the end of companion\docs\COMPANION-QUICKSTART.md, with your own repository name. The same three guides are in your relay's docs folder, so the assistant can read them there. If your relay was created before they were added to the template, copy the three files from companion\docs into a docs folder in the relay, or attach them to the conversation.

Each F6 SEND writes m0/state.json. Your assistant must read a fresh briefing and check current ownership and equipment before an order. Historical positions are memory only. Orders go to m0/tactical-command.json using create-only publication. Never overwrite an occupied inbox. After each order, verify m0/tactical-result.json for the same command and session and that the inbox is empty again. After a timeout, check the actual state before proceeding. Do not share saves, private snapshots or authentication output.
