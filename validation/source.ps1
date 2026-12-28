function Get-WorkerProfile([string]$Project) {
  $profileJson = node (Join-Path (Split-Path $PSScriptRoot) 'adapters/describe.ts') $Project
  if ($LASTEXITCODE -ne 0) { throw 'Unknown worker project' }
  return ($profileJson | ConvertFrom-Json)
}
# Only the host supplies this inventory. Recheck eligibility at the guest boundary.
function Assert-RemovalList([string]$Project, [string[]]$Files, [string[]]$Removals, [switch]$Manual) {
  if (!$Removals.Count) { return }
  if (!$Manual -or @($Removals | Where-Object { $Files -cnotcontains $_ }).Count) {
    throw 'Unexpected deletion inventory'
  }
  $root = Split-Path $PSScriptRoot
  node --input-type=module -e 'const {pathToFileURL}=await import("node:url");const [root,project,all,...files]=process.argv.slice(1);const paths=all.split(",");const {validateFiles,removableProductFile,testRename}=await import(pathToFileURL(root+"/src/scope.ts").href);validateFiles(paths);validateFiles(files);if(!testRename(project,paths,files)&&!files.every(p=>removableProductFile(project,p)))process.exit(1)' $root $Project ($Files -join ',') @Removals
  if ($LASTEXITCODE -ne 0) { throw 'Ineligible deletion' }
}
function Invoke-GuestRemovals([string]$Container, [string]$Operation, [string[]]$Removals) {
  if (!$Removals.Count) { return }
  $script = Get-Content -Raw -LiteralPath "$PSScriptRoot/removals.py"
  $receipt = docker exec -w /source $Container python3 -I -c $script $Operation @Removals
  if ($LASTEXITCODE -ne 0 -or $receipt -cne "verified $($Removals.Count)") { throw 'Guest deletion mismatch' }
}
function Assert-SourceFile([string]$Directory, [string]$File, [string]$Project, [switch]$Manual) {
  $root = Split-Path $PSScriptRoot
  node --input-type=module -e 'const {pathToFileURL}=await import("node:url");const [root,project,file,manual]=process.argv.slice(1);const load=(p)=>import(pathToFileURL(root+"/src/"+p+".ts").href);const allowed=manual==="True"?(await load("scope")).productFile(file):(await load("policy")).allowedSource(project,file);if(!allowed)process.exit(1)' $root $Project $File $Manual.ToString()
  if ($LASTEXITCODE -ne 0) {throw 'Unexpected source path'}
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
