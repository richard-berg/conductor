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
  if (!$Isolated) {throw 'Only isolated releases are supported'}
  & $node "$PSScriptRoot/src/release-archive.ts" $folder $commit $toolsCommit
}

if (!$IsLinux) {throw 'Conductor requires Linux'}
. "$PSScriptRoot/src/linux-release.ps1"
Invoke-LinuxRelease -Source $PSScriptRoot -Install:$Install -Rollback $Rollback -StageOnly:$StageOnly -ApprovedCommit $ApprovedCommit -ImageId $ImageId
