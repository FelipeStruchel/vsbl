# Usage: powershell -File resources.ps1 [-ProcessName vsbl] [-Seconds 60] [-InstallerPath <exe>]
# Samples CPU% (of total machine, summed over all processes with that name incl. Electron
# children) and working set (MB) once per second, prints JSON {cpuPct, workingSetMb, installerMb}.
param(
  [string]$ProcessName = 'vsbl',
  [int]$Seconds = 60,
  [string]$InstallerPath = ''
)
$cores = [Environment]::ProcessorCount
$prevCpu = 0.0; $prevT = Get-Date
function Snap { $p = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue
  if (-not $p) { throw "no process named $ProcessName" }
  [pscustomobject]@{ Cpu = ($p | Measure-Object CPU -Sum).Sum; Ws = ($p | Measure-Object WorkingSet64 -Sum).Sum / 1MB } }
$s = Snap; $prevCpu = $s.Cpu; $cpu = @(); $ws = @()
for ($i = 0; $i -lt $Seconds; $i++) {
  Start-Sleep -Seconds 1
  $s = Snap; $now = Get-Date
  $cpu += 100 * ($s.Cpu - $prevCpu) / (($now - $prevT).TotalSeconds * $cores)
  $ws += $s.Ws; $prevCpu = $s.Cpu; $prevT = $now
}
$inst = $null; if ($InstallerPath -and (Test-Path $InstallerPath)) { $inst = [math]::Round((Get-Item $InstallerPath).Length / 1MB, 1) }
[pscustomobject]@{
  cpuPct = [math]::Round(($cpu | Measure-Object -Average).Average, 1)
  workingSetMb = [math]::Round(($ws | Measure-Object -Average).Average, 0)
  installerMb = $inst
} | ConvertTo-Json
