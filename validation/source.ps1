function Get-WorkerProfile([string]$Project) {
  $profileJson = node (Join-Path (Split-Path $PSScriptRoot) 'adapters/describe.ts') $Project
  if ($LASTEXITCODE -ne 0) { throw 'Unknown worker project' }
  return ($profileJson | ConvertFrom-Json)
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
