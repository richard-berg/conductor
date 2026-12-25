#Requires -Version 7.4
$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot 'src/main.ts') @args
exit $LASTEXITCODE
