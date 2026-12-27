# 米游社自动签到 · 独立 Windows CLI 版

由 GitHub 项目 [chulingshang/miyoushe-checkin](https://github.com/chulingshang/miyoushe-checkin) 的 DSH 插件改造而来，
去除对 Cordis/DSH 框架的依赖，改成本地 JSON 存凭据、命令行运行，可在 **Windows** 上独立使用，
也可被 **Harness 工具定时自动化** 调用实现每日自动签到。**支持多账号**：可登录多个账号，每次运行给所有已登录账号各签到一次。

- **零外部依赖**：只用 Node.js 内置模块（`node:crypto` / `node:fs` / `node:os` / 内置 `fetch`），**无需 `npm install`**。
- **运行要求**：Node.js ≥ 18.14（内置 `fetch` + `Headers.getSetCookie`；建议 LTS）。
- **支持游戏**：原神 / 崩坏：星穹铁道 / 绝区零 / 崩坏3（仅国服账号）。

---

## 〇、首次使用（三步即可）

> 以下各节均假设你已完成本节的首次配置。**首次使用只需三步：**

1. **确认环境**：本机已安装 **Node.js ≥ 18.14**（建议 LTS；`Headers.getSetCookie` 需 18.14+）。若未安装，双击 `miyoushe.bat` 时脚本会提示并可用 `winget` 自动安装；也可手动安装：`winget install -e --id OpenJS.NodeJS.LTS`。
2. **登录账号（一次性）**：双击 `miyoushe.bat`（或在 CMD 中运行 `miyoushe.bat`）进入交互菜单，按 `L` 生成二维码，用 **米游社 App** 扫码并在手机上确认登录；登录成功后凭据自动保存到本机，之后无需再登录。
3. **每日签到**：
   - 手动：再双击 `miyoushe.bat`，按 `C` 立即签到；
   - 自动（推荐）：按「四、Windows 每日自动签到」配置计划任务，每天定时自动签到全部账号。

> ⚠️ 登录只需做一次（凭据存于本机数据目录）；但**换电脑、重装系统或按 `E` 清除凭据后需重新登录**。
> 未登录就签到：手动菜单会提示「尚未登录」并自动回到菜单（先按 `L` 登录即可）；命令行则报错「尚未登录米游社账号」。请先完成第 2 步。

---

## 一、文件说明

```
miyoushe-cli/
├── miyoushe.js      主程序（登录 + 签到 + 查询，Node.js CLI）
├── qr.js            二维码编码器（原样复用，零依赖）
├── miyoushe.ps1     PowerShell 入口层（模式判定 + Node.js 检测 + 交互菜单）
├── miyoushe.bat     Windows 薄壳启动器（纯 ASCII，交给 PowerShell 执行）
├── CHANGELOG.md     变更说明（历轮修复记录）
└── README.md        本说明
```

> **启动链路**：`miyoushe.bat`（薄壳，纯 ASCII）→ `miyoushe.ps1`（PowerShell 入口层）→ `miyoushe.js`。
> 在 CMD 里运行 `miyoushe.bat` 或直接双击即可，无需手动敲 `node`。
>
> **运行模式判定**（`miyoushe.ps1`，按优先级）：
> 1. `--menu` / `-m` 参数 → 强制交互菜单（测试用）；
> 2. 首参 `diag`（或 `--diag`）→ **结构化诊断**：输出 `status/reason/next_action`，供 Harness/Agent 判断缺什么；
>    缺 Node 时输出 `node_missing`（含 winget 安装命令），有 Node 时调用 `miyoushe.js diag`（加 `--json` 输出结构化 JSON）；
> 3. 首参 `auto`（或 `--auto`）→ 自动模式：跳过登录，直接给所有账号签到
>    （若未登录任何账号，会报「尚未登录」并追加诊断提示——属预期行为，请先完成登录）；
> 4. 环境变量 `MIYOUSH_AUTO`（或别名 `MIYOUSHI_AUTO`，与其余 `MIYOUSHI_*` 命名一致）非空 → 自动模式；
> 5. 无参数 + 非交互终端（计划任务等无人值守场景）→ 自动模式；
> 6. 无参数 + 交互终端（双击或手动运行）→ **手动菜单**：`C`=立即签到 / `L`=登录账号（扫码） / `D`=诊断 / `E`=清除所有登录信息 / `Q`=退出；
>    登录流程结束后会**回到菜单继续询问**（便于接着签到或再登录另一个账号），不暂停退出；
>    签到结束后（已登录时）按「按任意键退出」；未登录任何账号时提示后回到菜单，不退出；
>    **按 `D` 诊断** → 检查运行环境（Node.js / 登录状态）并给出下一步，**附带接口自检**：
>    逐游戏探测签到端点可达性（DS 签名配对是否失效以 `checkin` 实际结果为准）；
>    仅部分端点不可达（`action_required`，疑似个别接口变更 / 临时风控）时询问交互式修正
>    （`checkapi fix`，写入数据目录 `overrides.json`，下次运行自动生效，无需改源码）；
>    凭据损坏 / 网络故障时按对应原因引导（先重登 / 先查网络），不询问修正接口参数；
>    **按 `E` 清除所有登录信息** → 先提示二次确认（`Y`=确认 / `N`=放弃）：
>    `N` 直接回到菜单；`Y` 删除本地保存的全部凭据（`accounts.json` 账号记录、
>    进行中的登录状态与二维码文件）并告知结果，随后回到菜单。此操作不可撤销，需重新登录。
> 7. 其他参数（如 `login status`、`checkin --uid ...`）→ 原样透传给 `miyoushe.js`。
>
> **登录相关 CLI 命令**（`miyoushe.js`）：
> - `login qr` / `login poll`：扫码登录（生成二维码 / 轮询确认）；
> - `login abort`：中止当前登录并清理二维码文件。
> - `login logout`：清除凭据（不带 uid = 清空全部；带 uid = 只移除该账号）。
>   手动菜单的 `E` 选项即调用 `login abort` + `login logout` 组合。
> - `checkapi` / `checkapi fix`：接口自检与交互式修正（详见「诊断模式」下方说明）。
>
> **诊断模式**（`miyoushe.bat diag` 或 `node miyoushe.js diag`；加 `--json` 输出结构化 JSON）：
> - 输出固定结构：`status`(ok|action_required|error|node_missing) / `reason` / `next_action` / `detail`；
> - **退出码约定**（供 Harness / 自动化判断）：`ok`=0；`action_required`=2；`error`=1；`node_missing`=1；
> - 缺 Node 时输出 `node_missing`（含 winget 安装命令），有 Node 时检查登录状态；
> - 自动模式签到失败时也会**自动追加诊断**，让 Harness 无需推理中文提示即可判断下一步。
>
> **接口自检**（`node miyoushe.js checkapi` / `checkapi fix`）：
> - `checkapi`：逐游戏探测签到端点，判断米哈游是否更新接口导致端点不可达 / 拒绝请求；
>   ⚠️ 注意：本探测为**无凭据的端点可达性检查**，能发现端点变更/拒绝请求，但**无法验证
>   `APP_VERSION`/`DS_SALT` 签名配对是否正确**（服务器仅在真实签到时校验签名）——
>   DS 配对是否失效最终以 `checkin` 实际结果为准（若签到返回 -100 则配对失效）。
>   ⚠️ 副作用提示：探测会向各游戏**真实签到路径**发送无凭据请求（携带 DS 签名与占位
>   参数），频繁执行自检可能计入请求频率或触发风控；建议仅在怀疑接口失效时运行，
>   勿作为高频自检；
>   凭据文件损坏时 `checkapi` 仍会完成端点探测，但 `status=error`、退出码 1，
>   文本输出带 `⚠️ 凭据文件异常` 提示（不显示「接口正常」）；
>   **退出码约定**（对齐 `diag`）：`ok`=0；`action_required`=2（部分端点不可达，可
>   交互式修正）；`error`=1（凭据损坏 / 网络故障 / 签名失效等）；
> - `checkapi fix`：交互式修正 `APP_VERSION` / `DS_SALT`（写入数据目录 `overrides.json`，下次运行自动加载，
>   无需改源码）；**需交互式终端（stdin 为 TTY）**——管道重定向时提示「需要交互式终端」
>   并退出非零，避免自动化调用静默失败；保存后请运行 `checkin` 确认配对有效，若仍返回 -100
>   说明配对不正确，可删除 `overrides.json` 恢复默认；
> - 也可用环境变量 `MIYOUSHI_APP_VERSION` / `MIYOUSHI_DS_SALT` 临时覆盖（免写文件）。
>
> **Node.js 检测**：先查 PATH；找不到时自动**回退探测**常见安装目录
> （Program Files / LocalAppData / chocolatey / nvm / scoop / volta 等），
> 兼容「已安装但不在当前会话 PATH」的情况。
> 彻底缺失时：交互执行会显示中文错误提示并询问「是否由本脚本下载并安装 Node.js？(y=安装 / n=退出)」，
> 回答 `y` 通过 winget 安装 Node.js LTS，**安装成功后脚本会自动重新定位并继续执行**（无需重开终端）；
> 自动/非交互执行则只报错退出（不会在无人值守时安装软件）。
>
> ⚠️ 编码要求：`miyoushe.ps1` 必须保持 **UTF-8（带 BOM）+ CRLF**——无 BOM 时 Windows PowerShell 5.1
> 会按 GBK 解析脚本，导致中文乱码甚至语法错误；`miyoushe.bat` 为纯 ASCII（编码无关），但需 CRLF 换行。

凭据与二维码存放于数据目录（默认 `C:\Users\<你>\AppData\Roaming\miyoushe-checkin\`）：
- `accounts.json` — 多账号登录凭据（**敏感文件，勿外传**；按 uid 入册）。
  顶层只存 `midHash`（SHA-256 哈希）而非明文 mid；`cookieMap.account_mid_v2`
  保留真实值——签到 Cookie 需服务器校验，属功能必需字段。
  若文件损坏（JSON 解析失败 / 结构非法），会自动**脱敏备份**为
  `accounts.json.corrupt-<时间戳>`（仅记录时间、原文件大小、来源路径与脱敏后的
  错误类别，**不含任何原始凭据内容**），并删除原文件（仅保留不含凭据的占位备份；
  下一次运行走「未登录」路径，可重新登录或清除后重建，不会永久阻塞）；随后报错提示。
  恢复方式：运行 `login logout`（清空全部凭据并清理占位备份；损坏场景下单次命令
  即可完成隔离 + 清理，无需先运行其他命令）或重新登录覆盖。
- `pending.json` — 登录进行中状态（临时，登录完成后自动清除；仅存扫码 ticket）。
- `account.json.bak` — 旧单账号凭据的**脱敏备份**（首次使用多账号版时自动迁移生成；
  备份中明文 mid 已转为哈希，残留明文手机号直接删除，cookieMap / cookieToken / stoken 等
  凭据字段替换为 `[已脱敏]`，不含明文敏感值）。
- `qr\*.png / *.svg` — 登录二维码（登录成功后自动清理，不累积；被动放弃/超时则保留，
  显式 `login abort` 也会清理；下次登录会重新生成）

> **备份清理**：`login logout`（不带 uid = 清空全部）与手动菜单 `E` 选项，
> 会在清除凭据的同时清理 `accounts.json.corrupt-*` 占位备份与 `account.json.bak`
> 旧迁移备份，避免敏感备份长期残留。

可用环境变量 `MIYOUSHI_DATA_DIR` 自定义数据目录。

---

## 二、登录

> 以下命令均在本目录下执行（`cd` 到 `miyoushe-cli` 文件夹），或将路径替换为
> 本项目的实际所在目录（下文用 `<项目目录>\miyoushe-cli\` 表示）。交互式登录也可直接双击 `miyoushe.bat` 按 `L`。

### 扫码登录

```bash
node miyoushe.js login qr            # 生成二维码：终端窗口内直接显示可扫描的字符二维码
node miyoushe.js login qr --open     # 另用系统图片查看器打开 PNG（可选）
# 用「米游社 App」扫描终端里的字符二维码（或打开的 PNG），在手机上点确认登录
node miyoushe.js login poll          # 轮询扫码结果，确认后自动保存凭据
```

> 终端字符二维码用 Unicode 半块字符（█ ▀ ▄）拼成，可直接对着屏幕扫；若终端乱码，改用 `--open` 打开 PNG。
> 二维码有有效期，超时未扫码即失效，重新运行 `login qr` 即可。`login poll` 默认最多等待 4 分钟（可用 `--wait <秒>` 调整）；手动菜单的 `L` 选项约等待 5 分钟。

### 查看 / 登出

```bash
node miyoushe.js login status          # 查看已登录的所有账号
node miyoushe.js login logout          # 清除全部凭据（命令行直接执行、无二次确认；手动菜单的 E 选项才有二次确认）
node miyoushe.js login logout 123456789  # 只移除指定 uid 的账号
```

> **多账号**：可重复运行 `login qr` 登录多个账号，每个账号的凭据都会存入 `accounts.json`。
> 登录进行中的状态存在 `pending.json`（一次只进行一个登录，请完成一个再登录下一个）。
> 若想放弃当前进行中的登录（如扫码后不想确认），可运行 `login abort` 中止。
> `login logout`（不带 uid = 清空全部）会同时清理凭据类备份残留
> （`accounts.json.corrupt-*` 占位备份与 `account.json.bak` 旧迁移备份）。

---

## 三、每日签到（多账号）

`checkin` 会**依次给所有已登录账号**各签到一次；`roles` 命令同理列出各账号绑定的游戏角色。

```bash
node miyoushe.js checkin                  # 给所有账号签到全部游戏（缺省）
node miyoushe.js checkin genshin zzz      # 只签到原神和绝区零
node miyoushe.js checkin --uid 123456789  # 只给指定 uid 的账号签到
node miyoushe.js checkin --json           # JSON 输出（供脚本/自动化解析）
node miyoushe.js roles                    # 列出所有账号已绑定的游戏角色
node miyoushe.js roles --uid 123456789    # 只列出指定账号的角色
```

游戏键：`genshin`(原神) / `star_rail`(星穹铁道) / `zzz`(绝区零) / `honkai3`(崩坏3)。

---

## 四、Windows 每日自动签到（任务计划程序）

登录一次后，用系统自带的「任务计划程序」每天定时执行签到：

1. 打开「任务计划程序」（Win+R 输入 `taskschd.msc`）。
2. 「创建任务」→「常规」勾选「不管用户是否登录都要运行」，取消「以管理员身份运行」（不需要）。
3. 「触发器」→ 新建 → 每天，设定时间（如 `09:00`）。
4. 「操作」→ 新建程序，填写：
   - 程序：`<项目目录>\miyoushe-cli\miyoushe.bat`
   - 参数：`auto`（显式声明自动模式：跳过登录、直接签到全部账号；
     即使任务无控制台/输入被重定向，也能可靠地走自动分支而不弹菜单挂起）
5. 保存。建议在「设置」页勾选「错过计划开始时间后尽快启动任务」一类的补跑选项，避免电脑关机/睡眠时错过执行。

> 也可以用 `schtasks` 命令创建，示例：
> `schtasks /Create /SC DAILY /TN "MiyousheCheckin" /TR "\"<项目目录>\miyoushe-cli\miyoushe.bat\" auto" /ST 09:00`
>
> 注意：计划任务里务必带 `auto` 参数（显式声明自动模式）。若不传参数且无控制台，
> 脚本会走 auto 兜底分支，但带 `auto` 更稳妥；同时建议勾选「不管用户是否登录都要运行」。
> 若任务失败，可用 `miyoushe.bat diag` 查看结构化诊断（`status/next_action`）判断缺什么。

---

## 五、在 Harness 工具里运行

> 本节同样适用于任何能执行命令行的 Harness/Agent 工具。此外，若不想自己维护本项目，
> 可直接搜索类似 [chulingshang/miyoushe-checkin](https://github.com/chulingshang/miyoushe-checkin) 原版 DSH 插件
> 这类**开箱即用、可直接适配**的现成项目（DSH / Cordis 插件生态），省去改造与维护成本。

两种方式：

1. **直接让 Harness 工具执行**：在对话里让助手运行
   `node <项目目录>\miyoushe-cli\miyoushe.js checkin`，
   即可手动签到；登录时同理让助手运行 `login qr` 生成二维码，你用米游社 App 扫码确认即可。
2. **定时自动化**：让 Harness 工具创建一个「每天定时」的自动化任务，内容为运行上面的
   `checkin` 命令（可加 `--json` 便于汇总结果）。这样无需系统任务计划也能每日自动签到。

---

## 六、注意事项

- **仅支持国服**账号；海外服不可用。
- 签到凭据只保存在本机数据目录，不会上传。
- **隐私保护**：`accounts.json` 顶层只存 `midHash`（SHA-256）；
  `cookieMap.account_mid_v2` 因签到 Cookie 需服务器校验而保留真实值。
  存量明文 mid 会在下次加载时自动迁移为哈希（一次性、自动完成）；
  旧文件中残留的明文手机号会被直接删除（本项目不再存储手机号）；
  损坏凭据的占位备份不含任何原始内容（仅时间 / 大小 / 来源路径 / 脱敏错误类别）。
- 若米游社触发**风控验证码**，本次签到会失败，需在米游社 App 内手动签到一次后恢复。
- `APP_VERSION` 与 `DS_SALT` 必须配对（当前 `2.109.0` + 社区实测盐值），否则签到返回 -100。
  若米哈游更新接口导致失效，可用 `node miyoushe.js checkapi` 自检、`checkapi fix` 交互式修正
  （写入 `overrides.json` 持久化，下次运行自动生效，无需改源码），或设置 `MIYOUSHI_APP_VERSION` /
  `MIYOUSHI_DS_SALT` 环境变量临时覆盖。
- 本工具仅用于个人账号的日常签到自动化，请遵守相关服务条款。