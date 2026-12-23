$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = 'http://127.0.0.1:3000/login'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host 'Node.js was not found. Install Node.js 24 or newer, then run this launcher again.' -ForegroundColor Red
    exit 1
}

$majorVersion = [int]((node --version).TrimStart('v').Split('.')[0])
if ($majorVersion -lt 24) {
    Write-Host "Scopewise needs Node.js 24 or newer. Found $(& node --version)." -ForegroundColor Red
    exit 1
}

$listener = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listener) {
    Start-Process -FilePath $node.Source -ArgumentList 'server.mjs' -WorkingDirectory $projectDir -WindowStyle Hidden
}

$ready = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
        $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -eq 200) { $ready = $true; break }
    } catch {
        Start-Sleep -Milliseconds 500
    }
}

if (-not $ready) {
    Write-Host 'Scopewise did not respond on port 3000. Check whether another app is using that port.' -ForegroundColor Red
    exit 1
}

try {
    Start-Process $url
    Write-Host 'Scopewise is open. The server is running in the background.' -ForegroundColor Green
} catch {
    Write-Host 'The server is running, but Windows could not open a browser automatically.' -ForegroundColor Yellow
    Write-Host "Open this address manually: $url" -ForegroundColor Yellow
}
