[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$installer = Join-Path $root 'Install-Companion.ps1'
$launcher = Join-Path $root 'companion\scripts\workspace\Start-CompanionOpenXcom.example.ps1'
if (-not (Test-Path -LiteralPath $installer)) { throw "Installer is missing: $installer" }
if (-not (Test-Path -LiteralPath $launcher)) { throw "Launcher is missing: $launcher" }
& $installer
& $launcher -WorkspaceRoot $root
