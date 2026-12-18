# Developer helper: takes README screenshots with headless Edge/Chrome via the DevTools protocol.
# Usage (site must be served, e.g. python -m http.server 8765):
#   powershell -File docs/capture.ps1 -Url http://127.0.0.1:8765/#demo -Out docs/03.png `
#       -Width 1280 -Height 900 -WaitJs "document.getElementById('progress-text').textContent.startsWith('Done')" `
#       -PrepJs "..." -Mobile -Theme light
param(
  [string]$Url, [string]$Out, [int]$Width = 1280, [int]$Height = 900,
  [string]$WaitJs = 'true', [string]$PrepJs = '', [string]$ScrollToJs = '', [switch]$Mobile,
  [string]$Theme = '', [switch]$FullPage, [string]$Browser = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  [int]$Port = 9333
)
$prof = Join-Path $env:TEMP ("mc_cdp_" + [guid]::NewGuid().ToString('N'))
$proc = Start-Process $Browser -PassThru -ArgumentList "--headless=new --disable-gpu --remote-debugging-port=$Port --user-data-dir=`"$prof`" --hide-scrollbars about:blank"
try {
  $tabs = $null
  for ($i = 0; $i -lt 40 -and -not $tabs; $i++) {
    Start-Sleep -Milliseconds 300
    try { $tabs = Invoke-RestMethod "http://127.0.0.1:$Port/json" } catch {}
  }
  $page = $tabs | Where-Object { $_.type -eq 'page' } | Select-Object -First 1
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  $script:id = 0
  function Send($method, $params = @{}) {
    $script:id++
    $json = @{ id = $script:id; method = $method; params = $params } | ConvertTo-Json -Depth 10 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $ws.SendAsync([ArraySegment[byte]]$bytes, 'Text', $true, [Threading.CancellationToken]::None).Wait()
    while ($true) {
      $buf = New-Object byte[] 1048576; $sb = New-Object Text.StringBuilder
      do {
        $r = $ws.ReceiveAsync([ArraySegment[byte]]$buf, [Threading.CancellationToken]::None).Result
        [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $r.Count))
      } until ($r.EndOfMessage)
      $msg = $sb.ToString() | ConvertFrom-Json
      if ($msg.id -eq $script:id) { return $msg }
    }
  }
  function Eval($js) { (Send 'Runtime.evaluate' @{ expression = $js; awaitPromise = $true; returnByValue = $true }).result.result.value }

  Send 'Page.enable' | Out-Null
  Send 'Emulation.setDeviceMetricsOverride' @{ width = $Width; height = $Height; deviceScaleFactor = $(if ($Mobile) { 2 } else { 1 }); mobile = [bool]$Mobile } | Out-Null
  if ($Theme) { Send 'Emulation.setEmulatedMedia' @{ features = @(@{ name = 'prefers-color-scheme'; value = $Theme }) } | Out-Null }
  Send 'Page.navigate' @{ url = $Url } | Out-Null
  Start-Sleep -Seconds 2
  if ($PrepJs) { Eval $PrepJs | Out-Null }
  $ok = $false
  for ($i = 0; $i -lt 240; $i++) {
    if ((Eval $WaitJs) -eq $true) { $ok = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ok) { Write-Warning 'wait condition not met before timeout' }
  if ($ScrollToJs) { Eval $ScrollToJs | Out-Null; Start-Sleep -Milliseconds 600 }
  $args2 = @{ format = 'png' }
  if ($FullPage) {
    $h = [int](Eval 'Math.ceil(document.documentElement.scrollHeight)')
    Send 'Emulation.setDeviceMetricsOverride' @{ width = $Width; height = $h; deviceScaleFactor = $(if ($Mobile) { 2 } else { 1 }); mobile = [bool]$Mobile } | Out-Null
    Start-Sleep -Milliseconds 500
  }
  $shot = Send 'Page.captureScreenshot' $args2
  [IO.File]::WriteAllBytes($Out, [Convert]::FromBase64String($shot.result.data))
  Write-Output "saved $Out"
} finally {
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
