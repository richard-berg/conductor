#Requires -Version 7.4
# All external operations are stubs. Use only a private empty directory.
param([Parameter(Mandatory)][string]$Node)
$ErrorActionPreference = 'Stop'
$root = $PWD.Path
if (!(Test-Path -LiteralPath "$root/disposable") -or (Test-Path -LiteralPath "$root/selection")) { throw 'Expected private fixture' }
. "$PSScriptRoot/../src/release-selection.ps1"
$base = Join-Path $root 'selection'
$pointer = Join-Path $base 'current.txt'
$storage = Join-Path $root 'data'
$tools = 'a' * 40
$image = 'sha256:' + ('b' * 64)
$old = 'c' * 40
$new = 'd' * 40
$target = $old
$script:starts = 0
$script:probes = 0
function Get-ReleaseHead { $tools }
function Assert-PublishedMain($Commit) {
  if ($Commit -cne $target -or ($fault -eq 'stale' -and $script:checks -eq 2)) { throw 'Stale main' }
}
function Get-MainChecks($Node, $Commit) {
  if ($Commit -cne $target) { throw 'Wrong check target' }
  $script:checks++
  if ($fault -eq 'rerun' -and $script:checks -eq 2) {return '1/2'}
  '1/1'
}
$originalCheck = (Get-Command Test-ReleaseFiles).ScriptBlock
function New-ReleaseArchive($Folder, $Commit, $Isolated) {
  if ($fault -eq 'operator' -and !$Isolated -and $Commit -ceq $tools) {
    New-Item -ItemType Directory -Path "$Folder/src","$Folder/test" | Out-Null
    Set-Content -LiteralPath "$Folder/src/supervisor.ts" -Value ''
    Set-Content -LiteralPath "$Folder/src/dashboard.ts" -Value 'export function snapshot() {}'
    Set-Content -LiteralPath "$Folder/src/state.ts" -Value 'export class Queue { db = { close() {} } }'
    Set-Content -LiteralPath "$Folder/result.schema.json" -Value '{}'
    Set-Content -LiteralPath "$Folder/test/probe.test.ts" -Value ''
    return
  }
  if (!$Isolated -or $Commit -cne $target) { throw 'Wrong archive' }
  Set-Content -LiteralPath "$Folder/probe" -Value $Commit
}
function Test-ReleaseFiles($Node, $Folder, $Version, $Storage, $ImageId) {
  if ($fault -eq 'operator' -and !$ImageId) {
    & $originalCheck $Node $Folder $Version $Storage $ImageId
    return
  }
  if ($ImageId -cne $image) { throw 'Lost isolation' }
  if ($fault -eq 'test') { throw 'Guest failure' }
  if ($fault -eq 'extra') { Set-Content -LiteralPath "$Folder/extra" -Value 'extra' }
}
$originalSwitch = (Get-Command Set-ReleasePointer).ScriptBlock
function Set-ReleasePointer($Temporary, $Pointer) {
  $script:preparedVersion = [IO.File]::ReadAllText($Temporary).Trim()
  if ($fault -eq 'prepared') { throw 'Interrupted before pointer' }
  & $originalSwitch $Temporary $Pointer
  if ($fault -eq 'switched') { throw 'Interrupted after pointer' }
}
function Initialize-ReleaseLauncher { $false }
function Start-ReleaseLauncher {
  $script:starts++
  if ($fault -eq 'after') { throw 'Interrupted handoff' }
}
function Get-ReleaseDashboard {
  $lock = $null
  try { $lock = [IO.File]::Open("$base/deploy.lock", 'Open', 'ReadWrite', 'None') }
  catch [IO.IOException] {}
  if ($lock) { $lock.Dispose(); throw 'Lock lost before confirmation' }
  $script:probes++
  $version = [IO.File]::ReadAllText($pointer).Trim()
  $release = Get-Content -Raw -LiteralPath "$base/releases/$version/release.json" | ConvertFrom-Json
  if ($script:probes -eq 1) { return @{version='previous';readOnly=$false} }
  if ($script:probes -eq 2) { return @{version=$version;readOnly=$true} }
  $commit = if ($fault -eq 'sha') { $old } else { $release.source.commit }
  @{version=$version;commit=$commit;readOnly=$false}
}
function Invoke-Fixture {
  Invoke-ReleaseSelection -Base $base -Source $root -Storage $storage -Node $Node @args
}
function Assert-Refused($Pattern) {
  try { Invoke-Fixture @args } catch {
    if ("$_" -notmatch $Pattern) {throw}
    return
  }
  throw "Expected refusal $Pattern"
}

Assert-Refused 'exact operator-approved' -ApprovedCommit $target
Assert-Refused 'exact operator-approved' -ImageId $image
$script:checks = 0
Invoke-Fixture -ApprovedCommit $old -ImageId $image
$previous = [IO.File]::ReadAllText($pointer).Trim()
$record = Get-Content -Raw -LiteralPath "$base/selected-$previous.json" | ConvertFrom-Json
if ($record.tools -cne $tools -or $record.commit -cne $old -or $record.checks -cne '1/1' -or
    $script:probes -ne 3 -or $script:checks -ne 2) { throw 'Unconfirmed first selection' }
$target = $new
$staged = Invoke-Fixture -ApprovedCommit $new -ImageId $image -StageOnly
Assert-Refused 'No prior selection' -Rollback $staged
foreach ($case in @(
  @('test','Guest failure'), @('stale','Stale main'), @('rerun','Workflow attempt changed'),
  @('extra','non-zero exit code')
)) {
  $fault = $case[0]
  $script:checks = 0
  Assert-Refused $case[1] -ApprovedCommit $new -ImageId $image
  if ([IO.File]::ReadAllText($pointer).Trim() -cne $previous -or $script:starts -ne 1) { throw 'Unexpected replacement' }
}
$fault = 'after'
Assert-Refused 'Interrupted handoff' -ApprovedCommit $new -ImageId $image
$winner = [IO.File]::ReadAllText($pointer).Trim()
if ($winner -ceq $previous) { throw 'Lost selection' }
$fault = 'sha'
Assert-Refused 'dashboard commit differs' -Rollback $winner
if ([IO.File]::ReadAllText($pointer).Trim() -cne $winner) { throw 'Unexpected automatic rollback' }
$fault = ''
Invoke-Fixture -Rollback $previous
if ([IO.File]::ReadAllText($pointer).Trim() -cne $previous -or $script:starts -ne 4) { throw 'Wrong rollback' }
# A replaced inventory can be internally consistent and still lack approval.
Add-Content -LiteralPath "$base/releases/$winner/inventory.json" -Value ' '
Assert-Refused 'inventory differs' -Rollback $winner
if ($script:starts -ne 4) { throw 'Repeated handoff' }




# A fully written receipt before replacement cannot authorize a staged release.
$fault = 'prepared'
Assert-Refused 'Interrupted before pointer' -ApprovedCommit $new -ImageId $image
$orphan = $script:preparedVersion
if (!(Test-Path -LiteralPath "$base/pending-$orphan.json") -or
    [IO.File]::ReadAllText($pointer).Trim() -cne $previous) { throw 'Wrong pre-selection boundary' }
Assert-Refused 'No prior selection' -Rollback $orphan

# Interrupt immediately after the real atomic replacement, before receipt rename.
$fault = 'switched'
Assert-Refused 'Interrupted after pointer' -ApprovedCommit $new -ImageId $image
$interrupted = [IO.File]::ReadAllText($pointer).Trim()
if ($interrupted -cne $script:preparedVersion -or $interrupted -ceq $previous -or
    (Test-Path -LiteralPath "$base/selected-$interrupted.json") -or $script:starts -ne 4) {
  throw 'Wrong post-selection boundary'
}
$pending = Get-Content -Raw -LiteralPath "$base/pending-$interrupted.json" | ConvertFrom-Json
if ($pending.commit -cne $new -or $pending.image -cne $image -or $pending.checks -cne '1/1') {
  throw 'Incomplete pending receipt'
}
$fault = ''
Invoke-Fixture -Rollback $interrupted -StageOnly
if ((Test-Path -LiteralPath "$base/selected-$interrupted.json") -or $script:starts -ne 4) {
  throw 'Stage-only changed selection state'
}
Invoke-Fixture -Rollback $previous
if (!(Test-Path -LiteralPath "$base/selected-$interrupted.json") -or
    (Test-Path -LiteralPath "$base/pending-$interrupted.json") -or
    [IO.File]::ReadAllText($pointer).Trim() -cne $previous) { throw 'Lost interrupted receipt' }
Invoke-Fixture -Rollback $interrupted
if ([IO.File]::ReadAllText($pointer).Trim() -cne $interrupted -or $script:starts -ne 6) {
  throw 'Could not restore interrupted selection'
}
Assert-Refused 'No prior selection' -Rollback $orphan
