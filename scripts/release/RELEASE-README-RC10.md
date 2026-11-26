# OpenXcom Companion Windows RC10

1. Extract the Windows ZIP to a new folder.
2. Run Install-Companion.ps1 in PowerShell. It checks the executable and downloads the pinned OpenXcom runtime libraries if needed. Supply your own original X-COM game data. If auto-detection fails, pass -GameDataPath with your original game folder.
3. Follow the bundled relay setup guide at `companion/RELAY-SETUP.md` for your own private repository.
4. Run Start-Companion.ps1 and follow the bundled startup guide at `companion/START-HERE.md`.

The matching OpenXcom-Companion-RC10-source.zip includes the engine and Companion files. See the bundled `companion/BUILD.md`, `source/RC10-build-receipt.json`, and `source/source-inventory.json`. The [public Companion release page](https://github.com/NoReturns/OpenXcomCompanion-Release/releases) will list approved downloads. Third-party notices and license texts are in licenses/.
