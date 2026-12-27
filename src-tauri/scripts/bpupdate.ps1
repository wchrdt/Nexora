$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

# ISL_COMP: zapret | tg ; ISL_FORCE=1 скачать даже если версия та же ; ISL_CHECK=1 только проверить
$comp = [string]$env:ISL_COMP
$force = ($env:ISL_FORCE -eq '1')
$checkOnly = ($env:ISL_CHECK -eq '1')

function Out-Json($o) { $o | ConvertTo-Json -Compress -Depth 4 }

# Версия zapret закреплена: начиная с 2.0.0 набор перешёл на winws2.exe и другой формат стратегий, Nexora их не понимает.
# Та же версия и сумма указаны в .github/workflows/release.yml.
$zapretTag = '1.10.4'
$zapretSha = '291af673bd0238506f9548e0e94ca0abf244000f4c9a06960544fb01c5f97b34'

$tmp = $null
try {
  if ($comp -eq 'zapret') { $repo = 'Flowseal/zapret-discord-youtube'; $sub = 'zapret' }
  elseif ($comp -eq 'tg') { $repo = 'Flowseal/tg-ws-proxy'; $sub = 'tgproxy' }
  else { throw 'неизвестный компонент' }

  $root = Join-Path $env:APPDATA ('Nexora\' + $sub)
  $verFile = Join-Path $root 'version.txt'
  $hdr = @{ 'User-Agent' = 'Nexora'; 'Accept' = 'application/vnd.github+json' }

  if ($comp -eq 'zapret') {
    $zipName = "zapret-discord-youtube-$zapretTag.zip"
    $rel = [pscustomobject]@{ tag_name = $zapretTag; assets = @([pscustomobject]@{
      name = $zipName; digest = "sha256:$zapretSha"
      browser_download_url = "https://github.com/$repo/releases/download/$zapretTag/$zipName" }) }
  } else {
    $rel = Invoke-RestMethod -Uri ("https://api.github.com/repos/$repo/releases/latest") -Headers $hdr -TimeoutSec 25
  }
  $tag = [string]$rel.tag_name
  $cur = ''
  if (Test-Path $verFile) { $cur = ([string](Get-Content $verFile -Raw)).Trim() }

  if (-not $force -and $cur -eq $tag) {
    Out-Json @{ ok = $true; updated = $false; version = $tag; current = $cur }
    exit 0
  }
  if ($checkOnly) {
    Out-Json @{ ok = $true; updated = $false; available = ($cur -ne $tag); version = $tag; current = $cur }
    exit 0
  }

  if ($comp -eq 'zapret') {
    $asset = $rel.assets | Select-Object -First 1
  } else {
    $asset = $rel.assets | Where-Object { $_.name -eq 'TgWsProxy_windows.exe' } | Select-Object -First 1
  }
  if ($null -eq $asset) { throw 'в релизе нет нужного файла' }

  $tmp = Join-Path $env:TEMP ('nexora-' + $comp + '-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  $file = Join-Path $tmp ([string]$asset.name)
  Invoke-WebRequest -Uri ([string]$asset.browser_download_url) -OutFile $file -UseBasicParsing -TimeoutSec 300 -Headers @{ 'User-Agent' = 'Nexora' }

  # проверка SHA-256, если GitHub отдаёт хэш файла
  $verified = $false
  $digest = [string]$asset.digest
  if ($digest -match '^sha256:(.+)$') {
    $want = $Matches[1].Trim()
    $have = (Get-FileHash -Path $file -Algorithm SHA256).Hash
    if ($have -ne $want) { throw 'контрольная сумма не совпала, файл не установлен' }
    $verified = $true
  }

  if ($comp -eq 'zapret') {
    # проверяем, что winws.exe вообще есть внутри архива (иначе это не тот zip)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $inZip = $false
    $zr = [System.IO.Compression.ZipFile]::OpenRead($file)
    try { $inZip = @($zr.Entries | Where-Object { $_.FullName -match '(^|[\\/])bin[\\/]winws\.exe$' }).Count -gt 0 }
    finally { $zr.Dispose() }
    if (-not $inZip) { throw 'в архиве релиза нет bin\winws.exe, набор не обновлён' }

    # распаковываем во временную папку; корень набора - папка, внутри которой лежит bin\winws.exe
    $unpack = Join-Path $tmp 'unpack'
    [System.IO.Compression.ZipFile]::ExtractToDirectory($file, $unpack)
    $winws = Get-ChildItem -LiteralPath $unpack -Recurse -Filter 'winws.exe' |
      Where-Object { $_.Directory.Name -eq 'bin' } | Select-Object -First 1
    if ($null -eq $winws) { throw 'после распаковки нет winws.exe (возможно, его удалил антивирус)' }

    # новый набор собираем рядом со старым и подменяем переименованием: при сбое остаётся старый
    $new = $root + '.new'
    $old = $root + '.old'
    foreach ($d in $new, $old) {
      if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force }
    }
    New-Item -ItemType Directory -Path $new -Force | Out-Null
    Get-ChildItem -LiteralPath $winws.Directory.Parent.FullName -Force |
      Copy-Item -Destination $new -Recurse -Force

    # свои списки пользователя (list-*-user.txt, ipset-*-user.txt) переносим в новый набор
    $oldLists = Join-Path $root 'lists'
    if (Test-Path -LiteralPath $oldLists) {
      $newLists = Join-Path $new 'lists'
      New-Item -ItemType Directory -Path $newLists -Force | Out-Null
      Get-ChildItem -LiteralPath $oldLists -Filter '*-user.txt' | Copy-Item -Destination $newLists -Force
    }
    if (-not (Test-Path -LiteralPath (Join-Path $new 'bin\winws.exe'))) {
      throw 'winws.exe не скопировался (возможно, его удалил антивирус)'
    }
    [IO.File]::WriteAllText((Join-Path $new 'version.txt'), $tag)

    # всё проверено и собрано: только теперь останавливаем обход, чтобы при ошибке выше он продолжал работать
    # остановить winws из нашей папки (чужой отдельный zapret не трогаем) и драйвер, чтобы файлы не были заняты
    Get-Process -Name winws -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } |
      Stop-Process -Force -ErrorAction SilentlyContinue
    # драйвер WinDivert общий для системы: останавливаем его, только если нет чужого winws (или его путь не удалось определить)
    $foreign = @(Get-Process -Name winws -ErrorAction SilentlyContinue |
      Where-Object { -not $_.Path -or -not $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) })
    if ($foreign.Count -eq 0) { & sc.exe stop WinDivert 2>$null | Out-Null }
    Start-Sleep -Milliseconds 400

    if (Test-Path -LiteralPath $root) { [IO.Directory]::Move($root, $old) }
    try { [IO.Directory]::Move($new, $root) }
    catch {
      if (Test-Path -LiteralPath $old) { [IO.Directory]::Move($old, $root) }
      throw
    }
    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
  } else {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    $exe = Join-Path $root 'TgWsProxy_windows.exe'
    $staged = $exe + '.new'
    Copy-Item -LiteralPath $file -Destination $staged -Force
    # гасим только свой прокси (по полному пути), чтобы освободить файл
    Get-Process -Name 'TgWsProxy_windows' -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -eq $exe } |
      Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    Move-Item -LiteralPath $staged -Destination $exe -Force
    [IO.File]::WriteAllText($verFile, $tag)
  }

  Out-Json @{ ok = $true; updated = $true; version = $tag; current = $cur; verified = $verified }
} catch {
  Out-Json @{ ok = $false; err = [string]$_.Exception.Message }
} finally {
  foreach ($left in $new, $staged, $tmp) {
    if ($left -and (Test-Path -LiteralPath $left)) { Remove-Item -LiteralPath $left -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
