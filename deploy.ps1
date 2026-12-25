#Requires -Version 7.4
param([ValidatePattern('^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$')][string]$Rollback,[switch]$StageOnly,[switch]$Install)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true

function Get-ConductorSource {
  try {
    $status = @(git --no-optional-locks status --porcelain=v2 --branch --untracked-files=normal)
    if ($status[0] -notmatch '^# branch\.oid ([0-9a-f]{40,64})$') { throw 'No Git commit found' }
    $commit = $Matches[1]
    $dirty = [bool]($status -match '^[^#]')
    if ($dirty) { Write-Warning "Uncommitted Conductor changes at $commit. Check the release inventory and commit the intended changes." }
    return @{commit=$commit;dirty=$dirty}
  } catch {
    Write-Warning "Unable to record the Conductor checkout state. $_"
    return $null
  }
}

$base=Join-Path $env:LOCALAPPDATA 'Conductor'
$node=node -p 'require("node:fs").realpathSync(process.execPath)'
if((& $node -v) -ne 'v24.21.0'){throw 'Use the pinned Node installation'}
$pythonw=(Get-Command pythonw.exe -CommandType Application | Select-Object -First 1).Source
$name='Conductor-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$launcher=Join-Path $base 'launch.pyw'
$pointer=Join-Path $base 'current.txt'
if($Rollback){
  $version=$Rollback
  $folder=Join-Path $base "releases/$version"
  $files=Get-Content -Raw -LiteralPath "$folder/inventory.json" | ConvertFrom-Json -AsHashtable
  foreach($file in $files.Keys){
    if((Get-FileHash -LiteralPath (Join-Path $folder $file)).Hash -ne $files[$file]){throw 'Release checksum mismatch'}
  }
}else{
  $version=(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
  $folder=Join-Path $base "releases/$version"
  New-Item -ItemType Directory -Path $folder | Out-Null
  Push-Location $PSScriptRoot
  try{
    & $node node_modules/typescript/bin/tsc --noEmit
    foreach($f in @('src','projects','adapters','validation','instructions','test','package.json','result.schema.json','AGENTS.md')){
      $item=Get-Item -LiteralPath $f -Force
      if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($item.PSIsContainer -and (Get-ChildItem -LiteralPath $f -Recurse -Force -Attributes ReparsePoint))){throw 'Unexpected link in release'}
      Copy-Item -LiteralPath $f -Destination $folder -Recurse
    }
    @{version=$version;data=(Join-Path $PSScriptRoot 'data');source=(Get-ConductorSource)}|ConvertTo-Json|Set-Content -LiteralPath "$folder/release.json" -Encoding utf8NoBOM
    $files=@{}
    Get-ChildItem -LiteralPath $folder -Recurse -Force -File|ForEach-Object{
      $files[[IO.Path]::GetRelativePath($folder,$_.FullName)]=(Get-FileHash -LiteralPath $_.FullName).Hash
    }
    $files|ConvertTo-Json|Set-Content -LiteralPath "$folder/inventory.json" -Encoding utf8NoBOM
  }finally{Pop-Location}
}
Push-Location $folder
try{
  & $node --test 'test/*.test.ts' | Select-Object -Last 10
  & $node --check src/supervisor.ts
  & $node --input-type=module -e 'import {DatabaseSync} from "node:sqlite";import {data} from "./src/host.ts";import {snapshot} from "./src/dashboard.ts";import {Queue} from "./src/state.ts";import {readFileSync} from "node:fs";import {join} from "node:path";const db=new DatabaseSync(join(data,"conductor.sqlite"),{readOnly:true});if(db.prepare("pragma quick_check").get().quick_check!=="ok")throw Error("State integrity failed");db.close();let q=new Queue(":memory:");snapshot(q);q.close?.();JSON.parse(readFileSync("result.schema.json","utf8"));'
}finally{Pop-Location}
if($StageOnly){Write-Output $version;return}
$task=Get-ScheduledTask -TaskName $name
$old=$task.Actions[0]
$first=$old.WorkingDirectory -eq $PSScriptRoot
if($task.Actions.Count -ne 1 -or ($old.WorkingDirectory -ne $base -and !$first)){throw 'Unexpected scheduled action'}
if($first){
  if(!$Install -or $old.Execute -ne $pythonw -or !$old.Arguments.Contains("$PSScriptRoot/src/cycle.pyw") -and !$old.Arguments.Contains("$PSScriptRoot\src\cycle.pyw")){throw 'Expected legacy windowless launcher. Use -Install once.'}
  if($task.State -ne 'Ready'){throw 'Wait for the previous cycle to drain'}
  Export-ScheduledTask -TaskName $name | Set-Content -LiteralPath "$base/legacy-$version.xml" -Encoding unicode
  Copy-Item -LiteralPath "$PSScriptRoot/launch.pyw" -Destination $launcher
}
if((Get-FileHash -LiteralPath $launcher).Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot/launch.pyw").Hash){throw 'Bootstrap changed. Inspect before upgrading.'}
$tmp=Join-Path $base "pointer-$([guid]::NewGuid().ToString('N')).tmp"
Set-Content -LiteralPath $tmp -Value $version -Encoding utf8NoBOM
[IO.File]::Move($tmp,$pointer,$true)
if($first){
  $arguments='-I -S "{0}" "{1}"' -f $launcher,$node
  $action=New-ScheduledTaskAction -Execute $pythonw -Argument $arguments -WorkingDirectory $base
  $login=New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
  $timer=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $login.EndBoundary=$timer.EndBoundary='2027-02-23T00:00:00'
  $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
  Set-ScheduledTask -TaskName $name -Action $action -Settings $settings -Trigger @($login,$timer) | Out-Null
}
if((Get-ScheduledTask -TaskName $name).State -eq 'Ready'){Start-ScheduledTask -TaskName $name}
Write-Output "Selected release $version"
