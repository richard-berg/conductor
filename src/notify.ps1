param(
    [Parameter(Mandatory)][ValidatePattern('^[a-z][a-z0-9-]{0,35}$')][string]$Project,
    [Parameter(Mandatory)][ValidateSet('question','proposal','feedback','review','restriction')][string]$Kind,
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,15}$')][string]$Notice,
    [Parameter(Mandatory)][ValidateSet('yes','no')][string]$Link
)
$ErrorActionPreference = 'Stop'
# No job IDs, free text, paths or bearer tokens in notification history.
$summary = @{
    question = 'A product question is blocking work.'
    proposal = 'A proposal needs your decision.'
    restriction = 'Check the external restriction.'
    feedback = 'Review outstanding feedback.'
    review = 'A revision needs your review.'
}[$Kind]
$launch = ''
if ($Link -eq 'yes') {
    $launch = " activationType='protocol' launch='http://127.0.0.1:43127/inbox#notice=$Notice'"
}
[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime] | Out-Null
$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$xml.LoadXml("<toast$launch><visual><binding template='ToastGeneric'><text>Conductor - $Project</text><text>$summary Open the local inbox.</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$toast.Tag = [string]$Notice
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell')
if ($notifier.Setting.ToString() -ne 'Enabled') { throw 'Notifications disabled' }
$notifier.Show($toast)
