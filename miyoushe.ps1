# ============================================================
#  miyoushe.ps1 — 米游社自动签到 · PowerShell 入口层
#
#  调用链：miyoushe.bat → 本脚本 → miyoushe.js（Node.js CLI）
#
#  运行模式判定（按优先级）：
#    1. --menu / -m            强制交互菜单（测试或特殊场景用）
#    2. 首参 diag / --diag     结构化诊断模式：无 Node 时输出 node_missing（含安装命令），
#       有 Node 时调用 miyoushe.js diag（加 --json 输出结构化 JSON）。
#    3. 首参 auto / --auto     自动模式：跳过登录，直接签到
#    4. 环境变量 MIYOUSH_AUTO（或别名 MIYOUSHI_AUTO，与其余 MIYOUSHI_* 命名一致）  自动模式
#    5. 无参数 + 非交互终端    自动模式（计划任务等无人值守场景；
#       带参数的调用不会误判，仍走透传）
#    6. 无参数 + 交互终端      手动模式：菜单选择 C=签到 / L=登录 / D=诊断 /
#       E=清除所有登录信息 / Q=退出
#       （菜单曾为「签到/登录/诊断/退出」四选一，后新增 E 选项，
#         现为「签到/登录/诊断/清除/退出」五选一。）
#       菜单 D 诊断额外执行「接口自检」：逐游戏探测签到端点可达性；
#       DS 签名配对是否失效以 checkin 实际结果为准（无凭据探测无法验证签名）；
#       仅部分端点不可达（action_required）时询问交互式修正（checkapi fix，
#       写入数据目录 overrides.json）；凭据损坏 / 网络故障按对应原因引导。
#    7. 其他参数               原样透传给 miyoushe.js CLI
#
#  Node.js 检测：
#    · 先查 PATH；找不到时回退探测常见安装目录（Program Files /
#      LocalAppData / chocolatey / nvm / scoop / volta /
#      WorkBuddy 内置运行时），兼容「已安装但不在当前会话 PATH」
#      的场景（如资源管理器环境未刷新、便携版安装等）。
#    · 彻底缺失时：交互执行 → 中文错误提示 + 询问是否用 winget
#      自动安装（安装成功后自动重新定位并继续，无需重开终端）；
#      自动/非交互执行 → 仅报错退出（不会无人值守装软件）。
#
#  注意：本文件必须保存为 UTF-8（带 BOM）+ CRLF 换行。
#  若保存为无 BOM 的 UTF-8，Windows PowerShell 5.1 会按 ANSI(GBK)
#  解析脚本，导致中文乱码甚至语法错误。
# ============================================================

$ErrorActionPreference = 'Continue'

$scriptDir = $PSScriptRoot
$jsPath    = Join-Path $scriptDir 'miyoushe.js'
$script:NodeExitCode = 0

# 结构化诊断（供 Harness / Agent 类自动工具在脚本开头调用一次即可判断缺什么）：
# 输出固定字段 status(ok|action_required|error) / reason / next_action / detail。
# 用法：miyoushe.bat diag          简短中文诊断（人读/转发）
#       miyoushe.bat diag --json   JSON 结构化诊断
# 无 Node 时输出 node_missing 状态（含安装命令），有 Node 时调用 miyoushe.js diag。
function Show-Diag {
    param([switch]$AsJson)
    if ($null -eq $script:NodeExe) {
        if ($AsJson) {
            $obj = [ordered]@{
                ok           = $false
                status       = 'node_missing'
                reason       = '未检测到 Node.js，本工具无法运行'
                next_action  = '安装 Node.js LTS（winget install -e --id OpenJS.NodeJS.LTS）后重试'
                detail       = '已探测 PATH 及常见安装目录（Program Files / LocalAppData / chocolatey / nvm / scoop / volta / WorkBuddy 内置运行时），均未找到 node.exe'
                data_dir     = ''
                account_count = 0
                has_pending_login = $false
                node_version = $null
                accounts_file = ''
                tool         = 'miyoushe-checkin'
            }
            $obj | ConvertTo-Json -Depth 3
        }
        else {
            Write-Host '[诊断] 状态：node_missing（缺 Node.js）'
            Write-Host '原因：未检测到 Node.js，本工具无法运行'
            Write-Host '下一步：安装 Node.js LTS（winget install -e --id OpenJS.NodeJS.LTS）后重试'
            Write-Host '说明：已探测 PATH 及常见安装目录，均未找到 node.exe'
        }
        return
    }
    $diagArgs = @('diag')
    if ($AsJson) { $diagArgs += '--json' }
    Invoke-Miyoushe $diagArgs
}

# 让控制台以 UTF-8 输出（Node.js 输出为 UTF-8；避免 GBK 控制台下中文乱码）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- 基础函数 ----------

function Pause-Message {
    param([string]$Hint = '按任意键退出...')
    Write-Host $Hint
    Write-Host ''
    try { $null = [Console]::Read() } catch { $null = Read-Host '' }
}

# 注意：本函数不通过输出流返回退出码（否则调用方用 $x = ... 赋值时
# 会把 node 的输出一并吞掉）；退出码经 $script:NodeExitCode 传递。
# node 的路径经 $script:NodeExe 传入（可能是回退探测到的全路径）。
function Invoke-Miyoushe {
    param([string[]]$Arguments = @())
    & $script:NodeExe $jsPath @Arguments
    $script:NodeExitCode = $LASTEXITCODE
}

# 清除所有登录信息（交互式）：
#   1. 二次确认（Y=确认清除 / N=放弃），避免误删凭据
#   2. 确认后先调 login abort 中止可能进行中的登录并清理二维码，
#      再调 login logout（不带 uid = 清空全部账号凭据）
#   3. 无论成败都返回 $true —— 调用方据此回到主菜单继续询问，
#      不因清除失败而踢回流程起点
function Invoke-ClearAllCredentials {
    Write-Host ''
    Write-Host '—— 清除所有登录信息 ——'
    Write-Host '将删除本地保存的全部已登录凭据（accounts.json 中的账号记录、'
    Write-Host '进行中的登录状态与二维码文件）。此操作不可撤销，需重新扫码登录。'
    Write-Host ''
    while ($true) {
        $confirm = Read-Host '确认清除吗？(Y=确认清除 / N=放弃并返回菜单)'
        $key = $confirm.Trim().ToUpper()
        if ($key -eq 'N' -or $key -eq '') {
            Write-Host '已放弃，未清除任何凭据。'
            return $true   # 回到主菜单
        }
        if ($key -eq 'Y') { break }
        Write-Host '  无效输入，请输入 Y（确认）或 N（放弃）。'
        Write-Host ''
    }

    # 先中止可能进行中的登录（清 pending + 二维码），再清空全部凭据
    Invoke-Miyoushe (@('login', 'abort'))
    Invoke-Miyoushe (@('login', 'logout'))

    Write-Host ''
    if ($script:NodeExitCode -eq 0) {
        Write-Host '✅ 已清除本地保存的全部登录信息。'
        Write-Host '   下次使用时需重新登录（[L] 扫码）。'
    } else {
        Write-Host '❌ 清除未完全完成（见上方提示）。可重新按 [E] 再试一次。'
    }
    return $true   # 回到主菜单
}

# 接口自检 + 交互式修正（菜单 D 诊断时调用）：
#   1. 先跑 checkapi 逐游戏探测签到端点可达性（DS 配对以 checkin 结果为准）
#   2. 仅 action_required（退出码 2，部分端点不可达，疑似接口变更/临时风控）时
#      询问用户是否修正；用户确认则调 checkapi fix（交互式改 APP_VERSION/DS_SALT）
#   3. error（退出码 1：凭据损坏 / 网络故障 / 签名失效等）按对应原因给出引导，
#      不询问修正（修复 M3：改签名配对对凭据损坏与网络故障无效）
#   4. 无论是否修正都返回 $true —— 调用方据此回到主菜单继续询问
function Invoke-CheckApi {
    Write-Host ''
    Write-Host '—— 接口自检（探测签到端点可达性；DS 配对以 checkin 结果为准）——'
    Invoke-Miyoushe (@('checkapi'))
    if ($script:NodeExitCode -eq 0) {
        Write-Host '全部签到端点可达，无需修正。'
        Write-Host '注意：DS 签名配对是否失效以 checkin 实际结果为准（无凭据探测无法验证签名）。'
        return $true
    }
    # 修复 M3：按退出码区分引导（对齐 diag 约定：action_required=2 / error=1）
    if ($script:NodeExitCode -eq 2) {
        Write-Host ''
        Write-Host '部分签到端点不可达（疑似个别游戏接口变更或临时风控），可交互式修正接口参数。'
        $yn = Read-Host '是否立即修正？(y=修正 / n=跳过)'
        if ($yn.Trim().ToLower() -eq 'y') {
            Invoke-Miyoushe (@('checkapi', 'fix'))
            if ($script:NodeExitCode -eq 0) {
                Write-Host '✅ 接口参数已修正并保存（下次运行自动生效，无需改源码）。'
            } else {
                Write-Host '❌ 修正未成功，请手动确认 APP_VERSION / DS_SALT 是否配对正确。'
            }
        } else {
            Write-Host '已跳过修正。可稍后重新按 [D] 自检，或手动运行 checkapi fix。'
        }
    } else {
        Write-Host ''
        Write-Host '⚠️ 接口自检未通过（凭据异常 / 网络故障 / 签名失效等），请按上方提示处理：'
        Write-Host '  · 凭据文件异常 → 先运行 login logout 清空后重新登录（菜单 [L]）；'
        Write-Host '  · 网络错误（断网 / DNS / TLS / 代理）→ 先检查本机网络与代理设置；'
        Write-Host '  · 签名失效或端点变更 → 可手动运行 checkapi fix 修正接口参数。'
    }
    return $true   # 回到主菜单
}

# 终止后台轮询进程树（N-02/N-03）：先 taskkill /T /F 终止整棵进程树，
# 若仍未退出则回退 $Proc.Kill()；异常用 Write-Warning 记录而非静默吞掉。
function Stop-PollProcess {
    param($Proc)
    if ($null -eq $Proc -or $Proc.HasExited) { return }
    try {
        taskkill /PID $Proc.Id /T /F 2>&1 | Out-Null
    } catch {
        Write-Warning "taskkill 终止轮询进程失败：$($_.Exception.Message)"
    }
    if (-not $Proc.HasExited) {
        try { $Proc.Kill() } catch {
            Write-Warning "Kill 回退终止轮询进程失败：$($_.Exception.Message)"
        }
    }
}

function Show-NoNodeError {
    Write-Host ''
    Write-Host '============================================================'
    Write-Host ' [错误] 未检测到 Node.js。'
    Write-Host ' 本工具（米游社自动签到）需要 Node.js 18.14+ 才能运行。'
    Write-Host ' 已尝试：PATH 及常见安装目录（Program Files / LocalAppData /'
    Write-Host '   chocolatey / nvm / scoop / volta / WorkBuddy 内置运行时），'
    Write-Host '   均未找到 node.exe。'
    Write-Host '============================================================'
}

# 解析 node.exe 的完整路径（供 Invoke-Miyoushe 使用）：
#   1) PATH 中的 node（标准安装，优先）
#   2) 常见安装目录回退探测（应对 PATH 未刷新 / 非标准安装）
#   3) WorkBuddy 内置运行时（兜底；仅当本机装有 WorkBuddy 时可用）
function Resolve-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        "$env:ProgramFiles\nodejs\node.exe",
        "${env:ProgramFiles(x86)}\nodejs\node.exe",
        "$env:LOCALAPPDATA\Programs\nodejs\node.exe",
        "$env:ProgramData\chocolatey\bin\node.exe",
        "$env:APPDATA\nvm\node.exe",
        "$env:USERPROFILE\scoop\shims\node.exe",
        "$env:LOCALAPPDATA\Volta\bin\node.exe"
    )
    foreach ($cand in $candidates) {
        if (Test-Path $cand) { return $cand }
    }

    $wbVersions = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
    if (Test-Path $wbVersions) {
        $current = Join-Path $wbVersions 'current\node.exe'
        if (Test-Path $current) { return $current }
        $latest = Get-ChildItem $wbVersions -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path (Join-Path $_.FullName 'node.exe') } |
            Sort-Object Name -Descending |
            Select-Object -First 1
        if ($latest) { return (Join-Path $latest.FullName 'node.exe') }
    }
    return $null
}

# ---------- 模式判定 ----------

$isAutoArg     = ($args.Count -gt 0) -and ($args[0] -match '^(auto|--auto|-auto|/auto)$')
# 修复 L4：兼容别名——数据目录 / 版本 / 盐值覆盖均为 MIYOUSHI_* 命名，
# 自动模式开关同时接受 MIYOUSH_AUTO（旧名）与 MIYOUSHI_AUTO（一致命名），
# 避免自动化配置误写 MIYOUSHI_AUTO 时静默走错分支
$hasEnvAuto    = -not [string]::IsNullOrWhiteSpace("$env:MIYOUSH_AUTO$env:MIYOUSHI_AUTO")
$isInteractive = -not [Console]::IsInputRedirected
$forceMenu     = ($args.Count -gt 0) -and ($args[0] -match '^(--menu|-m|menu)$')
$wantDiag      = ($args.Count -gt 0) -and ($args[0] -match '^(diag|--diag|-diag)$')

if ($forceMenu) { $mode = 'menu' }
elseif ($wantDiag) { $mode = 'diag' }
elseif ($isAutoArg) { $mode = 'auto' }
elseif ($hasEnvAuto) { $mode = 'auto' }
elseif (-not $isInteractive -and $args.Count -eq 0) { $mode = 'auto' }
elseif ($args.Count -eq 0) { $mode = 'menu' }
else { $mode = 'passthrough' }

# ---------- Node.js 检测 ----------

$script:NodeExe = Resolve-NodeExe
if ($null -eq $script:NodeExe) {
    # 诊断模式：直接输出 node_missing 结构化诊断，不安装、不挂起（修复 D-01）
    if ($mode -eq 'diag') {
        $asJson = ($args.Count -gt 1) -and ($args[1] -match '^(--json|json)$')
        Show-Diag -AsJson:$asJson
        exit 1
    }
    Show-NoNodeError
    if ($mode -ne 'auto' -and $isInteractive) {
        $yn = Read-Host '是否由本脚本下载并安装 Node.js？(y=安装 / n=退出)'
        if ($yn.Trim().ToLower() -eq 'y') {
            if ($null -eq (Get-Command winget -ErrorAction SilentlyContinue)) {
                Write-Host ''
                Write-Host '未检测到 winget，无法自动安装。请手动安装 Node.js：https://nodejs.org/'
                Pause-Message
                exit 1
            }
            Write-Host ''
            Write-Host '正在通过 winget 安装 Node.js LTS（最新长期支持版）...'
            winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -ne 0) {
                Write-Host ''
                Write-Host 'winget 安装失败或不可用。请手动安装 Node.js：https://nodejs.org/'
                Pause-Message
                exit 1
            }
            # 安装成功后重新探测：新装位置不依赖 PATH 刷新，可直接继续运行
            $script:NodeExe = Resolve-NodeExe
            if ($null -eq $script:NodeExe) {
                Write-Host ''
                Write-Host 'Node.js 安装命令已完成，但当前会话仍未定位到 node.exe。'
                Write-Host '请关闭本窗口、重新打开终端再运行本脚本即可生效。'
                Pause-Message
                exit 0
            }
            Write-Host ''
            Write-Host '已定位到新安装的 Node.js，继续执行...'
        }
        else {
            Write-Host '已取消安装。'
            Write-Host '按任意键退出...'
            try { $null = [Console]::Read() } catch { }
            exit 1
        }
    }
    else {
        Write-Host ''
        Write-Host '当前为自动/非交互执行环境，不会在无人值守时安装软件。'
        Write-Host '请先安装 Node.js（https://nodejs.org/ 或：winget install OpenJS.NodeJS.LTS）后重新运行。'
        exit 1
    }
}

# ---------- 按模式执行 ----------

if ($mode -eq 'diag') {
    # 诊断模式：任何情况下都输出结构化结果（含缺 Node 场景），不安装、不挂起
    $asJson = ($args.Count -gt 1) -and ($args[1] -match '^(--json|json)$')
    Show-Diag -AsJson:$asJson
    exit $script:NodeExitCode
}

if ($mode -eq 'auto') {
    Write-Host '[自动模式] 跳过登录，直接对所有已登录账号签到。'
    $rest = @()
    if ($isAutoArg -and $args.Count -gt 1) { $rest = $args[1..($args.Count - 1)] }
    Invoke-Miyoushe (@('checkin') + $rest)
    # 先保存签到退出码，再输出诊断（Show-Diag 会覆盖 $script:NodeExitCode）
    $checkinExit = $script:NodeExitCode
    if ($checkinExit -ne 0) {
        Write-Host ''
        Write-Host '[诊断] 自动签到未完成，以下为下一步建议：'
        Show-Diag
    }
    exit $checkinExit
}

if ($mode -eq 'passthrough') {
    Invoke-Miyoushe (@($args))
    exit $script:NodeExitCode
}

# ---------- 手动模式：交互菜单 ----------

while ($true) {
    Write-Host ''
    Write-Host '  ============ 米游社自动签到 · 手动模式 ============'
    Write-Host '   [C] 立即签到 —— 跳过登录，逐账号逐游戏签到'
    Write-Host '   [L] 登录账号 —— 生成二维码，米游社 App 扫码'
    Write-Host '   [D] 诊断 —— 检查运行环境（Node.js / 登录状态）并给出下一步，附接口自检'
    Write-Host '   [E] 清除所有登录信息 —— 二次确认后删除本地保存的全部凭据'
    Write-Host '   [Q] 退出'
    Write-Host ''
    $choice = Read-Host '请输入 C / L / D / E / Q'
    $key = $choice.Trim().ToUpper()
    if ($key -eq 'C') {
        # 签到：捕获输出以判断「尚未登录」。未登录时 js 侧早退、不发起任何
        # 网络请求（无副作用）；此时提示后回到五选一菜单（而非按任意键退出）。
        # 其余结果（签到成功/失败）：显示完整输出并按原流程退出。
        $checkinOutput = & $script:NodeExe $jsPath 'checkin' 2>&1 | Out-String
        $script:NodeExitCode = $LASTEXITCODE
        if ($checkinOutput -match '尚未登录') {
            Write-Host ''
            Write-Host '⚠️ 尚未登录任何账号，无法签到。'
            Write-Host '   请按 [L] 用米游社 App 扫码登录，登录后再按 [C] 签到。'
            continue   # 回到五选一菜单
        }
        Write-Host $checkinOutput.TrimEnd()
        Pause-Message '签到流程结束。按任意键退出...'
        exit $script:NodeExitCode
    }
    elseif ($key -eq 'L') {
        Write-Host ''
        Write-Host '正在生成登录二维码...'
        Invoke-Miyoushe (@('login', 'qr'))
        if ($script:NodeExitCode -ne 0) {
            Pause-Message '二维码生成失败。按任意键退出...'
            exit $script:NodeExitCode
        }
        Write-Host ''
        Write-Host '请用米游社 App 扫描上方字符二维码。'
        Write-Host '  扫码确认后自动完成登录并清理二维码文件；'
        Write-Host '  最多等待 5 分钟，超时后二维码失效，可重新按 [L] 生成。'
        Write-Host ''

        # 并发：后台进程轮询扫码状态并把结果写入临时文件（Start-Process 直接重定向，
        # 保留 UTF-8 字节，修复 R-02 乱码）；前台轮询等待，避免阻塞在 Read-Host
        # （修复 F-03：扫码确认后自动回到菜单）。
        #   - 轮询进程退出（扫码确认/失败/超时）→ 自动打印结果并回到菜单，无需按键
        #   - 超时分支也终止轮询进程（修复 N-02：避免孤儿进程竞态）
        #   - 临时文件共享同一 GUID 前缀（修复 N-03：便于配对排查）
        $pollId = [guid]::NewGuid().ToString('N')
        $resultFile = Join-Path $env:TEMP "miyoushe-poll-$pollId.out.txt"
        $errFile    = Join-Path $env:TEMP "miyoushe-poll-$pollId.err.txt"
        $pollProc   = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$jsPath`"", 'login', 'poll', '--wait', '300') `
            -NoNewWindow -PassThru -RedirectStandardOutput $resultFile -RedirectStandardError $errFile

        $pollDone = $false
        $pollOutput = ''
        $deadline = (Get-Date).AddSeconds(305)
        while ((Get-Date) -lt $deadline) {
            # 后台轮询进程已退出 → 扫码确认/失败/超时（自动结束，无需按键）
            if ($pollProc.HasExited) {
                $pollDone = $true
                $pollOutput = Get-Content $resultFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
                break
            }
            Start-Sleep -Milliseconds 300
        }

        if ($pollDone) {
            # 扫码轮询已结束（确认/失败/超时）：打印结果并清理临时文件
            # 修复 M1：打印后台轮询进程的 stderr（失败原因，如网络中断 / 未捕获异常），
            # 此前 $errFile 只被删除、从未读取，失败信息被静默丢弃
            Write-Host $pollOutput
            $pollErr = Get-Content $errFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($pollErr -and $pollErr.Trim()) { Write-Host $pollErr.TrimEnd() }
            Remove-Item $resultFile, $errFile -ErrorAction SilentlyContinue
        }

        # 未切换：超时分支也终止轮询进程（修复 N-02：避免孤儿进程竞态），清理后回到菜单
        # 修复 C-09：超时分支先检测进程是否已退出并补打输出；否则提示超时信息
        if ($pollProc.HasExited) {
            # 进程在 deadline 之后瞬间退出：补打末尾输出，避免结果丢失
            $finalOutput = Get-Content $resultFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($finalOutput) { Write-Host $finalOutput }
            # 修复 M1：补打 stderr（失败原因），避免错误被静默丢弃
            $finalErr = Get-Content $errFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($finalErr -and $finalErr.Trim()) { Write-Host $finalErr.TrimEnd() }
        } else {
            Write-Host ''
            Write-Host '⏳ 等待扫码超时（约 5 分钟），二维码可能已失效。'
            Write-Host '   可按 [L] 重新生成二维码。'
        }
        Stop-PollProcess $pollProc
        Remove-Item $resultFile, $errFile -ErrorAction SilentlyContinue
        continue
    }
    elseif ($key -eq 'D' -or $key -eq 'DIAG') {
        # 诊断：输出结构化结果（含缺 Node 场景），供人读 / Harness 转发；
        # 并额外做「接口自检」，逐游戏探测签到端点可达性（DS 配对以 checkin 结果为准）。
        Show-Diag
        $null = Invoke-CheckApi
        continue
    }
    elseif ($key -eq 'E' -or $key -eq 'CLEAR') {
        # 清除所有登录信息：二次确认（Y/N）后删除凭据，随后回到菜单
        $null = Invoke-ClearAllCredentials
        continue
    }
    elseif ($key -eq 'Q' -or $key -eq 'QUIT') {
        exit 0
    }
    else {
        Write-Host '  无效输入，请重新选择（C=签到 / L=登录 / D=诊断 / E=清除登录信息 / Q=退出）。'
    }
}