#Requires -Version 7.4
param([long]$FromSeconds,[long]$ToSeconds,[switch]$Summary)
$ErrorActionPreference = 'Stop'
# Keep the management credential in this short-lived process. Only the fixed
# analytics endpoint receives it. Never emit exceptions or HTTP diagnostics.
try {
    $file = Join-Path $env:LOCALAPPDATA 'Conductor\secrets\openrouter-readonly.dpapi'
    $key = ConvertTo-SecureString -String ([IO.File]::ReadAllText($file))
    $query = @{
        metrics = @('request_count','tokens_total','tokens_prompt','tokens_completion','reasoning_tokens','cached_tokens','total_usage')
        dimensions = @('generation_id','model')
        granularity = 'hour'
        limit = 10000
        time_range = @{
            start = [DateTimeOffset]::FromUnixTimeSeconds($FromSeconds).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
            end = [DateTimeOffset]::FromUnixTimeSeconds($ToSeconds).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
        }
    }
    if ($Summary) {
        $query.dimensions = @()
        $query.metrics = @('request_count','tokens_total')
    }
    $response = Invoke-RestMethod -Uri 'https://openrouter.ai/api/v1/analytics/query' `
        -Method Post -ContentType 'application/json' -Body ($query | ConvertTo-Json -Depth 4 -Compress) `
        -Authentication Bearer -Token $key -MaximumRedirection 0 -TimeoutSec 25 -Verbose:$false -Debug:$false
    ConvertTo-Json -InputObject $response.data -Depth 5 -Compress
} catch {
    exit 1
} finally {
    if ($key) { $key.Dispose() }
}
