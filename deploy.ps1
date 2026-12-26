#Requires -Version 7.4
param([ValidatePattern('^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$')][string]$Rollback,[switch]$StageOnly,[switch]$Install)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true

function Assert-PublishedMain([string]$Commit) {
  $ref = git ls-remote --exit-code https://github.com/richard-berg/conductor.git refs/heads/main
  if ($Commit -cnotmatch '^[a-f0-9]{40}$' -or $ref -cne "$Commit`trefs/heads/main") {
    throw 'Deploy only the current GitHub main commit. Fetch a fresh worktree and retry.'
  }
}

# The linked source tree is disposable. State and pinned local compatibility
# guides live alongside the common Git directory, outside the release input.
$common = git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir
$homeTree = [IO.Path]::GetDirectoryName($common)
$storage = Join-Path $homeTree 'data'

$base=Join-Path $env:LOCALAPPDATA 'Conductor'
$node=node -p 'require("node:fs").realpathSync(process.execPath)'
if((& $node -v) -ne 'v24.21.0'){throw 'Use the pinned Node installation'}
$pythonw=(Get-Command pythonw.exe -CommandType Application | Select-Object -First 1).Source
$name='Conductor-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$launcher=Join-Path $base 'launch.pyw'
$pointer=Join-Path $base 'current.txt'
# Serialize validation and pointer selection, including operator rollbacks.
# FileShare.None also releases ownership if PowerShell is interrupted.
New-Item -ItemType Directory -Force -Path $base | Out-Null
$lock = [IO.File]::Open((Join-Path $base 'deploy.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
if($Rollback){
  $version=$Rollback
  $folder=Join-Path $base "releases/$version"
  $files=Get-Content -Raw -LiteralPath "$folder/inventory.json" | ConvertFrom-Json -AsHashtable
  foreach($file in $files.Keys){
    if((Get-FileHash -LiteralPath (Join-Path $folder $file)).Hash -ne $files[$file]){throw 'Release checksum mismatch'}
  }
}else{
  $commit = git -C $PSScriptRoot rev-parse HEAD
  if (git -C $PSScriptRoot --no-optional-locks status --porcelain) {throw 'Commit changes before staging a release'}
  Assert-PublishedMain $commit
  $version=(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
  $folder=Join-Path $base "releases/$version"
  New-Item -ItemType Directory -Path $folder | Out-Null
  Push-Location $PSScriptRoot
  try{
    & $node node_modules/typescript/bin/tsc --noEmit
    # Export the pinned Git tree. Ignored files and concurrent edits cannot enter it.
    git archive --format=tar $commit -- src projects adapters validation instructions test package.json result.schema.json AGENTS.md | tar -xf - -C $folder
    if (Get-ChildItem -LiteralPath $folder -Recurse -Force -Attributes ReparsePoint) {throw 'Unexpected link in release'}
    foreach ($project in Get-ChildItem -LiteralPath "$folder/projects" -Filter '*.json') {
      foreach ($guide in (Get-Content -Raw -LiteralPath $project.FullName | ConvertFrom-Json).guidance) {
        if (!$guide.scoped) {continue}
        if ($guide.scoped -cnotmatch '^[a-z0-9-]+\.md$') {throw 'Invalid local guide name'}
        $destination = Join-Path "$folder/instructions" $guide.scoped
        Copy-Item -LiteralPath (Join-Path "$homeTree/instructions" $guide.scoped) -Destination $destination
        if ((Get-FileHash -LiteralPath $destination).Hash -ne $guide.scopedSha256) {throw 'Unreviewed local guide'}
      }
    }
    @{version=$version;data=$storage;source=@{commit=$commit;dirty=$false}}|ConvertTo-Json|Set-Content -LiteralPath "$folder/release.json" -Encoding utf8NoBOM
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
$first=$old.WorkingDirectory -eq $homeTree
if($task.Actions.Count -ne 1 -or ($old.WorkingDirectory -ne $base -and !$first)){throw 'Unexpected scheduled action'}
if($first){
  if(!$Install -or $old.Execute -ne $pythonw -or !$old.Arguments.Contains("$homeTree/src/cycle.pyw") -and !$old.Arguments.Contains("$homeTree\src\cycle.pyw")){throw 'Expected legacy windowless launcher. Use -Install once.'}
  if($task.State -ne 'Ready'){throw 'Wait for the previous cycle to drain'}
  Export-ScheduledTask -TaskName $name | Set-Content -LiteralPath "$base/legacy-$version.xml" -Encoding unicode
  Copy-Item -LiteralPath "$PSScriptRoot/launch.pyw" -Destination $launcher
}
if((Get-FileHash -LiteralPath $launcher).Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot/launch.pyw").Hash){throw 'Bootstrap changed. Inspect before upgrading.'}
$tmp=Join-Path $base "pointer-$([guid]::NewGuid().ToString('N')).tmp"
Set-Content -LiteralPath $tmp -Value $version -Encoding utf8NoBOM
if (!$Rollback) {Assert-PublishedMain $commit}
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
} finally { $lock.Dispose() }
