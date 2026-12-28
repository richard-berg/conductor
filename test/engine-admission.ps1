#Requires -Version 7.4
param([Parameter(Mandatory)][string]$Validation, [string]$Simulation)
# Exercise the real worker and KVM admission scripts with no external commands.
$ErrorActionPreference = 'Stop'
$fixture = @{}
$fixture.baseSha = 'a' * 40
$fixture.worker = '1' * 64
$fixture.launcher = '2' * 64
$fixture.approvedWorker = 'sha256:' + ('3' * 64)
$fixture.approvedEngine = 'sha256:' + ('4' * 64)
$fixture.moved = 'sha256:' + ('5' * 64)
$fixture.workerTag = "conductor-tactus:$($fixture.baseSha)"
$fixture.engineTag = 'conductor-engine:pg-garage-stream-' + ('6' * 64)
$fixture.runs = [Collections.Generic.List[string]]::new()
$fixture.stops = [Collections.Generic.List[string]]::new()
$fixture.checksums = @(
  ('7' * 64) + '  packages/test-db/src/global-setup.ts'
  ('8' * 64) + '  packages/object-store/src/fixtures/garage.ts'
)
$LASTEXITCODE = 0

function node {
  if ($args[0] -eq '--input-type=module' -and $args[-2] -eq 'synthetic.ts') { return }
  if ($args[0] -like '*describe.ts') {
    return '{"adapter":"typescript","engine":true,"branch":"main"}'
  }
  if ($args[0] -like '*fixture-archive.ts') {
    if ($args[1] -cne $repo -or $args[2] -cne $fixture.baseSha) { throw 'Wrong fixture source' }
    if ($scenario -eq 'checksum-error') { Set-Variable LASTEXITCODE 1 -Scope 1 }
    return $fixture.checksums
  }
  if ($args[0] -like '*engine.ts') {
    return (@{tag=$fixture.engineTag; postgresRef='pg'; garageRef='garage'} | ConvertTo-Json)
  }
  throw "Unexpected adapter $args"
}

function git {
  if ($args -contains '--git-common-dir') { return $repo }
  if ($args -contains 'rev-parse') { return $fixture.baseSha }
  if ($args[2] -eq 'diff' -and $args -notcontains '--diff-filter=D' -and
      $scenario -in 'altered-fixture','dirty-baseline') { return 'synthetic.ts' }
  if ($args[2] -in 'diff','archive') { return }
  throw "Unexpected source operation $args"
}

function tar { throw 'Premature candidate overlay' }

function devcontainer {
  if ($Simulation -eq 'launch-error') { throw 'Launch result unavailable' }
  if ($env:CONDUCTOR_WORKER_IMAGE -cne $fixture.approvedWorker) {
    throw 'Mutable worker launch'
  }
  # The tag can change while the worker starts, before KVM admission.
  if ($scenario -eq 'worker-retag') { $fixture.currentWorker = $fixture.moved }
  if ($scenario -eq 'engine-retag') { $fixture.currentEngine = $fixture.moved }
  return (@{outcome='success'; containerId=$fixture.worker} | ConvertTo-Json)
}

function docker {
  switch ($args[0]) {
    'image' {
      if ($Simulation -eq 'probe-error') { throw 'Docker unavailable' }
      if ($args[-1] -ceq $fixture.workerTag) { return $fixture.currentWorker }
      if ($args[-1] -ceq $fixture.approvedWorker) { return 'linux' }
      if ($args[-1] -ceq $fixture.engineTag) {
        $observed = $fixture.currentEngine
        # Losing the tag after this final check must not redirect either run.
        $fixture.currentEngine = $fixture.moved
        return $observed
      }
    }
    'inspect' {
      if ($args[1] -cne $fixture.worker) { throw 'Unexpected worker' }
      $actual = if ($scenario -eq 'wrong-worker') { $fixture.moved } else { $fixture.approvedWorker }
      return (@{
        Image=$actual
        Config=@{Image=$fixture.approvedWorker; User='nobody'; Labels=@{'conductor.session'=('a' * 32)}}
        HostConfig=@{NetworkMode='none'; Privileged=$false; ReadonlyRootfs=$true; Devices=@()}
        Mounts=@()
      } | ConvertTo-Json -Depth 4)
    }
    'run' {
      if ($args -notcontains '--device=/dev/kvm:/dev/kvm:rw' -or $args -notcontains '--pull=never') {
        throw 'Unexpected device or pull policy'
      }
      if ($args -contains '--entrypoint') {
        $fixture.runs.Add($args[-4])
        return '42'
      }
      $fixture.runs.Add($args[-1])
      return $fixture.launcher
    }
    'exec' {
      if ($args[-1] -eq 'synthetic.ts') { return 'synthetic content' }
      if ($args -contains 'tar') {
        if ($fixture.extracted -and !$fixture.checked) { throw 'Premature overlay' }
        $fixture.extracted = $true
        if ($scenario -eq 'extraction-error') { Set-Variable LASTEXITCODE 1 -Scope 1 }
        return
      }
      if ($args -contains 'fixtures') {
        if (!$fixture.extracted -or $args[3] -cne $fixture.worker -or
            $args[6] -notlike '*sha256sum*' -or
            $args[-2] -cne 'packages/test-db/src/global-setup.ts' -or
            $args[-1] -cne 'packages/object-store/src/fixtures/garage.ts') { throw 'Wrong baseline probe' }
        $fixture.checked = $true
        if ($scenario -eq 'missing-fixture') { return $fixture.checksums[1] }
        if ($scenario -eq 'altered-fixture') { return $fixture.checksums -replace '^8','9' }
        if ($scenario -eq 'probe-failed') { Set-Variable LASTEXITCODE 1 -Scope 1 }
        return $fixture.checksums
      }
      if (!$fixture.checked) { throw 'Unchecked worker baseline' }
      if ($scenario -eq 'logs-error' -and $args -contains 'timeout') { throw 'Engine not ready' }
      return
    }
    'logs' {
      if ($scenario -eq 'logs-error' -and $args[-1] -ceq $fixture.launcher) {
        $fixture.logsFailed = $true
        throw 'Logs unavailable'
      }
    }
    'stop' { $fixture.stops.Add($args[-1]); return }
  }
  throw "Unexpected container operation $args"
}

if ($Simulation) {
  $fixture.currentWorker = $fixture.approvedWorker
  $fixture.currentEngine = $fixture.approvedEngine
  return
}

foreach ($scenario in 'missing','worker-retag','engine-retag','wrong-worker','extraction-error',
    'checksum-error','missing-fixture','dirty-baseline','altered-fixture','probe-failed','logs-error','late-retag') {
  $fixture.extracted = $false
  $fixture.checked = $false
  $fixture.currentWorker = $fixture.approvedWorker
  $fixture.currentEngine = $fixture.approvedEngine
  $fixture.runs.Clear()
  $fixture.stops.Clear()
  $pins = @{}
  if ($scenario -ne 'missing') {
    $pins = @{ImageId=$fixture.approvedWorker; EngineId=$fixture.approvedEngine}
  }
  if ($scenario -eq 'altered-fixture') { $pins.Candidate = 'synthetic.ts' }
  $expected = switch ($scenario) {
    'missing' { 'Missing approved worker and engine identities' }
    'wrong-worker' { 'Unexpected container isolation settings' }
    'extraction-error' { 'Worker archive extraction failed' }
    'checksum-error' { 'Invalid fixture checksums' }
    'missing-fixture' { 'Worker fixture archive mismatch' }
    'dirty-baseline' { 'Unexpected candidate files' }
    'altered-fixture' { 'Worker fixture archive mismatch' }
    'probe-failed' { 'Worker fixture archive mismatch' }
    'logs-error' { 'Engine not ready' }
    'late-retag' { $null }
    default { 'Unexpected engine or worker image' }
  }
  try {
    $result = & "$Validation/start.ps1" -Project tactus -Worktree synthetic -Base $fixture.baseSha @pins
  } catch {
    if (!$expected -or $_.Exception.Message -cne $expected) { throw }
    if ($scenario -eq 'logs-error') {
      if (!$fixture.logsFailed -or ($fixture.stops -join ',') -cne "$($fixture.launcher),$($fixture.worker)") {
        throw 'Failed diagnostics must not prevent VM and worker cleanup'
      }
    } elseif ($fixture.runs.Count) { throw }
    continue
  }
  if ($expected -or $result -cne $fixture.worker -or $fixture.currentEngine -cne $fixture.moved -or
      ($fixture.runs -join ',') -cne "$($fixture.approvedEngine),$($fixture.approvedEngine)") {
    throw "Unexpected KVM admission in $scenario"
  }
}

# An ID-launched worker still exports the original project and base.
$export = @{
  Container=$fixture.worker; WorkerTag=$fixture.workerTag
  ImageId=$fixture.approvedWorker; Files='synthetic.ts'
}
$folder = & "$Validation/save.ps1" @export
if ((Get-Content -LiteralPath "$folder/base.txt") -cne $fixture.workerTag -or
    (Get-Content -LiteralPath "$folder/synthetic.ts") -cne 'synthetic content') {
  throw 'Lost worker export identity'
}
$fixture.currentWorker = $fixture.moved
try {
  & "$Validation/save.ps1" @export
  throw 'Accepted a moved worker tag at export'
} catch {
  if ($_.Exception.Message -cne 'Unexpected worker image') { throw }
}
