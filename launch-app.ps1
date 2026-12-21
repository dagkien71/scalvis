$ErrorActionPreference = 'SilentlyContinue'
$hubDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverJs = Join-Path $hubDir 'server.mjs'
$url = 'http://127.0.0.1:4888'

function Test-HubPort {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', 4888, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      $client.Close()
      return $true
    }
    $client.Close()
  } catch {}
  return $false
}

if (-not (Test-HubPort)) {
  $nodeCmd = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if (-not $nodeCmd) { $nodeCmd = 'node' }
  Start-Process -FilePath $nodeCmd -ArgumentList "`"$serverJs`"" -WorkingDirectory $hubDir -WindowStyle Hidden
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 200
    if (Test-HubPort) { break }
  }
}

$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'

if (Test-Path $chrome) {
  Start-Process -FilePath $chrome -ArgumentList "--app=$url", '--window-size=1460,920'
} elseif (Test-Path $edge) {
  Start-Process -FilePath $edge -ArgumentList "--app=$url", '--window-size=1460,920'
} else {
  Start-Process $url
}

