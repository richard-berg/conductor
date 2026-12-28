#Requires -Version 7.4
function Assert-PublishedMain([string]$Commit) {
  $ref = git ls-remote --exit-code https://github.com/richard-berg/conductor.git refs/heads/main
  if ($Commit -cnotmatch '\A[a-f0-9]{40}\z' -or $ref -isnot [string] -or $ref -cne "$Commit`trefs/heads/main") {
    throw 'Deploy only the current GitHub main commit. Fetch a fresh worktree and retry.'
  }
}

function Get-ReleaseHead($Source) {
  if (git -C $Source --no-optional-locks status --porcelain) {throw 'Commit changes before staging a release'}
  git -C $Source rev-parse HEAD
}

function Assert-ReleaseTools($Source, $Expected) {
  $currentTools = Get-ReleaseHead $Source
  if ($currentTools -isnot [string] -or $currentTools -cne $Expected) {throw 'Release tools changed during validation'}
}

function Get-MainChecks($Node, $Commit) {
  $proof = & $Node "$PSScriptRoot/release-policy.ts" $Commit
  if ($proof -isnot [string] -or $proof -cnotmatch '^[1-9][0-9]*/[1-9][0-9]*$') {throw 'Missing workflow evidence'}
  return $proof
}

function Assert-ReleaseApproval($Node, $Base, $Tools, $Commit, $ImageId, $Checks, $Action) {
  try {
    $proof = & $Node "$PSScriptRoot/release-check.ts" --approval $Base $Tools $Commit $ImageId $Checks $Action
    if ($proof -isnot [string] -or $proof -cne 'Approval verified') { throw 'Incomplete approval check' }
  } catch { throw 'Missing or invalid independent release approval' }
}

function Assert-ReleaseDrained($Node, $Storage) {
  try {
    $proof = & $Node "$PSScriptRoot/release-check.ts" --drained $Storage
    if ($proof -isnot [string] -or $proof -cne 'Drain verified') { throw 'Incomplete drain check' }
  } catch { throw 'Keep dispatch paused and wait for running and verifying jobs to drain' }
}

function Assert-ManagedLauncher($Task, $Pythonw, $Launcher, $Node, $Base) {
  $expected = '-I -S "{0}" "{1}"' -f $Launcher,$Node
  if (@($Task).Count -ne 1 -or @($Task.Actions).Count -ne 1 -or
      $Task.Actions[0].WorkingDirectory -ne $Base -or $Task.Actions[0].Execute -ne $Pythonw -or
      $Task.Actions[0].Arguments -cne $expected -or $Task.State -notin @('Ready','Running')) {
    throw 'Unexpected managed launcher action or state'
  }
}

function Get-ReleaseDashboard {
  Invoke-RestMethod -Uri 'http://127.0.0.1:43127/state?minutes=60' -NoProxy -MaximumRedirection 0 -TimeoutSec 5
}

function Confirm-ReleaseDashboard($Pointer, $Version, $Commit, $Legacy) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    $state = try { Get-ReleaseDashboard } catch { $null }
    if ([IO.File]::ReadAllText($Pointer).Trim() -cne $Version) {throw 'Selection changed during handoff'}
    if ($state.version -is [string] -and $state.version -ceq $Version -and
        (($state.readOnly -is [bool] -and !$state.readOnly) -or ($Legacy -and $null -eq $state.readOnly))) {
      if ($Legacy -and !$state.commit) {
        Write-Warning 'Legacy dashboard reports only the version. Confirm the selected manifest SHA manually.'
        return
      }
      if ($state.commit -isnot [string] -or $state.commit -cne $Commit) {throw "Selected release $Version but dashboard commit differs. Inspect before retrying."}
      return
    }
    Start-Sleep -Milliseconds 500
  } while ($timer.Elapsed.TotalSeconds -lt 90)
  throw "Selected release $Version but dashboard handoff is unconfirmed. Inspect the task and pointer before retrying."
}

function Assert-ReleaseInventory($Node, $Folder) {
  $proof = & $Node "$PSScriptRoot/release-check.ts" --inventory $Folder
  if ($proof -isnot [string] -or $proof -cne 'Inventory verified') { throw 'Inventory verification did not complete' }
}

function Test-ReleaseFiles($Node, $Folder, $Version, $Storage, $ImageId) {
  $params = @($Version, $Storage, $Folder)
  if ($ImageId) { $params += $ImageId }
  $result = @(& $Node "$PSScriptRoot/release-check.ts" @params | Select-Object -Last 10)
  if ($result[-1] -cne "Validated release $Version") { throw 'Release validation did not complete' }
  $result
}

function Set-ReleasePointer($Temporary, $Pointer) {
  [IO.File]::Move($Temporary, $Pointer, $true)
}

# Under deploy.lock, only the current pointer proves that an interrupted
# selection passed the replacement boundary. Never promote another stage.
function Complete-ReleaseReceipt($Base, $Pointer, [switch]$InspectOnly) {
  if (!(Test-Path -LiteralPath $Pointer)) { return }
  $selected = [IO.File]::ReadAllText($Pointer).Trim()
  if ($selected -cnotmatch '\A[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\z') { throw 'Invalid current release version' }
  $pending = Join-Path $Base "pending-$selected.json"
  if (!(Test-Path -LiteralPath $pending)) { return }
  $receipt = Join-Path $Base "selected-$selected.json"
  if (Test-Path -LiteralPath $receipt) { throw 'Ambiguous selection receipts' }
  if ($InspectOnly) { return $selected }
  [IO.File]::Move($pending, $receipt)
}

function Open-ReleaseLock($Base) {
  [IO.File]::Open((Join-Path $Base 'deploy.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
}

# deploy.ps1 supplies the archive and platform-specific launcher operations.
function Invoke-ReleaseSelection {
  param(
    [Parameter(Mandatory)][string]$Base,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Storage,
    [Parameter(Mandatory)][string]$Node,
    [ValidatePattern('^$|^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$')][string]$Rollback,
    [string]$ApprovedCommit,
    [string]$ImageId,
    [switch]$StageOnly,
    [switch]$IsolatedOnly
  )
  $ErrorActionPreference = 'Stop'
  $PSNativeCommandUseErrorActionPreference = $true
  if ($IsolatedOnly -and !$Rollback -and !$ApprovedCommit) {
    throw 'An independently approved isolated release is required'
  }
  if (($Rollback -and ($ApprovedCommit -or $ImageId)) -or
      ([bool]$ApprovedCommit -ne [bool]$ImageId) -or
      ($ApprovedCommit -and ($ApprovedCommit -cnotmatch '\A[a-f0-9]{40}\z' -or $ImageId -cnotmatch '\Asha256:[a-f0-9]{64}\z'))) {
    throw 'Use an exact operator-approved commit and image together, separately from rollback'
  }
  $checks = $null
  $legacy = $false
  $pointer = Join-Path $Base 'current.txt'
  # Serialize validation through launcher handoff, including operator rollbacks.
  # FileShare.None also releases ownership if PowerShell is interrupted.
  New-Item -ItemType Directory -Force -Path $Base | Out-Null
  $lock = Open-ReleaseLock $Base
  try {
    # Finish the previous selection before another pointer can replace it.
    $pendingVersion = Complete-ReleaseReceipt $Base $pointer -InspectOnly:$StageOnly
    if ($Rollback) {
      $version = $Rollback
      $folder = Join-Path $Base "releases/$version"
      Assert-ReleaseInventory $Node $folder
      $manifest = Get-Content -Raw -LiteralPath "$folder/release.json" | ConvertFrom-Json
      $commit = $manifest.source.commit
      if ($commit -isnot [string] -or $manifest.source.dirty -isnot [bool] -or $commit -cnotmatch '\A[a-f0-9]{40}\z' -or $manifest.source.dirty -ne $false) { throw 'Invalid rollback source' }
      $receipt = Join-Path $Base "selected-$version.json"
      if ($pendingVersion -ceq $version) { $receipt = Join-Path $Base "pending-$version.json" }
      $legacy = !($manifest.PSObject.Properties['selection']) -and !(Test-Path -LiteralPath $receipt)
      if ($IsolatedOnly -and ($manifest.selection -isnot [string] -or $manifest.selection -cne 'isolated')) {
        throw 'Rollback requires a prior isolated selection'
      }
      if (!$legacy) {
        if (!(Test-Path -LiteralPath $receipt)) {throw 'No prior selection recorded for rollback'}
        if ($IsolatedOnly) {
          $rollbackReceipt = Get-LinuxRollbackReceipt $Node $Base $Storage $version
          $prior = $rollbackReceipt | ConvertFrom-Json
        } else {
          $prior = Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json
        }
        if ($prior -isnot [pscustomobject] -or $prior.inventory -isnot [string] -or
            $prior.version -isnot [string] -or $prior.commit -isnot [string] -or
            $prior.inventory -cne (Get-FileHash -LiteralPath "$folder/inventory.json").Hash -or
            $prior.version -cne $version -or $prior.commit -cne $commit) {throw 'Rollback inventory differs from selection'}
        if ($manifest.selection -isnot [string] -or
            ($null -ne $prior.image -and $prior.image -isnot [string])) {throw 'Invalid rollback isolation'}
        $ImageId = $prior.image
        if ($manifest.selection -cne $(if ($ImageId) {'isolated'} else {'operator'})) {throw 'Invalid rollback isolation'}
        if ($ImageId -and ($ImageId -cnotmatch '\Asha256:[a-f0-9]{64}\z' -or
            $prior.tools -isnot [string] -or $prior.tools -cnotmatch '\A[a-f0-9]{40}\z' -or $prior.tools -ceq $commit -or
            $prior.checks -isnot [string] -or $prior.checks -cnotmatch '\A[1-9][0-9]*/[1-9][0-9]*\z')) {
          throw 'Invalid isolated selection evidence'
        }
      }
    } else {
      $head = Get-ReleaseHead $Source
      if ($head -isnot [string] -or $head -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Invalid release tools revision' }
      if ($ApprovedCommit -and $head -ceq $ApprovedCommit) { throw 'Use a separately trusted release checkout' }
      $commit = if ($ApprovedCommit) { $ApprovedCommit } else { $head }
      Assert-PublishedMain $commit
      if ($ApprovedCommit) {
        $checks = Get-MainChecks $Node $commit
        $action = if ($StageOnly) { 'stage' } else { 'activate' }
        Assert-ReleaseApproval $Node $Base $head $commit $ImageId $checks $action
      }
      $version = (Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
      $folder = Join-Path $Base "releases/$version"
      New-Item -ItemType Directory -Path $folder | Out-Null
      New-ReleaseArchive $folder $commit ([bool]$ApprovedCommit) $head
      $mode = if ($ApprovedCommit) {'isolated'} else {'operator'}
      @{version=$version;data=$Storage;source=@{commit=$commit;dirty=$false};selection=$mode} |
        ConvertTo-Json | Set-Content -LiteralPath "$folder/release.json" -Encoding utf8NoBOM
      $files = @{}
      Get-ChildItem -LiteralPath $folder -Recurse -Force -File | ForEach-Object {
        $files[[IO.Path]::GetRelativePath($folder,$_.FullName)] = (Get-FileHash -LiteralPath $_.FullName).Hash
      }
      $files | ConvertTo-Json | Set-Content -LiteralPath "$folder/inventory.json" -Encoding utf8NoBOM
    }
    $digest = (Get-FileHash -LiteralPath "$folder/inventory.json").Hash
    Test-ReleaseFiles $Node $folder $version $Storage $ImageId
    Assert-ReleaseInventory $Node $folder
    if ((Get-FileHash -LiteralPath "$folder/inventory.json").Hash -cne $digest) {throw 'Release changed during validation'}
    if ($StageOnly) {Write-Output $version; return}
    # Bind this state directory to one installation across upgrades and
    # rollback. Only selection may create this file, never a queue opener.
    $owner = Join-Path $Storage 'supervisor-home.txt'
    $installation = [IO.Path]::GetFullPath($Base)
    $bound = Test-Path -LiteralPath $owner
    if ($bound -and (((Get-Item -LiteralPath $owner).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::ReadAllText($owner).Trim() -cne $installation)) {
      throw 'Unexpected supervisor installation for this state directory'
    }
    if ($ImageId) {
      Assert-ReleaseDrained $Node $Storage
    } else {
      $first = Initialize-ReleaseLauncher $version $false
    }
    $tmp = Join-Path $Base "pointer-$([guid]::NewGuid().ToString('N')).tmp"
    Set-Content -LiteralPath $tmp -Value $version -Encoding utf8NoBOM
    if ($ApprovedCommit) {
      Assert-ReleaseTools $Source $head
      if ((Get-MainChecks $Node $commit) -cne $checks) {throw 'Workflow attempt changed during validation'}
    }
    # Finish all remote reads before the final local selection checks.
    if (!$Rollback) {Assert-PublishedMain $commit}
    if ($ImageId) {
      if ($ApprovedCommit) { Assert-ReleaseTools $Source $head }
      $first = Initialize-ReleaseLauncher $version $true
      Assert-ReleaseInventory $Node $folder
      if ((Get-FileHash -LiteralPath "$folder/inventory.json").Hash -cne $digest) {throw 'Release changed during validation'}
      if ($ApprovedCommit) {
        Assert-ReleaseApproval $Node $Base $head $commit $ImageId $checks 'activate'
      }
      Assert-ReleaseDrained $Node $Storage
    }
    if (!$bound) {
      $pending = Join-Path $Storage "supervisor-home-$([guid]::NewGuid().ToString('N')).tmp"
      [IO.File]::WriteAllText($pending, $installation)
      [IO.File]::Move($pending, $owner)
    }
    if (!$Rollback) {
      # Close the complete receipt before making this version observable.
      # A pending receipt alone never establishes rollback eligibility.
      $pendingReceipt = Join-Path $Base "pending-$version.json"
      $receipt = Join-Path $Base "selected-$version.json"
      if ((Test-Path -LiteralPath $pendingReceipt) -or (Test-Path -LiteralPath $receipt)) {
        throw 'Release version already has a receipt'
      }
      $record = @{version=$version;commit=$commit;image=$ImageId;inventory=$digest;checks=$checks;tools=$head}
      [IO.File]::WriteAllText($pendingReceipt, ($record | ConvertTo-Json))
    } elseif ($IsolatedOnly) {
      # The receipt or its links could have changed during guest validation.
      if ((Get-LinuxRollbackReceipt $Node $Base $Storage $version) -cne $rollbackReceipt) {
        throw 'Rollback receipt changed during validation'
      }
    }
    Set-ReleasePointer $tmp $pointer
    if (!$Rollback) { [IO.File]::Move($pendingReceipt, $receipt) }
    Start-ReleaseLauncher $first
    Confirm-ReleaseDashboard $pointer $version $commit $legacy
    Write-Output "Selected release $version"
  } finally { $lock.Dispose() }
}
