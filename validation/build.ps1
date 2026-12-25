#Requires -Version 7.4
param(
  [Parameter(Mandatory)][ValidateSet('monday-to-azure','cantori-attendance','honest-onions','tactus')][string]$Project,
  [ValidatePattern('\A[0-9a-f]{40}\z')][string]$Base
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$repo=Join-Path $root "data/repos/$Project.git"
$revision = if ($Base) { $Base } else { 'HEAD' }
$sha=git --git-dir=$repo rev-parse --verify "$revision^{commit}"
if($LASTEXITCODE -ne 0 -or $sha -notmatch '\A[0-9a-f]{40}\z' -or ($Base -and $Base -ne $sha)){throw 'No pinned source'}
if ($Project -in 'honest-onions','tactus') {
  $PSNativeCommandUseErrorActionPreference = $true
  if ($Project -eq 'tactus') {
    $digest = Get-Content -LiteralPath "$PSScriptRoot/engine/postgres.sha256"
    $setup = git --git-dir=$repo show "${sha}:packages/test-db/src/global-setup.ts"
    if ($digest -cnotmatch '\A[a-f0-9]{64}\z' -or !($setup -like "*postgres:17-alpine@sha256:$digest*")) {
      throw 'Review the changed Testcontainers PostgreSQL pin'
    }
    docker build --build-arg "POSTGRES=$digest" -t "conductor-engine:$digest" "$PSScriptRoot/engine"
  }
  $recipe = Join-Path $PSScriptRoot typescript/Dockerfile
  $pnpm = if ($Project -eq 'tactus') { '12.15.0' } else { '12.11.2' }
  # No source, credentials, project Dockerfile, or workstation pnpm configuration.
  git --git-dir=$repo archive --format=tar --add-file=$recipe $sha -- package.json pnpm-workspace.yaml pnpm-lock.yaml ':(glob)apps/*/package.json' ':(glob)packages/*/package.json' ':(glob)tooling/*/package.json' |
    docker build --build-arg "PNPM=$pnpm" --target $Project -t "conductor-${Project}:$sha" -
  return
}
$ctx=Join-Path $root "data/images/$Project/$sha"
New-Item -ItemType Directory -Force -Path $ctx | Out-Null
foreach ($file in 'requirements.txt','requirements-dev.txt') {
  $body=git --git-dir=$repo show "${sha}:$file"
  if ($LASTEXITCODE -ne 0) {throw 'Missing dependency list'}
  $body | Set-Content -LiteralPath (Join-Path $ctx $file) -Encoding utf8NoBOM
}
docker build -f (Join-Path $PSScriptRoot Dockerfile) -t "conductor-$Project`:$sha" $ctx
if ($LASTEXITCODE -ne 0) { throw 'Validation image build failed' }
