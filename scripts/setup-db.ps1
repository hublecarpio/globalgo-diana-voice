param(
  [string]$DatabaseUrl = $env:DATABASE_URL
)

$ErrorActionPreference = "Stop"

if (-not $DatabaseUrl) {
  $DatabaseUrl = "postgresql://diana:diana@localhost:5432/diana"
  $env:DATABASE_URL = $DatabaseUrl
}

Write-Host "DIANA database setup"
Write-Host "DATABASE_URL=$DatabaseUrl"

$docker = Get-Command docker -ErrorAction SilentlyContinue
if ($docker) {
  Write-Host "Docker detected. Starting PostgreSQL and Redis with docker compose..."
  docker compose up -d postgres redis
  Write-Host "Waiting for PostgreSQL..."
  Start-Sleep -Seconds 8
  npm run prisma:generate
  npm run prisma:deploy
  npm run prisma:seed
  Write-Host "Database ready."
  exit 0
}

$portablePostgres = Join-Path (Resolve-Path ".") ".local\postgresql\bin\postgres.exe"
if (Test-Path $portablePostgres) {
  Write-Host "Portable PostgreSQL detected. Starting local database..."
  powershell -ExecutionPolicy Bypass -File scripts/start-postgres.ps1
  $env:DATABASE_URL = "postgresql://diana:diana@127.0.0.1:55432/diana"
  $env:PGPASSWORD = "diana"
  $createdb = Join-Path (Resolve-Path ".") ".local\postgresql\bin\createdb.exe"
  & $createdb -h 127.0.0.1 -p 55432 -U diana diana 2>$null
  npm run prisma:generate
  npm run prisma:deploy
  npm run prisma:seed
  Write-Host "Portable database ready."
  exit 0
}

$psql = Get-Command psql -ErrorAction SilentlyContinue
if ($psql) {
  Write-Host "psql detected. Make sure the PostgreSQL service is running and the DATABASE_URL user/database exist."
  npm run prisma:generate
  npm run prisma:deploy
  npm run prisma:seed
  Write-Host "Database migrated and seeded."
  exit 0
}

Write-Host "Neither Docker nor psql were found in PATH."
Write-Host "Install Docker Desktop or PostgreSQL, then run: npm run setup:db"
exit 1
