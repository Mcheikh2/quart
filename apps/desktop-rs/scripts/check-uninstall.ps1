<#
  Lists anything of Quart left on this computer (per-user NSIS install). Read-only unless you
  pass -RunUninstaller. Exit code 0 = clean, 1 = leftovers (listed), 2 = the uninstaller failed.

    powershell -ExecutionPolicy Bypass -File apps/desktop-rs/scripts/check-uninstall.ps1
    powershell -ExecutionPolicy Bypass -File apps/desktop-rs/scripts/check-uninstall.ps1 -RunUninstaller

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

# Tauri names its keys after the product and the publisher (tauri.conf.json), both "Quart".
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Quart'
$installKey = 'HKCU:\Software\Quart\Quart'
$machineKeys = @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Quart', 'HKLM:\Software\Quart\Quart')

$installDir = $null
if (Test-Path $installKey) { $installDir = (Get-Item $installKey).GetValue('') }
if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'Quart' }
$temp = [QuartPath]::Long($env:TEMP)

function Get-UninstallerCopy {
  Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and (
      # Un.exe with the NSIS that Tauri uses, Un_A.exe with older ones
      $_.ExecutablePath -like "$temp\~nsu*.tmp\Un*.exe" -or
      $_.ExecutablePath -like '*\~nsu*.tmp\Un*.exe' -or
      $_.ExecutablePath -like "$installDir\*")
  }
}

if ($RunUninstaller) {
  if (-not (Test-Path $uninstallKey)) { Write-Output 'No Quart uninstall entry: nothing to uninstall.' }
  else {
    # "C:\...\Quart\uninstall.exe", in quotes and without arguments
    $exe = "$((Get-ItemProperty $uninstallKey).UninstallString)".Trim('"')
    if (-not $exe) { Write-Output 'The uninstall entry has no UninstallString.'; exit 2 }
    Write-Output "Running: $exe /S"
    $launcher = Start-Process -FilePath $exe -ArgumentList '/S' -PassThru -Wait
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
# Only Quart's own files: the installer lets a person pick a folder that holds other things.
foreach ($file in @((Join-Path $installDir 'Quart.exe'), (Join-Path $installDir 'uninstall.exe'))) {
  if (Test-Path -LiteralPath $file) { $left += "Program file $file" }
}
if ((Test-Path -LiteralPath $installDir) -and -not (Get-ChildItem -LiteralPath $installDir -Force)) {
  $left += "Empty install folder $installDir"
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
    (Join-Path $env:APPDATA 'com.quart.desktop'),
    # what the window's browser keeps (WebView2)
    (Join-Path $env:LOCALAPPDATA 'com.quart.desktop'))) {
  if (Test-Path -LiteralPath $dir) { $left += "App data $dir" }
}
$procs = Get-Process -Name Quart -ErrorAction SilentlyContinue
if ($procs) { $left += "Running Quart.exe ($($procs.Id -join ', '))" }

# Not counted: NSIS deletes its own temporary copy (%TEMP%\~nsu*.tmp\Un.exe) at the next
# restart, because it can't delete itself while it runs.
$nsu = @(Get-ChildItem -Path $temp -Directory -Filter '~nsu*.tmp' -ErrorAction SilentlyContinue)
if ($nsu.Count -gt 0) { Write-Output "Note: the uninstaller's temporary copy is in $($nsu.FullName -join ', ') until the next restart." }

if ($left.Count -eq 0) { Write-Output 'Clean: nothing of Quart is left.'; exit 0 }
Write-Output 'Left behind:'
$left | ForEach-Object { Write-Output "  - $_" }
exit 1
