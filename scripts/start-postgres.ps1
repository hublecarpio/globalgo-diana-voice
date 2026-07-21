$ErrorActionPreference = "Stop"

$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$pgBin = Join-Path $root ".local\postgresql\bin"
$pgData = Join-Path $root ".local\pgdata"
$pidFile = Join-Path $root ".local\postgres.pid"
$logFile = Join-Path $root ".local\postgres.log"
$errFile = Join-Path $root ".local\postgres.err.log"
$port = 55432

if (-not (Test-Path (Join-Path $pgBin "postgres.exe"))) {
  throw "PostgreSQL portable not found. Run npm run setup:db or download/extract PostgreSQL portable first."
}

if (Test-Path $pidFile) {
  $existingPid = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue
  if ($existingPid) {
    $existing = Get-Process -Id ([int]$existingPid) -ErrorAction SilentlyContinue
    if ($existing) {
      Write-Host "PostgreSQL already running on port $port (PID $existingPid)."
      exit 0
    }
  }
}

$postgres = Join-Path $pgBin "postgres.exe"
$process = Start-Process -FilePath $postgres -ArgumentList "-D", "`"$pgData`"", "-p", "$port" -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput $logFile -RedirectStandardError $errFile
Set-Content -LiteralPath $pidFile -Value $process.Id
Start-Sleep -Seconds 5

$ready = Join-Path $pgBin "pg_isready.exe"
& $ready -h 127.0.0.1 -p $port -U diana
Write-Host "PostgreSQL running on 127.0.0.1:$port (PID $($process.Id))."
