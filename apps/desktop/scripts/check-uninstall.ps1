<#
  Uninstalls Quart (per-user NSIS install) silently, waits until the uninstaller has really
  finished, then lists anything left behind. Exit code 0 = clean, 1 = leftovers (listed), 2 = the
  uninstaller itself failed.

    powershell -ExecutionPolicy Bypass -File apps/desktop/scripts/check-uninstall.ps1
    powershell -ExecutionPolicy Bypass -File apps/desktop/scripts/check-uninstall.ps1 -CheckOnly

  Why the wait matters: the NSIS uninstaller copies itself to %TEMP% and starts that copy, and
  the process you started exits at once. Checking right after it returns (or being interrupted
  then) reports a half-done uninstall. An antivirus can also stop the uninstaller part way
  (one did on the walkthrough PC: docs/desktop-walkthrough.md). Either way, nothing is
  said unless something checks; this script is that check.
#>
param([switch]$CheckOnly, [int]$TimeoutSeconds = 120)

$appId = '34324c2c-14be-5256-833d-bb285d2bf69b' # NSIS key derived from appId com.quart.desktop
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId"
$installKey = "HKCU:\Software\$appId"

$installDir = $null
if (Test-Path $installKey) { $installDir = (Get-ItemProperty $installKey).InstallLocation }
if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'Programs\Quart' }

if (-not $CheckOnly) {
  if (-not (Test-Path $uninstallKey)) { Write-Output "No Quart uninstall entry: nothing to uninstall."; }
  else {
    $quiet = (Get-ItemProperty $uninstallKey).QuietUninstallString
    if (-not $quiet) { Write-Output "The uninstall entry has no QuietUninstallString."; exit 2 }
    # "C:\...\Uninstall Quart.exe" /currentuser /S
    $exe = [regex]::Match($quiet, '^"([^"]+)"').Groups[1].Value
    $uargs = $quiet.Substring($quiet.IndexOf('"', 1) + 1).Trim()
    Write-Output "Running: $quiet"
    $p = Start-Process -FilePath $exe -ArgumentList $uargs -PassThru -Wait
    Write-Output "Uninstaller launcher exited with $($p.ExitCode); waiting for its copy in %TEMP%..."
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
      Start-Sleep -Milliseconds 500
      $running = Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and ($_.ExecutablePath -like "$env:TEMP\*\Un_*.exe" -or $_.ExecutablePath -like "$installDir\*")
      }
    } while ($running -and (Get-Date) -lt $deadline)
    if ($running) { Write-Output "Still running after $TimeoutSeconds s: $($running.ExecutablePath -join ', ')"; exit 2 }
  }
}

$left = @()
if (Test-Path $installDir) {
  $files = @(Get-ChildItem -LiteralPath $installDir -Recurse -Force -File -ErrorAction SilentlyContinue)
  $left += "Install folder $installDir ($($files.Count) files)"
}
foreach ($lnk in @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Quart.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Quart.lnk'))) {
  if (Test-Path -LiteralPath $lnk) { $left += "Shortcut $lnk" }
}
if (Test-Path $uninstallKey) { $left += "Registry $uninstallKey" }
if (Test-Path $installKey) { $left += "Registry $installKey" }
foreach ($dir in @(
    (Join-Path $env:APPDATA '@quart\desktop'),
    (Join-Path $env:APPDATA '@quart'),
    (Join-Path $env:APPDATA 'Quart'),
    # the installer's own copy, kept for differential updates
    (Join-Path $env:LOCALAPPDATA '@quartdesktop-updater'))) {
  if (Test-Path -LiteralPath $dir) { $left += "App data $dir" }
}
$procs = Get-Process -Name Quart -ErrorAction SilentlyContinue
if ($procs) { $left += "Running Quart.exe ($($procs.Id -join ', '))" }

# Not counted as left behind: NSIS deletes its own temporary copy (%TEMP%\~nsu*.tmp\Un_*.exe)
# at the next restart, because it can't delete itself while it runs.
$nsu = @(Get-ChildItem -Path $env:TEMP -Directory -Filter '~nsu*.tmp' -ErrorAction SilentlyContinue)
if ($nsu.Count -gt 0) { Write-Output "Note: the uninstaller's temporary copy is in $($nsu.FullName -join ', ') until the next restart." }

if ($left.Count -eq 0) { Write-Output 'Clean: nothing of Quart is left.'; exit 0 }
Write-Output 'Left behind:'
$left | ForEach-Object { Write-Output "  - $_" }
exit 1
