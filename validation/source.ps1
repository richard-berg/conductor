function Assert-SourceFile([string]$Directory, [string]$File, [string]$Project, [switch]$Manual) {
  $pattern = if ($Project -eq 'tactus') {
    '\Apackages/synthetic/src/(random|validate|generate|shape|calendar|stages/rsvps|[a-z][a-z0-9-]*\.test)\.ts\z'
  } elseif ($Project -eq 'honest-onions') {
    '\A(packages/engines/src/((core|render|scale|schedule)/[a-z][a-z-]*|lint/index)|apps/api/src/routes/cooks|(packages/engines|apps/api)/test/[a-z][a-z0-9-]*\.test)\.ts\z'
  } else {
    '\A[a-zA-Z0-9_]+\.py\z'
  }
  if ($Manual) {
    # Validate with the exact same policy as checkout, from the trusted release.
    node --input-type=module -e 'const {manualSource}=await import((await import("node:url")).pathToFileURL(process.argv[1]).href);if(!manualSource(process.argv[2],process.argv[3]))process.exit(1)' (Join-Path (Split-Path $PSScriptRoot) 'src/policy.ts') $Project $File
    if ($LASTEXITCODE -ne 0) {throw 'Unauthorized manual source path'}
  } elseif ($File -cnotmatch $pattern -or $File -match '(^|/)(con|prn|aux|nul|com[0-9]|lpt[0-9])\.') {
    throw 'Unexpected source path'
  }
  if ($Directory) {
    $path = $Directory
    foreach ($part in $File.Split('/')) {
      $path = Join-Path $path $part
      $item = Get-Item -LiteralPath $path -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected source link' }
    }
    if ($item.PSIsContainer) { throw 'Expected a regular source file' }
  }
}
