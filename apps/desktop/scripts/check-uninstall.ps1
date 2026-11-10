<#
  Lists anything of Quart left on this computer (per-user NSIS install). Read-only unless you
  pass -RunUninstaller. Exit code 0 = clean, 1 = leftovers (listed), 2 = the uninstaller failed.

    powershell -ExecutionPolicy Bypass -File apps/desktop/scripts/check-uninstall.ps1
    powershell -ExecutionPolicy Bypass -File apps/desktop/scripts/check-uninstall.ps1 -RunUninstaller

  With -RunUninstaller it first runs the silent uninstaller from the uninstall entry and waits
  until it has really finished. The NSIS uninstaller copies itself to %TEMP%\~nsu*.tmp and
  starts that copy, and the process you start exits at once with 0. A check made then (or cut
  short) reports a half-done uninstall, and the copy's own exit code (2 when files stayed
  behind) never reaches the caller of /S. So the script waits for the copy and reads its exit
  code itself, when it can still catch it running. The leftover listing is the real check: an
  antivirus can also stop the uninstaller part way (one did on the walkthrough PC, see
  docs/desktop-walkthrough.md), and nothing says so unless something looks.
#>
param([switch]$RunUninstaller, [int]$TimeoutSeconds = 120)

Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class QuartPath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint size);
  /// %TEMP% can be an 8.3 short path (C:\Users\JEAN-P~1\...); process paths are long ones.
  public static string Long(string p) {
    var sb = new StringBuilder(32768);
    return GetLongPathName(p, sb, (uint)sb.Capacity) > 0 ? sb.ToString() : p;
  }
}
'@

$appId = '34324c2c-14be-5256-833d-bb285d2bf69b' # NSIS key derived from appId com.quart.desktop
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId"
$installKey = "HKCU:\Software\$appId"
$machineKeys = @("HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId", "HKLM:\Software\$appId")

$installDir = $null
if (Test-Path $installKey) { $installDir = (Get-ItemProperty $installKey).InstallLocation }
if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'Programs\Quart' }
$temp = [QuartPath]::Long($env:TEMP)

function Get-UninstallerCopy {
  Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and (
      $_.ExecutablePath -like "$temp\~nsu*.tmp\Un_*.exe" -or
      $_.ExecutablePath -like '*\~nsu*.tmp\Un_*.exe' -or
      $_.ExecutablePath -like "$installDir\*")
  }
}

if ($RunUninstaller) {
  if (-not (Test-Path $uninstallKey)) { Write-Output 'No Quart uninstall entry: nothing to uninstall.' }
  else {
    $quiet = (Get-ItemProperty $uninstallKey).QuietUninstallString
    if (-not $quiet) { Write-Output 'The uninstall entry has no QuietUninstallString.'; exit 2 }
    # "C:\...\Uninstall Quart.exe" /currentuser /S
    $exe = [regex]::Match($quiet, '^"([^"]+)"').Groups[1].Value
    $uargs = $quiet.Substring($quiet.IndexOf('"', 1) + 1).Trim()
    Write-Output "Running: $quiet"
    $launcher = Start-Process -FilePath $exe -ArgumentList $uargs -PassThru -Wait
    Write-Output "The launcher exited with $($launcher.ExitCode) (always 0 with /S); waiting for its copy in $temp..."

    # Hold a handle on the copy while it runs, so its exit code can still be read once it ends.
    $copies = @()
    foreach ($c in @(Get-UninstallerCopy)) {
      try {
        $p = [System.Diagnostics.Process]::GetProcessById([int]$c.ProcessId)
        $null = $p.Handle
        $copies += $p
      } catch {}
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while (@(Get-UninstallerCopy).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    if (@(Get-UninstallerCopy).Count -gt 0) {
      Write-Output "The uninstaller is still running after $TimeoutSeconds s: $((Get-UninstallerCopy).ExecutablePath -join ', ')"
      exit 2
    }
    if ($copies.Count -eq 0) {
      Write-Output "The uninstaller's copy had already finished, so its exit code is unknown; see the listing below."
    } else {
      foreach ($p in $copies) {
        $p.WaitForExit()
        Write-Output "The uninstaller's copy exited with $($p.ExitCode)."
        if ($p.ExitCode -ne 0) { Write-Output 'It reported a failure (2: some files stayed behind).' }
      }
    }
  }
}

$left = @()
if (Test-Path -LiteralPath $installDir) {
  $files = @(Get-ChildItem -LiteralPath $installDir -Recurse -Force -File -ErrorAction SilentlyContinue)
  $left += "Install folder $installDir ($($files.Count) files)"
}
$machineDir = Join-Path $env:ProgramFiles 'Quart'
if (Test-Path -LiteralPath $machineDir) { $left += "All-users install folder $machineDir" }
foreach ($lnk in @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Quart.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Quart.lnk'))) {
  if (Test-Path -LiteralPath $lnk) { $left += "Shortcut $lnk" }
}
foreach ($key in @($uninstallKey, $installKey) + $machineKeys) {
  if (Test-Path $key) { $left += "Registry $key" }
}
foreach ($dir in @(
    (Join-Path $env:APPDATA '@quart\desktop'),
    (Join-Path $env:APPDATA '@quart'),
    # the installer's own copy, kept for differential updates
    (Join-Path $env:LOCALAPPDATA '@quartdesktop-updater'))) {
  if (Test-Path -LiteralPath $dir) { $left += "App data $dir" }
}
$procs = Get-Process -Name Quart -ErrorAction SilentlyContinue
if ($procs) { $left += "Running Quart.exe ($($procs.Id -join ', '))" }

# Not counted: NSIS deletes its own temporary copy (%TEMP%\~nsu*.tmp\Un_*.exe) at the next
# restart, because it can't delete itself while it runs.
$nsu = @(Get-ChildItem -Path $temp -Directory -Filter '~nsu*.tmp' -ErrorAction SilentlyContinue)
if ($nsu.Count -gt 0) { Write-Output "Note: the uninstaller's temporary copy is in $($nsu.FullName -join ', ') until the next restart." }

if ($left.Count -eq 0) { Write-Output 'Clean: nothing of Quart is left.'; exit 0 }
Write-Output 'Left behind:'
$left | ForEach-Object { Write-Output "  - $_" }
exit 1
