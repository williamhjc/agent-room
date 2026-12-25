# Agent Room —— Windows 升级：备份 → 替换代码 → 重启服务 → 健康检查
#
# 用法（管理员 PowerShell，在已 git pull 的仓库根目录执行）：
#   powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1
#
# 回滚：把 C:\ProgramData\AgentRoom\backup\app-<时间> 里的 server、public、agent 复制回 app\，再重启 AgentRoom-App
# 备份不含上传的附件（data\uploads），只保留最近 3 份；磁盘剩余不到 1GB 时不升级
param([string]$Root = 'C:\ProgramData\AgentRoom', [int]$Port = 8787)
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$app = Join-Path $Root 'app'
if (-not (Test-Path "$app\Start-App.ps1")) { throw "没有找到已部署的服务：$app（首次部署请用 install.ps1）" }

$bk = Join-Path $Root ("backup\app-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
# 备份：代码 + 数据（项目、聊天记录、回收站），不含上传的附件 uploads——附件升级时不会被改动，每次都复制一遍会把磁盘撑满
$free = (Get-PSDrive ($Root.Substring(0, 1))).Free
if ($free -lt 1GB) { throw "磁盘剩余空间不足 1GB（现在 $([math]::Round($free / 1MB)) MB），先清理再升级。旧备份在 $Root\backup" }
Write-Host "==> 备份到 $bk（不含附件）" -ForegroundColor Cyan
New-Item -ItemType Directory -Force $bk | Out-Null
foreach ($d in 'server', 'public', 'agent') { if (Test-Path "$app\$d") { Copy-Item "$app\$d" "$bk\$d" -Recurse -Force } }
if (Test-Path "$app\data") {
  New-Item -ItemType Directory -Force "$bk\data" | Out-Null
  Get-ChildItem "$app\data" -Force | Where-Object { $_.Name -ne 'uploads' } | ForEach-Object { Copy-Item $_.FullName "$bk\data\$($_.Name)" -Recurse -Force }
}
Copy-Item "$app\package.json" $bk -Force
# 只留最近 3 份备份
Get-ChildItem (Join-Path $Root 'backup') -Directory -Filter 'app-*' | Sort-Object Name -Descending | Select-Object -Skip 3 | ForEach-Object {
  Write-Host "    删除旧备份 $($_.Name)" -ForegroundColor DarkGray
  Remove-Item $_.FullName -Recurse -Force
}

Write-Host '==> 替换代码' -ForegroundColor Cyan
$depsChanged = (Get-FileHash (Join-Path $Source 'package-lock.json')).Hash -ne (Get-FileHash "$app\package-lock.json" -ErrorAction SilentlyContinue).Hash
foreach ($d in 'server', 'public', 'agent') {
  Remove-Item "$app\$d" -Recurse -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $Source $d) "$app\$d" -Recurse -Force
}
Copy-Item (Join-Path $Source 'package.json'), (Join-Path $Source 'package-lock.json') $app -Force
if ($depsChanged) {
  Write-Host '==> 依赖有变化，重新安装' -ForegroundColor Cyan
  Push-Location $app; & npm.cmd ci --omit=dev --no-audit --no-fund | Out-Null; Pop-Location
}

Write-Host '==> 重启服务（agent 连接器会自动重连）' -ForegroundColor Cyan
Stop-ScheduledTask -TaskName AgentRoom-App
Start-Sleep -Seconds 2
# 万一旧进程没退出，按端口结束它
Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName AgentRoom-App
$ok = $false
for ($i = 0; $i -lt 20 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  try { Invoke-WebRequest "http://127.0.0.1:$Port/healthz" -UseBasicParsing -TimeoutSec 3 | Out-Null; $ok = $true } catch {}
}
Write-Host '==> 看门狗（服务卡死时自动重启）' -ForegroundColor Cyan
$wd = Join-Path $Root 'watchdog.ps1'
Copy-Item (Join-Path $PSScriptRoot 'watchdog.ps1') $wd -Force
if (-not (Get-ScheduledTask -TaskName AgentRoom-Watchdog -ErrorAction SilentlyContinue)) {
  $wdAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$wd`" -Port $Port -Root `"$Root`""
  $wdTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $wdSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName AgentRoom-Watchdog -Action $wdAction -Trigger $wdTrigger -Settings $wdSettings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  Write-Host '    已注册计划任务 AgentRoom-Watchdog（每分钟检查一次）' -ForegroundColor DarkGray
}
if ($ok) {
  Write-Host '升级完成，服务正常。浏览器按 Ctrl+F5 刷新。' -ForegroundColor Green
} else {
  Write-Host "服务未响应！查看 $app\app-logs\stderr.log，必要时从 $bk 回滚" -ForegroundColor Red
  exit 1
}
