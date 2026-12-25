[CmdletBinding()]
param(
  [string] $GameDataPath,
  # Used by Start-Companion.ps1 before every launch: the same checks, with routine success lines
  # moved to -Verbose. Repairs (DLL download, first data import) and all errors still print.
  [switch] $LaunchCheck
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$companion = Join-Path $root 'companion'
$core = Join-Path $companion 'm0-publish\lib\companion-canonical-runtime.cjs'
$exe = Join-Path $root 'runtime\m0\bin\openxcom.exe'
$bin = Split-Path -Parent $exe
$receiptPath = Join-Path $root 'source\RC10-build-receipt.json'
$user = Join-Path $root 'local\m0\user'
$target = Join-Path $root 'runtime\m0\bin\UFO'
$requiredFolders = @('GEODATA','GEOGRAPH','MAPS','ROUTES','SOUND','TERRAIN','UFOGRAPH','UNITS')
$requiredFiles = @('GEODATA\BACKPALS.DAT','GEODATA\PALETTES.DAT','GEOGRAPH\UP001.SPK','UFOGRAPH\SPICONS.DAT')
$copyFolders = @($requiredFolders) + @('UFOINTRO')

function Get-DataProblems([string] $folder) {
  $problems = @()
  foreach ($name in $requiredFolders) {
    $sub = Join-Path $folder $name
    if (-not (Test-Path -LiteralPath $sub -PathType Container) -or
        -not (Get-ChildItem -LiteralPath $sub -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
      $problems += "$name (missing or empty)"
    }
  }
  foreach ($name in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $folder $name) -PathType Leaf)) { $problems += $name }
  }
  if (Test-Path -LiteralPath (Join-Path $folder 'XcuSetup.bat')) {
    $problems += 'XcuSetup.bat (modified game data; select an original installation)'
  }
  return $problems
}

function Resolve-GameDataFolder([string] $candidate) {
  if ([string]::IsNullOrWhiteSpace($candidate) -or -not (Test-Path -LiteralPath $candidate -PathType Container)) { return $null }
  foreach ($path in @($candidate, (Join-Path $candidate 'XCOM'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Container)) { continue }
    $resolved = (Resolve-Path -LiteralPath $path).Path
    if (@(Get-DataProblems $resolved).Count -eq 0) { return $resolved }
  }
  return $null
}

function Get-AutoCandidates {
  $paths = [System.Collections.Generic.List[string]]::new()
  foreach ($key in @('HKLM:\SOFTWARE\Valve\Steam','HKCU:\SOFTWARE\Valve\Steam')) {
    $steam = (Get-ItemProperty -LiteralPath $key -Name InstallPath -ErrorAction SilentlyContinue).InstallPath
    if (-not $steam) { continue }
    $paths.Add((Join-Path $steam 'steamapps\common\XCom UFO Defense\XCOM'))
    $vdf = Join-Path $steam 'config\libraryfolders.vdf'
    if (Test-Path -LiteralPath $vdf -PathType Leaf) {
      $text = Get-Content -LiteralPath $vdf -Raw
      foreach ($match in [regex]::Matches($text, '"path"\s+"([^\"]+)"')) {
        $library = $match.Groups[1].Value.Replace('\\','\')
        $paths.Add((Join-Path $library 'steamapps\common\XCom UFO Defense\XCOM'))
      }
    }
  }
  foreach ($key in @(
    'HKLM:\SOFTWARE\GOG.com\Games\1445250340',
    'HKLM:\SOFTWARE\WOW6432Node\GOG.com\Games\1445250340',
    'HKLM:\SOFTWARE\GOG.com\Games\1445249983',
    'HKLM:\SOFTWARE\WOW6432Node\GOG.com\Games\1445249983'
  )) {
    $gog = (Get-ItemProperty -LiteralPath $key -Name PATH -ErrorAction SilentlyContinue).PATH
    if ($gog) { $paths.Add($gog) }
  }
  return $paths.ToArray() | Select-Object -Unique
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js 22 or newer is required. Install it, then rerun this script.' }
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'GitHub CLI is required by the game-side relay. Install it, then rerun this script.' }
if (-not (Test-Path -LiteralPath $core)) { throw "Companion files are missing: $core" }
if (-not (Test-Path -LiteralPath $exe)) { throw "Game executable is missing: $exe" }
$transport = Join-Path $companion 'm0-publish\lib\github-transport.cjs'
node -e "if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 22) throw new Error('64-bit Windows Node.js 22 or newer is required'); require(process.argv[1]).packagedSupervisor();" $transport
if ($LASTEXITCODE -ne 0) { throw 'Windows transport supervisor preflight failed.' }

# Select the 32-bit registry view from either 32-bit or 64-bit PowerShell.
$vcRoot = 'HKLM:\SOFTWARE'
if ([Environment]::Is64BitProcess) { $vcRoot += '\WOW6432Node' }
$vcX86Path = "$vcRoot\Microsoft\VisualStudio\14.0\VC\Runtimes\x86"
$vcX86 = Get-ItemProperty -LiteralPath $vcX86Path -ErrorAction SilentlyContinue
$vcVersion = $null
if ($vcX86.Installed -ne 1 -or
    -not [version]::TryParse(([string]$vcX86.Version -replace '^v', ''), [ref]$vcVersion) -or
    $vcVersion -lt [version]'14.44.35230.0') {
  throw 'The Win32 game requires the Microsoft Visual C++ v14 Redistributable (x86), version 14.44.35230 or newer. Install or repair vc_redist.x86.exe from https://aka.ms/vc14/vc_redist.x86.exe, then rerun this script.'
}
$checkJson = node -e "const m=require(process.argv[1]);const l=m.companionRuntimeLayout(process.argv[2]);console.log(JSON.stringify({hash:m.verifyExecutableHashAgainstPin(l.runtimeExe),dll:m.checkRuntimeDllDependencies(l.runtimeBin)}));" $core $root
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the game executable.' }
$check = $checkJson | ConvertFrom-Json
if (-not $check.hash.ok) { throw "Game executable does not match the release pin: $($check.hash.runtimeSha256)" }
if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'Release build receipt is missing.' }
& {
  $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
  if ($receipt.build.executable_sha256 -cne $check.hash.runtimeSha256) { throw 'Build receipt does not match the game executable.' }
  $dependencies = @($receipt.dependencies.win32_dlls | Where-Object { $_.name -ne 'yaml-cppd.dll' })
  if ($dependencies.Count -ne 16) { throw 'Release dependency receipt is incomplete.' }
  $missing = @($dependencies | Where-Object { -not (Test-Path -LiteralPath (Join-Path $bin $_.name) -PathType Leaf) })
  if ($missing.Count -gt 0) {
    $upstreamCommit = '01276f2313ba4b410a5a33db08e30f21c1dd2458'
    $upstreamUrl = "https://codeload.github.com/OpenXcom/OpenXcom/zip/$upstreamCommit"
    $archivePath = Join-Path ([IO.Path]::GetTempPath()) ("openxcom-rc09-$([guid]::NewGuid().ToString('N')).zip")
    $zip = $null
    try {
      Write-Host 'Downloading matching OpenXcom DLLs from the official upstream repository...'
      Invoke-WebRequest -Uri $upstreamUrl -OutFile $archivePath -MaximumRedirection 5 -UseBasicParsing
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
      $verified = @{}
      foreach ($item in $dependencies) {
        $entryName = "OpenXcom-$upstreamCommit/deps/lib/Win32/$($item.name)"
        $entry = @($zip.Entries | Where-Object { $_.FullName -ceq $entryName })
        if ($entry.Count -ne 1 -or $entry[0].Length -ne $item.bytes) {
          throw "Upstream OpenXcom archive is missing the matching DLL: $($item.name)"
        }
        $stream = $entry[0].Open()
        try {
          $hasher = [Security.Cryptography.SHA256]::Create()
          try { $sha = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
          finally { $hasher.Dispose() }
        } finally { $stream.Dispose() }
        if ($sha -cne $item.sha256) { throw "Upstream OpenXcom DLL hash mismatch: $($item.name)" }
        $verified[$item.name] = $entry[0]
      }
      foreach ($item in $missing) {
        $destination = Join-Path $bin $item.name
        $stagedDll = "$destination.installing-$([Guid]::NewGuid().ToString('N'))"
        try {
          $inputStream = $verified[$item.name].Open()
          try {
            $outputStream = [IO.File]::Create($stagedDll)
            try { $inputStream.CopyTo($outputStream) }
            finally { $outputStream.Dispose() }
          } finally { $inputStream.Dispose() }
          [IO.File]::Move($stagedDll, $destination)
        } finally {
          if (Test-Path -LiteralPath $stagedDll) { Remove-Item -LiteralPath $stagedDll }
        }
      }
    } finally {
      if ($zip) { $zip.Dispose() }
      if (Test-Path -LiteralPath $archivePath) { Remove-Item -LiteralPath $archivePath }
    }
    Write-Host 'Matching OpenXcom DLLs installed and verified.'
  }
  foreach ($item in $dependencies) {
    $path = Join-Path $bin $item.name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $item.sha256) {
      throw "Installed OpenXcom DLL does not match the verified release build dependency: $($item.name)"
    }
  }
}
$yamlPackage = Join-Path $companion 'm0-publish\node_modules\yaml'
if (-not (Test-Path -LiteralPath $yamlPackage)) { throw 'Bundled Node dependency is missing: yaml.' }
node -e "require(process.argv[1]);" $yamlPackage
if ($LASTEXITCODE -ne 0) { throw 'Bundled Node dependency failed to load: yaml.' }

if ($GameDataPath -and -not (Resolve-GameDataFolder $GameDataPath)) {
  throw "Selected game-data folder is missing required original UFO files: $GameDataPath. Choose the folder containing GEODATA, GEOGRAPH, MAPS, ROUTES, SOUND, TERRAIN, UFOGRAPH, and UNITS."
}

if (Test-Path -LiteralPath $target) {
  $problems = @(Get-DataProblems $target)
  if ($problems.Count -gt 0) { throw "Existing UFO data is incomplete: $($problems -join ', '). Repair it using your original installation; this installer will not overwrite it." }
  if ($LaunchCheck) { Write-Verbose 'Existing original UFO data: verified.' } else { Write-Host 'Existing original UFO data: verified.' }
} else {
  $source = $null
  if ($GameDataPath) {
    $source = Resolve-GameDataFolder $GameDataPath
  } else {
    $matches = @(Get-AutoCandidates | ForEach-Object { Resolve-GameDataFolder $_ } | Where-Object { $_ } | Select-Object -Unique)
    if ($matches.Count -eq 1) { $source = $matches[0] }
    if ($matches.Count -gt 1) { throw 'Several valid UFO installations were found. Run Install-Companion.ps1 -GameDataPath with the one you choose.' }
    if (-not $source) { throw 'Original X-COM: UFO Defense data was not found in the detected Steam or GOG locations. Run Install-Companion.ps1 -GameDataPath with your local game folder.' }
  }
  Write-Host "Importing original UFO data from: $source"
  $stagedData = "$target.import-$([Guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path $stagedData | Out-Null
  foreach ($name in $copyFolders) {
    $from = Join-Path $source $name
    if (Test-Path -LiteralPath $from -PathType Container) { Copy-Item -LiteralPath $from -Destination (Join-Path $stagedData $name) -Recurse }
  }
  $problems = @(Get-DataProblems $stagedData)
  if ($problems.Count -gt 0) { throw "UFO data import is incomplete: $($problems -join ', '). Check the selected source and disk space." }
  [IO.Directory]::Move($stagedData, $target)
  Write-Host 'Original UFO data copied and verified. The source installation was not changed.'
}

New-Item -ItemType Directory -Path $user -Force | Out-Null
if ($LaunchCheck) {
  Write-Verbose 'Companion files and executable: verified.'
} else {
  Write-Host 'Companion files and executable: verified.'
  Write-Host 'Next: follow companion/RELAY-SETUP.md, then double-click "Play X-COM Companion.bat" (or run Start-Companion.ps1).'
}
