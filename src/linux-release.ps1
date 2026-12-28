#Requires -Version 7.4
function Invoke-LinuxSetup($Operation) {
  $result = & $node "$PSScriptRoot/linux-install.ts" $Operation
  if ($result -isnot [string] -or $result -cne "Conductor $Operation complete") {
    throw "Incomplete Linux launcher operation: $Operation"
  }
}

function Initialize-ReleaseLauncher($Version, $Isolated) {
  if (!$Isolated) { throw 'Unexpected non-isolated Linux selection' }
  Invoke-LinuxSetup 'verify'
  return $false
}

function Start-ReleaseLauncher($First) {
  # An already running bootstrap follows the pointer. Never restart its cgroup.
  Invoke-LinuxSetup 'start'
}

function Get-LinuxRollbackReceipt($Node, $Base, $Storage, $Version) {
  try {
    $record = & $Node "$PSScriptRoot/release-check.ts" --linux-rollback $Base $Storage $Version
    if ($record -isnot [string] -or !$record) { throw 'Incomplete rollback check' }
    return $record
  } catch { throw 'Linux bootstrap refused rollback receipt or release' }
}

function Invoke-LinuxRelease {
  param(
    [string]$Source, [switch]$Install, [switch]$StageOnly,
    [string]$Rollback, [string]$ApprovedCommit, [string]$ImageId
  )
  $node = '/usr/bin/node'
  $base = Join-Path $env:HOME '.local/share/Conductor'
  $storage = Join-Path $env:HOME '.local/state/Conductor'
  $homeTree = $base # Operator-pinned local guides in installation/instructions.
  if ($Install) {
    if ($StageOnly -or $Rollback -or $ApprovedCommit -or $ImageId) {
      throw 'Install the trusted Linux bootstrap separately from release selection'
    }
    $head = Get-ReleaseHead $Source
    if ($head -isnot [string] -or $head -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Invalid release tools revision' }
    Invoke-LinuxSetup 'prepare'
    $lock = Open-ReleaseLock $base
    try {
      Assert-ReleaseTools $Source $head
      Invoke-LinuxSetup 'install'
    } finally { $lock.Dispose() }
    Write-Output 'Installed Linux bootstrap. No release selected.'
    return
  }
  Invoke-LinuxSetup 'inspect'
  Invoke-ReleaseSelection -Base $base -Source $Source -Storage $storage -Node $node -Rollback $Rollback -StageOnly:$StageOnly -ApprovedCommit $ApprovedCommit -ImageId $ImageId -IsolatedOnly
}
