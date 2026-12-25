# Canonical OpenXcom Companion launch (game + on-demand relay daemon)
# Template derived from operator runtime/m0/Start-CompanionOpenXcom.ps1
[CmdletBinding()]
param(
  [string] $WorkspaceRoot = $env:OPENXCOM_COMPANION_WORKSPACE_ROOT,
  [switch] $SkipInboxQuarantine,
  [switch] $SkipDeployVerify,
  # Full ASCII terrain relay is on by default; opt out for troubleshooting.
  [switch] $DisableTerrainFullAsciiRelay,
  # Legacy no-op when default is on; retained so older launch invocations keep working.
  [switch] $EnableTerrainFullAsciiRelay
)

$ErrorActionPreference = 'Stop'

# UX-01: normal output is short and player-facing. Technical detail (paths, hashes, pids, session
# ids and raw JSON results) is written with Write-Verbose; run with -Verbose to see it.
# Exit codes: 0 = clean session, 3 = finished with warnings, 1 = error (thrown).
$script:LaunchWarnings = 0
function Write-LaunchWarning([string] $Message) {
  $script:LaunchWarnings++
  Write-Warning $Message
}

if ([string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
  $WorkspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
} else {
  $WorkspaceRoot = (Resolve-Path -LiteralPath $WorkspaceRoot).Path
}

$Core = Join-Path $WorkspaceRoot 'companion\m0-publish\lib\companion-canonical-runtime.cjs'
$Quarantine = Join-Path $WorkspaceRoot 'companion\m0-publish\scripts\quarantine-tactical-inbox.cjs'
$DaemonScript = Join-Path $WorkspaceRoot 'companion\m0-publish\companion-on-demand-relay-daemon.cjs'
$DaemonProcessLib = Join-Path $WorkspaceRoot 'companion\m0-publish\lib\on-demand-daemon-process.cjs'
$PlaySessionLib = Join-Path $WorkspaceRoot 'companion\m0-publish\lib\on-demand-play-session.cjs'

if (-not (Test-Path -LiteralPath $Core)) {
  throw "Missing companion runtime module: $Core"
}

$layoutJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.companionRuntimeLayout(process.argv[2])));" $Core $WorkspaceRoot
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the runtime layout.' }
$layout = $layoutJson | ConvertFrom-Json
$preflight = Join-Path $WorkspaceRoot 'companion\scripts\stage4-runtime-compat-preflight.cjs'
$transport = Join-Path $WorkspaceRoot 'companion\m0-publish\lib\github-transport.cjs'
$pin = node -e "process.stdout.write(require(process.argv[1]).VERIFIED_BUILD_SHA256);" $Core
if ($LASTEXITCODE -ne 0) { throw 'Could not read the verified executable pin.' }
$compat = node $preflight --check --relay-dir $layout.snapshotDir --runtime $layout.runtimeExe --expected-sha256 $pin --target-format claim-log
if ($LASTEXITCODE -ne 0) { throw "Runtime compatibility preflight refused launch: $compat" }
node -e "if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 22) throw new Error('64-bit Windows Node.js 22 or newer is required'); require(process.argv[1]).packagedSupervisor();" $transport
if ($LASTEXITCODE -ne 0) { throw 'Windows transport supervisor preflight failed.' }

if (-not $SkipInboxQuarantine) {
  if (-not (Test-Path -LiteralPath $Quarantine)) {
    throw "Missing quarantine script: $Quarantine"
  }
  $qOut = node $Quarantine 2>&1 | Out-String
  $qExit = $LASTEXITCODE
  $q = $null
  try { $q = ($qOut.Trim() -split "`r?`n" | Select-Object -Last 1) | ConvertFrom-Json } catch { }
  if ($qExit -eq 0 -and $q -and $q.ok -and -not $q.quarantined -and $q.decision.action -eq 'none') {
    Write-Verbose "Order inbox check: $($qOut.Trim())"
  } elseif ($qExit -eq 0 -and $q -and $q.quarantined) {
    Write-Host "An unfinished order from an earlier session was set aside and will not run: $($q.archived_to)"
    Write-Verbose "Order inbox check: $($qOut.Trim())"
  } else {
    Write-Host $qOut.Trim()
  }
  if ($qExit -eq 2) {
    throw 'Launch blocked: non-terminal tactical-result.json (resolve before starting the game).'
  }
  if ($qExit -ne 0) {
    throw "Inbox quarantine script failed (exit $qExit)"
  }
}

$runtimeExe = $layout.runtimeExe
if (-not (Test-Path -LiteralPath $runtimeExe)) {
  throw "Game executable missing: $runtimeExe. Restore the verified release files before launching."
}

$runtimeSha = (Get-FileHash -LiteralPath $runtimeExe -Algorithm SHA256).Hash.ToLowerInvariant()
$hashJson = node -e "const m=require(process.argv[1]); const l=m.companionRuntimeLayout(process.argv[2]); console.log(JSON.stringify(m.verifyExecutableHashAgainstPin(l.runtimeExe)));" $Core $WorkspaceRoot
$hashCheck = $hashJson | ConvertFrom-Json
if (-not $SkipDeployVerify -and -not $hashCheck.ok) {
  throw "Game executable SHA-256 mismatch. Expected $($hashCheck.expectedSha256) got $($hashCheck.runtimeSha256). Restore the verified release files before launching."
}
$runtimeSha = $hashCheck.runtimeSha256
if ($hashCheck.ok) {
  Write-Host 'Game files verified.'
} else {
  Write-LaunchWarning "Game executable check skipped (-SkipDeployVerify): expected $($hashCheck.expectedSha256) got $($hashCheck.runtimeSha256)."
}

$manifestSha = $null
if (Test-Path -LiteralPath $layout.deployManifest) {
  try {
    $manifestSha = (Get-Content -LiteralPath $layout.deployManifest -Raw | ConvertFrom-Json).sha256
  } catch {
    Write-LaunchWarning "Could not read deploy manifest at $($layout.deployManifest)"
  }
}

$RelayLocalConfig = Join-Path $WorkspaceRoot 'companion\m0-publish\config\relay.local.json'
if (-not $env:OPENXCOM_COMPANION_RELAY_REPO -and (Test-Path -LiteralPath $RelayLocalConfig)) {
  try {
    $relayCfg = Get-Content -LiteralPath $RelayLocalConfig -Raw | ConvertFrom-Json
    if ($relayCfg.repo) {
      $env:OPENXCOM_COMPANION_RELAY_REPO = [string]$relayCfg.repo
    }
    if (-not $env:OPENXCOM_COMPANION_RELAY_BRANCH -and $relayCfg.branch) {
      $env:OPENXCOM_COMPANION_RELAY_BRANCH = [string]$relayCfg.branch
    }
    Write-Verbose "Relay destination loaded from $RelayLocalConfig"
  } catch {
    Write-LaunchWarning "Could not parse relay.local.json — set OPENXCOM_COMPANION_RELAY_REPO manually."
  }
}

if (-not $env:OPENXCOM_COMPANION_RELAY_REPO) {
  throw 'Private relay is not configured. Complete companion\RELAY-SETUP.md before launching.'
}
$relayBranchLabel = if ($env:OPENXCOM_COMPANION_RELAY_BRANCH) { $env:OPENXCOM_COMPANION_RELAY_BRANCH } else { 'default branch' }
Write-Host "Connecting to Companion relay $($env:OPENXCOM_COMPANION_RELAY_REPO) ($relayBranchLabel)..."

$env:OPENXCOM_COMPANION_SNAPSHOT_PATH = $layout.snapshotYaml
$env:OPENXCOM_COMPANION_COMMAND_EXECUTOR = '1'
$env:OPENXCOM_COMPANION_MELEE_EXECUTION = '1'
if ($DisableTerrainFullAsciiRelay) {
  Remove-Item Env:OPENXCOM_COMPANION_RELAY_TERRAIN_FULL_ASCII -ErrorAction SilentlyContinue
} else {
  $env:OPENXCOM_COMPANION_RELAY_TERRAIN_FULL_ASCII = '1'
}
$EnsureDaemonScript = Join-Path $WorkspaceRoot 'companion\m0-publish\scripts\ensure-on-demand-daemon.cjs'
$env:OPENXCOM_COMPANION_ENSURE_DAEMON_SCRIPT = $EnsureDaemonScript
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  $env:OPENXCOM_COMPANION_NODE_EXE = $nodeCmd.Source
}

function Stop-CompanionLegacyWatchers {
  $legacyJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.findLegacyContinuousWatchers()));" $DaemonProcessLib
  # UX-01: parenthesize so Windows PowerShell 5.1 enumerates an empty JSON array as zero items
  # (it previously counted "[]" as one item and always printed a stop message).
  $legacy = @(($legacyJson | ConvertFrom-Json) | Where-Object { $_ -and $_.pid })
  $stopped = 0
  foreach ($proc in $legacy) {
    Write-Verbose "Older continuous relay process found: pid $($proc.pid) ($($proc.kind))"
    $ok = node -e "process.stdout.write(String(require(process.argv[1]).stopProcessTree(Number(process.argv[2]))));" $DaemonProcessLib $proc.pid
    if ("$ok".Trim() -eq 'true') { $stopped++ }
  }
  if ($stopped -gt 0) {
    Write-Host "Stopped $stopped relay process(es) left running by an older Companion launch."
  }
}

function Stop-CompanionPlaySession {
  param(
    [string] $SnapshotPath,
    [string] $SessionId,
    [int] $LauncherPid
  )
  $out = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.shutdownCompanionPlaySession({ snapshotPath: process.argv[2], sessionId: process.argv[3], launcherPid: Number(process.argv[4]) })));" $PlaySessionLib $SnapshotPath $SessionId $LauncherPid 2>&1 | Out-String
  Write-Verbose "Play session shutdown result: $($out.Trim())"
  $result = $null
  try {
    $result = ($out.Trim() -split "`r?`n" | Select-Object -Last 1) | ConvertFrom-Json
  } catch {
    Write-LaunchWarning "Could not parse play session shutdown JSON: $($out.Trim())"
    return
  }
  if (@($result.alreadyExited).Count -gt 0) {
    Write-Verbose "Relay daemon already exited after the game closed (pid $(@($result.alreadyExited) -join ', ')); exit confirmed."
  }
  if ($result.ok) {
    Write-Host 'Companion session closed successfully.'
  } else {
    # CERT-01A: never print a blank warning; fall back to the nested stop outcomes.
    $why = [string]$result.error
    if ([string]::IsNullOrWhiteSpace($why)) {
      $why = (@($result.errors) | ForEach-Object {
        $d = if ($_.detail) { " ($($_.detail))" } else { '' }
        "pid $($_.pid) $($_.reason)$d"
      }) -join '; '
    }
    if ([string]::IsNullOrWhiteSpace($why)) { $why = "plan $($result.planReason)" }
    $code = if ($result.code) { $result.code } else { 'unspecified' }
    Write-LaunchWarning "Companion play session shutdown reported: $why (code $code). Keep local/m0/companion-on-demand-daemon-diagnostics.jsonl for review."
  }
}

function Start-CompanionOnDemandDaemon {
  param([string] $SnapshotPath)
  $startJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.startOnDemandDaemonVerified({ snapshotPath: process.argv[2], daemonScript: process.argv[3], cwd: process.argv[4], timeoutMs: m.CANONICAL_STARTUP_TIMEOUT_MS })));" $DaemonProcessLib $SnapshotPath $DaemonScript (Split-Path -Parent $DaemonScript)
  $start = $startJson | ConvertFrom-Json
  if (-not $start.ok) {
    throw "On-demand relay daemon failed to start: $($start.error)"
  }
  $HealthLib = Join-Path $WorkspaceRoot 'companion\m0-publish\lib\on-demand-daemon-health.cjs'
  $verify = $null
  $verifyDeadline = [DateTime]::UtcNow.AddSeconds(20)
  while ([DateTime]::UtcNow -lt $verifyDeadline) {
    $verifyJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.verifyDaemonStartupLive(process.argv[2], Number(process.argv[3]))));" $HealthLib $SnapshotPath $start.pid
    $verify = $verifyJson | ConvertFrom-Json
    if ($verify.ok) { break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $verify.ok) {
    node -e "const m=require(process.argv[1]); m.recordStartupVerificationFailure(process.argv[2], Number(process.argv[3]), {}, { source: process.argv[4], failed_predicate: process.argv[5] });" $HealthLib $SnapshotPath $start.pid 'powershell_launcher' $verify.reason | Out-Null
    Write-Host "  Startup verify diagnostics recorded (predicate: $($verify.reason))."
    throw "On-demand relay daemon failed live verification: $($verify.reason)"
  }
  Write-Verbose "Daemon verify: pid $($verify.pid) state $($verify.health.state)"
  Write-Host 'Companion relay ready.'
  return @{ Pid = [int]$start.pid; StartedByUs = [bool]$start.startedByUs; StartupVerified = $true; Verify = $verify }
}

Stop-CompanionLegacyWatchers

$playSessionId = $null
$playSessionShutdownNeeded = $false
try {
  $sessionJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.beginCompanionPlaySession({ snapshotPath: process.argv[2], launcherPid: Number(process.argv[3]) })));" $PlaySessionLib $layout.snapshotYaml $PID
  $playSession = $sessionJson | ConvertFrom-Json
  if (-not $playSession.ok) {
    throw "Companion play session could not start: $($playSession.error)"
  }
  $playSessionId = $playSession.sessionId
  $playSessionShutdownNeeded = $true

  $daemonInfo = Start-CompanionOnDemandDaemon -SnapshotPath $layout.snapshotYaml
  $daemonPid = $daemonInfo.Pid
  $daemonStartedByUs = $daemonInfo.StartedByUs
  node -e "const m=require(process.argv[1]); m.registerPlaySessionDaemonPid(process.argv[2], process.argv[3], Number(process.argv[4]));" $PlaySessionLib $layout.snapshotYaml $playSessionId $daemonPid | Out-Null

  Write-Verbose 'Companion canonical launch (on-demand relay)'
  Write-Verbose "  Workspace:  $WorkspaceRoot"
  Write-Verbose "  Executable: $runtimeExe"
  Write-Verbose "  SHA256:     $runtimeSha"
  if ($manifestSha) {
    Write-Verbose "  Manifest:   $manifestSha"
  }
  Write-Verbose "  Data:       $($layout.runtimeBin)"
  Write-Verbose "  User:       $($layout.userDir)"
  Write-Verbose "  Snapshot:   $($layout.snapshotYaml)"
  Write-Verbose "  EXECUTOR:   $env:OPENXCOM_COMPANION_COMMAND_EXECUTOR"
  Write-Verbose "  MELEE EXEC: $env:OPENXCOM_COMPANION_MELEE_EXECUTION"
  Write-Verbose "  ASCII relay: $(if ($env:OPENXCOM_COMPANION_RELAY_TERRAIN_FULL_ASCII -eq '1') { 'ON (OPENXCOM_COMPANION_RELAY_TERRAIN_FULL_ASCII=1)' } else { 'off' })"
  Write-Verbose "  Daemon:     pid $daemonPid (started_by_launcher=$daemonStartedByUs; session-scoped shutdown)"
  Write-Verbose "  Session:    $playSessionId"

  Write-Host 'Starting OpenXcom...'
  $gameArgs = "-data `"$($layout.runtimeBin)`" -user `"$($layout.userDir)`" -config `"$($layout.userDir)`""
  $gameProc = Start-Process -FilePath $runtimeExe -WorkingDirectory $layout.runtimeBin -ArgumentList $gameArgs -PassThru
  Write-Verbose "OpenXcom started (pid $($gameProc.Id))."
  Write-Host 'OpenXcom is running. Keep this window open while you play; it closes itself after you quit the game.'
  # REMEDIATION-P0 Stage 2 (AUD-003): bind the play session to the launched process from this
  # handle (start time and path), not from a later WMI lookup. Registration fails closed.
  $gameStartMs = ''
  $gamePath = ''
  try {
    $gameStartMs = [string][DateTimeOffset]::new($gameProc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
    $gamePath = [string]$gameProc.Path
  } catch {
    Write-LaunchWarning "Could not read the game start time or path from its process handle: $($_.Exception.Message)"
  }
  $registerJson = node -e "const m=require(process.argv[1]); const ms=Number(process.argv[5]); const id=(Number.isFinite(ms)&&ms>0&&process.argv[6])?{creationMs:ms,executablePath:process.argv[6]}:{creationMs:null,executablePath:''}; console.log(JSON.stringify(m.registerPlaySessionGamePid(process.argv[2], process.argv[3], Number(process.argv[4]), {}, id)));" $PlaySessionLib $layout.snapshotYaml $playSessionId $gameProc.Id "$gameStartMs" "$gamePath"
  $register = $null
  try { $register = ($registerJson | Select-Object -Last 1) | ConvertFrom-Json } catch { }
  if (-not $register -or -not $register.ok) {
    $why = if ($register) { "$($register.reason): $($register.hint)" } else { "no result: $registerJson" }
    Write-LaunchWarning "Companion could not bind this game to the play session ($why) Commands will be refused until you relaunch."
  }
  Wait-Process -Id $gameProc.Id
} catch {
  if ($playSessionShutdownNeeded -and $playSessionId) {
    $failJson = node -e "const m=require(process.argv[1]); console.log(JSON.stringify(m.reconcilePlaySessionLeaseAfterFailedDaemonStart({ snapshotPath: process.argv[2], sessionId: process.argv[3], launcherPid: Number(process.argv[4]) })));" $PlaySessionLib $layout.snapshotYaml $playSessionId $PID
    Write-Host $failJson.Trim()
  }
  throw
} finally {
  if ($playSessionShutdownNeeded -and $playSessionId) {
    Write-Host 'Closing Companion session...'
    Write-Verbose 'Shutting down companion play session (verified daemons for this snapshot).'
    Stop-CompanionPlaySession -SnapshotPath $layout.snapshotYaml -SessionId $playSessionId -LauncherPid $PID
  }
}
if ($script:LaunchWarnings -gt 0) {
  Write-Host "Companion finished with $($script:LaunchWarnings) warning(s). Read the WARNING lines above."
  exit 3
}
exit 0
