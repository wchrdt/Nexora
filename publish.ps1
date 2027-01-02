# Одной кнопкой: залить эту папку на GitHub и выпустить обновление приложения
$repo = 'https://github.com/wchrdt/Nexora.git'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Set-Location -LiteralPath $PSScriptRoot
function Stop-With($msg) { Write-Host "`n$msg" -ForegroundColor Red; exit 1 }
function Git-Ok { & git @args; if ($LASTEXITCODE -ne 0) { Stop-With "Команда git $($args -join ' ') не выполнилась (текст ошибки выше)." } }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Stop-With 'Сначала установите Git: https://git-scm.com/download/win (настройки по умолчанию), потом запустите PUBLISH.bat снова.'
}
if (-not (Test-Path .git)) { Git-Ok init -q }
if (-not (git remote | Select-String -Quiet '^origin$')) { Git-Ok remote add origin $repo }
Git-Ok config core.autocrlf false
Git-Ok config core.quotepath false
if (-not (git config user.name)) { Git-Ok config user.name 'wchrdt' }
if (-not (git config user.email)) { Git-Ok config user.email 'wchrdt@users.noreply.github.com' }

Write-Host 'Смотрю, что сейчас на GitHub...'
Git-Ok fetch -q --tags origin
$head = git ls-remote --symref origin HEAD | Select-String 'refs/heads/(\S+)' | Select-Object -First 1
$branch = if ($head) { $head.Matches[0].Groups[1].Value } else { 'main' }
# история берётся с GitHub, файлы в папке не трогаются
Git-Ok symbolic-ref HEAD "refs/heads/$branch"
Git-Ok reset -q "origin/$branch"
Git-Ok add -A

$big = git diff --cached --name-only --diff-filter=AM | Where-Object { (Test-Path -LiteralPath $_) -and (Get-Item -LiteralPath $_ -Force).Length -gt 95MB }
if ($big) { Stop-With "Эти файлы слишком большие для GitHub:`n$($big -join "`n")" }
$changes = @(git diff --cached --name-status)
if (-not $changes.Count -and (git tag --points-at HEAD)) { Write-Host 'Всё уже на GitHub, отправлять нечего.'; exit 0 }

$confPath = Join-Path $PSScriptRoot 'src-tauri/tauri.conf.json'
$m = [regex]::Match([IO.File]::ReadAllText($confPath), '"version"\s*:\s*"(\d+\.\d+\.\d+)"')
if (-not $m.Success) { Stop-With 'Не нашёл версию в tauri.conf.json' }
$local = [version]$m.Groups[1].Value
$last = git tag -l 'v*' | Where-Object { $_ -match '^v\d+\.\d+\.\d+$' } | ForEach-Object { [version]$_.Substring(1) } | Sort-Object | Select-Object -Last 1
$new = if (-not $last -or $local -gt $last) { $local } else { [version]"$($last.Major).$($last.Minor).$($last.Build + 1)" }
$ver = $new.ToString()

Write-Host "`nИзменения (A - новый, M - изменён, D - удалён):"
$changes | ForEach-Object { Write-Host "  $_" }
if ($changes -match '^D') {
  Write-Host "`nФайлы с буквой D пропадут на GitHub: их нет в этой папке." -ForegroundColor Yellow
  if ((Read-Host 'Продолжить? (y/n)') -notmatch '^(y|yes|д|да)$') { exit 0 }
}
$note = (Read-Host "`nВерсия $ver. Что изменилось (можно просто Enter)") -replace '"', "'"

function Set-Version($file, $pattern) {
  $path = Join-Path $PSScriptRoot $file
  $text = [IO.File]::ReadAllText($path)
  [IO.File]::WriteAllText($path, ([regex]$pattern).Replace($text, "`${1}$ver`${2}", 1))
}
Set-Version 'src-tauri/tauri.conf.json' '("version"\s*:\s*")[^"]+(")'
Set-Version 'src-tauri/Cargo.toml' '(?m)(^version\s*=\s*")[^"]+(")'
Set-Version 'src-tauri/Cargo.lock' '(name = "nexora"\r?\nversion = ")[^"]+(")'

$msg = "v$ver"; if ($note) { $msg += ": $note" }
Git-Ok add -A
Git-Ok commit -q --allow-empty -m $msg
Git-Ok tag "v$ver"
git push --atomic origin "HEAD:refs/heads/$branch" "refs/tags/v$ver"
if ($LASTEXITCODE -ne 0) { git tag -d "v$ver" | Out-Null; Stop-With 'GitHub не принял отправку. Проверьте вход в аккаунт и запустите ещё раз.' }

Write-Host "`nГотово: v$ver на GitHub. Когда сборка в Actions станет зелёной, нажмите в Nexora «Проверить обновления»." -ForegroundColor Green
if ($env:OS -eq 'Windows_NT') { Start-Process ($repo -replace '\.git$', '/actions') }
