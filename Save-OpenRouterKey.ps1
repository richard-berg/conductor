#Requires -Version 7.4
[CmdletBinding()]
param([switch]$Replace)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Run this on the Windows host as the Conductor user.' }
$directory = Join-Path $env:LOCALAPPDATA 'Conductor\secrets'
$path = Join-Path $directory 'openrouter-readonly.dpapi'
if ((Test-Path -LiteralPath $path) -and -not $Replace) {
    throw 'An OpenRouter key is already saved. Use -Replace to rotate it.'
}

$key = Read-Host -Prompt 'Paste the read-only OpenRouter management key' -AsSecureString
try {
    if ($key.Length -eq 0) { throw 'Empty key. Nothing saved.' }
    # Omitting -Key uses Windows DPAPI for the current user.
    $encrypted = ConvertFrom-SecureString -SecureString $key
    [void][IO.Directory]::CreateDirectory($directory)
    $temp = Join-Path $directory ([IO.Path]::GetRandomFileName())
    try {
        [IO.File]::WriteAllText($temp, $encrypted)
        [IO.File]::Move($temp, $path, $Replace.IsPresent)
    } finally {
        [IO.File]::Delete($temp)
    }
    Write-Output "Saved encrypted key to $path"
} finally {
    $key.Dispose()
}
