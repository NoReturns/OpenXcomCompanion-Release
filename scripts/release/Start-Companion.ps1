[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
try {
  $root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
  $installer = Join-Path $root 'Install-Companion.ps1'
  $launcher = Join-Path $root 'companion\scripts\workspace\Start-CompanionOpenXcom.example.ps1'
  if (-not (Test-Path -LiteralPath $installer)) { throw "Installer is missing: $installer" }
  if (-not (Test-Path -LiteralPath $launcher)) { throw "Launcher is missing: $launcher" }
  Write-Host 'Checking installation...'
  & $installer -LaunchCheck
  # The launcher exits 0 for a clean session and 3 when it finished with warnings; errors throw.
  & $launcher -WorkspaceRoot $root
  exit $LASTEXITCODE
} catch {
  # One plain line for players; the full error record (script and line) stays available with -Verbose.
  Write-Host ''
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
  Write-Verbose ($_ | Out-String)
  exit 1
}
