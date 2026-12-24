$ErrorActionPreference = 'Stop'
$node = (node -p 'require("node:fs").realpathSync(process.execPath)')
if ($LASTEXITCODE -ne 0 -or (& $node -v) -ne 'v24.21.0') { throw 'Run fnm use in this directory first.' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'Conductor-' + $identity.User.Value
$action = New-ScheduledTaskAction -Execute $node -Argument 'src/main.ts cycle' -WorkingDirectory $PSScriptRoot
$login = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$periodic = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$periodic.EndBoundary = '2027-02-23T00:00:00'
$login.EndBoundary = $periodic.EndBoundary
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 75)
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {throw 'Task already installed'}
Register-ScheduledTask -TaskName $name -Action $action -Trigger @($periodic,$login) -Principal $principal -Settings $settings -Description 'Conductor local development queue. Honors data/STOP and campaign cutoff.' | Select-Object TaskName,State
Start-ScheduledTask -TaskName $name
