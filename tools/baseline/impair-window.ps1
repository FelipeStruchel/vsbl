# ELEVATED PowerShell. Impairs LOCAL (loopback / same-host) UDP so the e2e harness (spike + Chrome on one PC)
# sees loss + delay. Runs until the flag file appears (or MaxMinutes), then stops Clumsy by itself.
#   powershell -ExecutionPolicy Bypass -File impair-window.ps1
param(
  [string]$Clumsy = (Join-Path $env:USERPROFILE 'vsbl-build\clumsy\clumsy.exe'),
  [string]$Flag = (Join-Path $env:USERPROFILE 'vsbl-build\impair.stop'),
  [int]$LossPct = 2, [int]$DelayMs = 40, [int]$MaxMinutes = 90
)
$isAdmin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Error 'Run elevated (WinDivert loads a kernel driver)'; exit 1 }
Remove-Item $Flag -ErrorAction SilentlyContinue
# loopback packets are seen once, as outbound; applying outbound-only impairs each direction once.
$filter = 'udp and loopback and outbound'
$p = Start-Process -FilePath $Clumsy -WorkingDirectory (Split-Path $Clumsy) -PassThru -WindowStyle Hidden -ArgumentList @(
  '--filter', "`"$filter`"",
  '--lag', 'on', '--lag-time', $DelayMs, '--lag-outbound', 'on', '--lag-inbound', 'off',
  '--drop', 'on', '--drop-chance', $LossPct, '--drop-outbound', 'on', '--drop-inbound', 'off')
Write-Host "Clumsy pid $($p.Id): ${LossPct}% loss, ${DelayMs} ms per packet on '$filter'. Waiting for $Flag (max $MaxMinutes min)..."
$end = (Get-Date).AddMinutes($MaxMinutes)
while ((Get-Date) -lt $end -and -not (Test-Path $Flag) -and -not $p.HasExited) { Start-Sleep -Seconds 2 }
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
Write-Host 'impairment stopped'
