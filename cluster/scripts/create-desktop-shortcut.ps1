# Create a desktop shortcut "DSH" that starts the cluster via <REPO>\<launcher>.cmd
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File <REPO>\cluster\scripts\create-desktop-shortcut.ps1
# Optional: -Name "My Shortcut"
param([string]$Name = 'DSH', [string]$Desktop = '')
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = (Resolve-Path (Join-Path $scriptDir '..\..')).Path

# Only one .cmd launcher lives at the repo root.
$launchers = @(Get-ChildItem -LiteralPath $repo -Filter '*.cmd' -File)
if ($launchers.Count -eq 0) { throw "No .cmd launcher found in $repo" }
$launcher = $launchers[0]

$desktop = if ($Desktop -ne '') { $Desktop } else { [Environment]::GetFolderPath('Desktop') }
$lnkPath = Join-Path $desktop ($Name + '.lnk')

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = $launcher.FullName
$lnk.WorkingDirectory = $repo
$ico = Join-Path $repo 'dsh-whale.ico'
if (Test-Path -LiteralPath $ico) { $lnk.IconLocation = ($ico + ',0') }
$lnk.Description = 'DSH Cluster'
$lnk.Save()

Write-Output ("shortcut created: " + $lnkPath)
Write-Output ("target: " + $launcher.FullName)
Write-Output ("icon: " + $lnk.IconLocation)
