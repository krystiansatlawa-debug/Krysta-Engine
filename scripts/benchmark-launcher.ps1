param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('Hydra','Krysta')]
  [string]$Launcher,
  [Parameter(Mandatory=$true)]
  [ValidateSet('open','minimized','gaming','after-game')]
  [string]$Scenario,
  [ValidateRange(30,1800)]
  [int]$Seconds=120,
  [ValidateRange(1,10)]
  [int]$Interval=2,
  [string]$OutputDirectory=(Join-Path ([Environment]::GetFolderPath('Desktop')) 'Krysta-Benchmark')
)
$ErrorActionPreference='Stop'
$names=if($Launcher -eq 'Hydra'){@('Hydra','hydralauncher')}else{@('Krysta','Krysta Launcher','krysta-launcher')}
$logical=[Environment]::ProcessorCount
$clock=[Diagnostics.Stopwatch]::StartNew()
$previous=@{}
$rows=New-Object 'System.Collections.Generic.List[object]'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
Write-Host "Measuring $Launcher / $Scenario for $Seconds seconds. Keep the chosen scenario unchanged."
while($clock.Elapsed.TotalSeconds -le $Seconds){
  $now=$clock.Elapsed.TotalSeconds
  $all=@(Get-Process -Name $names -ErrorAction SilentlyContinue)
  $current=@{}
  $cpu=0.0
  $matched=0
  $working=0.0
  $private=0.0
  foreach($p in $all){
    try{
      $key=('{0}:{1}' -f $p.Id,$p.StartTime.Ticks)
      $value=[double]$p.TotalProcessorTime.TotalSeconds
      $working += $p.WorkingSet64
      $private += $p.PrivateMemorySize64
      $current[$key]=@{Time=$now;Cpu=$value}
      if($previous.ContainsKey($key)){
        $dt=$now-$previous[$key].Time
        if($dt -gt 0){
          $cpu += [Math]::Max(0,($value-$previous[$key].Cpu)/$dt*100/$logical)
          $matched++
        }
      }
    }catch{continue}
  }
  $gpu=$null
  # Optional localized-independent WMI GPU counters. Highest engine utilization
  # for the launcher group, not total GPU usage or FPS.
  if($all.Count -gt 0){
    try{
      $pids=@($all | ForEach-Object {$_.Id})
      $engines=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop | Where-Object {
        $_.Name -match '^pid_(\d+)_' -and $pids -contains [int]$Matches[1]
      })
      if($engines.Count){
        $groups=$engines | Group-Object -Property { $_.Name -replace '^pid_\d+_','' }
        $gpu=[Math]::Round((($groups | ForEach-Object {($_.Group | Measure-Object UtilizationPercentage -Sum).Sum}) | Measure-Object -Maximum).Maximum,2)
      }
    }catch{}
  }
  $rows.Add([pscustomobject]@{
    Launcher=$Launcher; Scenario=$Scenario; ElapsedSeconds=[Math]::Round($now,2)
    ProcessCount=$current.Count; WorkingSetMiB=[Math]::Round($working/1MB,1)
    PrivateMiB=[Math]::Round($private/1MB,1)
    CpuPercent=if($matched -gt 0){[Math]::Round($cpu,3)}else{$null}
    MaxGpuEnginePercent=$gpu
  })
  $previous=$current
  Start-Sleep -Seconds $Interval
}
$stamp=Get-Date -Format 'yyyyMMdd-HHmmss'
$file=Join-Path $OutputDirectory "$Launcher-$Scenario-$stamp.csv"
$rows | Export-Csv -NoTypeInformation -Encoding UTF8 $file
$valid=@($rows | Where-Object {$_.ProcessCount -gt 0})
if(-not $valid.Count){Write-Warning 'No launcher processes detected; this run is invalid.';return}
$valid | Measure-Object WorkingSetMiB,PrivateMiB,CpuPercent,MaxGpuEnginePercent -Average -Maximum | Select-Object Property,Average,Maximum | Format-Table -AutoSize
Write-Host "CSV: $file"
