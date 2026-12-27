#!/usr/bin/env node
/**
 * 米游社自动签到 —— 独立 Windows CLI 版本
 *
 * 由 DSH 插件（dsh-miyoushe-checkin）的核心逻辑改造而来：
 *   - 凭据存储：DSH 的 ctx.credentials  →  本地 JSON 文件（多账号）
 *   - 运行方式：Cordis 插件  →  命令行工具（可被计划任务 / Harness 自动化工具调用）
 *   - 零外部依赖：仅需 Node.js 18.14+（内置 fetch + Headers.getSetCookie），无需 npm install
 *
 * 多账号：可登录多个账号，凭据存于 accounts.json（按 uid 入册）；
 *         每次 checkin 会依次给所有已登录账号各签到一次。
 *
 * 支持游戏：原神 / 崩坏：星穹铁道 / 绝区零 / 崩坏3（仅国服）
 *
 * 常用命令：
 *   node miyoushe.js help                       查看帮助
 *   node miyoushe.js login qr                   生成登录二维码（用米游社 App 扫码）
 *   node miyoushe.js login poll                 轮询扫码结果，完成登录
 *   node miyoushe.js login status               查看登录状态
 *   node miyoushe.js login logout               清除已保存凭据（手动菜单 E 选项 = 本命令 + login abort，有二次确认）
 *   node miyoushe.js checkin                    每日签到（缺省=全部游戏）
 *   node miyoushe.js checkin genshin zzz        只签到指定游戏
 *   node miyoushe.js checkapi                   接口自检（探测签到端点可达性；DS 配对以 checkin 结果为准）
 *   node miyoushe.js checkapi fix               交互式修正 APP_VERSION / DS_SALT
 *   node miyoushe.js roles                      列出已绑定的游戏角色
 *
 * 数据目录（凭据 + 二维码）：
 *   Windows 默认 %APPDATA%\miyoushe-checkin\，可用环境变量 MIYOUSHI_DATA_DIR 覆盖。
 *   隐私：accounts.json 顶层仅存 midHash（SHA-256）；cookieMap.account_mid_v2 保留真实值
 *   （签到 Cookie 需服务器校验，属功能必需字段）。存量明文 mid 在加载时自动迁移为哈希；
 *   旧文件中残留的明文手机号会被直接删除（手机验证码登录功能已移除，不再存储手机号）。
 *   损坏的 accounts.json 会写「最小占位备份」（仅时间 / 大小 / 来源路径 / 脱敏错误类别，
 *   不含原始凭据）并隔离原文件，下一次运行走「未登录」路径，可重新登录或清除后重建。
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile, readFile, unlink, rename, readdir } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { encodeQr, renderQrSvg, renderQrPng, renderQrTerminal } from './qr.js'

// ---------------------------------------------------------------------------
// 常量（与原插件一致）
// ---------------------------------------------------------------------------

const APP_ID = 'bll8iq97cem8'
// ⚠️ APP_VERSION 与 DS_SALT 必须严格配对，否则签名无效、签到返回 -100。
// 内置默认值；可用环境变量 MIYOUSHI_APP_VERSION / MIYOUSHI_DS_SALT 覆盖，
// 或由 checkapi fix 写入的数据目录 overrides.json 持久化修正（无需改源码）。
let _overrides = {}
try {
  const _ovf = join(resolveDataDir(), 'overrides.json')
  if (existsSync(_ovf)) {
    const parsed = JSON.parse(readFileSync(_ovf, 'utf8'))
    // 修复其他观察项④：校验 overrides.json 为普通对象且字段类型为字符串
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      _overrides = {
        app_version: typeof parsed.app_version === 'string' ? parsed.app_version : undefined,
        ds_salt: typeof parsed.ds_salt === 'string' ? parsed.ds_salt : undefined,
      }
    }
  }
} catch { /* overrides.json 不存在或损坏 */ }
const APP_VERSION = process.env.MIYOUSHI_APP_VERSION || _overrides.app_version || '2.109.0'
const DS_SALT = process.env.MIYOUSHI_DS_SALT || _overrides.ds_salt || 'd9200c846b10886e8c874fc33c8f308b'
const CLIENT_TYPE = '5'
function userAgent (appVersion = APP_VERSION) {
  return 'Mozilla/5.0 (Linux; Android 12; Unspecified Device) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Version/4.0 Chrome/103.0.5060.129 Mobile Safari/537.36 '
    + `miHoYoBBS/${appVersion}`
}

const REFERER_APP = 'https://app.mihoyo.com'
const REFERER_ACT = 'https://act.mihoyo.com/'

const TAKUMI = 'https://api-takumi.mihoyo.com'
const NAP = 'https://act-nap-api.mihoyo.com'
const PASSPORT = 'https://passport-api.miyoushe.com'
const REFERER_PASSPORT = 'https://user.mihoyo.com/'

/**
 * 各游戏签到端点配置。
 * sendSigngame 为 false 的游戏（崩坏3）不发 x-rpc-signgame 头，多发会被拒绝。
 */
const GAMES = {
  genshin: {
    label: '原神', biz: 'hk4e_cn', actId: 'e202311201442471',
    signgame: 'hk4e', sendSigngame: true, base: TAKUMI,
    home: '/event/luna/hk4e/home', info: '/event/luna/hk4e/info', sign: '/event/luna/hk4e/sign',
  },
  star_rail: {
    label: '崩坏：星穹铁道', biz: 'hkrpg_cn', actId: 'e202304121516551',
    signgame: 'hkrpg', sendSigngame: true, base: TAKUMI,
    home: '/event/luna/hkrpg/home', info: '/event/luna/hkrpg/info', sign: '/event/luna/hkrpg/sign',
  },
  zzz: {
    label: '绝区零', biz: 'nap_cn', actId: 'e202406242138391',
    signgame: 'zzz', sendSigngame: true, base: NAP,
    home: '/event/luna/zzz/home', info: '/event/luna/zzz/info', sign: '/event/luna/zzz/sign',
  },
  honkai3: {
    label: '崩坏3', biz: 'bh3_cn', actId: 'e202306201626331',
    signgame: 'bh3', sendSigngame: false, base: TAKUMI,
    home: '/event/luna/bh3/home', info: '/event/luna/bh3/info', sign: '/event/luna/bh3/sign',
  },
}
const GAME_KEYS = Object.keys(GAMES)

// ---------------------------------------------------------------------------
// 凭据存储（本地 JSON 文件，替代 DSH 的 ctx.credentials）
// ---------------------------------------------------------------------------

function resolveDataDir () {
  if (process.env.MIYOUSHI_DATA_DIR) return process.env.MIYOUSHI_DATA_DIR
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'miyoushe-checkin')
  return join(homedir(), '.miyoushe-checkin')
}

const DATA_DIR = resolveDataDir()
const ACCOUNTS_FILE = join(DATA_DIR, 'accounts.json')   // 多账号凭据（phase=ready，按 uid 入册；顶层存 midHash 非明文 mid）
const PENDING_FILE  = join(DATA_DIR, 'pending.json')     // 登录进行中状态（qr=待扫码 ticket）
const LEGACY_FILE   = join(DATA_DIR, 'account.json')     // 旧单账号文件，首次使用时自动迁移
const LEGACY_BAK    = LEGACY_FILE + '.bak'

/** 脱敏错误文本（修复 R3-03）：只保留错误类别与解析位置，不保留原始消息。
 *  Node 22 的 JSON.parse 错误对部分非法输入会引用原文片段：
 *    - Unexpected token 'S', "SECRET_TOKEN_ABC" is not valid JSON
 *    - Expected property name or '}' in JSON at position 1 (line 1 column 2)
 *  若损坏文件以敏感串开头，该片段可能夹带文件原文；占位备份与 diag 输出均使用脱敏文本。 */
function sanitizeErrorText (error) {
  if (error == null) return '未知错误'
  const message = String(error?.message ?? error)
  // 带 position 的错误（如 "Expected property name or '}' in JSON at position 1"）→ 保留位置
  const posMatch = message.match(/position (\d+)/)
  if (posMatch) return `JSON 解析失败（position ${posMatch[1]}）`
  // 其余错误（如 "Unexpected token 'S', ..."）→ 统一归为 JSON 解析失败，不保留原文片段
  if (/Unexpected token|is not valid JSON|JSON\.parse/i.test(message)) return 'JSON 解析失败'
  // 其余错误（如权限错误）保留首行，但截断
  const firstLine = message.split('\n')[0]
  return firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine
}

/** 损坏凭据文件的最小占位备份（修复 C-02：不再用脆弱正则对残缺 JSON 做局部替换，
 *  避免 cookieMap 内部截断 / 非字符串敏感值场景下明文残留）。
 *  只保留不含原始内容的安全元数据（时间、原文件大小、来源路径），供排查用。
 *  修复 R3-01：error 字段只保留脱敏后的错误类别（不保留原始 JSON.parse 消息，
 *  特定损坏内容下该消息可能夹带文件原文片段）；corruptPath 由调用方传入
 *  （backup + rename 复用同一路径，避免每次损坏产生两个占位文件）。 */
async function backupCorruptAccounts (raw, error, corruptPath) {
  let size = null
  try { size = Buffer.byteLength(raw, 'utf8') } catch { /* 忽略 */ }
  const meta = {
    note: 'accounts.json 损坏的最小占位备份（不含原始凭据内容；修复 C-02：避免明文凭据残留）',
    created_at: new Date().toISOString(),
    original_size: size,
    source: ACCOUNTS_FILE,
    error: sanitizeErrorText(error),
  }
  try {
    await mkdir(DATA_DIR, { recursive: true })
    await writeFile(corruptPath, JSON.stringify(meta, null, 2), 'utf8')
    return corruptPath
  } catch {
    return null   // 占位备份写入失败：仍抛错，不影响主流程
  }
}

/** 校验 accounts.json 结构是否合法（修复 C-01：合法但结构错误的 JSON 不再被静默当作「未登录」）。
 *  要求：根为非数组普通对象；accounts 为非数组普通对象；每条记录为普通对象。 */
function isValidStore (parsed) {
  if (!isPlainObject(parsed)) return false
  const accounts = parsed.accounts
  if (!isPlainObject(accounts)) return false
  for (const rec of Object.values(accounts)) {
    if (!isPlainObject(rec)) return false
  }
  return true
}

/** 读取多账号存储；首次使用时自动从旧 account.json 迁移。
 *  加载时顺带做一次性隐私迁移：顶层明文 mid → midHash（cookieMap 不动）。
 *
 *  容错（修复 D-03 + C-01 + C-02 + R3-01）：区分「文件不存在（ENOENT）」与「解析/结构/权限错误」。
 *  - accounts.json 不存在 → 走旧文件迁移；
 *  - accounts.json 存在但损坏（JSON 解析失败 / 结构非法）→ 写最小占位备份（不含原始凭据），
 *    再删除原文件（unlink 隔离），抛错；隔离后下一次加载走 ENOENT 路径，
 *    用户可通过菜单 E / login logout 清空或直接重新登录（可自愈，不永久阻塞）；
 *  - 其他读取错误（权限等）→ 直接抛出，供 diag 显示 error 状态。
 *
 *  容错选项（修复 M2）：opts.tolerateCorrupt = true 时，损坏 / 结构非法仍执行
 *  「占位备份 + 删除隔离」，但不再抛错，而是返回空 store——供「清空全部凭据」
 *  场景（removeAccount uid 为空）使用：损坏凭据可单次 login logout 完成恢复，
 *  无需先跑 diag / checkapi 完成隔离再执行。 */
async function loadAccountsStore (opts = {}) {
  const tolerateCorrupt = Boolean(opts.tolerateCorrupt)
  let raw
  try {
    raw = await readFile(ACCOUNTS_FILE, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      raw = null   // 不存在 → 走旧文件迁移
    } else {
      throw error  // 权限等其他错误 → 显式报错（容错不覆盖权限错误）
    }
  }
  if (raw != null) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      // 损坏：写最小占位备份（不含原始凭据）→ 删除原文件（隔离）（修复 D-03 + C-02 + R3-01）
      const corruptFile = await backupAndQuarantineAccounts(raw, error)
      const backupNote = corruptFile ? `，已写占位备份 ${corruptFile}` : ''
      // 修复 M2：tolerateCorrupt 时隔离已完成，不抛错——返回空 store 供清理流程继续
      if (tolerateCorrupt) return { version: 2, accounts: {} }
      throw new Error(`accounts.json 解析失败（凭据文件损坏${backupNote}）：${sanitizeErrorText(error)}`)
    }
    // 结构校验（修复 C-01）：合法但结构错误的 JSON（null/数组/非对象 accounts 等）
    // 不再被静默当作「未登录」，与解析失败共用同一「占位备份 + 删除隔离 + 抛错」路径。
    if (!isValidStore(parsed)) {
      const corruptFile = await backupAndQuarantineAccounts(raw, new Error('结构非法（根/accounts/记录需为普通对象）'))
      const backupNote = corruptFile ? `，已写占位备份 ${corruptFile}` : ''
      // 修复 M2：tolerateCorrupt 时隔离已完成，不抛错——返回空 store 供清理流程继续
      if (tolerateCorrupt) return { version: 2, accounts: {} }
      throw new Error(`accounts.json 结构非法（凭据文件损坏${backupNote}）：请修复结构或重新登录`)
    }
    let migrated = false
    for (const rec of Object.values(parsed.accounts)) {
      if (rec.mid != null && rec.midHash == null) {
        rec.midHash = sha256Hex(rec.mid)   // 隐私迁移：顶层明文 mid 不再落盘
        delete rec.mid
        migrated = true
      }
    }
    if (migrated) await saveAccountsStore(parsed)
    return parsed
  }

  // 首次迁移：旧 account.json → accounts.json
  try {
    const legacyRaw = await readFile(LEGACY_FILE, 'utf8')
    const legacy = JSON.parse(legacyRaw)
    if (legacy && typeof legacy === 'object') {
      const accounts = {}
      // ready 账号按 uid 入册；待确认扫码登录（qr）转入 pending.json
      // 迁移时即做隐私处理：顶层明文 mid → midHash；残留明文 phone 直接删除
      // （手机验证码登录功能已移除，不再存储手机号哈希）
      if (legacy.phase === 'ready' && legacy.uid != null) {
        const rec = { ...legacy }
        if (rec.mid != null) { rec.midHash = sha256Hex(rec.mid); delete rec.mid }
        if (rec.phone != null) { delete rec.phone }
        // 修复 L2：清理冗余敏感字段——stoken 全代码无任何引用，直接删除；
        // cookieToken 仅在 cookieMap 为空时作兜底（authCookie），cookieMap 已含
        // cookie_token_v2 / cookie_token 时不再落盘顶层冗余值
        if (rec.stoken != null) delete rec.stoken
        if (rec.cookieToken != null) {
          const map = rec.cookieMap ?? {}
          if (map.cookie_token_v2 != null || map.cookie_token != null) delete rec.cookieToken
        }
        accounts[String(legacy.uid)] = rec
      }
      const store = { version: 2, accounts }
      await mkdir(DATA_DIR, { recursive: true })
      await writeFile(ACCOUNTS_FILE, JSON.stringify(store, null, 2), 'utf8')
      // 把旧文件写为【脱敏备份】再删除原文件（修复 D-04 + C-04：备份不保留任何明文敏感值）
      const bak = { ...legacy }
      if (bak.mid != null) { bak.midHash = sha256Hex(bak.mid); delete bak.mid }
      if (bak.phone != null) { delete bak.phone }
      if (bak.cookieMap) bak.cookieMap = '[已脱敏]'
      if (bak.cookieToken != null) bak.cookieToken = '[已脱敏]'
      if (bak.stoken != null) bak.stoken = '[已脱敏]'
      try { await writeFile(LEGACY_BAK, JSON.stringify(bak, null, 2), 'utf8') } catch { /* 忽略 */ }
      try { await unlink(LEGACY_FILE) } catch { /* 忽略 */ }
      // 旧 phone 待确认态不再迁移（手机验证码登录功能已移除）；仅迁移扫码待确认态
      if (legacy.phase === 'qr') {
        await writePending(legacy)
      }
      return store
    }
  } catch { /* 旧文件不存在或损坏 */ }
  return { version: 2, accounts: {} }
}

/** 备份并隔离损坏的 accounts.json（修复 R3-01 + C-02 + R3-03 综合）：
 *  1. 写最小占位备份（不含原始凭据内容）到 accounts.json.corrupt-<时间戳>；
 *  2. 删除原 accounts.json（unlink 移出；仅保留不含凭据的占位备份），使下一次
 *     加载走 ENOENT 路径（可重新登录/清除，避免永久阻塞与占位文件累积）。
 *  占位备份写入成功后才执行删除；删除失败时抛错（原文件仍在，可重试）。
 *  占位文件不含明文凭据（仅时间/大小/来源路径/脱敏错误类别）。 */
async function backupAndQuarantineAccounts (raw, error) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const corruptFile = join(DATA_DIR, `accounts.json.corrupt-${stamp}`)
  // 1. 占位备份（失败不抛错：仍继续隔离原文件，避免损坏文件残留）
  const backupPath = await backupCorruptAccounts(raw, error, corruptFile)
  // 2. 删除原文件（unlink 移出；仅保留不含凭据的占位备份，不用 rename——避免覆盖占位备份文件）
  try {
    await unlink(ACCOUNTS_FILE)
  } catch (unlinkError) {
    if (unlinkError?.code === 'ENOENT') {
      // 文件已不存在（并发场景）：视为已隔离
      return backupPath
    }
    throw new Error(`损坏的 accounts.json 删除隔离失败（${sanitizeErrorText(unlinkError)}），请手动检查数据目录权限`)
  }
  return backupPath
}

/** 保存多账号存储（修复 R-04：原子写入——先写临时文件再 rename 替换，
 *  防止写入中断产生半截 JSON）。
 *  注：不额外保留 .bak——损坏文件的恢复由 loadAccountsStore 的 .corrupt 备份覆盖（D-03）；
 *  若保留 .bak，「清除所有登录信息」后备份仍会残留旧凭据，造成隐私泄漏。 */
async function saveAccountsStore (store) {
  await mkdir(DATA_DIR, { recursive: true })
  const tmp = `${ACCOUNTS_FILE}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(store, null, 2), 'utf8')
  await rename(tmp, ACCOUNTS_FILE)
}

/** 列出所有已登录（ready）账号。 */
async function listReadyAccounts () {
  const store = await loadAccountsStore()
  return Object.values(store.accounts ?? {}).filter(a => a && a.phase === 'ready')
}

/** 按 uid 取一个账号；未指定 uid 时取第一个（兼容旧逻辑）。 */
async function getAccount (uid) {
  const accounts = await listReadyAccounts()
  if (uid != null) return accounts.find(a => String(a.uid) === String(uid)) ?? undefined
  return accounts[0] ?? undefined
}

/** 写入/更新一个账号（按 uid 入册）。 */
async function upsertAccount (record) {
  const store = await loadAccountsStore()
  const uid = record?.uid != null ? String(record.uid) : null
  if (!uid) throw new Error('账号缺少 uid，无法入册')
  // 修复 C-01：写入前校验 accounts 为普通对象（防止向数组写入导致凭据丢失）
  if (!isPlainObject(store.accounts)) store.accounts = {}
  store.accounts[uid] = record
  await saveAccountsStore(store)
}

/** 移除指定账号；uid 为空则清空全部账号。 */
async function removeAccount (uid) {
  // 修复 M2：清空全部凭据（uid 为空）时容忍损坏的 accounts.json——
  // loadAccountsStore 完成「占位备份 + 删除隔离」后返回空 store，
  // 继续走 clearPending + cleanupCredentialBackups，使单次 login logout 完成恢复；
  // 带 uid 移除仍严格校验（损坏时无法定位账号，应先修复 / 重登）
  const store = await loadAccountsStore(uid != null && uid !== '' ? undefined : { tolerateCorrupt: true })
  if (uid != null && uid !== '') {
    const key = String(uid)
    if (store.accounts && store.accounts[key]) {
      delete store.accounts[key]
      await saveAccountsStore(store)
      return { removed: true, uid: key }
    }
    return { removed: false, error: `未找到 uid=${uid} 的已登录账号` }
  }
  store.accounts = {}
  await saveAccountsStore(store)
  return { removed: true, clearedAll: true }
}

// --- 登录进行中状态（单槽：一次只进行一个登录） ---

async function readPending () {
  try {
    const raw = await readFile(PENDING_FILE, 'utf8')
    return JSON.parse(raw) ?? undefined
  } catch {
    return undefined
  }
}

async function writePending (payload) {
  await mkdir(DATA_DIR, { recursive: true })
  await writeFile(PENDING_FILE, JSON.stringify(payload, null, 2), 'utf8')
}

async function clearPending () {
  try { await unlink(PENDING_FILE) } catch { /* 文件不存在则忽略 */ }
}

/** 清理 qr 目录下已用/过期的二维码文件（仅 miyoushe-login-*.png/.svg）。 */
async function cleanupQrFiles () {
  const qrDir = join(DATA_DIR, 'qr')
  let deleted = 0
  try {
    const entries = await readdir(qrDir)
    for (const name of entries) {
      if (/^miyoushe-login-.+\.(png|svg)$/.test(name)) {
        try { await unlink(join(qrDir, name)); deleted++ } catch { /* 忽略 */ }
      }
    }
  } catch { /* 目录不存在则忽略 */ }
  return deleted
}

// ---------------------------------------------------------------------------
// DS 签名（DS1，字符串形式，client_type 5）
// ---------------------------------------------------------------------------

function md5 (text) {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

function ds1 (salt = DS_SALT) {
  const t = Math.floor(Date.now() / 1000)
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let r = ''
  for (let i = 0; i < 6; i++) r += alphabet[Math.floor(Math.random() * alphabet.length)]
  return `${t},${r},${md5(`salt=${salt}&t=${t}&r=${r}`)}`
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

function buildHeaders (opts = {}) {
  const appVersion = opts.appVersion ?? APP_VERSION
  const dsSalt = opts.dsSalt ?? DS_SALT
  const origin = (opts.origin ?? opts.referer ?? REFERER_ACT).replace(/\/+$/, '')
  const headers = {
    'User-Agent': userAgent(appVersion),
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip',
    Origin: origin,
    Referer: opts.referer ?? REFERER_ACT,
    'X-Requested-With': 'com.mihoyo.hyperion',
    'x-rpc-app_version': appVersion,
    'x-rpc-client_type': opts.passport ? '4' : CLIENT_TYPE,
    'x-rpc-platform': 'android',
    'x-rpc-device_id': opts.deviceId || '00000000-0000-0000-0000-000000000000',
    'x-rpc-device_name': 'Xiaomi 22011211C',
    'x-rpc-device_model': '22011211C',
    'x-rpc-sys_version': '13',
    'x-rpc-channel': 'miyousheluodi',
    DS: ds1(dsSalt),
  }
  if (opts.passport) {
    headers['x-rpc-app_id'] = APP_ID
    headers['x-rpc-verify_key'] = APP_ID
  }
  if (opts.signgame) headers['x-rpc-signgame'] = opts.signgame
  if (opts.cookie) headers.Cookie = opts.cookie
  return headers
}

async function requestJson (method, url, opts = {}) {
  const headers = buildHeaders(opts)
  const init = { method, headers, signal: opts.signal }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(opts.body)
  }
  const response = await fetch(url, init)
  const text = await response.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`米游社接口返回非 JSON（HTTP ${response.status}）`)
  }
  if (opts.withHeaders) {
    // Headers.getSetCookie 需 Node.js 18.14+；旧版本下 ?.() 返回 undefined，
    // ?? [] 兜底为空数组（登录将因缺少凭据失败）。运行要求已声明 ≥ 18.14。
    const setCookies = response.headers.getSetCookie?.() ?? []
    const cookies = setCookies.map(c => c.split(';')[0]).filter(Boolean).join('; ')
    return { data, cookies }
  }
  return data
}

function withQuery (url, params) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) qs.set(k, String(v))
  return `${url}?${qs.toString()}`
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function maskMid (mid) {
  const s = String(mid ?? '')
  if (s.length <= 4) return '****'
  return `${s.slice(0, 2)}****${s.slice(-2)}`
}

/** SHA-256（hex）。用于「不落盘明文」的标识符存储：mid 等。 */
function sha256Hex (value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/** 从 cookieMap 按统一键序取真实 mid（修复 C-07：与 resolveMid / authCookie / loginPoll 共用，
 *  消除 stmid_v2 孤立键）。cookieMap.account_mid_v2 是签到 Cookie 的功能字段
 *  （需服务器校验），必须保留真实值；账号记录顶层不再存明文 mid（只存 midHash）。 */
function pickMid (map = {}) {
  return map.account_mid_v2 ?? map.mid ?? map.ltmid_v2 ?? map.stmid ?? undefined
}

/** 从账号记录取真实 mid（委托 pickMid）。 */
function resolveMid (account) {
  return pickMid(account?.cookieMap ?? {})
}

/** 判断值是否为「普通对象」（非数组、非 null）。 */
function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// 登录流程
// ---------------------------------------------------------------------------

/** 启动扫码登录，生成二维码文件，返回 ticket。 */
async function loginStart (dir) {
  const deviceId = randomUUID()
  const data = await requestJson('POST', `${PASSPORT}/account/ma-cn-passport/web/createQRLogin`, {
    referer: REFERER_PASSPORT, passport: true, deviceId,
    body: { app_id: APP_ID, device: deviceId },
  })
  if (data.retcode !== 0) {
    return { ok: false, error: `创建登录二维码失败（retcode ${data.retcode}）：${data.message}` }
  }
  const url = data.data.url
  const ticket = data.data.ticket
  if (!ticket) return { ok: false, error: '登录接口未返回 ticket' }

  const { modules } = encodeQr(url, { ecLevel: 'M' })
  const svg = renderQrSvg(modules, { margin: 4, moduleSize: 8 })
  const png = renderQrPng(modules, { margin: 4, moduleSize: 8 })
  const terminal = renderQrTerminal(modules, { margin: 4 })
  const outDir = dir || join(DATA_DIR, 'qr')
  await mkdir(outDir, { recursive: true })
  const stamp = ticket.replace(/[^a-zA-Z0-9]/g, '')
  const qrPath = join(outDir, `miyoushe-login-${stamp}.svg`)
  const pngPath = join(outDir, `miyoushe-login-${stamp}.png`)
  await writeFile(qrPath, svg, 'utf8')
  await writeFile(pngPath, png)

  // 保存待登录状态，供之后 poll 恢复。
  await writePending({ phase: 'qr', ticket, deviceId, startedAt: Date.now() })

  return { ok: true, status: 'waiting', ticket, qrPath, pngPath, terminal,
    note: '可直接用米游社 App 扫描上方字符二维码；确认后运行 login poll 完成登录。' }
}

/** 轮询扫码状态，确认后换取凭据并保存。 */
async function loginPoll (ticket, waitSeconds) {
  const current = await readPending()
  const tk = ticket || current?.ticket
  if (!tk) return { ok: false, status: 'failed', error: '缺少 ticket，请先运行 login qr。' }
  const deviceId = current?.deviceId || randomUUID()
  const deadline = Date.now() + (waitSeconds ?? 240) * 1000

  while (Date.now() < deadline) {
    const result = await requestJson('POST', `${PASSPORT}/account/ma-cn-passport/web/queryQRLoginStatus`, {
      referer: REFERER_PASSPORT, passport: true, deviceId, withHeaders: true,
      body: { ticket: tk },
    })
    const data = result.data
    if (data.retcode !== 0) {
      return { ok: false, status: 'failed', error: `查询登录状态失败（retcode ${data.retcode}）：${data.message}` }
    }
    const stat = data.data?.status
    if (stat === 'Confirmed') {
      const cookies = result.cookies ?? ''
      const cookieMap = Object.fromEntries(cookies.split('; ').filter(Boolean).map(kv => {
        const i = kv.indexOf('=')
        return i < 0 ? [kv, ''] : [kv.slice(0, i), kv.slice(i + 1)]
      }))
      const cookieToken = cookieMap.cookie_token_v2 || cookieMap.cookie_token
      const mid = pickMid(cookieMap)   // 修复 C-07：统一键序，消除 stmid_v2 孤立键
      const uid = data.data?.user_info?.aid
        ?? cookieMap.account_id_v2 ?? cookieMap.account_id
        ?? cookieMap.ltuid_v2 ?? cookieMap.ltuid ?? cookieMap.stuid
      if (!cookieToken || !mid || !uid) {
        return { ok: false, status: 'failed',
          error: `登录确认成功但缺少凭据（cookies: ${Object.keys(cookieMap).join(',')}）` }
      }
      await upsertAccount({ phase: 'ready', midHash: sha256Hex(mid), cookieToken, uid, deviceId, cookieMap })
      await clearPending()
      const cleaned = await cleanupQrFiles()
      return { ok: true, status: 'confirmed', uid, midMasked: maskMid(mid),
        note: `登录成功，凭据已入册。已清理 ${cleaned} 个二维码文件。接下来可运行 checkin 给所有账号每日签到。` }
    }
    await sleep(3000)
  }
  return { ok: true, status: 'waiting', note: '二维码尚未确认，请扫码后再次运行 login poll。' }
}

/** 中止当前登录：清除 pending 状态并清理二维码文件。 */
async function loginAbort () {
  await clearPending()
  const cleaned = await cleanupQrFiles()
  return { ok: true, note: `已中止当前登录并清理 ${cleaned} 个二维码文件。` }
}

/** 清理凭据类备份残留（修复 C-02：损坏备份 .corrupt-* 与旧迁移备份 account.json.bak）。
 *  供「清除所有登录信息」（菜单 E / logout 全清）调用，避免敏感备份长期残留。 */
async function cleanupCredentialBackups () {
  let removed = 0
  const names = []
  try {
    const entries = await readdir(DATA_DIR)
    for (const name of entries) {
      if (/^accounts\.json\.corrupt-.+$/.test(name) || name === 'account.json.bak') {
        try { await unlink(join(DATA_DIR, name)); removed++; names.push(name) } catch { /* 忽略 */ }
      }
    }
  } catch { /* 目录不存在则忽略 */ }
  return { removed, names }
}

/** 输出 `login abort` 的结果（JSON / 文本）。 */
async function loginAbortCommand (asJson) {
  const result = await loginAbort()
  if (asJson) console.log(JSON.stringify(result, null, 2))
  else console.log(result.note)
  return result
}

// ---------------------------------------------------------------------------
// 签到流程
// ---------------------------------------------------------------------------

function authCookie (account) {
  const map = { ...(account.cookieMap ?? {}) }
  const aid = map.account_id_v2 ?? map.account_id ?? map.ltuid_v2 ?? map.ltuid ?? map.stuid ?? account.uid
  const mid = pickMid(map)   // 修复 C-07：与 resolveMid / loginPoll 共用同一键序
  if (typeof aid === 'string' && aid !== '') {
    for (const k of ['account_id', 'account_id_v2', 'ltuid', 'ltuid_v2', 'stuid']) {
      if (map[k] === undefined) map[k] = aid
    }
  }
  if (typeof mid === 'string' && mid !== '') {
    for (const k of ['mid', 'account_mid_v2', 'ltmid_v2', 'stmid']) {
      if (map[k] === undefined) map[k] = mid
    }
  }
  for (const v1 of ['cookie_token', 'ltoken']) {
    if (typeof map[v1] === 'string' && map[v1].startsWith('v2_')) delete map[v1]
  }
  const parts = []
  for (const [k, v] of Object.entries(map)) {
    if (k === 'aliyungf_tc' || k === 'uni_web_token') continue
    if (typeof v !== 'string' || v === '') continue
    parts.push(`${k}=${v}`)
  }
  if (parts.length === 0) {
    // cookieMap 为空/损坏时的兜底：真实 mid 只能来自 cookieMap（顶层已改为 midHash）
    const midFallback = resolveMid(account)
    if (!midFallback || !account.uid || !account.cookieToken) {
      throw new Error(`账号 uid=${account.uid} 凭据不完整（cookieMap 缺失），请重新登录（菜单 L）`)
    }
    return `account_mid_v2=${midFallback}; account_id_v2=${account.uid}; cookie_token_v2=${account.cookieToken}`
  }
  return parts.join('; ')
}

async function listRoles (account, game) {
  const data = await requestJson('GET', withQuery(`${TAKUMI}/binding/api/getUserGameRolesByCookie`, { game_biz: game.biz }), {
    referer: REFERER_ACT, deviceId: account.deviceId, cookie: authCookie(account),
  })
  if (data.retcode !== 0) throw new Error(`获取「${game.label}」角色失败（retcode ${data.retcode}）：${data.message}`)
  return (data.data?.list ?? []).map(role => ({
    uid: role.game_uid, region: role.region, nickname: role.nickname, level: role.level,
  }))
}

async function signInfo (account, game, role) {
  const data = await requestJson('GET', withQuery(`${game.base}${game.info}`, {
    lang: 'zh-cn', act_id: game.actId, region: role.region, uid: role.uid,
  }), {
    referer: REFERER_ACT, deviceId: account.deviceId,
    signgame: game.sendSigngame ? game.signgame : undefined, cookie: authCookie(account),
  })
  if (data.retcode !== 0) throw new Error(`查询「${game.label}」签到状态失败（retcode ${data.retcode}）：${data.message}`)
  return data.data
}

async function doSign (account, game, role) {
  const data = await requestJson('POST', `${game.base}${game.sign}`, {
    referer: REFERER_ACT, deviceId: account.deviceId,
    signgame: game.sendSigngame ? game.signgame : undefined, cookie: authCookie(account),
    body: { lang: 'zh-cn', act_id: game.actId, region: role.region, uid: role.uid },
  })
  return data
}

async function listAwards (account, game) {
  try {
    const data = await requestJson('GET', withQuery(`${game.base}${game.home}`, { lang: 'zh-cn', act_id: game.actId }), {
      referer: REFERER_ACT, deviceId: account.deviceId,
      signgame: game.sendSigngame ? game.signgame : undefined, cookie: authCookie(account),
    })
    const arr = data.data?.awards
    if (!Array.isArray(arr)) return []
    return arr.filter(a => a && typeof a.name === 'string' && a.name !== '')
      .map(a => ({ name: a.name, cnt: typeof a.cnt === 'number' ? a.cnt : 1 }))
  } catch {
    return []
  }
}

function describeReward (signData) {
  if (!signData) return undefined
  const arr = signData.awards
  if (Array.isArray(arr) && arr.length > 0) {
    const a = arr[0]
    if (a && typeof a.name === 'string' && a.name !== '') {
      const cnt = typeof a.cnt === 'number' ? a.cnt : 1
      return `${a.name} ×${cnt}`
    }
  }
  const reward = signData.award ?? signData.today_rewards
  if (!reward) return undefined
  try {
    const text = typeof reward === 'string' ? reward : JSON.stringify(reward)
    return text.length > 200 ? `${text.slice(0, 200)}…` : text
  } catch {
    return undefined
  }
}

function defaultReward (gameKey) {
  switch (gameKey) {
    case 'genshin': return '原石 ×60'
    case 'star_rail': return '星琼 ×20'
    case 'zzz': return '菲林 ×20'
    case 'honkai3': return '水晶 ×30'
    default: return '已领取'
  }
}

/** 执行签到：依次给所有已登录账号签到。可选 uidFilter 只签指定账号。 */
async function runCheckin (requestedKeys, uidFilter) {
  // 修复其他观察项① + R3-05：非法游戏键直接报错中止（校验放在账号检查之前，
  // 无论是否登录都不发起任何签到请求；--json 输出 ok:false、退出码非零）
  const requestedKeysArr = requestedKeys && requestedKeys.length
    ? requestedKeys
    : GAME_KEYS
  const invalidKeys = requestedKeysArr.filter(k => !GAME_KEYS.includes(k))
  if (invalidKeys.length > 0) {
    return { ok: false,
      error: `存在未知游戏键：${invalidKeys.join('、')}。可用：${GAME_KEYS.join(' / ')}。本次未发起任何签到请求。` }
  }
  let accounts = await listReadyAccounts()
  if (uidFilter != null && uidFilter !== '') {
    accounts = accounts.filter(a => String(a.uid) === String(uidFilter))
    if (accounts.length === 0) {
      return { ok: false, error: `未找到 uid=${uidFilter} 的已登录账号，请先登录或检查 uid。` }
    }
  }
  if (accounts.length === 0) {
    return { ok: false, error: '尚未登录米游社账号，请先运行 login qr（扫码）完成登录。' }
  }
  const requested = requestedKeysArr
  if (requested.length === 0) {
    return { ok: false, error: `游戏参数必须是 ${GAME_KEYS.join(' / ')} 之一。` }
  }

  const accountResults = []
  let failedCount = 0
  for (const account of accounts) {
    const results = []
    for (const key of requested) {
      const game = GAMES[key]
      let roles
      try {
        roles = await listRoles(account, game)
      } catch (error) {
        // 取角色失败属真实失败（计入 failedCount）；「无绑定角色」不计入
        results.push({ game: key, label: game.label, signed: false, message: String(error?.message ?? error) })
        continue
      }
      if (roles.length === 0) {
        // 修复 L1：「无绑定角色」显式标记 skipped（不计入失败，也不显示为「未签到」）
        results.push({ game: key, label: game.label, skipped: true, message: '该游戏没有绑定角色。' })
        continue
      }

      let awards = null
      const rewardAt = async (day) => {
        if (awards === null) awards = await listAwards(account, game)
        if (awards.length === 0) return `${defaultReward(key)}（奖励表未取到）`
        const idx = Math.min(Math.max(day - 1, 0), awards.length - 1)
        const a = awards[idx]
        return `${a.name} ×${a.cnt}`
      }

      for (const role of roles) {
        try {
          const info = await signInfo(account, game, role)
          if (info.is_sign) {
            results.push({ game: key, label: game.label, role: role.nickname, uid: role.uid,
              signed: true, alreadySigned: true, totalSignDay: info.total_sign_day,
              reward: await rewardAt(info.total_sign_day ?? 1), message: '今天已签到。' })
            continue
          }
          const sign = await doSign(account, game, role)
          if (sign.retcode === 0 && sign.data?.success === 0) {
            const newTotal = sign.data?.total_sign_day
            const reward = describeReward(sign.data) ?? await rewardAt(newTotal ?? 1)
            results.push({ game: key, label: game.label, role: role.nickname, uid: role.uid,
              signed: true, alreadySigned: false, totalSignDay: newTotal, reward, message: '签到成功。' })
          } else if (sign.retcode === 0 && sign.data?.is_risk) {
            results.push({ game: key, label: game.label, role: role.nickname, uid: role.uid,
              signed: false, message: '触发风控验证码，请稍后在米游社 App 手动签到一次。' })
          } else {
            results.push({ game: key, label: game.label, role: role.nickname, uid: role.uid,
              signed: false, message: `签到失败（retcode ${sign.retcode}）：${sign.message}` })
          }
        } catch (error) {
          results.push({ game: key, label: game.label, role: role.nickname, uid: role.uid,
            signed: false, message: String(error?.message ?? error) })
        }
      }
      await sleep(1200)
    }
    // 统计未成功项（signed === false 显式标记；「无绑定角色」不计入失败）
    for (const r of results) if (r.signed === false) failedCount++
    accountResults.push({ uid: account.uid, midMasked: maskMid(resolveMid(account)), results })
    // 账号之间也稍作间隔，避免高频触发风控
    await sleep(2000)
  }
  const hasFailure = failedCount > 0
  // 修复 F-04：存在失败项时 ok=false + 非零退出码，使入口层 auto 分支追加诊断
  return {
    ok: !hasFailure,
    accountCount: accountResults.length,
    accounts: accountResults,
    hasFailure,
    failedCount,
    error: hasFailure ? `签到存在 ${failedCount} 项未成功（风控 / 接口 / 网络等），详见上方逐项结果` : undefined,
  }
}

/** 列出所有已登录账号在各游戏绑定的角色。可选 uidFilter。 */
async function listAllRoles (uidFilter) {
  let accounts = await listReadyAccounts()
  if (uidFilter != null && uidFilter !== '') {
    accounts = accounts.filter(a => String(a.uid) === String(uidFilter))
    if (accounts.length === 0) {
      return { ok: false, error: `未找到 uid=${uidFilter} 的已登录账号。` }
    }
  }
  if (accounts.length === 0) {
    return { ok: false, error: '尚未登录米游社账号。' }
  }
  const out = []
  for (const account of accounts) {
    const perAccount = []
    for (const key of GAME_KEYS) {
      const game = GAMES[key]
      try {
        const roles = await listRoles(account, game)
        perAccount.push({ game: key, label: game.label, roles })
      } catch (error) {
        perAccount.push({ game: key, label: game.label, error: String(error?.message ?? error) })
      }
      await sleep(800)
    }
    out.push({ uid: account.uid, midMasked: maskMid(resolveMid(account)), data: perAccount })
  }
  return { ok: true, accountCount: out.length, accounts: out }
}

/**
 * 结构化诊断：供 Harness / Agent 类自动工具在「脚本开头」调用一次即可
 * 判断缺什么、下一步该做什么，无需人工推理中文提示。
 * 输出字段固定：status(ok|action_required|error) / reason / next_action / detail。
 */
async function runDiag () {
  // 1) 凭据状态（accounts.json 存在与否 / ready 账号数）
  let accountCount = null
  let accountsError = null
  try {
    accountCount = (await listReadyAccounts()).length
  } catch (error) {
    accountsError = String(error?.message ?? error)
  }

  // 2) 是否有进行中的登录（pending.json）
  let pending = null
  try {
    pending = await readPending()
  } catch { /* 忽略 */ }

  // 3) Node.js 版本（本文件能执行即说明 Node 可用；直接读进程版本，无需子进程）
  const nodeVersion = process.version

  const hasAccount = accountCount != null && accountCount > 0
  const pendingLogin = pending != null && pending.phase === 'qr'

  let status, reason, nextAction, detail
  if (accountCount == null && accountsError) {
    status = 'error'
    reason = '凭据文件不可读或损坏'
    nextAction = '请检查数据目录权限或重新登录'
    detail = accountsError
  } else if (!hasAccount && !pendingLogin) {
    status = 'action_required'
    reason = '尚未登录米游社账号'
    nextAction = '请先手动登录一次：运行 login qr 生成二维码，用米游社 App 扫码后运行 login poll 确认（或直接双击 miyoushe.bat 选 L）'
    detail = '首次使用需扫码登录；登录完成后凭据存入 accounts.json，之后自动签到无需人工干预'
  } else if (hasAccount) {
    status = 'ok'
    reason = `已登录 ${accountCount} 个账号`
    nextAction = '可直接运行 checkin 签到（或双击 miyoushe.bat 选 C）'
    detail = pendingLogin ? '另有扫码登录进行中（运行 login poll 完成）' : ''
  } else {
    // 无账号但扫码登录进行中：给出对应的下一步（修复 D-02；手机验证码登录已移除，
    // 旧 phone 态 pending 不再单独提示——会被下次 login qr 覆盖或 login abort 清理）
    status = 'action_required'
    reason = '扫码登录进行中，尚未确认'
    nextAction = '运行 login poll 完成扫码确认'
    detail = `ticket=${pending.ticket}`
  }

  return {
    ok: status === 'ok',
    status,
    reason,
    next_action: nextAction,
    detail,
    account_count: accountCount ?? 0,
    has_pending_login: Boolean(pendingLogin),
    node_version: nodeVersion,
    data_dir: DATA_DIR,
    accounts_file: ACCOUNTS_FILE,
    tool: 'miyoushe-checkin',
  }
}

/** 把诊断结果渲染为简短中文文本（默认输出，便于人读 / Harness 转发）。 */
function diagText (result) {
  const lines = [
    `[诊断] 状态：${result.status}${result.ok ? '（就绪）' : ''}`,
    `原因：${result.reason}`,
    `下一步：${result.next_action}`,
  ]
  if (result.detail) lines.push(`说明：${result.detail}`)
  lines.push(`数据目录：${result.data_dir}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 接口自检（checkapi）：探测签到端点可达性；DS 签名配对是否失效以 checkin 实际结果为准
// ---------------------------------------------------------------------------

/**
 * 探测单个游戏的签到端点（真实签到路径，携带与 doSign 一致的头与参数）。
 * opts 可传：
 *   - { appVersion, dsSalt }                       用候选值生成 DS 签名探测（checkapi fix 验证用）
 *   - { cookie, uid, region, deviceId }            带真实凭据探测（可选）
 * 返回 { reachable, httpStatus, retcode, message, detail }。不改动任何状态。
 *
 * 判定（基于 JSON 字段，非字符串包含匹配）：
 *   - 网络错误 / HTTP ≥ 400 / 非 JSON 响应        → 端点不可达或已变更（reachable=false）
 *   - retcode === -100 且 message 含签名特征      → DS 签名失效（reachable=false）
 *   - retcode === -100 且 message 为认证/业务类   → 端点存活但需凭据（reachable=true）
 *   - 其他 retcode（0 / -5003 已签到 / -10002 无角色 等）→ 端点存活（reachable=true）
 *
 * ⚠️ 局限：无凭据探测无法验证 DS 签名配对——服务器先做认证/业务校验，签名校验仅在
 * 真实签到（未签到账号 + 有效凭据）时才生效。DS 是否失效最终以 checkin 实际结果为准。
 */
async function probeEndpoint (gameKey, opts = {}) {
  const game = GAMES[gameKey]
  if (!game) return { reachable: false, httpStatus: 0, retcode: null, message: '未知游戏键', detail: '' }
  const url = `${game.base}${game.sign}`
  const body = {
    lang: 'zh-cn', act_id: game.actId,
    region: opts.region ?? 'cn_gq02', uid: opts.uid ?? '0',
  }
  try {
    // 修复 C-08：显式设置 Content-Type，与 doSign 请求等价
    const headers = Object.assign(buildHeaders({
      appVersion: opts.appVersion,
      dsSalt: opts.dsSalt,
      referer: REFERER_ACT,
      deviceId: opts.deviceId ?? '00000000-0000-0000-0000-000000000000',
      signgame: game.sendSigngame ? game.signgame : undefined,
      cookie: opts.cookie,
    }), { 'Content-Type': 'application/json' })
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch {
      return { reachable: false, httpStatus: res.status, retcode: null, message: '非 JSON 响应', detail: text.slice(0, 200) }
    }
    if (res.status >= 400) {
      return { reachable: false, httpStatus: res.status, retcode: data.retcode ?? null, message: String(data.message ?? ''), detail: text.slice(0, 200) }
    }
    const retcode = data.retcode
    const message = String(data.message ?? '')
    // 仅当服务器真的返回签名类错误时判为 DS 失效（实测：无凭据/已签到场景下服务器不校验签名）
    const signatureBroken = retcode === -100 && /签名|invalid|\bDS\b/i.test(message)
    return { reachable: !signatureBroken, httpStatus: res.status, retcode, message, detail: text.slice(0, 200) }
  } catch (error) {
    return { reachable: false, httpStatus: 0, retcode: null, message: '', detail: String(error?.message ?? error) }
  }
}

/**
 * checkapi：逐游戏探测签到端点（真实签到路径），检测端点可达性。
 * 注意：本探测为无凭据的端点可达性检查，能发现端点变更/拒绝请求，但无法验证
 * DS 签名配对（服务器仅在真实签到时校验签名）——DS 是否失效以 checkin 实际结果为准。
 */
async function runCheckApi () {
  // 修复 C-10：凭据文件损坏时不影响端点探测，返回带 accounts_error 字段
  let accountsError = null
  let accounts = []
  try {
    accounts = await listReadyAccounts()
  } catch (error) {
    accountsError = String(error?.message ?? error)
  }
  const hasAccount = accounts.length > 0
  const results = []
  let allOk = true
  let anyOk = false
  let signatureBroken = false
  for (const key of GAME_KEYS) {
    const probe = await probeEndpoint(key)
    results.push({ game: key, label: GAMES[key].label, ...probe })
    if (probe.reachable) anyOk = true
    else allOk = false
    // 服务器明确返回签名类错误 → DS 配对失效
    if (probe.retcode === -100 && /签名|invalid|\bDS\b/i.test(probe.message)) signatureBroken = true
  }
  let status, reason, nextAction
  // 修复 C-08：区分网络错误（httpStatus===0）与接口变更/拒绝请求
  const networkErrors = results.filter(r => r.httpStatus === 0)
  const hasNetworkErrors = networkErrors.length > 0
  // 修复 R3-04：凭据损坏时强制 status=error（端点可达性仍如实展示，
  // 但整体状态不再显示 ok——避免「凭据损坏」被淹没为正常结果）
  if (accountsError) {
    status = 'error'
    reason = `凭据文件异常：${accountsError}。端点探测结果如下（仅供参考，凭据损坏时无法验证签名配对）`
    nextAction = '请先处理凭据：运行 `login logout` 清空后重新登录，或手动检查数据目录（accounts.json 是否损坏）'
  } else if (signatureBroken) {
    status = 'error'
    reason = '服务器返回签名校验失败——APP_VERSION / DS_SALT 配对已失效（米哈游更新了接口）'
    nextAction = '运行 `checkapi fix` 交互式更新配对（须严格配对），或设置 MIYOUSHI_APP_VERSION / MIYOUSHI_DS_SALT 环境变量'
  } else if (!anyOk && hasNetworkErrors && networkErrors.length === results.length) {
    // 修复 R3-04：网络归因仅在全部端点均为网络错误时成立；混合场景单独说明
    status = 'error'
    reason = '所有签到端点均无法连接（网络错误：断网 / DNS / TLS / 代理等），请先检查本机网络与代理设置'
    nextAction = '检查网络连接与代理后重试；若网络正常仍失败，运行 `checkapi fix` 修正接口参数'
  } else if (!anyOk && hasNetworkErrors) {
    // 混合场景：部分端点网络错误 + 部分端点 HTTP 拒绝/不可达
    status = 'error'
    reason = `部分签到端点无法连接（网络错误），其余端点不可达或拒绝请求（疑似接口变更）。请先检查本机网络与代理，再确认接口参数`
    nextAction = '检查网络连接与代理后重试；若网络正常仍失败，运行 `checkapi fix` 修正接口参数'
  } else if (!anyOk) {
    status = 'error'
    reason = '所有签到端点均不可达或拒绝请求（疑似米哈游更新了接口路径或拒绝了请求）'
    nextAction = '运行 `checkapi fix` 修正，或手动核对 APP_VERSION / DS_SALT 与端点配置'
  } else if (allOk) {
    status = 'ok'
    reason = '全部签到端点可达，接口未失效。注意：DS 签名配对的有效性无法在无凭据探测中验证（服务器仅在真实签到时校验），最终以 checkin 实际结果为准'
    nextAction = '可直接签到；若签到返回 -100，说明 DS 配对失效，运行 `checkapi fix` 更新'
  } else {
    status = 'action_required'
    reason = '部分签到端点不可达，可能是个别游戏接口变更或临时风控，建议人工确认'
    nextAction = '稍后重试，或运行 `checkapi fix` 更新 APP_VERSION / DS_SALT'
  }
  return {
    ok: status === 'ok',
    status,
    reason,
    next_action: nextAction,
    has_account: hasAccount,
    account_count: accounts.length,
    accounts_error: accountsError ?? undefined,   // 修复 C-10：凭据损坏时附带错误信息
    app_version: APP_VERSION,
    ds_salt_masked: DS_SALT.slice(0, 6) + '***',
    endpoints: results,
    tool: 'miyoushe-checkin',
  }
}

/**
 * checkapi fix：交互式修正 APP_VERSION / DS_SALT。
 * 读取用户输入的新版本号与盐值，用【新值】探测签到端点（验证端点可达性）后写入
 * 数据目录下的 overrides.json（下次运行自动加载，无需改源码）。
 *
 * ⚠️ 注意：无凭据探测只能验证端点可达性，无法验证 DS 签名配对是否正确
 * （服务器仅在真实签到时校验签名）。保存后请运行 checkin 确认；若仍返回 -100，
 * 说明配对不正确，可删除 overrides.json 恢复默认。
 */
async function runFixApiVersion () {
  // 修复观察项：stdin 非 TTY（管道重定向）时，readline 连续 question 会静默退出 0
  // 且不执行校验——明确提示并退出非零，避免自动化/Harness 调用「看似成功、实际未执行」
  if (process.stdin.isTTY === false || process.stdin.isTTY === undefined) {
    console.log('❌ checkapi fix 需要交互式终端（当前 stdin 非 TTY，无法接收输入）。')
    console.log('   请在终端直接运行 node miyoushe.js checkapi fix 交互式输入；')
    console.log('   或设置环境变量 MIYOUSHI_APP_VERSION / MIYOUSHI_DS_SALT 临时覆盖接口参数。')
    process.exitCode = 1
    return
  }
  const readline = await import('node:readline')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ask = q => new Promise(resolve => rl.question(q, resolve))
  console.log('—— 修正米哈游接口参数（APP_VERSION / DS_SALT）——')
  console.log('说明：米哈游更新接口后需配对更新这两个值，否则签到返回 -100。')
  console.log(`当前 APP_VERSION：${APP_VERSION}`)
  console.log(`当前 DS_SALT：${DS_SALT.slice(0, 6)}***（已掩码）`)
  const newVersion = (await ask('请输入新的米游社 App 版本号（回车=保持当前值）：')).trim()
  const newSalt = (await ask('请输入新的 DS_SALT（回车=保持当前值）：')).trim()
  const finalVersion = newVersion || APP_VERSION
  const finalSalt = newSalt || DS_SALT
  // 修复 C-03：原值与新值完全一致时提示未修改，不写入 overrides.json
  if (finalVersion === APP_VERSION && finalSalt === DS_SALT) {
    rl.close()
    console.log('未修改任何参数（APP_VERSION / DS_SALT 均与当前值一致），不写入 overrides.json。')
    console.log('如需修正，请重新运行 checkapi fix 并输入新值。')
    return
  }
  // 输入格式校验（修复 C-03：拦截明显手误；配对正确性需真实签到确认，此处不校验）
  if (newVersion && !/^\d+\.\d+\.\d+$/.test(finalVersion)) {
    rl.close()
    console.log(`❌ 版本号格式不正确：${finalVersion}。应为「主.次.修订」格式（如 2.109.0）。`)
    process.exitCode = 1
    return
  }
  // 修复 C-03：DS_SALT 格式校验（当前社区盐值为 32 位十六进制）
  if (newSalt && !/^[0-9a-fA-F]{32}$/.test(finalSalt)) {
    rl.close()
    console.log(`❌ DS_SALT 格式不正确：${finalSalt.slice(0, 20)}...。应为 32 位十六进制字符串（如 d9200c846b10886e8c874fc33c8f308b）。`)
    process.exitCode = 1
    return
  }
  // 验证：用【新值】探测签到端点是否可达（修复 F-01：不再用旧值探测）
  const probe = await probeEndpoint('genshin', { appVersion: finalVersion, dsSalt: finalSalt })
  if (!probe.reachable) {
    rl.close()
    console.log(`❌ 用新值探测端点不可达（${probe.detail.slice(0, 120)}），请确认输入是否正确。`)
    process.exitCode = 1
    return
  }
  // 修复 C-03：探测 retcode === -100 时拒绝保存（服务器明确拒绝该配对）
  if (probe.retcode === -100) {
    rl.close()
    console.log(`❌ 用新值探测端点返回 -100（${probe.message}），说明配对不正确，拒绝保存。`)
    process.exitCode = 1
    return
  }
  // 写入 overrides.json（持久化，下次运行自动加载；修复 C-03：原子写入）
  const overridesFile = join(DATA_DIR, 'overrides.json')
  await mkdir(DATA_DIR, { recursive: true })
  const tmp = `${overridesFile}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify({
    app_version: finalVersion, ds_salt: finalSalt, updated_at: new Date().toISOString(),
  }, null, 2), 'utf8')
  await rename(tmp, overridesFile)
  rl.close()
  console.log(`✅ 已保存接口参数修正（APP_VERSION=${finalVersion}）。`)
  console.log(`   下次运行将自动加载 ${overridesFile}，无需改源码。`)
  console.log('   ⚠️ 请运行 checkin 确认配对有效：若签到仍返回 -100，说明配对不正确，')
  console.log('      可删除该 overrides.json 文件（或取消 MIYOUSHI_APP_VERSION / MIYOUSHI_DS_SALT 环境变量）恢复默认。')
}

// ---------------------------------------------------------------------------
// 命令行接口
// ---------------------------------------------------------------------------

const BOOL_FLAGS = new Set(['json', 'open', 'help'])

function parseArgs (argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const body = a.slice(2)
      const eq = body.indexOf('=')
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1)
      } else if (BOOL_FLAGS.has(body)) {
        flags[body] = true
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) { flags[body] = next; i++ }
        else flags[body] = true
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function openFile (path) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', path], { detached: true, stdio: 'ignore' }).unref()
    else if (process.platform === 'darwin') spawn('open', [path], { detached: true, stdio: 'ignore' }).unref()
    else spawn('xdg-open', [path], { detached: true, stdio: 'ignore' }).unref()
  } catch { /* 忽略 */ }
}

function printHelp () {
  console.log(`
米游社自动签到 —— 独立 CLI 版本（零外部依赖，仅需 Node.js 18.14+，支持多账号）

登录（可登录多个账号）：
  扫码登录
    node miyoushe.js login qr [--open]     生成二维码（终端内直接显示字符二维码，可对着屏幕扫）
    node miyoushe.js login poll [--wait N] 轮询扫码结果，完成登录

  其它
    node miyoushe.js login status          查看已登录的所有账号
    node miyoushe.js login logout [uid]    清除凭据（带 uid 只移除该账号，否则清空全部）
    node miyoushe.js login abort           中止当前登录并清理二维码文件

诊断（供 Harness / 自动化调用，输出固定结构 status/next_action，便于判断缺什么）：
  node miyoushe.js diag          简短中文诊断（默认）
  node miyoushe.js diag --json   JSON 结构化诊断

接口自检（探测签到端点可达性；DS 签名配对是否失效以 checkin 实际结果为准）：
  node miyoushe.js checkapi          逐游戏探测签到端点可达性（无凭据探测无法验证 DS 签名配对）
  node miyoushe.js checkapi fix      交互式修正 APP_VERSION / DS_SALT（写入 overrides.json）

签到 / 查询（默认给所有已登录账号各执行一次）：
  node miyoushe.js checkin [游戏...] [--uid <uid>]   每日签到（缺省=全部游戏、全部账号）
  node miyoushe.js roles [--uid <uid>]               列出已绑定的游戏角色

游戏键：genshin(原神) / star_rail(星穹铁道) / zzz(绝区零) / honkai3(崩坏3)

通用选项：
  --json    以 JSON 输出（便于脚本 / 自动化工具解析）
  --open    （仅 login qr）自动用系统默认程序打开二维码图片
  --uid     只针对指定 uid 的账号执行（checkin / roles）

数据目录：${DATA_DIR}
  （多账号凭据 accounts.json、登录进行中 pending.json、二维码均存放于此；
   可用环境变量 MIYOUSHI_DATA_DIR 覆盖。旧 account.json 会自动迁移到 accounts.json。
   登录成功后会自动清理 qr 目录下的二维码文件，避免累积。
   隐私：accounts.json 顶层仅存 midHash（SHA-256）；cookieMap.account_mid_v2
   因签到 Cookie 需服务器校验而保留真实值。）

说明：仅支持国服账号；触发风控验证码时需先在米游社 App 手动签到一次。
`)
}

async function main () {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const cmd = positional[0] ?? 'help'
  const asJson = Boolean(flags.json)

  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    printHelp()
    return
  }

  if (cmd === 'diag') {
    const result = await runDiag()
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else console.log(diagText(result))
    // 修复 C-06：diag 退出码约定（ok=0；action_required=2；error=1）
    if (result.status === 'error') process.exitCode = 1
    else if (result.status === 'action_required') process.exitCode = 2
    return
  }

  if (cmd === 'checkapi') {
    const sub = positional[1] ?? 'check'
    if (sub === 'fix') {
      await runFixApiVersion()
      return
    }
    const result = await runCheckApi()
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(`[接口自检] 状态：${result.status}${result.ok ? '（接口正常）' : ''}`)
      console.log(`原因：${result.reason}`)
      console.log(`下一步：${result.next_action}`)
      // 修复 R3-04：凭据文件异常时文本输出显式提示（此前只在 JSON 中出现，
      // 入口层/人工看不到「凭据损坏」这一关键信息）
      if (result.accounts_error) {
        console.log('⚠️ 凭据文件异常：' + String(result.accounts_error).split('\n')[0])
      }
      console.log('')
      console.log('各游戏端点探测结果：')
      for (const r of result.endpoints) {
        const tag = r.reachable ? '✅ 可达' : '❌ 不可达'
        console.log(`  ${r.label}（${r.game}）：${tag}${r.httpStatus ? '，HTTP ' + r.httpStatus : ''}${r.detail ? ' — ' + r.detail.slice(0, 80) : ''}`)
      }
    }
    // 退出码（修复 M3：对齐 diag 约定）：ok=0；action_required=2（部分端点不可达，
    // 疑似个别接口变更/临时风控，可交互式修正）；error=1（凭据损坏 / 网络故障 /
    // 签名失效等——入口层按提示引导对应处理，不再一律引导修正接口参数）
    if (result.status === 'action_required') process.exitCode = 2
    else if (result.status !== 'ok') process.exitCode = 1
    return
  }

  if (cmd === 'login') {
    const action = positional[1] ?? 'status'
    if (action === 'qr') {
      const dir = flags.dir ? String(flags.dir) : undefined
      const result = await loginStart(dir)
      if (asJson) console.log(JSON.stringify(result, null, 2))
      else {
        console.log(result.ok ? `✅ 二维码已生成` : `❌ ${result.error}`)
        if (result.ok) {
          console.log('')
          console.log(result.terminal)
          console.log('')
          console.log(`   PNG: ${result.pngPath}`)
          console.log(`   SVG: ${result.qrPath}`)
          console.log(`   ${result.note}`)
          if (flags.open) openFile(result.pngPath)
        }
      }
      if (!result.ok) process.exitCode = 1
      return
    }
    if (action === 'poll') {
      const ticket = flags.ticket ? String(flags.ticket) : undefined
      // 修复 R-05.6：--wait 需为正数值（秒）；非法值（非数/NaN/≤0）立即报错而非静默结束轮询
      let waitSeconds = undefined
      if (flags.wait !== undefined && flags.wait !== null && flags.wait !== true) {
        waitSeconds = Number(flags.wait)
        if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) {
          console.error('❌ --wait 必须是正数（秒）：例如 --wait 240')
          process.exitCode = 1
          return
        }
      } else if (flags.wait === true) {
        console.error('❌ --wait 缺少数值参数：应为 --wait <秒>，例如 --wait 240')
        process.exitCode = 1
        return
      }
      const result = await loginPoll(ticket, waitSeconds)
      if (asJson) console.log(JSON.stringify(result, null, 2))
      else {
        if (result.status === 'confirmed') console.log(`✅ 登录成功（uid=${result.uid}, mid=${result.midMasked}）`)
        else if (result.status === 'waiting') console.log(`⏳ ${result.note}`)
        else console.log(`❌ ${result.error}`)
      }
      if (result.status === 'failed') process.exitCode = 1
      return
    }
    if (action === 'abort') {
      await loginAbortCommand(asJson)
      return
    }
    if (action === 'status') {
      const accounts = await listReadyAccounts()
      if (accounts.length === 0) {
        console.log('尚未登录任何账号。请先运行 login qr（扫码）完成登录。')
      } else {
        console.log(`已登录 ${accounts.length} 个账号：`)
        for (const a of accounts) {
          console.log(`  uid=${a.uid}，mid=${maskMid(resolveMid(a))}`)
        }
        console.log(`凭据文件：${ACCOUNTS_FILE}`)
      }
      return
    }
    if (action === 'logout') {
      const uid = positional[2]
      const result = await removeAccount(uid)
      // 修复 R-05.3：仅「清除全部」（未带 uid）时才清 pending；
      // 带 uid 移除单个账号不应影响其他账号进行中的登录。
      if (!uid) {
        await clearPending()
        // 修复 C-02：清除全部时一并清理凭据类备份残留（.corrupt-* / account.json.bak）
        const cleaned = await cleanupCredentialBackups()
        if (cleaned.removed > 0) console.log(`已清理 ${cleaned.removed} 个凭据备份残留文件（${cleaned.names.join(', ')}）。`)
      }
      if (result.removed) {
        if (uid) console.log(`已移除账号 uid=${uid}。`)
        else console.log('已清除全部登录凭据。')
      } else {
        console.log(`❌ ${result.error}`)
        process.exitCode = 1
      }
      return
    }
    console.error(`未知的 login 子命令：${action}（可用：qr / poll / status / logout / abort）`)
    process.exitCode = 1
    return
  }

  if (cmd === 'checkin') {
    const games = positional.slice(1)
    // 修复其他观察项③：--uid 缺值时显式拦截布尔真值
    if (flags.uid === true) {
      console.error('❌ --uid 缺少数值参数：应为 --uid <uid>，例如 --uid 123456789')
      process.exitCode = 1
      return
    }
    const uidFilter = flags.uid ? String(flags.uid) : undefined
    const result = await runCheckin(games.length ? games : undefined, uidFilter)
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      // 修复 F-04：存在失败项时非零退出码，供入口层（auto 分支）追加诊断
      if (!result.ok) process.exitCode = 1
      return
    }
    // 早退错误（未登录 / uid 未找到 / 游戏参数错误）：无逐项结果可打印
    if (!result.ok && !result.accounts) {
      console.log(`❌ ${result.error}`)
      process.exitCode = 1
      return
    }
    // 修复 F-04：无论成败都打印逐项结果（便于定位哪一项失败），
    // 再在存在失败项时打印错误摘要并设非零退出码。
    console.log(`米游社每日签到结果（共 ${result.accountCount} 个账号）：`)
    for (const acct of result.accounts) {
      console.log(`  ── 账号 uid=${acct.uid}（mid=${acct.midMasked}）──`)
      for (const r of acct.results) {
        // 修复 L1：skipped（无绑定角色）优先判定，避免被误读为「未签到」
        const tag = r.skipped ? '（无绑定角色）' : (r.signed ? (r.alreadySigned ? '（今日已签）' : '（签到成功）') : '（未签到）')
        const reward = r.reward ? `，奖励 ${r.reward}` : ''
        const role = r.role ? `${r.role}(${r.uid})` : ''
        const note = r.message ? ` — ${r.message}` : ''
        console.log(`    ${r.label}${role ? ' ' + role : ''} ${tag}${reward}${note}`)
      }
    }
    if (!result.ok) {
      console.log(`❌ ${result.error}`)
      process.exitCode = 1
    }
    return
  }

  if (cmd === 'roles') {
    // 修复其他观察项③：--uid 缺值时显式拦截布尔真值
    if (flags.uid === true) {
      console.error('❌ --uid 缺少数值参数：应为 --uid <uid>，例如 --uid 123456789')
      process.exitCode = 1
      return
    }
    const uidFilter = flags.uid ? String(flags.uid) : undefined
    const result = await listAllRoles(uidFilter)
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else if (!result.ok) {
      console.log(`❌ ${result.error}`)
      process.exitCode = 1
    } else {
      console.log(`已绑定的游戏角色（共 ${result.accountCount} 个账号）：`)
      for (const acct of result.accounts) {
        console.log(`  ── 账号 uid=${acct.uid}（mid=${acct.midMasked}）──`)
        for (const g of acct.data) {
          if (g.error) { console.log(`    ${g.label}：${g.error}`); continue }
          if (!g.roles.length) { console.log(`    ${g.label}：未绑定角色`); continue }
          for (const role of g.roles) console.log(`    ${g.label}：${role.nickname}（uid=${role.uid}，区=${role.region}，等级=${role.level}）`)
        }
      }
    }
    return
  }

  console.error(`未知命令：${cmd}（可用：help / diag / checkapi / login / checkin / roles）`)
  printHelp()
  process.exitCode = 1
}

main().catch(error => {
  console.error(`运行出错：${error?.message ?? error}`)
  process.exitCode = 1
})