#Requires -Version 7.4
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Container,
  [ValidatePattern('\Asha256:[0-9a-f]{64}\z')][string]$ImageId,
  [ValidatePattern('\Aconductor-[a-z][a-z0-9-]{0,35}:[0-9a-f]{40}\z')][string]$WorkerTag,
  [switch]$Manual,
  [string]$Removals,
  [Parameter(Mandatory)][string[]]$Files
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/source.ps1"
$info = docker inspect $Container | ConvertFrom-Json
$identity = $info.Config.Image
if ($ImageId -or $WorkerTag) {
  if (!$ImageId -or !$WorkerTag -or $identity -cne $ImageId -or $info.Image -cne $ImageId -or
      (docker image inspect --format '{{.Id}}' $WorkerTag) -cne $ImageId) {
    throw 'Unexpected worker image'
  }
  $identity = $WorkerTag
}
if (!$info.Config.Labels.'conductor.session' -or
    $identity -cnotmatch '^conductor-([a-z][a-z0-9-]{0,35}):[a-f0-9]{40}$') {
  throw 'Expected a Conductor session'
}
$project = $Matches[1]
if ((Get-WorkerProfile $project).engine -ne [bool]$ImageId) { throw 'Unexpected worker pin' }
$root = Split-Path $PSScriptRoot
$manifest = Join-Path $root 'release.json'
$storage = if(Test-Path -LiteralPath $manifest){(Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).data}else{Join-Path $root 'data'}
$out = Join-Path $storage "candidates/$([guid]::NewGuid().ToString('N'))"
$null = New-Item -ItemType Directory -Path $out -Force
# Never extract a worker archive on the host. Export only explicitly named
# regular files to a fresh folder, with no write access to any checkout.
$read = @'
import os, stat, sys
parent = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
*dirs, name = sys.argv[1].split("/")
for part in dirs:
    parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
if not stat.S_ISREG(os.fstat(fd).st_mode):
    sys.exit("Expected a regular file")
with os.fdopen(fd, "rb") as f:
    data = f.read(1048577)
if not data or len(data) > 1048576 or b"\0" in data:
    sys.exit("Expected nonempty source of at most 1 MiB")
data.decode("utf-8")
sys.stdout.buffer.write(data)
'@
$removed = @(if ($Removals) { $Removals.Split(',') })
Assert-RemovalList $project ($Files -split ',') $removed -Manual:$Manual
Invoke-GuestRemovals $Container absent $removed
foreach ($file in ($Files -split ',')) {
  if ($removed -ccontains $file) { continue }
  Assert-SourceFile '' $file $project -Manual:$Manual
  $target = Join-Path $out $file
  $null = New-Item -ItemType Directory -Path (Split-Path $target) -Force
  docker exec -w /source $Container python3 -I -c $read $file > $target
}
Set-Content -LiteralPath (Join-Path $out 'base.txt') -Value $identity
Write-Output $out
