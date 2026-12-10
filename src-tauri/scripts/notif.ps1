$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
# Постоянный процесс: читает системные уведомления Windows (Discord, Telegram) через UserNotificationListener.
# Команды (по строке в stdin):
#   poll            -> JSON {"st":"allowed|denied|unsupported|error","err":"","new":[{id,app,title,body,at}],"gone":[id,...]}
#   discord accept  -> открыть Discord и нажать Ctrl+Enter (принять звонок)
#   discord decline -> открыть Discord и нажать Esc (отклонить звонок), затем вернуть прежнее окно
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class NxWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
'@
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NxSql {
  [DllImport("winsqlite3.dll", CharSet = CharSet.Unicode)] public static extern int sqlite3_open16(string f, out IntPtr db);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_close(IntPtr db);
  [DllImport("winsqlite3.dll", CharSet = CharSet.Unicode)] public static extern int sqlite3_prepare16_v2(IntPtr db, string sql, int n, out IntPtr st, IntPtr tail);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_step(IntPtr st);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_finalize(IntPtr st);
  [DllImport("winsqlite3.dll")] public static extern long sqlite3_column_int64(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] public static extern IntPtr sqlite3_column_text16(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] public static extern IntPtr sqlite3_column_blob(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_column_bytes(IntPtr st, int i);
  public static string Text(IntPtr st, int i) { IntPtr p = sqlite3_column_text16(st, i); return p == IntPtr.Zero ? "" : Marshal.PtrToStringUni(p); }
  public static byte[] Blob(IntPtr st, int i) {
    int n = sqlite3_column_bytes(st, i); IntPtr p = sqlite3_column_blob(st, i);
    if (p == IntPtr.Zero || n <= 0) return new byte[0];
    byte[] b = new byte[n]; Marshal.Copy(p, b, 0, n); return b;
  }
}
'@
$script:ok = $true
$script:err = ''
try {
  $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.UI.Notifications.UserNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.UI.Notifications.KnownNotificationBindings, Windows.UI.Notifications, ContentType = WindowsRuntime]
} catch { $script:ok = $false; $script:err = [string]$_.Exception.Message }
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]
function Await($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  if (-not $t.Wait(5000)) { return $null }
  $t.Result
}

$script:mode = 'listener'   # listener = UserNotificationListener; db = база уведомлений Windows (wpndatabase.db)
$script:dbSig = ''
$script:dbAlive = @{}
$script:dbSeen = @{}
$script:dbFirst = $true
$script:dbErr = ''
function Copy-Shared([string]$src, [string]$dst) {
  # CopyFile не работает, пока службу уведомлений держит файл на запись; читаем с FileShare.ReadWrite
  $in = [System.IO.File]::Open($src, 'Open', 'Read', 'ReadWrite')
  try {
    $out = [System.IO.File]::Create($dst)
    try { $in.CopyTo($out) } finally { $out.Dispose() }
  } finally { $in.Dispose() }
}
function Get-PollDb {
  $dir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Notifications'
  $db = Join-Path $dir 'wpndatabase.db'
  if (-not (Test-Path -LiteralPath $db)) {
    return (@{ st = 'error'; err = 'нет файла базы уведомлений Windows'; new = @(); gone = @() } | ConvertTo-Json -Compress -Depth 5)
  }
  $wal = $db + '-wal'
  $sig = ''
  try {
    $fi = Get-Item -LiteralPath $db
    $sig = "$($fi.Length)|$($fi.LastWriteTimeUtc.Ticks)"
    if (Test-Path -LiteralPath $wal) { $fw = Get-Item -LiteralPath $wal; $sig += "|$($fw.Length)|$($fw.LastWriteTimeUtc.Ticks)" }
  } catch {}
  if ($sig -ne '' -and $sig -eq $script:dbSig -and -not $script:dbFirst) {
    return (@{ st = 'allowed'; err = ''; src = 'db'; new = @(); gone = @() } | ConvertTo-Json -Compress -Depth 5)
  }
  $tmp = Join-Path $env:TEMP 'nexora-wpn'
  try {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    $c = Join-Path $tmp 'wpn.db'
    Copy-Shared $db $c
    foreach ($ext in @('-wal', '-shm')) {
      if (Test-Path -LiteralPath ($db + $ext)) { try { Copy-Shared ($db + $ext) ($c + $ext) } catch {} }
    }
  } catch {
    return (@{ st = 'error'; err = 'не удалось прочитать базу уведомлений: ' + [string]$_.Exception.Message; new = @(); gone = @() } | ConvertTo-Json -Compress -Depth 5)
  }
  $h = [IntPtr]::Zero
  $new = New-Object System.Collections.ArrayList
  $now = @{}
  try {
    if ([NxSql]::sqlite3_open16($c, [ref]$h) -ne 0) { throw 'sqlite open' }
    $st = [IntPtr]::Zero
    $q = "SELECT n.Id, n.Payload, IFNULL(h.PrimaryId,'') FROM Notification n LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId WHERE n.Type = 'toast' ORDER BY n.Id DESC LIMIT 80"
    if ([NxSql]::sqlite3_prepare16_v2($h, $q, -1, [ref]$st, [IntPtr]::Zero) -ne 0) { throw 'sqlite prepare' }
    while ([NxSql]::sqlite3_step($st) -eq 100) {
      $id = 'db' + [string][NxSql]::sqlite3_column_int64($st, 0)
      $bytes = [NxSql]::Blob($st, 1)
      $pid2 = [NxSql]::Text($st, 2)
      $kind = ''
      $hay = $pid2.ToLower()
      if ($hay -match 'discord') { $kind = 'discord' } elseif ($hay -match 'telegram') { $kind = 'telegram' }
      if (-not $kind) { continue }
      $now[$id] = $true
      if ($script:dbSeen.ContainsKey($id)) { continue }
      $script:dbSeen[$id] = $true
      if ($script:dbFirst) { continue }
      $xml = ''
      if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { $xml = [System.Text.Encoding]::Unicode.GetString($bytes) }
      else { $xml = [System.Text.Encoding]::UTF8.GetString($bytes) }
      $xml = $xml.Trim([char]0xFEFF, [char]0).Trim()
      $texts = @()
      try {
        $d = New-Object System.Xml.XmlDocument
        $d.LoadXml($xml)
        foreach ($t in $d.SelectNodes('//text')) { $texts += [string]$t.InnerText }
      } catch {}
      $title = if ($texts.Count -gt 0) { $texts[0] } else { '' }
      $body = if ($texts.Count -gt 1) { ($texts[1..($texts.Count - 1)] -join "`n") } else { '' }
      [void]$new.Add(@{ id = $id; kind = $kind; app = $pid2; title = $title; body = $body; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() })
    }
    [void][NxSql]::sqlite3_finalize($st)
  } catch {
    if ($h -ne [IntPtr]::Zero) { [void][NxSql]::sqlite3_close($h) }
    return (@{ st = 'error'; err = 'чтение базы уведомлений: ' + [string]$_.Exception.Message; new = @(); gone = @() } | ConvertTo-Json -Compress -Depth 5)
  }
  if ($h -ne [IntPtr]::Zero) { [void][NxSql]::sqlite3_close($h) }
  $script:dbFirst = $false
  $script:dbSig = $sig
  $gone = @()
  foreach ($k in @($script:dbAlive.Keys)) { if (-not $now.ContainsKey($k)) { $gone += $k } }
  $script:dbAlive = $now
  if ($script:dbSeen.Count -gt 500) { $script:dbSeen = @{}; foreach ($k in $now.Keys) { $script:dbSeen[$k] = $true } }
  return (@{ st = 'allowed'; err = ''; src = 'db'; new = @($new); gone = @($gone) } | ConvertTo-Json -Compress -Depth 6)
}
$script:listener = $null
$script:access = 'unknown'
$script:seen = @{}       # id -> true (уже отдавали)
$script:alive = @{}      # id на прошлом опросе
$script:first = $true
function Init-Listener {
  if (-not $script:ok) { return }
  try {
    $script:listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
    $st = Await ($script:listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus])
    $script:access = if ($null -eq $st) { 'error' } else { ([string]$st).ToLower() }
  } catch { $script:access = 'error'; $script:err = [string]$_.Exception.Message }
}
function Get-Poll {
  if ($script:mode -eq 'db') { return (Get-PollDb) }
  if ($null -eq $script:listener -or $script:access -ne 'allowed') {
    if ($script:ok) { Init-Listener }
  }
  if ($script:access -ne 'allowed') {
    # у powershell.exe нет package identity: Windows обычно отвечает denied/error. Читаем базу уведомлений напрямую.
    $script:mode = 'db'
    return (Get-PollDb)
  }
  $list = Await ($script:listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]])
  if ($null -eq $list) {
    return (@{ st = 'error'; err = 'нет ответа от системы уведомлений'; new = @(); gone = @() } | ConvertTo-Json -Compress -Depth 5)
  }
  $new = New-Object System.Collections.ArrayList
  $now = @{}
  foreach ($n in $list) {
    $id = [string]$n.Id
    $now[$id] = $true
    if ($script:seen.ContainsKey($id)) { continue }
    $script:seen[$id] = $true
    # уведомления, которые уже висели в центре действий при запуске, не показываем
    if ($script:first) { continue }
    try {
      $app = ''
      try { $app = [string]$n.AppInfo.DisplayInfo.DisplayName } catch {}
      $aumid = ''
      try { $aumid = [string]$n.AppInfo.AppUserModelId } catch {}
      $texts = @()
      try {
        $b = $n.Notification.Visual.GetBinding([Windows.UI.Notifications.KnownNotificationBindings]::ToastGeneric)
        if ($null -ne $b) { foreach ($t in $b.GetTextElements()) { $texts += [string]$t.Text } }
      } catch {}
      $hay = ($app + ' ' + $aumid).ToLower()
      $kind = ''
      if ($hay -match 'discord') { $kind = 'discord' }
      elseif ($hay -match 'telegram') { $kind = 'telegram' }
      if (-not $kind) { continue }
      $title = if ($texts.Count -gt 0) { $texts[0] } else { '' }
      $body = if ($texts.Count -gt 1) { ($texts[1..($texts.Count - 1)] -join "`n") } else { '' }
      [void]$new.Add(@{ id = $id; kind = $kind; app = $app; title = $title; body = $body; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() })
    } catch {}
  }
  $script:first = $false
  $gone = @()
  foreach ($k in @($script:alive.Keys)) { if (-not $now.ContainsKey($k)) { $gone += $k } }
  $script:alive = $now
  # не даём словарю расти бесконечно
  if ($script:seen.Count -gt 500) { $script:seen = @{}; foreach ($k in $now.Keys) { $script:seen[$k] = $true } }
  return (@{ st = 'allowed'; err = ''; new = @($new); gone = @($gone) } | ConvertTo-Json -Compress -Depth 6)
}
function Find-Discord {
  $p = Get-Process -Name 'Discord', 'DiscordPTB', 'DiscordCanary' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
  return $p
}
function Discord-Act([string]$what) {
  $prev = [NxWin]::GetForegroundWindow()
  # discord:// будит уже запущенный Discord и выводит его окно из трея
  try { Start-Process 'discord://-/channels/@me' } catch {}
  $p = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 150
    $p = Find-Discord
    if ($null -ne $p) { break }
  }
  if ($null -eq $p) { return 'нет окна Discord' }
  $h = $p.MainWindowHandle
  if ([NxWin]::IsIconic($h)) { [void][NxWin]::ShowWindow($h, 9) }
  [void][NxWin]::SetForegroundWindow($h)
  try { (New-Object -ComObject WScript.Shell).AppActivate([int]$p.Id) | Out-Null } catch {}
  Start-Sleep -Milliseconds 350
  if ($what -eq 'accept') { [System.Windows.Forms.SendKeys]::SendWait('^{ENTER}') }
  else {
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 250
    if ($prev -ne [IntPtr]::Zero -and $prev -ne $h) { [void][NxWin]::SetForegroundWindow($prev) }
  }
  return 'ok'
}
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $p = $line.Trim().Split(' ')
    if ($p[0] -eq 'discord' -and $p.Length -gt 1) {
      $r = Discord-Act $p[1]
      [Console]::Out.WriteLine('discord ' + $r)
      continue
    }
    [Console]::Out.WriteLine((Get-Poll))
  } catch {
    [Console]::Out.WriteLine((@{ st = 'error'; err = [string]$_.Exception.Message; new = @(); gone = @() } | ConvertTo-Json -Compress))
  }
}
