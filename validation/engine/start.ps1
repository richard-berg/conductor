#Requires -Version 7.4
param(
  [Parameter(Mandatory)][ValidatePattern('\A[a-f0-9]{64}\z')][string]$Worker,
  [ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$EngineId,
  [ValidatePattern('\Aconductor-[a-z][a-z0-9-]{0,35}:[0-9a-f]{40}\z')][string]$WorkerTag
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/../source.ps1"
$digest = Get-Content -LiteralPath "$PSScriptRoot/postgres.sha256"
if ($digest -cnotmatch '\A[a-f0-9]{64}\z') { throw 'Invalid PostgreSQL digest' }
$image = "conductor-engine:$digest"
$info = docker inspect $Worker | ConvertFrom-Json
$identity = $info.Config.Image
if ($EngineId) {
  # A worker launched by ID must still belong to the registered engine
  # project. Tags are checked for identity, never used for pinned launches.
  if (!$WorkerTag -or $info.Image -cne $identity -or
      (docker image inspect --format '{{.Id}}' $WorkerTag) -cne $info.Image -or
      (docker image inspect --format '{{.Id}}' $image) -cne $EngineId) {
    throw 'Unexpected engine or worker image'
  }
  $identity = $WorkerTag
  $image = $EngineId
} elseif ($WorkerTag) { throw 'Missing engine pin' }
if ($info.Config.Labels.'conductor.session' -cnotmatch '^[a-f0-9]{32}$' -or
    $identity -cnotmatch '^conductor-([a-z][a-z0-9-]{0,35}):[a-f0-9]{40}$' -or
    $info.HostConfig.NetworkMode -ne 'none' -or $info.HostConfig.Privileged -or
    $info.HostConfig.Devices.Count -or !$info.HostConfig.ReadonlyRootfs) {
  throw 'Expected an offline worker'
}
if (!(Get-WorkerProfile $Matches[1]).engine) {throw 'Worker has no engine capability'}
# Only the trusted VM launcher receives KVM. There is no published host port.
$argsCommon = @('--rm', '--pull=never', '--read-only', '--user=nobody', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--device=/dev/kvm:/dev/kvm:rw')
$group = docker run @argsCommon --network none --entrypoint stat $image -c '%g' /dev/kvm
if ($group -notmatch '^[0-9]+$') { throw 'KVM group unavailable' }
$vm = docker run @argsCommon -d --network "container:$Worker" --label "conductor.engine=$Worker" --group-add $group --pids-limit 80 --memory 5g --cpus 4 --tmpfs=/tmp:rw,nosuid,nodev,size=64m $image
if ($vm -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid VM launcher ID' }
try {
  docker exec $Worker timeout 60 sh -ec '
    until docker info >/dev/null 2>&1; do sleep 0.5; done
    docker image inspect "$1" >/dev/null
  ' sh "postgres:17-alpine@sha256:$digest"
  Write-Output $vm
} catch {
  docker logs --tail 12 $vm | Out-Host
  docker stop --timeout 2 $vm | Out-Null
  throw
}
