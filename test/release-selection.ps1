#Requires -Version 7.4
# Run only in the disposable directory created by release-selection.test.ts.
param([string]$Node, [string]$PauseAt, [string]$Rollback, [switch]$StageOnly, [switch]$FailValidation)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = $PWD.Path
$source = Join-Path $root 'source'
$remote = Join-Path $root 'remote'
$base = Join-Path $root 'selection'
if ($env:GIT_ALLOW_PROTOCOL -cne 'file' -or !(Test-Path -LiteralPath "$remote/.git")) {
  throw 'Missing private release fixture'
}
. "$PSScriptRoot/../src/release-selection.ps1"

function Wait-AtBoundary([string]$Point) {
  if ($PauseAt -eq $Point) {
    [Console]::WriteLine($Point)
    if ([Console]::ReadLine() -cne 'continue') { throw 'Fixture stopped' }
  }
}

# Intercept the remote read before Git sees any URL. All Git operations
# (including ls-remote) use real, private repositories.
$gitExe = (Get-Command git -CommandType Application | Select-Object -First 1).Source
$script:reads = 0
function git {
  if ($args[0] -eq 'ls-remote') {
    if (($args -join ' ') -cne 'ls-remote --exit-code https://github.com/richard-berg/conductor.git refs/heads/main') {
      throw 'Unexpected main query'
    }
    if (++$script:reads -eq 2) { Wait-AtBoundary 'before' }
    & $gitExe ls-remote --exit-code $remote refs/heads/main
  } elseif ($args[0] -eq '-C' -and $args[1] -eq $source) {
    & $gitExe @args
  } else { throw 'Unexpected Git operation' }
}
function Get-Date { '20261227-120000' }

function New-ReleaseArchive($Folder, $Commit) {
  # Give the real isolated release checker only inert synthetic modules.
  New-Item -ItemType Directory -Path "$Folder/src","$Folder/test" | Out-Null
  Set-Content -LiteralPath "$Folder/src/supervisor.ts" -Value ''
  Set-Content -LiteralPath "$Folder/src/dashboard.ts" -Value 'export function snapshot() {}'
  Set-Content -LiteralPath "$Folder/src/state.ts" -Value 'export class Queue { db = { close() {} } }'
  Set-Content -LiteralPath "$Folder/result.schema.json" -Value '{}'
  $probe = if ($FailValidation) { 'throw Error("failed probe")' } else { '' }
  Set-Content -LiteralPath "$Folder/test/probe.test.ts" -Value $probe
}
function Initialize-ReleaseLauncher($Version) {
  Add-Content -LiteralPath "$root/prepared" -Value $Version
  return $false
}
function Get-ReleaseDashboard {
  $selected = Get-Content -LiteralPath "$base/current.txt"
  $release = Get-Content -Raw -LiteralPath "$base/releases/$selected/release.json" | ConvertFrom-Json
  @{version=$selected;commit=$release.source.commit;readOnly=$false}
}
function Start-ReleaseLauncher {
  Wait-AtBoundary 'after'
  Add-Content -LiteralPath "$root/started" -Value (Get-Content -LiteralPath "$base/current.txt")
}

Invoke-ReleaseSelection -Base $base -Source $source -Storage (Join-Path $root 'data') -Node $Node -Rollback $Rollback -StageOnly:$StageOnly |
  Select-Object -Last 1
