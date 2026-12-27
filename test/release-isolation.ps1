#Requires -Version 7.4
# All external operations are stubs. Use only a private empty directory.
param([Parameter(Mandatory)][string]$Node,
  [ValidateSet('blocked','suite','compete','crash','resume')][string]$Trial = 'suite')
$ErrorActionPreference = 'Stop'
$root = $PWD.Path
if (!(Test-Path -LiteralPath "$root/disposable") -or
    (($Trial -in @('blocked','suite')) -eq (Test-Path -LiteralPath "$root/selection"))) { throw 'Expected private fixture' }
$script:fixturePath = $PSCommandPath
. "$PSScriptRoot/../src/release-selection.ps1"
$base = Join-Path $root $(if ($Trial -eq 'blocked') {'blocked-selection'} else {'selection'})
$pointer = Join-Path $base 'current.txt'
$storage = Join-Path $root 'data'
$tools = 'a' * 40
$image = 'sha256:' + ('b' * 64)
$old = 'c' * 40
$new = 'd' * 40
$target = $old
$script:starts = 0
$script:probes = 0
$script:checks = 0
$script:contended = $false
$script:events = @()
function Set-FixtureApproval($Action = 'activate') {
  [IO.Directory]::CreateDirectory($base) | Out-Null
  [IO.File]::WriteAllText((Join-Path $base 'release-approval.txt'), "$Action 1511736007 main $tools $target $image 1/1")
}
function Get-ReleaseHead {
  if (($fault -eq 'tools' -and $script:checks -eq 1) -or $script:toolsChanged) { return ('f' * 40) }
  $tools
}
function Assert-PublishedMain($Commit) {
  $script:events += 'main'
  if ($Commit -cne $target -or ($fault -eq 'stale' -and $script:checks -eq 2)) { throw 'Stale main' }
  if ($script:checks -eq 2) {
    if ($fault -eq 'late-revoked') { Set-FixtureApproval 'stage' }
    if ($fault -eq 'late-resumed') { [IO.File]::Move("$storage/STOP", "$storage/paused-fixture") }
    if ($fault -eq 'late-tools') { $script:toolsChanged = $true }
    if ($fault -eq 'late-inventory') { Add-Content -LiteralPath "$script:archivePath/inventory.json" -Value ' ' }
  }
}
function Get-MainChecks($Node, $Commit) {
  if ($Commit -cne $target) { throw 'Wrong check target' }
  $script:checks++
  $script:events += 'proof'
  if ($fault -eq 'revoked' -and $script:checks -eq 2) { Set-FixtureApproval 'stage' }
  if ($fault -eq 'resumed' -and $script:checks -eq 2) { [IO.File]::Move("$storage/STOP", "$storage/paused-fixture") }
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
  $script:archivePath = $Folder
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
  if ($Trial -eq 'crash') {
    [Diagnostics.Process]::GetCurrentProcess().Kill()
    throw 'Expected process termination'
  }
  if ($fault -eq 'switched') { throw 'Interrupted after pointer' }
}
function Initialize-ReleaseLauncher($Version, $Isolated) {
  if (!$Isolated) { throw 'Missing managed launcher check' }
  $action = @{ WorkingDirectory=$base; Execute='private-pythonw'; Arguments=('-I -S "private-launcher" "{0}"' -f $Node) }
  $task = @{ State='Ready'; Actions=@($action) }
  if ($fault -eq 'launcher') { $action.Arguments = 'unexpected' }
  Assert-ManagedLauncher $task 'private-pythonw' 'private-launcher' $Node $base
  $false
}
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
  if ($Trial -eq 'suite' -and $script:probes -eq 1) {
    $pwsh = (Get-Process -Id $PID).Path
    $answer = & $pwsh -NoProfile -NonInteractive -File $script:fixturePath -Node $Node -Trial compete
    $script:contended = $LASTEXITCODE -eq 0 -and $answer -is [string] -and $answer -ceq 'Competing activation refused'
  }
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

if ($Trial -eq 'compete') {
  $before = [IO.File]::ReadAllText($pointer)
  try { Invoke-Fixture -ApprovedCommit $target -ImageId $image }
  catch [IO.IOException] {
    if ($_.Exception.Message -notmatch 'deploy\.lock' -or $script:checks -ne 0 -or $script:starts -ne 0 -or
        [IO.File]::ReadAllText($pointer) -cne $before) { throw }
    Write-Output 'Competing activation refused'
    return
  }
  throw 'Competing activation entered the selector'
}
if ($Trial -eq 'blocked') {
  Set-FixtureApproval
  Assert-Refused 'jobs to drain' -ApprovedCommit $target -ImageId $image
  if ((Test-Path -LiteralPath $pointer) -or $script:starts -ne 0) { throw 'Selected while busy' }
  return
}
if ($Trial -eq 'crash') {
  $target = $new
  Set-FixtureApproval
  Invoke-Fixture -ApprovedCommit $target -ImageId $image
  throw 'Missed interruption boundary'
}
if ($Trial -eq 'resume') {
  $selected = [IO.File]::ReadAllText($pointer).Trim()
  $priorVersion = [IO.File]::ReadAllText("$root/first-version").Trim()
  if (!(Test-Path -LiteralPath "$base/pending-$selected.json")) { throw 'Missing interrupted receipt' }
  Invoke-Fixture -Rollback $selected
  if ([IO.File]::ReadAllText($pointer).Trim() -cne $selected -or $script:starts -ne 1) { throw 'Could not restart selected version' }
  Invoke-Fixture -Rollback $priorVersion
  if ([IO.File]::ReadAllText($pointer).Trim() -cne $priorVersion -or $script:starts -ne 2) { throw 'Could not return to previous version' }
  return
}

Assert-Refused 'exact operator-approved' -ApprovedCommit $target
Assert-Refused 'exact operator-approved' -ImageId $image
Assert-Refused 'independent release approval' -ApprovedCommit $target -ImageId $image
Set-FixtureApproval 'stage'
Assert-Refused 'independent release approval' -ApprovedCommit $target -ImageId $image
if ((Test-Path -LiteralPath $pointer) -or (Test-Path -LiteralPath "$base/releases")) { throw 'Archived an unauthorized candidate' }
Set-FixtureApproval
$script:events = @()
$script:checks = 0
Invoke-Fixture -ApprovedCommit $old -ImageId $image
$previous = [IO.File]::ReadAllText($pointer).Trim()
[IO.File]::WriteAllText("$root/first-version", $previous)
if (!$script:contended -or ($script:events -join ',') -cne 'main,proof,proof,main') { throw 'Missing contention or ordered rechecks' }
$record = Get-Content -Raw -LiteralPath "$base/selected-$previous.json" | ConvertFrom-Json
if ($record.tools -cne $tools -or $record.commit -cne $old -or $record.checks -cne '1/1' -or
    $script:probes -ne 3 -or $script:checks -ne 2) { throw 'Unconfirmed first selection' }
$target = $new
Assert-Refused 'independent release approval' -ApprovedCommit $new -ImageId $image -StageOnly
Set-FixtureApproval 'stage'
$staged = Invoke-Fixture -ApprovedCommit $new -ImageId $image -StageOnly
Assert-Refused 'No prior selection' -Rollback $staged
Set-FixtureApproval
foreach ($case in @(
  @('tools','Release tools changed'), @('launcher','Unexpected managed launcher'),
  @('revoked','independent release approval'), @('resumed','jobs to drain'),
  @('late-revoked','independent release approval'), @('late-resumed','jobs to drain'),
  @('late-tools','Release tools changed'), @('late-inventory','Release changed during validation'),
  @('test','Guest failure'), @('stale','Stale main'), @('rerun','Workflow attempt changed'),
  @('extra','non-zero exit code')
)) {
  $fault = $case[0]
  $script:checks = 0
  $script:toolsChanged = $false
  $script:preparedVersion = $null
  try { Assert-Refused $case[1] -ApprovedCommit $new -ImageId $image }
  catch { throw "Release refusal case '$fault' failed. $_" }
  if ($fault -in @('revoked','late-revoked')) { Set-FixtureApproval }
  if ($fault -in @('resumed','late-resumed')) { [IO.File]::Move("$storage/paused-fixture", "$storage/STOP") }
  if ($null -ne $script:preparedVersion -or [IO.File]::ReadAllText($pointer).Trim() -cne $previous -or $script:starts -ne 1) { throw "Unexpected replacement during '$fault'" }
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
