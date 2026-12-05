$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

# ISL_COMP: zapret | tg ; ISL_FORCE=1 скачать даже если версия та же ; ISL_CHECK=1 только проверить
$comp = [string]$env:ISL_COMP
$force = ($env:ISL_FORCE -eq '1')
$checkOnly = ($env:ISL_CHECK -eq '1')

function Out-Json($o) { $o | ConvertTo-Json -Compress -Depth 4 }

$tmp = $null
try {
  if ($comp -eq 'zapret') { $repo = 'Flowseal/zapret-discord-youtube'; $sub = 'zapret' }
  elseif ($comp -eq 'tg') { $repo = 'Flowseal/tg-ws-proxy'; $sub = 'tgproxy' }
  else { throw 'неизвестный компонент' }

  $root = Join-Path $env:APPDATA ('Nexora\' + $sub)
  $verFile = Join-Path $root 'version.txt'
  $hdr = @{ 'User-Agent' = 'Nexora'; 'Accept' = 'application/vnd.github+json' }

  $rel = Invoke-RestMethod -Uri ("https://api.github.com/repos/$repo/releases/latest") -Headers $hdr -TimeoutSec 25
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
    # берём zip-архивы релиза; сначала самый похожий на сам набор, остальные — запасные
    $zips = @($rel.assets | Where-Object { $_.name -like '*.zip' } |
      Sort-Object @{ Expression = { if ($_.name -match 'zapret|discord|youtube') { 0 } else { 1 } } })
    $asset = $zips | Select-Object -First 1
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
    # остановить winws из нашей папки (чужой отдельный zapret не трогаем) и драйвер, чтобы файлы не были заняты
    Get-Process -Name winws -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } |
      Stop-Process -Force -ErrorAction SilentlyContinue
    # драйвер WinDivert общий для системы: останавливаем его, только если нет чужого winws (или его путь не удалось определить)
    $foreign = @(Get-Process -Name winws -ErrorAction SilentlyContinue |
      Where-Object { -not $_.Path -or -not $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) })
    if ($foreign.Count -eq 0) { & sc.exe stop WinDivert 2>$null | Out-Null }
    Start-Sleep -Milliseconds 400

    # проверяем, что winws.exe вообще есть внутри архива (иначе это не тот zip)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $inZip = $false
    $zr = [System.IO.Compression.ZipFile]::OpenRead($file)
    try { $inZ
