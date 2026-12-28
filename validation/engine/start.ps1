#Requires -Version 7.4
param(
  [Parameter(Mandatory)][ValidatePattern('\A[a-f0-9]{64}\z')][string]$Worker,
  [Parameter(Mandatory)][ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$EngineId,
  [Parameter(Mandatory)][ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$ImageId,
  [Parameter(Mandatory)][ValidatePattern('\Aconductor-[a-z][a-z0-9-]{0,35}:[0-9a-f]{40}\z')][string]$WorkerTag
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/../source.ps1"
$pins = node "$PSScriptRoot/../../adapters/engine.ts" | ConvertFrom-Json
$info = docker inspect $Worker | ConvertFrom-Json
# Both KVM runs use the approved launcher ID even if a tag moves immediately
# after inspection. The worker must also have been launched by its approved ID.
if ($info.Image -cne $ImageId -or $info.Config.Image -cne $ImageId -or
    (docker image inspect --format '{{.Id}}' $WorkerTag) -cne $ImageId -or
    (docker image inspect --format '{{.Id}}' $pins.tag) -cne $EngineId) {
  throw 'Unexpected engine or worker image'
}
if ($info.Config.Labels.'conductor.session' -cnotmatch '^[a-f0-9]{32}$' -or
    $WorkerTag -cnotmatch '^conductor-([a-z][a-z0-9-]{0,35}):[a-f0-9]{40}$' -or
    $info.HostConfig.NetworkMode -ne 'none' -or $info.HostConfig.Privileged -or
    $info.HostConfig.Devices.Count -or !$info.HostConfig.ReadonlyRootfs) {
  throw 'Expected an offline worker'
}
if (!(Get-WorkerProfile $Matches[1]).engine) {throw 'Worker has no engine capability'}
# Only the trusted VM launcher receives KVM. There is no published host port.
$argsCommon = @('--rm', '--pull=never', '--read-only', '--user=nobody', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--device=/dev/kvm:/dev/kvm:rw')
$group = docker run @argsCommon --network none --entrypoint stat $EngineId -c '%g' /dev/kvm
if ($group -notmatch '^[0-9]+$') { throw 'KVM group unavailable' }
$vm = docker run @argsCommon -d --network "container:$Worker" --label "conductor.engine=$Worker" --group-add $group --pids-limit 80 --memory 5g --cpus 4 --tmpfs=/tmp:rw,nosuid,nodev,size=64m $EngineId
if ($vm -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid VM launcher ID' }
try {
  docker exec $Worker timeout 60 sh -ec '
    until docker info >/dev/null 2>&1; do sleep 0.5; done
    docker image inspect "$1" "$2" >/dev/null
  ' sh $pins.postgresRef $pins.garageRef
  Write-Output $vm
} catch {
  # Diagnostics are best effort. Preserve the readiness failure and stop the VM.
  try { docker logs --tail 12 $vm | Out-Host } catch {}
  docker stop --timeout 2 $vm | Out-Null
  throw
}
