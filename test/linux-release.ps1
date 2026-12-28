#Requires -Version 7.4
param([Parameter(Mandatory)][string]$FixtureNode)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = $PWD.Path
if ($env:HOME -cne $root -or !(Test-Path -LiteralPath "$root/disposable")) {
  throw 'Expected private fixture'
}
. "$PSScriptRoot/../src/release-selection.ps1"
. "$PSScriptRoot/../src/linux-release.ps1"
$installationPath = Join-Path $root '.local/share/Conductor'
$statePath = Join-Path $root '.local/state/Conductor'
$current = Join-Path $installationPath 'current.txt'
$approval = Join-Path $installationPath 'release-approval.txt'
$tools = 'a' * 40
$target = 'b' * 40
$image = 'sha256:' + ('c' * 64)
$script:events = @()
function Assert-Locked {
  try { $other = Open-ReleaseLock $installationPath }
  catch [IO.IOException] { return }
  $other.Dispose()
  throw 'Installation lock missing'
}
# Replace external operations only in this disposable test process.
function Invoke-LinuxSetup($Operation) {
  if ($base -cne $installationPath -or $storage -cne $statePath) {
    throw 'Unexpected Linux paths'
  }
  if ($Operation -in @('install','verify','start')) { Assert-Locked }
  $script:events += $Operation
  if ($Operation -eq 'verify' -and $failService) { throw 'Invalid fixture unit' }
  if ($Operation -eq 'verify' -and $lateDuplicate) {
    [IO.File]::Copy($selectedReceipt, $pendingReceipt)
  }
}
function Get-ReleaseHead { $tools }
function Assert-PublishedMain($Commit) {
  if ($Commit -cne $target) { throw 'Unexpected candidate' }
  $script:events += 'main'
}
function Get-MainChecks {
  $script:events += 'checks'
  return '42/3'
}
function New-ReleaseArchive($Folder, $Commit, $Isolated, $ToolsCommit) {
  if (!$Isolated -or $Commit -cne $target -or $ToolsCommit -cne $tools -or $base -cne $installationPath -or $storage -cne $statePath) {
    throw 'Unexpected archive request'
  }
  [IO.Directory]::CreateDirectory("$Folder/src") | Out-Null
  [IO.File]::WriteAllText("$Folder/src/supervisor.ts", 'throw Error("Candidate ran on the host");')
}
function Test-ReleaseFiles($Node, $Folder, $Version, $Storage, $ImageId) {
  if ($ImageId -cne $image) { throw 'Lost offline validation' }
  $script:events += 'validate'
}
function Get-ReleaseDashboard {
  Assert-Locked
  $script:events += 'dashboard'
  $v = [IO.File]::ReadAllText($current).Trim()
  $m = Get-Content -Raw -LiteralPath "$installationPath/releases/$v/release.json" | ConvertFrom-Json
  return @{ version=$v; commit=$m.source.commit; readOnly=$false }
}
# Point only the real selector's Node checks at the test runner's Node binary.
$selector = (Get-Command Invoke-ReleaseSelection).ScriptBlock
function Invoke-ReleaseSelection {
  param($Base, $Source, $Storage, $Node, $Rollback, $ApprovedCommit, $ImageId,
    [switch]$StageOnly, [switch]$IsolatedOnly)
  if ($Node -cne '/usr/bin/node' -or !$IsolatedOnly) { throw 'Missing pinned Node or isolation' }
  $PSBoundParameters.Node = $FixtureNode
  & $selector @PSBoundParameters
}
function Refuse($Pattern) {
  try { Invoke-LinuxRelease -Source $root @args }
  catch { if ("$_" -notmatch $Pattern) { throw }; return }
  throw "Missing refusal: $Pattern"
}
function Approve($Permission) {
  [IO.File]::WriteAllText($approval, "$Permission 1511736007 main $tools $target $image 42/3")
}
Refuse 'separately' -Install -StageOnly
Invoke-LinuxRelease -Source $root -Install
if (($script:events -join ',') -cne 'prepare,install') { throw 'Unexpected install actions' }
Refuse 'independently approved' -StageOnly
Refuse 'independent release approval' -ApprovedCommit $target -ImageId $image
Approve 'stage'
$staged = Invoke-LinuxRelease -Source $root -ApprovedCommit $target -ImageId $image -StageOnly
Refuse 'No prior selection' -Rollback $staged
Refuse 'independent release approval' -ApprovedCommit $target -ImageId $image
Approve 'activate'
$failService = $true
Refuse 'Invalid fixture unit' -ApprovedCommit $target -ImageId $image
if ((Test-Path -LiteralPath $current) -or (Test-Path -LiteralPath "$statePath/supervisor-home.txt")) {
  throw 'Premature selection'
}
$failService = $false
$script:events = @()
Invoke-LinuxRelease -Source $root -ApprovedCommit $target -ImageId $image
if (($script:events -join ',') -cne 'inspect,main,checks,validate,checks,main,verify,start,dashboard') {
  throw "Wrong selection order $script:events"
}
$prior = [IO.File]::ReadAllText($current).Trim()
$target = 'd' * 40
Approve 'activate'
Invoke-LinuxRelease -Source $root -ApprovedCommit $target -ImageId $image
if ([IO.File]::ReadAllText($current).Trim() -ceq $prior) { throw 'Missing second selection' }
$second = [IO.File]::ReadAllText($current)
$selectedReceipt = Join-Path $installationPath "selected-$prior.json"
$pendingReceipt = Join-Path $installationPath "pending-$prior.json"
function Refuse-UnsafeRollback($ExpectedEvents = 'inspect') {
  $script:events = @()
  Refuse 'Linux bootstrap refused' -Rollback $prior
  if ([IO.File]::ReadAllText($current) -cne $second -or
      ($script:events -join ',') -cne $ExpectedEvents) {
    throw "Unsafe rollback affected the current selection: $script:events"
  }
}
# Identical content does not make ambiguous or aliased receipts safe.
[IO.File]::Copy($selectedReceipt, $pendingReceipt)
Refuse-UnsafeRollback
[IO.File]::Delete($pendingReceipt)
$aliasPath = Join-Path $root 'receipt-alias'
New-Item -ItemType HardLink -Path $aliasPath -Target $selectedReceipt | Out-Null
Refuse-UnsafeRollback
[IO.File]::Delete($aliasPath)
if ($IsLinux) {
  [IO.File]::Move($selectedReceipt, $aliasPath)
  [IO.File]::CreateSymbolicLink($selectedReceipt, $aliasPath) | Out-Null
  Refuse-UnsafeRollback
  [IO.File]::Delete($selectedReceipt)
  [IO.File]::Move($aliasPath, $selectedReceipt)
}
# Exercise the final check with a receipt that was valid at guest entry.
$lateDuplicate = $true
Refuse-UnsafeRollback 'inspect,validate,verify'
$lateDuplicate = $false
[IO.File]::Delete($pendingReceipt)
$script:events = @()
Invoke-LinuxRelease -Source $root -Rollback $prior
if ([IO.File]::ReadAllText($current).Trim() -cne $prior -or
    ($script:events -join ',') -cne 'inspect,validate,verify,start,dashboard') {
  throw 'Wrong rollback'
}
# A valid inventory without a selection mode cannot enter host validation.
$legacy = "$installationPath/releases/$staged"
$manifest = Get-Content -Raw -LiteralPath "$legacy/release.json" | ConvertFrom-Json
$manifest.PSObject.Properties.Remove('selection')
$manifest | ConvertTo-Json | Set-Content -LiteralPath "$legacy/release.json"
$files = Get-Content -Raw -LiteralPath "$legacy/inventory.json" | ConvertFrom-Json
$files.'release.json' = (Get-FileHash -LiteralPath "$legacy/release.json").Hash
$files | ConvertTo-Json | Set-Content -LiteralPath "$legacy/inventory.json"
Refuse 'prior isolated selection' -Rollback $staged -StageOnly
