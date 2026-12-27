#Requires -Version 7.4
# Launch one operator chat per new GitHub-backed worktree.
param(
  [ValidatePattern('^[a-z0-9-]+$')][string]$Project = 'conductor',
  [switch]$PrepareOnly
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$common = git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir
$repo = [IO.Path]::GetDirectoryName($common)
$parent = [IO.Path]::GetDirectoryName($repo)
$slug = "richard-berg/$Project"
if ($Project -cne 'conductor') {
  $spec = Get-Content -Raw -LiteralPath "$PSScriptRoot/projects/$Project.json" | ConvertFrom-Json
  $destinations = @{ 'honest-onions' = 'honest-onions/honest-onions'; 'tactus' = 'tactus-project/tactus' }
  if ($spec.repository -isnot [string]) { throw 'Expected one repository name' }
  if ($destinations.ContainsKey($Project) -and [string]::Equals($spec.repository, $destinations[$Project], [StringComparison]::Ordinal)) {
    $slug = $destinations[$Project]
  }
  if (![string]::Equals($spec.repository, $slug, [StringComparison]::Ordinal) -or $spec.branch -cne 'main' -or $spec.folder -cnotmatch '^[A-Za-z0-9-]+$') {
    throw 'Unexpected project configuration'
  }
  $repo = Join-Path $parent $spec.folder
}
$url = "https://github.com/$slug.git"
foreach ($remote in @((git -C $repo remote get-url --all origin); (git -C $repo remote get-url --push --all origin))) {
  if ($remote -cnotin @($url, "https://github.com/$slug", "git@github.com:$slug.git", "git@github.com:$slug")) {
    throw "Unexpected GitHub origin for $Project"
  }
}
$ref = git ls-remote --exit-code $url refs/heads/main
if ($ref -cnotmatch '^([0-9a-f]{40})\trefs/heads/main$') { throw 'Expected GitHub main' }
$sha = $Matches[1]
git -C $repo fetch --quiet --no-tags --no-write-fetch-head $url $sha
$id = [guid]::NewGuid().ToString('N')
$branch = "agent/$id"
$tree = Join-Path $parent "$Project-$id"
git -C $repo worktree add --quiet --no-track -b $branch $tree $sha
if ((git -C $tree rev-parse HEAD) -cne $sha -or (git -C $tree branch --show-current) -cne $branch -or
    (git -C $tree --no-optional-locks status --porcelain)) {
  throw "Unexpected worktree state at $tree"
}
if ($PrepareOnly) { return $tree }

$launch = @('--sandbox', 'workspace-write')
if ([DateTimeOffset]::UtcNow -lt [DateTimeOffset]'2027-01-01T00:00:00-05:00') {
  # The interactive CLI accepts the /fast setting through config.
  # --service-tier is available on codex exec only.
  $launch += @('-c', 'service_tier="fast"')
}
$policy = "This session owns only the isolated worktree $tree on $branch from GitHub main $sha. Keep all edits and tests private to it. Never touch other checkouts, stashes, running apps or shared services. Synchronize only via GitHub. Leave conflicts on the PR and continue unrelated work. Wait for the operator's task."
if ($Project -cne 'conductor') {
  $policy += ' Never deploy. Publish only when authorized, through a reviewed PR with required checks.'
} else {
  $policy += ' For an explicit dashboard pilot assignment, use node src/main.ts pilot ISSUE from the active release as documented in docs/operations.md. Report its job and status. Leave editing to the assigned worker and keep publication separate.'
}
Push-Location -LiteralPath $tree
try {
  & codex @launch $policy
} finally {
  Pop-Location
  Write-Host "Retained worktree $tree"
}
