#Requires -Version 7.4
function Assert-PublishedMain([string]$Commit) {
  $ref = git ls-remote --exit-code https://github.com/richard-berg/conductor.git refs/heads/main
  if ($Commit -cnotmatch '^[a-f0-9]{40}$' -or $ref -cne "$Commit`trefs/heads/main") {
    throw 'Deploy only the current GitHub main commit. Fetch a fresh worktree and retry.'
  }
}

# deploy.ps1 supplies the Git archive and Windows launcher operations.
function Invoke-ReleaseSelection {
  param(
    [Parameter(Mandatory)][string]$Base,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Storage,
    [Parameter(Mandatory)][string]$Node,
    [ValidatePattern('^$|^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$')][string]$Rollback,
    [switch]$StageOnly
  )
  $ErrorActionPreference = 'Stop'
  $PSNativeCommandUseErrorActionPreference = $true
  $pointer = Join-Path $Base 'current.txt'
  # Serialize validation through launcher handoff, including operator rollbacks.
  # FileShare.None also releases ownership if PowerShell is interrupted.
  New-Item -ItemType Directory -Force -Path $Base | Out-Null
  $lock = [IO.File]::Open((Join-Path $Base 'deploy.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  try {
    if ($Rollback) {
      $version = $Rollback
      $folder = Join-Path $Base "releases/$version"
      $files = Get-Content -Raw -LiteralPath "$folder/inventory.json" | ConvertFrom-Json -AsHashtable
      foreach ($file in $files.Keys) {
        if ((Get-FileHash -LiteralPath (Join-Path $folder $file)).Hash -ne $files[$file]) {
          throw 'Release checksum mismatch'
        }
      }
    } else {
      $commit = git -C $Source rev-parse HEAD
      if (git -C $Source --no-optional-locks status --porcelain) {throw 'Commit changes before staging a release'}
      Assert-PublishedMain $commit
      $version = (Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
      $folder = Join-Path $Base "releases/$version"
      New-Item -ItemType Directory -Path $folder | Out-Null
      New-ReleaseArchive $folder $commit
      @{version=$version;data=$Storage;source=@{commit=$commit;dirty=$false}} |
        ConvertTo-Json | Set-Content -LiteralPath "$folder/release.json" -Encoding utf8NoBOM
      $files = @{}
      Get-ChildItem -LiteralPath $folder -Recurse -Force -File | ForEach-Object {
        $files[[IO.Path]::GetRelativePath($folder,$_.FullName)] = (Get-FileHash -LiteralPath $_.FullName).Hash
      }
      $files | ConvertTo-Json | Set-Content -LiteralPath "$folder/inventory.json" -Encoding utf8NoBOM
    }
    # Use the same isolated checks for older releases without changing their files.
    Push-Location -LiteralPath $folder
    try {
      & $Node "$PSScriptRoot/release-check.ts" $version $Storage | Select-Object -Last 10
    } finally { Pop-Location }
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
    $first = Initialize-ReleaseLauncher $version
    $tmp = Join-Path $Base "pointer-$([guid]::NewGuid().ToString('N')).tmp"
    Set-Content -LiteralPath $tmp -Value $version -Encoding utf8NoBOM
    if (!$Rollback) {Assert-PublishedMain $commit}
    if (!$bound) {
      $pending = Join-Path $Storage "supervisor-home-$([guid]::NewGuid().ToString('N')).tmp"
      [IO.File]::WriteAllText($pending, $installation)
      [IO.File]::Move($pending, $owner)
    }
    [IO.File]::Move($tmp,$pointer,$true)
    Start-ReleaseLauncher $first
    Write-Output "Selected release $version"
  } finally { $lock.Dispose() }
}
