param([Parameter(Mandatory)][ValidateSet('monday-to-azure','cantori-attendance')][string]$Project)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$repo=Join-Path $root "data/repos/$Project.git"
$ctx=Join-Path $root "data/images/$Project"
New-Item -ItemType Directory -Force -Path $ctx | Out-Null
$sha=git --git-dir=$repo rev-parse HEAD
if($LASTEXITCODE -ne 0){throw 'No pinned source'}
foreach ($file in 'requirements.txt','requirements-dev.txt') {
  $body=git --git-dir=$repo show "HEAD:$file"
  if ($LASTEXITCODE -ne 0) {throw 'Missing dependency list'}
  $body | Set-Content -LiteralPath (Join-Path $ctx $file) -Encoding utf8NoBOM
}
docker build -f (Join-Path $PSScriptRoot Dockerfile) -t "conductor-$Project`:$sha" $ctx
if ($LASTEXITCODE -ne 0) { throw 'Validation image build failed' }
