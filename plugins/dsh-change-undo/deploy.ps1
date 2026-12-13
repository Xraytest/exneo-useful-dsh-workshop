# dsh-change-undo - sync the source into the running DSH profile and wait for it.
#
#   powershell -NoProfile -File deploy.ps1
#   powershell -NoProfile -File deploy.ps1 -NoTouch     # copy only, no profile recomposition
#
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 .ps1 files without a BOM.
param(
  [switch]$NoTouch,
  [int]$TimeoutSeconds = 90
)
$ErrorActionPreference = 'Stop'
$src = 'D:\WorkSpace\projects\dsh\plugins\dsh-change-undo'
$dst = Join-Path $env:DSH_HOME 'profiles\desktop\plugins\dsh-change-undo'
$patch = Join-Path $env:DSH_HOME 'profiles\desktop\cordis.patch.yml'
$base = 'http://127.0.0.1:3115'

New-Item -ItemType Directory -Force $dst | Out-Null
foreach ($file in @('index.js', 'client.js', 'package.json', 'cordis.patch.yml', 'README.md')) {
  Copy-Item (Join-Path $src $file) (Join-Path $dst $file) -Force
}
Write-Host "copied to $dst"

if (-not $NoTouch) {
  node (Join-Path $src 'tools\touch-patch.mjs') $patch
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
do {
  Start-Sleep -Seconds 1
  try {
    $response = Invoke-WebRequest -Uri "$base/dsh-change-undo/health" -UseBasicParsing -TimeoutSec 3
    if ($response.StatusCode -eq 200) {
      Write-Host "online: $($response.Content)"
      exit 0
    }
  } catch { }
} while ((Get-Date) -lt $deadline)
Write-Warning "plugin did not come online within $TimeoutSeconds s - check /dsh-change-undo/health and the DSH log"
exit 1
