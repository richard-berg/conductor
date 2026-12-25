param([switch]$UpdateAction)
$ErrorActionPreference = 'Stop'
$node = (node -p 'require("node:fs").realpathSync(process.execPath)')
if ($LASTEXITCODE -ne 0 -or (& $node -v) -ne 'v24.21.0') { throw 'Run fnm use in this directory first.' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'Conductor-' + $identity.User.Value
$pythonw = (Get-Command pythonw.exe -CommandType Application | Select-Object -First 1).Source
$launcher = (Get-Item -LiteralPath "$PSScriptRoot/src/cycle.pyw").FullName
$arguments = '-I -S "{0}" "{1}"' -f $launcher, $node
$action = New-ScheduledTaskAction -Execute $pythonw -Argument $arguments -WorkingDirectory $PSScriptRoot
if ($UpdateAction) {
  $task = Get-ScheduledTask -TaskName $name
  $old = $task.Actions[0]
  if ($task.Actions.Count -ne 1 -or $old.WorkingDirectory -ne $PSScriptRoot) {
    throw 'Unexpected scheduled task. Check its working directory and actions.'
  }
  if ($old.Execute -eq $pythonw -and $old.Arguments -ceq $arguments) {
    $task | Select-Object TaskName,State
    return
  }
  if ($old.Execute -ne $node -or $old.Arguments -cne 'src/main.ts cycle') {
    throw 'Expected the original pinned Conductor action.'
  }
  Set-ScheduledTask -TaskName $name -Action $action | Select-Object TaskName,State
  return
}
$login = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$periodic = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$periodic.EndBoundary = '2027-02-23T00:00:00'
$login.EndBoundary = $periodic.EndBoundary
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 75)
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {throw 'Task already installed'}
Register-ScheduledTask -TaskName $name -Action $action -Trigger @($periodic,$login) -Principal $principal -Settings $settings -Description 'Conductor local development queue. Honors data/STOP and campaign cutoff.' | Select-Object TaskName,State
Start-ScheduledTask -TaskName $name
