$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$nodeCmd = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $nodeCmd) { $nodeCmd = 'node' }
& $nodeCmd (Join-Path $scriptDir 'launch-devhub.mjs')
