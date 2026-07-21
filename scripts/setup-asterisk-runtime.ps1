param(
  [switch]$SkipDockerInstall
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..")

function Assert-Admin {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Ejecuta PowerShell como Administrador. Windows exige elevacion para habilitar WSL/VirtualMachinePlatform e instalar Docker Desktop."
  }
}

Assert-Admin

Write-Host "Enabling Windows features for Docker/WSL..."
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart

Write-Host "Installing or updating WSL..."
try {
  wsl.exe --install --no-distribution --web-download
} catch {
  Write-Host "WSL install did not complete yet. If Windows just enabled features, restart and run this script again."
}
try {
  wsl.exe --update --web-download
} catch {
  Write-Host "WSL update skipped. It may require a restart first."
}

if (-not $SkipDockerInstall) {
  Write-Host "Installing Docker Desktop..."
  winget source update
  winget install --id Docker.DockerDesktop -e --source winget --accept-package-agreements --accept-source-agreements --silent --allow-reboot
  if ($LASTEXITCODE -ne 0) {
    Write-Host "winget install failed. Downloading official Docker Desktop installer directly..."
    $installerDir = Join-Path $root ".local\installers"
    $installerPath = Join-Path $installerDir "Docker Desktop Installer.exe"
    New-Item -ItemType Directory -Force -Path $installerDir | Out-Null
    $existingInstaller = Get-Item $installerPath -ErrorAction SilentlyContinue
    if ($existingInstaller -and $existingInstaller.Length -lt 500MB) {
      Write-Host "Existing Docker installer looks incomplete. Re-downloading..."
      Remove-Item -LiteralPath $installerPath -Force
    }
    if (-not (Test-Path $installerPath)) {
      $partialPath = "$installerPath.partial"
      Remove-Item -LiteralPath $partialPath -Force -ErrorAction SilentlyContinue
      Invoke-WebRequest -Uri "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe" -OutFile $partialPath
      Move-Item -LiteralPath $partialPath -Destination $installerPath -Force
    }
    Start-Process -FilePath $installerPath -Wait -ArgumentList "install", "--accept-license", "--backend=wsl-2", "--quiet"
  }
}

Write-Host "Switch local .env to real Asterisk mode when Docker is ready:"
Write-Host "  ASTERISK_AMI_MODE=real"
Write-Host "  ASTERISK_AMI_HOST=asterisk   (inside docker compose)"
Write-Host "  ASTERISK_AUDIOSOCKET_TARGET=api:9092"

Write-Host "After Docker Desktop starts, run:"
Write-Host "  docker compose up -d --build"
Write-Host "  docker compose logs -f asterisk api"
