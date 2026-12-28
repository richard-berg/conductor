#Requires -Version 7.4
param(
  [ValidatePattern('^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$')][string]$Rollback,
  [switch]$StageOnly,
  [switch]$Install,
  [ValidatePattern('^[a-f0-9]{40}$')][string]$ApprovedCommit,
  [ValidatePattern('^sha256:[a-f0-9]{64}$')][string]$ImageId
)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true

. "$PSScriptRoot/src/release-selection.ps1"

function New-ReleaseArchive($folder, $commit, $isolated, $toolsCommit) {
  Push-Location $PSScriptRoot
  try{
    if ($isolated) {
      & $node "$PSScriptRoot/src/release-archive.ts" $folder $commit $toolsCommit
    } else {
      # Existing operator workflow for an already trusted main checkout.
      & $node node_modules/typescript/bin/tsc --noEmit
      git archive --format=tar $commit -- src projects adapters validation test package.json result.schema.json AGENTS.md | tar -xf - -C $folder
    }
    if (Get-ChildItem -LiteralPath $folder -Recurse -Force -Attributes ReparsePoint) {throw 'Unexpected link in release'}
  }finally{Pop-Location}
}

if ($IsLinux) {
  . "$PSScriptRoot/src/linux-release.ps1"
  Invoke-LinuxRelease -Source $PSScriptRoot -Install:$Install -Rollback $Rollback -StageOnly:$StageOnly -ApprovedCommit $ApprovedCommit -ImageId $ImageId
  return
}

# Keep state outside the disposable linked source tree.
$common = git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir
$homeTree = [IO.Path]::GetDirectoryName($common)
$storage = Join-Path $homeTree 'data'

$base=Join-Path $env:LOCALAPPDATA 'Conductor'
$node=node -p 'require("node:fs").realpathSync(process.execPath)'
if((& $node -v) -ne 'v24.21.0'){throw 'Use the pinned Node installation'}
$pythonw=(Get-Command pythonw.exe -CommandType Application | Select-Object -First 1).Source
$name='Conductor-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$launcher=Join-Path $base 'launch.pyw'

function Initialize-ReleaseLauncher($version, $isolated) {
  $task=Get-ScheduledTask -TaskName $name
  if ($isolated) {
    if ($Install) {throw 'Install the trusted launcher separately before isolated selection'}
    Assert-ManagedLauncher $task $pythonw $launcher $node $base
  }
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
  return $first
}

function Start-ReleaseLauncher($first) {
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
}

Invoke-ReleaseSelection -Base $base -Source $PSScriptRoot -Storage $storage -Node $node -Rollback $Rollback -StageOnly:$StageOnly -ApprovedCommit $ApprovedCommit -ImageId $ImageId
