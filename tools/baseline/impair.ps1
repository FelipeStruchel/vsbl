# Usage (ELEVATED PowerShell -- WinDivert needs Administrator):
#   powershell -File tools\baseline\impair.ps1 -Clumsy C:\tools\clumsy\clumsy.exe -VpsIp <ip> -Action start
#   ... run the measurement ...
#   powershell -File tools\baseline\impair.ps1 -Action stop
# Simulates 2% packet loss + 40 ms delay per direction (80 ms RTT added) on UDP traffic to/from
# the VPS (WebRTC media/TURN), using Clumsy (WinDivert) in CLI mode. No reboot needed.
# Clumsy: https://jagt.github.io/clumsy/ (download the release zip, unpack anywhere).
param(
  [ValidateSet('start','stop')][string]$Action = 'start',
  [string]$Clumsy = 'clumsy.exe',
  [string]$VpsIp = '',
  [int]$LossPct = 2,
  [int]$DelayMs = 40
)
$isAdmin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Action -eq 'stop') { Get-Process clumsy -ErrorAction SilentlyContinue | Stop-Process -Force; Write-Host 'impairment stopped'; exit 0 }
if (-not $isAdmin) { Write-Error 'Run from an elevated (Administrator) PowerShell: WinDivert loads a kernel driver.'; exit 1 }
if (-not $VpsIp) { Write-Error '-VpsIp required (resolve vmi3248034.contaboserver.net)'; exit 1 }
$filter = "udp and (ip.DstAddr == $VpsIp or ip.SrcAddr == $VpsIp)"
# --lag-inbound/outbound: delay each direction by $DelayMs; --drop-* : loss in each direction.
Start-Process -FilePath $Clumsy -ArgumentList @(
  '--filter', "`"$filter`"",
  '--lag', 'on', '--lag-time', $DelayMs, '--lag-inbound', 'on', '--lag-outbound', 'on',
  '--drop', 'on', '--drop-chance', $LossPct, '--drop-inbound', 'on', '--drop-outbound', 'on'
) -WindowStyle Hidden
Write-Host "impairment started: ${LossPct}% loss, ${DelayMs} ms/direction on $VpsIp (stop with -Action stop)"
