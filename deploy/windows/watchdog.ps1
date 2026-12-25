# Agent Room —— 看门狗：由计划任务 AgentRoom-Watchdog 每分钟运行一次（SYSTEM 身份）
#
# 服务进程卡死时（例如整机内存被别的进程吃光、被换到页面文件里一动不动）进程并没有退出，Start-App 的自动重启管不到。
# 这里每分钟访问一次 /healthz：连续 3 次（约 3 分钟）没响应，就结束卡死的服务进程，Start-App 会在 5 秒后重新拉起；
# 再等 40 秒还不行（Start-App 自己也卡住了），就把整个 AgentRoom-App 计划任务停掉重开。日志：app-logs\watchdog.log
param([int]$Port = 8787, [string]$Root = 'C:\ProgramData\AgentRoom', [int]$Fails = 3, [string]$Task = 'AgentRoom-App')
$ErrorActionPreference = 'Continue'
$logDir = Join-Path $Root 'app-logs'
$state = Join-Path $logDir 'watchdog.state'
$log = Join-Path $logDir 'watchdog.log'
function Write-Log($msg) { Add-Content -LiteralPath $log -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg" -Encoding UTF8 }
function Test-Health {
  try { return (Invoke-WebRequest "http://127.0.0.1:$Port/healthz" -UseBasicParsing -TimeoutSec 20).StatusCode -eq 200 } catch { return $false }
}

if (Test-Health) {
  if (Test-Path $state) { Remove-Item $state -Force; Write-Log '服务恢复正常' }
  exit 0
}
$n = 1
if (Test-Path $state) { $n = [int](Get-Content $state -Raw) + 1 }
Set-Content -LiteralPath $state -Value $n
Write-Log "服务没响应（连续第 $n 次）"
if ($n -lt $Fails) { exit 0 }

$free = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 2)
$top = Get-Process | Sort-Object PrivateMemorySize64 -Descending | Select-Object -First 3 | ForEach-Object { "$($_.ProcessName)($($_.Id)) $([math]::Round($_.PrivateMemorySize64 / 1MB)) MB" }
Write-Log "连续 $n 次没响应，重启服务。可用物理内存 $free GB；占内存最多：$($top -join '、')"
$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($l in $listeners) {
  Write-Log "结束卡死的服务进程 $($l.OwningProcess)，等 Start-App 自动重新拉起"
  Stop-Process -Id $l.OwningProcess -Force -ErrorAction SilentlyContinue
}
$ok = $false
for ($i = 0; $i -lt 8 -and -not $ok; $i++) { Start-Sleep -Seconds 5; $ok = Test-Health }
if (-not $ok) {
  # Start-App 也没把服务拉起来（自己卡住了，或者计划任务没在运行）：整个任务停掉重开
  Write-Log "服务没被自动拉起，重启计划任务 $Task"
  Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 8 -and -not $ok; $i++) { Start-Sleep -Seconds 5; $ok = Test-Health }
}
Write-Log $(if ($ok) { '服务已恢复' } else { '服务仍未恢复，下一分钟继续检查' })
if ($ok) { Remove-Item $state -Force -ErrorAction SilentlyContinue }
