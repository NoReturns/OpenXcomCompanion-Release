param([string]$OutputDirectory = (Join-Path $PSScriptRoot '../native/win32-x64'))

$ErrorActionPreference = 'Stop'
$compiler = (Get-Command cl.exe -ErrorAction Stop).Source
$source = Join-Path $PSScriptRoot '../native/transport-supervisor.cpp'
$output = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $output | Out-Null
$exe = Join-Path $output 'transport-supervisor.exe'
$obj = Join-Path $output 'transport-supervisor.obj'
try {
    & $compiler /nologo /std:c++17 /W4 /WX /MT /O2 /EHsc /Brepro /D_WIN32_WINNT=0x0A00 "/Fo$obj" "/Fe$exe" $source /link /Brepro /INCREMENTAL:NO /MACHINE:X64
    if ($LASTEXITCODE) { throw "Supervisor build failed ($LASTEXITCODE)." }
    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath (Join-Path $output 'transport-supervisor.sha256') -Value $hash -Encoding ascii
    Write-Output $hash
} finally {
    if (Test-Path -LiteralPath $obj) { Remove-Item -LiteralPath $obj }
}
