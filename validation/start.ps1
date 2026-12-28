#Requires -Version 7.4
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z][a-z0-9-]{0,35}$')][string]$Project,
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]+$')][string]$Worktree,
  [ValidatePattern('\A[0-9a-f]{40}\z')][string]$Base,
  [string]$Candidate,
  [string]$Removals,
  [switch]$Manual,
  [switch]$Tofu,
  [switch]$Test,
  [ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$ImageId,
  [ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$EngineId
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/source.ps1"
$root = Split-Path $PSScriptRoot
$manifest = Join-Path $root 'release.json'
$storage = if(Test-Path -LiteralPath $manifest){(Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).data}else{Join-Path $root 'data'}
$workerProfile = Get-WorkerProfile $Project
$typescript = $workerProfile.adapter -eq 'typescript'
$config = Join-Path $PSScriptRoot $(if ($typescript) { 'typescript' } else { 'python' })
$dir = Join-Path $storage "work/$Worktree"
$repo = Join-Path $storage "repos/$Project.git"
$common = git -C $dir rev-parse --path-format=absolute --git-common-dir
if ([IO.Path]::GetFullPath($common) -ne [IO.Path]::GetFullPath($repo)) {
  throw 'Worktree belongs to a different project'
}
$sha = git -C $dir rev-parse HEAD
if ($Base -and $Base -ne $sha) { throw 'Unexpected worktree revision' }
$image = "conductor-${Project}:$sha"
function Get-LocalImageField([string]$Format, [string]$Reference) {
  try {
    docker image inspect --format $Format $Reference
  } catch {
    if (!$ImageId) { throw }
    # Only these read-only probes precede devcontainer up. Never emit the
    # retry signal for a mismatched pin, a launch failure or cleanup.
    [Console]::Out.WriteLine('conductor-image-probe-failed')
    exit 75
  }
}
$enginePins = @{}
if ($workerProfile.engine) {
  if (!$Base -or !$ImageId -or !$EngineId -or $Test) { throw 'Missing approved worker and engine identities' }
  $enginePins = @{ WorkerTag = $image; ImageId = $ImageId; EngineId = $EngineId }
  if ((Get-LocalImageField '{{.Id}}' $image) -cne $ImageId) {
    throw 'Unexpected worker image'
  }
} elseif ($EngineId) { throw 'Unexpected engine pin' }
elseif ($ImageId -and (!$Base -or !$Candidate -or !$Manual -or $Test)) {
  throw 'Invalid saved verification inputs'
}
if ($ImageId) { $image = $ImageId }
Get-LocalImageField '{{.Os}}' $image | Out-Null
# Only tracked source edits may override the committed snapshot. No .git,
# ignored local settings, secrets, untracked files or host dependency trees.
$changed = @(git -C $dir diff --name-only --no-renames HEAD --)
if ($Base -and (($changed -join ',') -cne $Candidate)) { throw 'Unexpected candidate files' }
$removed = @(if ($Removals) { $Removals.Split(',') })
Assert-RemovalList $Project $changed $removed -Manual:$Manual
$actual = @(git -C $dir diff --name-only --no-renames --diff-filter=D HEAD --)
if (($actual -join ',') -cne ($removed -join ',')) { throw 'Unexpected candidate deletions' }
$writes = @($changed | Where-Object { $removed -cnotcontains $_ })
foreach ($file in $writes) {
  Assert-SourceFile $dir $file $Project -Manual:$Manual
  if (!$Manual -and $file.EndsWith('.test.ts') -and (git -C $dir ls-tree --name-only $sha -- $file)) {
    throw 'Existing TypeScript tests are protected'
  }
}
$label = 'conductor.session=' + [guid]::NewGuid().ToString('N')
$previous = $env:CONDUCTOR_WORKER_IMAGE
$id = $null
$vm = $null
$keep = $false
try {
  $env:CONDUCTOR_WORKER_IMAGE = $image
  $result = devcontainer up --workspace-folder $config --config "$config/devcontainer.json" --id-label $label --mount-workspace-git-root false | ConvertFrom-Json
  if ($result.outcome -ne 'success' -or $result.containerId -notmatch '^[a-f0-9]{64}$') {
    throw 'Devcontainer launch failed'
  }
  $id = $result.containerId
  $info = docker inspect $id | ConvertFrom-Json
  if (($ImageId -and $info.Image -cne $ImageId) -or
      $info.HostConfig.Privileged -or !$info.HostConfig.ReadonlyRootfs -or
      $info.HostConfig.NetworkMode -ne 'none' -or $info.Config.User -ne 'nobody' -or
      ($info.Mounts | Where-Object Type -ne 'tmpfs')) {
    throw 'Unexpected container isolation settings'
  }
  # PowerShell 7.4+ preserves bytes between native commands.
  git -C $dir archive --format=tar $sha | docker exec -i -w /source $id tar -xf - --no-same-owner
  if ((!$? -or $LASTEXITCODE -ne 0) -and $workerProfile.engine) { throw 'Worker archive extraction failed' }
  if ($workerProfile.engine) {
    # Check the actual extracted baseline before any candidate can replace it.
    # Keep binary data out of PowerShell and check each native result separately.
    $expected = @(node "$root/adapters/fixture-archive.ts" $repo $sha)
    if ($LASTEXITCODE -ne 0 -or $expected.Count -ne 2 -or
        @($expected -cnotmatch '\A[a-f0-9]{64}  [a-z0-9./-]+\z').Count) {
      throw 'Invalid fixture checksums'
    }
    $fixtures = @($expected | ForEach-Object { ($_ -split '  ')[1] })
    $observed = @(docker exec -w /source $id sh -ec '
      for file in "$@"; do test -f "$file"; test ! -L "$file"; done
      exec sha256sum -- "$@"
    ' fixtures @fixtures)
    if ($LASTEXITCODE -ne 0 -or ($observed -join "`n") -cne ($expected -join "`n")) {
      throw 'Worker fixture archive mismatch'
    }
  }
  if ($typescript) {
    # Provide a local diff base for pnpm verify without exposing host Git metadata.
    docker exec -w /source $id sh -ec '
      git config --global --add safe.directory /source
      git init -q -b "$1"
      git ls-files --others -z | git update-index --add -z --stdin
      git -c user.name=Conductor -c user.email=worker@localhost commit -qm baseline
      git update-ref "refs/remotes/origin/$1" HEAD
      cp -a --no-preserve=ownership /deps/node_modules .
      for d in /deps/*/*/node_modules; do [ -d "$d" ] || continue; cp -a --no-preserve=ownership "$d" "${d#/deps/}"; done
      # The harness suite executes its temporary shell fixtures.
      mkdir -p "$TMPDIR"
      # The frozen install was verified at build time. Its path changes on copy.
      if command -v pnpm >/dev/null; then pnpm config set --global verifyDepsBeforeRun false; fi
    ' baseline $workerProfile.branch
  }
  if ($Tofu) {
    if (!$Manual -or !$workerProfile.engine) { throw 'OpenTofu is restricted to reviewed engine proposals' }
    docker run --pull=never --rm --network=none --read-only --user nobody --cap-drop=ALL --entrypoint cat ghcr.io/opentofu/opentofu@sha256:d81dd6c4c57a513130c322e491ee88aa0524ff210e84a0b2f117f36f789bcf5a /usr/local/bin/tofu | docker exec -i -w /source $id sh -ec 'cat > node_modules/.bin/tofu; chmod 755 node_modules/.bin/tofu; test "$(node_modules/.bin/tofu version | head -1)" = "OpenTofu v1.13.13"'
  }
  Invoke-GuestRemovals $id remove $removed
  if ($writes.Count) {
    tar -cf - -C $dir -- @writes | docker exec -i -w /source $id tar -xf - --no-same-owner
    foreach ($file in $writes) {
      $digest = (Get-FileHash -LiteralPath (Join-Path $dir $file) -Algorithm SHA256).Hash
      $copied = docker exec -w /source $id sha256sum -- $file
      if ($digest -ne ($copied -split ' ')[0]) { throw 'Candidate copy mismatch' }
    }
  }
  Invoke-GuestRemovals $id absent $removed
  if ($workerProfile.engine) {
    $vm = & "$PSScriptRoot/engine/start.ps1" -Worker $id @enginePins
  }
  if ($Test) {
    $seconds = if ($workerProfile.engine) { 1800 } else { 600 }
    $suite = $workerProfile.command
    docker exec -w /source $id timeout -k 5 $seconds @suite
  } else {
    $keep = $true
    Write-Output $id
  }
} finally {
  $env:CONDUCTOR_WORKER_IMAGE = $previous
  if ($id -and !$keep) {
    try { if ($vm) { docker stop --timeout 2 $vm | Out-Null } }
    finally { docker stop --timeout 2 $id | Out-Null }
  }
}
