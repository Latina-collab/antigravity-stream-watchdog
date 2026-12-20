param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadBase64
)

$ErrorActionPreference = "SilentlyContinue"
$ProgressPreference = "SilentlyContinue"

try {
  $jsonText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PayloadBase64))
  $p = $jsonText | ConvertFrom-Json
} catch {
  exit 1
}

$title = if ($p.title) { [string]$p.title } else { "Antigravity 断流监控" }
$body = if ($p.body) { [string]$p.body } else { "检测到会话连接异常" }
$toastEnabled = if ($null -ne $p.toastEnabled) { [bool]$p.toastEnabled } else { $true }
$soundEnabled = if ($null -ne $p.soundEnabled) { [bool]$p.soundEnabled } else { $true }
$soundUri = if ($p.soundUri) { [string]$p.soundUri } else { "ms-winsoundevent:Notification.Reminder" }

if (-not $toastEnabled -and -not $soundEnabled) {
  exit 0
}

if ($toastEnabled) {
  try {
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

    $escTitle = [System.Security.SecurityElement]::Escape($title)
    $escBody = [System.Security.SecurityElement]::Escape($body)
    $audioNode = if ($soundEnabled) {
      "<audio src=`"$soundUri`" />"
    } else {
      '<audio silent="true" />'
    }

    $xmlStr = @"
<toast duration="short">
  <visual>
    <binding template="ToastGeneric">
      <text>$escTitle</text>
      <text>$escBody</text>
    </binding>
  </visual>
  $audioNode
</toast>
"@
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml($xmlStr)
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
    $notifier.Show($toast)
    exit 0
  } catch {
    # Fall through to system sound fallback
  }
}

if ($soundEnabled) {
  try {
    [System.Media.SystemSounds]::Exclamation.Play()
  } catch {}
}
exit 0
