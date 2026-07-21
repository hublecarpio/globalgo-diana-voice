$ErrorActionPreference = "SilentlyContinue"

$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$pidFile = Join-Path $root ".local\postgres.pid"

if (-not (Test-Path $pidFile)) {
  Write-Host "No PostgreSQL PID file found."
  exit 0
}

$pid = [int](Get-Content -LiteralPath $pidFile)
$process = Get-Process -Id $pid -ErrorAction SilentlyContinue
if ($process) {
  Stop-Process -Id $pid -Force
  Write-Host "Stopped PostgreSQL PID $pid."
} else {
  Write-Host "PostgreSQL process $pid was not running."
}

Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
