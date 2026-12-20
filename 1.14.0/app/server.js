#!/usr/bin/env node
'use strict'

/**
 * DooTask「内部系统网关」1.14.0
 * - 门户页 + 管理员配置页（应用内维护系统清单，热生效）
 * - 免密进入：填了「免密账号/密码」的系统，网关在服务端登录上游，把会话令牌注入页面 localStorage，用户从 DooTask 打开即已登录
 * - 1.14.0 起免密有两种方式：token（注入 localStorage）与 cookie（网关登录后把上游会话 cookie 种到网关域名下）
 * - 零依赖：只用 Node 内置模块
 * 路由（容器内视角，对外都在 BASE_PATH 前缀下）：
 *   /                 门户
 *   /systems.json     门户用的清单
 *   /admin/           管理员配置页
 *   /admin/api/*      清单读写、连通性测试
 *   /<key>/...        反代到 SYSTEMS 里的内网地址
 */

const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const tls = require('node:tls')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

/* ---------------- 1.10.9：启动参数从数据卷读 ----------------
   DooTask 应用商店每次安装/升级都会按 config.yml 的 fields 重新生成 docker-compose.yml，
   手写进去的 ADMIN_TOKEN / GW_SECRET 这类环境变量会被整段丢掉（2026-12-19 就这么丢过一次，
   口令通道失效、免密密码也解不开）。这些值改从 /data/settings.json 读，数据卷不会被重装清掉。
   优先级：容器环境变量 > settings.json > 代码默认值。 */
;(function loadSettingsFile() {
  const dir = process.env.DATA_DIR || '/data'
  const file = path.join(dir, 'settings.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return // 没有这个文件是正常情况，继续走环境变量
  }
  let cfg
  try {
    cfg = JSON.parse(raw)
  } catch (e) {
    console.error('[gateway] ' + file + ' 不是合法 JSON，已忽略：' + e.message)
    return
  }
  if (!cfg || typeof cfg !== 'object') return
  const keys = ['ADMIN_TOKEN', 'GW_SECRET', 'SESSION_GUARD', 'DOOTASK_API', 'AUDIT_LOG', 'ALLOW_INSECURE_TLS']
  const applied = []
  keys.forEach((k) => {
    const v = cfg[k]
    if (v === undefined || v === null || v === '') return
    if (process.env[k]) return // 环境变量优先，便于临时覆盖
    process.env[k] = String(v)
    applied.push(k)
  })
  if (applied.length) console.log('[gateway] 启动参数取自 ' + file + '：' + applied.join(', '))
})()

const PORT = Number(process.env.PORT || 8080)
const BASE_PATH = (process.env.BASE_PATH || '/apps/gateway').replace(/\/+$/, '')
const DATA_DIR = process.env.DATA_DIR || '/data'
const STORE_FILE = path.join(DATA_DIR, 'systems.json')
// 1.8.0：每次保存前留一份快照，出错能一键回滚
const HISTORY_DIR = path.join(DATA_DIR, 'history')
const HISTORY_KEEP = 30
const ADMIN_USERS = new Set(
  String(process.env.ADMIN_USERS || '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
)
const MAX_REWRITE = 20 * 1024 * 1024
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,30}$/
const RESERVED = new Set(['admin', 'systems.json', 'healthz', 'favicon.ico', 'whoami', '__gw_shim.js', '__gw_sso'])

/* ---------------- 1.10.0 安全加固相关配置 ---------------- */
// DooTask 主程序的内部地址，用来校验登录态（如 http://dootask-php-32c614:20000）
const DOOTASK_API = String(process.env.DOOTASK_API || '').replace(/\/+$/, '')
// off：不校验（行为同 1.9.0）｜warn：只记日志放行｜enforce：未登录直接拒
const SESSION_GUARD = String(process.env.SESSION_GUARD || 'off').toLowerCase()
// 管理口令：配置后可用 X-GW-Token / ?token= 获得管理权限，作为会话校验的兜底
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || '')
// 免密密码的落盘密钥：配置后 password 以 AES-256-GCM 密文保存
const GW_SECRET = String(process.env.GW_SECRET || '')
/* ---------------- 1.10.11：入口链接自带签名身份 ----------------
   浏览器点链接、iframe 加载都是普通 GET，带不了 X-GW-User-Id；DooTask 又是跨站 iframe，
   SameSite 会把会话 cookie 挡掉（实测 cookieLen=0）。结果就是「自己建的条目自己打不开」：
   门户能列出来，点进去 403。这里把 uid 用密钥签名后写进地址，服务端验签即认。
   签名只解决「你是谁」，不解决「能不能进内网系统」——上游系统自己的登录照旧。 */
const NAV_SECRET = GW_SECRET || ADMIN_TOKEN || 'gw-nav-fallback'
function signNavUid(uid) {
  return crypto.createHmac('sha256', NAV_SECRET).update('nav:' + String(uid)).digest('hex').slice(0, 24)
}
function navQuery(uid) {
  const u = String(uid || '').trim()
  return u ? 'u=' + encodeURIComponent(u) + '&s=' + signNavUid(u) : ''
}
/* 1.10.12：把身份放进路径前缀 /s/<uid>.<sig>/<key>/…
   原因：手机端 DooTask 的 WebView 不给第三方 iframe 存 cookie（日志里登录成功后每个请求仍是 cookie=无），
   而内网系统自己的子资源（/status、/api/xxx）不会带 query。身份写进路径，相对/绝对子资源解析后天然带着它。 */
function navSeg(uid) {
  const u = String(uid || '').trim()
  return u ? 's/' + encodeURIComponent(u) + '.' + signNavUid(u) : ''
}
function verifyNavSig(u, s) {
  if (!u || !s || !UID_RE.test(u)) return ''
  const want = signNavUid(u)
  const a = Buffer.from(want)
  const b = Buffer.from(s)
  if (a.length !== b.length) return ''
  return crypto.timingSafeEqual(a, b) ? u : ''
}
function navUid(req) {
  try {
    const q = new URL(req.url, 'http://gw.local').searchParams
    const byQuery = verifyNavSig(String(q.get('u') || '').trim(), String(q.get('s') || '').trim())
    if (byQuery) return byQuery
    const m = /\/s\/([0-9A-Za-z_-]{1,32})\.([a-f0-9]{24})(?:\/|$)/.exec(req.url || '')
    if (m) return verifyNavSig(m[1], m[2])
    return ''
  } catch (e) {
    return ''
  }
}
/* ---------------- 1.10.11：DooTask 官方身份通道（postMessage + token 换身份） ----------------
   1.10.10 的签名地址只解决了「门户里点进来的那条链接」，一旦换页、刷新、点内嵌页里的链接就又不认识人了。
   DooTask 微应用有官方协议：iframe 发 {dootask:2,kind:'hello'}，宿主回 welcome（内含用户 token），
   之后还能调 getUserInfo。门户页拿到 token 后 POST /session/login，服务端用这个 token 向 DooTask
   主程序 /api/users/info 换到真实 userid，再发一个自己 HMAC 签名的会话 cookie。
   这样后续所有请求（含 iframe 内子页、WebSocket）都能靠 cookie 认人，不依赖浏览器给不给发 DooTask 的 cookie。 */
const SESS_COOKIE = 'gw_sid'
const SESS_MAX_AGE = 7 * 24 * 3600

function signSession(uid, exp) {
  return crypto.createHmac('sha256', NAV_SECRET).update('sess:' + String(uid) + ':' + String(exp)).digest('hex').slice(0, 24)
}
function readCookie(req, name) {
  const raw = req.headers.cookie || ''
  if (!raw) return ''
  const parts = raw.split(';')
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    const eq = p.indexOf('=')
    if (eq < 0) continue
    if (p.slice(0, eq).trim() !== name) continue
    try { return decodeURIComponent(p.slice(eq + 1).trim()) } catch (e) { return p.slice(eq + 1).trim() }
  }
  return ''
}
function sessionUid(req) {
  const val = readCookie(req, SESS_COOKIE)
  if (!val) return ''
  const bits = val.split('.')
  if (bits.length !== 3) return ''
  const uid = bits[0]
  const exp = Number(bits[1])
  const sig = bits[2]
  if (!UID_RE.test(uid) || !(exp > Date.now())) return ''
  const want = signSession(uid, exp)
  const a = Buffer.from(want)
  const b = Buffer.from(sig)
  if (a.length !== b.length) return ''
  return crypto.timingSafeEqual(a, b) ? uid : ''
}
function sessionCookieHeader(req, uid) {
  const exp = Date.now() + SESS_MAX_AGE * 1000
  const val = String(uid) + '.' + exp + '.' + signSession(uid, exp)
  const secure = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' || !!req.socket.encrypted
  return SESS_COOKIE + '=' + val + '; Path=/; Max-Age=' + SESS_MAX_AGE + '; HttpOnly; ' +
    (secure ? 'SameSite=None; Secure' : 'SameSite=Lax')
}
// 用用户 token 向 DooTask 主程序确认「这个 token 对应谁」
function verifyToken(token) {
  return new Promise((resolve) => {
    if (!DOOTASK_API) return resolve({ ok: false, reason: 'no_api' })
    let target
    try { target = new URL(DOOTASK_API + '/api/users/info') } catch (e) { return resolve({ ok: false, reason: 'bad_api' }) }
    const isHttps = target.protocol === 'https:'
    let done = false
    const finish = (v) => { if (done) return; done = true; resolve(v) }
    const r = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method: 'GET',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      timeout: 6000,
      agent: false,
    }, (pres) => {
      let buf = ''
      pres.setEncoding('utf8')
      pres.on('data', (c) => { if (buf.length < 64 * 1024) buf += c })
      pres.on('end', () => {
        if (pres.statusCode !== 200) return finish({ ok: false, reason: 'api_' + pres.statusCode })
        let j = null
        try { j = JSON.parse(buf) } catch (e) { j = null }
        const d = j && j.data && typeof j.data === 'object' ? j.data : null
        const uid = d ? String(d.userid || d.id || '') : ''
        if (!uid || !UID_RE.test(uid)) return finish({ ok: false, reason: 'no_user' })
        finish({ ok: true, uid, name: String(d.nickname || d.name || '') })
      })
    })
    r.on('timeout', () => { try { r.destroy() } catch (e) {} finish({ ok: false, reason: 'timeout' }) })
    r.on('error', () => finish({ ok: false, reason: 'unreachable' }))
    r.end()
  })
}

// 上游 https 证书校验：默认校验，只有显式设置才放行自签证书
const ALLOW_INSECURE_TLS = process.env.ALLOW_INSECURE_TLS === '1'
// 1.10.6：按系统单独放行自签证书（insecure: true），比全局开洞更精细
function tlsCheckOff(sys) {
  return ALLOW_INSECURE_TLS || !!(sys && sys.insecure)
}
// 审计日志
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log')
const AUDIT_ON = process.env.AUDIT_LOG !== '0'
// 管理接口限流（每 IP 每分钟次数）
const TEST_RATE_MAX = Number(process.env.TEST_RATE_MAX || 10)
const TEST_RATE_WINDOW = 60 * 1000
const rateBuckets = new Map()
// 1.10.3：管理口令失败锁定。口令一旦配短了，不锁就等于允许无限次猜
const TOKEN_FAIL_MAX = Number(process.env.TOKEN_FAIL_MAX || 5)
const TOKEN_FAIL_LOCK = 10 * 60 * 1000
const tokenGuard = new Map()
// 会话校验结果缓存：sha1(cookie) -> {uid, name, admin, exp}
const sessCache = new Map()
const SESS_TTL_OK = 60 * 1000
const SESS_TTL_BAD = 15 * 1000
// 只有 enforce 才强制要求可信身份；off/warn 阶段保留旧兜底，避免升级后立刻失去管理权
const TRUST_LEGACY = SESSION_GUARD !== 'enforce' && !ADMIN_TOKEN
// 免密进入用：响应签名密钥（进程级随机，重启即失效；页面里的注入地址 10 分钟内有效）
const SSO_SECRET = crypto.randomBytes(32)
const SSO_TOKEN_TTL = 60 * 1000
const ssoCache = new Map()

/* 进程级兜底：任何一次代理异常都不该让整个容器退出（退出即 nginx 502） */
process.on('uncaughtException', (err) => {
  try { console.error('[gateway] uncaughtException:', (err && err.stack) || err) } catch (e) {}
})
process.on('unhandledRejection', (reason) => {
  try { console.error('[gateway] unhandledRejection:', (reason && reason.stack) || reason) } catch (e) {}
})

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/* ----------------------------- 清单校验 ----------------------------- */

// 免密进入配置（可选）。账号为空 = 不启用；密码为空 = 沿用上一次保存的密码
function normalizeSso(raw, errors, where) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${where}的免密配置格式不对`)
    return null
  }
  const account = String(raw.account || '').trim()
  if (!account) return null
  const password = String(raw.password || '')
  const mode = String(raw.mode || 'token').toLowerCase() === 'cookie' ? 'cookie' : 'token'
  let loginPath = String(raw.loginPath || (mode === 'cookie' ? '/api/login' : '/api/auth/login')).trim()
  if (!loginPath.startsWith('/') || /\s/.test(loginPath)) {
    errors.push(`${where}的免密登录接口要以 / 开头且不含空格`)
    return null
  }
  const tokenKey = String(raw.tokenKey || 'zx_token').trim() || 'zx_token'
  const tokenField = String(raw.tokenField || 'token').trim() || 'token'
  // cookie 模式：上游登录接口吃哪个字段名（老板日程这类自写服务用 username/password）
  const userField = String(raw.userField || 'username').trim() || 'username'
  const passField = String(raw.passField || 'password').trim() || 'password'
  return { mode, account, password, loginPath, tokenKey, tokenField, userField, passField }
}

/* -------- 1.10.7 可见范围 --------
   每条系统带 visible 字段：
     all     —— 所有登录 DooTask 的人都能看到
     private —— 只有创建者（owner）本人能看到
     users   —— 创建者 + users 里列出的人能看到
   老数据没有 visible 字段时按 all 处理：升级不能让现有入口突然消失。
   「默认仅自己可见」由管理页对新增行显式给出 private 来实现。 */
const VISIBLE_MODES = new Set(['all', 'private', 'users'])
const UID_RE = /^[0-9A-Za-z_-]{1,32}$/

function normalizeVisible(raw) {
  if (raw === undefined || raw === null || raw === '') return 'all'
  const v = String(raw).trim().toLowerCase()
  return VISIBLE_MODES.has(v) ? v : 'all'
}

function normalizeUsers(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  raw.forEach((u) => {
    const s = String(u == null ? '' : u).trim()
    if (UID_RE.test(s) && out.indexOf(s) < 0) out.push(s)
  })
  return out
}

function normalizeItems(raw, source) {
  const errors = []
  if (!Array.isArray(raw)) return { items: [], errors: [`${source} 必须是数组`] }
  const items = []
  const seen = new Set()
  raw.forEach((item, idx) => {
    const where = `第 ${idx + 1} 条`
    if (!item || typeof item !== 'object') {
      errors.push(`${where}不是对象`)
      return
    }
    const key = String(item.key || '').toLowerCase().trim()
    if (!KEY_RE.test(key)) {
      errors.push(`${where}的 key「${item.key}」不合法（只允许小写字母、数字、- 和 _，最长 31 位）`)
      return
    }
    if (RESERVED.has(key)) {
      errors.push(`${where}的 key「${key}」是保留字，换一个（admin / systems.json 等）`)
      return
    }
    if (seen.has(key)) {
      errors.push(`${where}的 key「${key}」重复`)
      return
    }
    let target
    try {
      target = new URL(String(item.url || '').trim())
    } catch {
      errors.push(`${where}的 url「${item.url}」不是合法地址`)
      return
    }
    if (!/^https?:$/.test(target.protocol)) {
      errors.push(`${where}的 url 只支持 http/https`)
      return
    }
    if (target.search || target.hash) {
      errors.push(`${where}的 url 不要带 ? 参数或 # 片段`)
      return
    }
    seen.add(key)
    items.push({
      key,
      name: String(item.name || key).trim() || key,
      note: String(item.note || '').trim(),
      embed: item.embed !== false,
      landscape: normLandscape(item.landscape),
      insecure: item.insecure === true,
      owner: String(item.owner || '').trim(),
      visible: normalizeVisible(item.visible),
      users: normalizeUsers(item.users),
      pin: String(item.pin || '').trim(),
      url: target.href.replace(/\/+$/, ''),
      target,
      sso: normalizeSso(item.sso, errors, where),
    })
  })
  return { items, errors }
}

function decorate(item) {
  return {
    key: item.key,
    name: item.name,
    note: item.note,
    embed: item.embed,
    landscape: normLandscape(item.landscape),
    insecure: item.insecure === true,
    owner: String(item.owner || ''),
    visible: item.visible || 'all',
    users: Array.isArray(item.users) ? item.users : [],
    pin: String(item.pin || ''),
    url: item.url,
    target: new URL(item.url),
    prefix: BASE_PATH + '/' + item.key,
    sso: item.sso || null,
  }
}

// 对外（接口、门户）只给账号，不给密码
function maskedSso(item) {
  if (!item.sso) return null
  return {
    mode: item.sso.mode || 'token',
    account: item.sso.account,
    hasPassword: !!item.sso.password,
    loginPath: item.sso.loginPath,
    tokenKey: item.sso.tokenKey,
    tokenField: item.sso.tokenField,
    userField: item.sso.userField || 'username',
    passField: item.sso.passField || 'password',
  }
}

function publicItem(item) {
  return {
    key: item.key,
    name: item.name,
    note: item.note,
    embed: item.embed,
    landscape: normLandscape(item.landscape),
    insecure: item.insecure === true,
    owner: String(item.owner || ''),
    visible: item.visible || 'all',
    users: Array.isArray(item.users) ? item.users : [],
    url: item.url,
    sso: maskedSso(item),
  }
}

// 落盘必须带密码，否则重启后免密失效
function storedItem(item) {
  const base = {
    key: item.key,
    name: item.name,
    note: item.note,
    embed: item.embed,
    landscape: normLandscape(item.landscape),
    insecure: item.insecure === true,
    owner: String(item.owner || ''),
    visible: item.visible || 'all',
    users: Array.isArray(item.users) ? item.users : [],
    pin: String(item.pin || ''),
    url: item.url,
  }
  if (item.sso) {
    base.sso = {
      mode: item.sso.mode || 'token',
      account: item.sso.account,
      password: encPwd(item.sso.password),
      loginPath: item.sso.loginPath,
      tokenKey: item.sso.tokenKey,
      tokenField: item.sso.tokenField,
      userField: item.sso.userField || 'username',
      passField: item.sso.passField || 'password',
    }
  }
  return base
}

/* ------------------------------ 清单存储 ------------------------------ */

let systems = []
let byKey = new Map()
let storeMtime = 0

function applyItems(items) {
  systems = items.map(decorate)
  byKey = new Map(systems.map((s) => [s.key, s]))
}

// 1.12.0：landscape 支持三档 —— false 直连 / true 强制大屏 / 'auto' 按手机方位自动选
function normLandscape(v) {
  if (v === true || v === 1) return true
  if (typeof v === 'string') {
    const t = v.toLowerCase().trim()
    if (t === 'auto') return 'auto'
    if (t === 'true' || t === '1' || t === 'yes' || t === 'on') return true
  }
  return false
}
function pad2(n) { return (n < 10 ? '0' : '') + n }

// 写盘前把当前清单复制到 /data/history，最多保留最近 HISTORY_KEEP 份
function snapshotStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return null
    fs.mkdirSync(HISTORY_DIR, { recursive: true })
    const d = new Date()
    const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
      pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
    let name = 'systems-' + stamp + '.json'
    let i = 1
    while (fs.existsSync(path.join(HISTORY_DIR, name))) {
      name = 'systems-' + stamp + '-' + i + '.json'
      i += 1
    }
    fs.copyFileSync(STORE_FILE, path.join(HISTORY_DIR, name))
    const files = fs.readdirSync(HISTORY_DIR).filter((f) => /^systems-.*\.json$/.test(f)).sort()
    while (files.length > HISTORY_KEEP) {
      try { fs.unlinkSync(path.join(HISTORY_DIR, files.shift())) } catch { /* 忽略 */ }
    }
    return name
  } catch (err) {
    console.error('[gateway] 生成清单快照失败：' + err.message)
    return null
  }
}

function listHistory() {
  try {
    fs.mkdirSync(HISTORY_DIR, { recursive: true })
    return fs.readdirSync(HISTORY_DIR)
      .filter((f) => /^systems-.*\.json$/.test(f))
      .sort()
      .reverse()
      .map((f) => {
        const full = path.join(HISTORY_DIR, f)
        let count = 0
        let time = 0
        try {
          count = JSON.parse(fs.readFileSync(full, 'utf8')).length
          time = fs.statSync(full).mtimeMs
        } catch { /* 坏文件也列出来 */ }
        return { file: f, count, time }
      })
  } catch {
    return []
  }
}

function writeStore(items) {
  snapshotStore()
  const payload = JSON.stringify(items.map(storedItem), null, 2)
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const tmp = STORE_FILE + '.tmp'
  fs.writeFileSync(tmp, payload, 'utf8')
  fs.renameSync(tmp, STORE_FILE)
  storeMtime = fs.statSync(STORE_FILE).mtimeMs
}

function loadStore() {
  // 1) 优先读管理员在页面里保存的清单
  try {
    const stat = fs.statSync(STORE_FILE)
    storeMtime = stat.mtimeMs
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
    const { items, errors } = normalizeItems(raw, '数据文件')
    errors.forEach((e) => console.error('[gateway] ' + e))
    applyItems(items)
    console.log('[gateway] 清单来自 ' + STORE_FILE + '，共 ' + items.length + ' 个系统')
    return
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[gateway] 读取清单失败：' + err.message)
  }

  // 2) 首次启动：用安装时填的 SYSTEMS_JSON 作为种子
  let seed = []
  try {
    const raw = JSON.parse(process.env.SYSTEMS_JSON || '[]')
    const { items, errors } = normalizeItems(raw, 'SYSTEMS_JSON')
    errors.forEach((e) => console.error('[gateway] ' + e))
    seed = items.map(storedItem)
  } catch (err) {
    console.error('[gateway] SYSTEMS_JSON 不是合法 JSON：' + err.message)
  }
  applyItems(normalizeItems(seed, 'SYSTEMS_JSON').items)
  try {
    writeStore(systems)
    console.log('[gateway] 已用安装配置初始化 ' + STORE_FILE + '，共 ' + systems.length + ' 个系统')
  } catch (err) {
    console.error('[gateway] 初始化数据文件失败（改动不会持久化）：' + err.message)
  }
}

// 外部直接改文件也能生效：请求时对比 mtime
function reloadIfChanged() {
  try {
    const stat = fs.statSync(STORE_FILE)
    if (stat.mtimeMs !== storeMtime) {
      storeMtime = stat.mtimeMs
      const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
      const { items, errors } = normalizeItems(raw, '数据文件')
      errors.forEach((e) => console.error('[gateway] ' + e))
      applyItems(items)
      console.log('[gateway] 检测到清单变更，已热加载，共 ' + items.length + ' 个系统')
    }
  } catch {
    /* 文件不存在或暂时不可读时忽略 */
  }
}

loadStore()

/* ------------------------------ 静态资源 ------------------------------ */

function readAsset(name) {
  return fs.readFileSync(path.join(__dirname, name), 'utf8')
}
const PORTAL = readAsset('portal.html')
const ADMIN_PAGE = readAsset('admin.html')
const VIEW_PAGE = readAsset('view.html')
const OPS_PAGE = readAsset('ops.html')
// 没带口令时给一个输口令的页面，避免用户停在一行英文提示里
const OPS_NOAUTH = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>运维面板</title><style>html,body{margin:0;height:100%}body{display:grid;place-items:center;background:#f5f7f6;font:15px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;color:#1f2d3d}form{background:#fff;border:1px solid #e6ebef;border-radius:14px;padding:22px;width:min(320px,calc(100vw - 40px))}h1{font-size:16px;margin:0 0 12px}input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #e6ebef;border-radius:9px;font-size:16px;outline:none}input:focus{border-color:#18a058}button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:9px;background:#18a058;color:#fff;font-size:15px}a{display:block;margin-top:12px;text-align:center;color:#7a8794;font-size:13px;text-decoration:none}</style></head><body><form id="f"><h1>需要管理口令</h1><input id="t" type="password" placeholder="管理口令" autocomplete="off" autofocus><button type="submit">进入</button><a href="../">返回门户</a></form><script>document.getElementById('f').addEventListener('submit',function(e){e.preventDefault();var v=document.getElementById('t').value.trim();if(!v)return;location.href=location.pathname+'?t='+encodeURIComponent(v)})</script></body></html>`


/* ------------------------------ 通用工具 ------------------------------ */

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/* ---------------- 1.10.0 会话校验 / 审计 / 限流 ---------------- */

function safeEqual(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  if (x.length !== y.length) return false
  try { return crypto.timingSafeEqual(x, y) } catch (e) { return false }
}

// 用浏览器带来的 DooTask cookie 向主程序确认「这人是谁」。
// 这是本应用唯一可信的身份来源：cookie 由 DooTask 签发，网关只做转发确认。
function verifySession(req) {
  return new Promise((resolve) => {
    const cookie = req.headers.cookie || ''
    // 1.10.1：把「为什么没认出身份」记在这次请求上，/api/me 会原样吐出，便于现场定位
    const dg = { cookieLen: cookie.length, names: cookie ? cookie.split(';').map(function (s) { return s.split('=')[0].trim() }).join('|') : '', status: 0, note: '' }
    req.dtDiag = dg
    if (!DOOTASK_API) { dg.note = '网关未配置 DOOTASK_API'; return resolve(null) }
    if (!cookie) { dg.note = '浏览器没有发送任何 cookie'; return resolve(null) }
    const ck = crypto.createHash('sha1').update(cookie).digest('hex')
    const hit = sessCache.get(ck)
    if (hit && hit.exp > Date.now()) {
      dg.status = hit.uid ? 200 : 0
      dg.note = hit.uid ? '缓存命中' : '缓存：会话无效'
      return resolve(hit.uid ? hit : null)
    }
    let target
    try { target = new URL(DOOTASK_API + '/api/user') } catch (e) { return resolve(null) }
    const isHttps = target.protocol === 'https:'
    let done = false
    const finish = (val) => { if (done) return; done = true; resolve(val) }
    const r = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname,
      method: 'GET',
      headers: { cookie, accept: 'application/json' },
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      timeout: 4000,
      agent: false,
    }, (pres) => {
      let buf = ''
      pres.setEncoding('utf8')
      pres.on('data', (c) => { if (buf.length < 64 * 1024) buf += c })
      pres.on('end', () => {
        dg.status = pres.statusCode
        if (pres.statusCode !== 200) {
          dg.note = 'DooTask /api/user 返回 ' + pres.statusCode
          sessCache.set(ck, { uid: '', exp: Date.now() + SESS_TTL_BAD })
          return finish(null)
        }
        let d = null
        try {
          const j = JSON.parse(buf)
          d = j && j.data && typeof j.data === 'object' ? j.data : j
        } catch (e) { d = null }
        const uid = d ? String(d.userid || d.id || '') : ''
        if (!uid) {
          sessCache.set(ck, { uid: '', exp: Date.now() + SESS_TTL_BAD })
          return finish(null)
        }
        dg.note = '已校验通过'
        const rec = { uid, name: String(d.nickname || ''), exp: Date.now() + SESS_TTL_OK }
        sessCache.set(ck, rec)
        if (sessCache.size > 2000) {
          const now = Date.now()
          for (const [k, v] of sessCache) if (v.exp <= now) sessCache.delete(k)
        }
        finish(rec)
      })
    })
    r.on('timeout', () => { try { r.destroy() } catch (e) {} finish(null) })
    r.on('error', () => finish(null))
    r.end()
  })
}

function clientIp(req) {
  // 1.10.5：DooTask 前面有 nginx + appstore 两层，取最靠右的那段才是真正连进来的地址；
  // 取最左段等于把 X-Forwarded-For 第一段交给客户端伪造
  const xr = req.headers['x-real-ip']
  if (typeof xr === 'string' && xr.trim()) return xr.trim()
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length) return parts[parts.length - 1]
  }
  return (req.socket && (req.socket.remoteAddress || '')) || ''
}

function rateLimited(ip, max, win) {
  const now = Date.now()
  const b = rateBuckets.get(ip)
  if (!b || b.exp <= now) { rateBuckets.set(ip, { n: 1, exp: now + win }); return false }
  b.n += 1
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.exp <= now) rateBuckets.delete(k)
  }
  return b.n > max
}

function tokenState(req) {
  const ip = clientIp(req) || '?'
  const st = tokenGuard.get(ip)
  const now = Date.now()
  if (!st || !st.until || st.until <= now) return { ip: ip, locked: false, n: st ? st.n : 0 }
  return { ip: ip, locked: true, left: Math.ceil((st.until - now) / 1000) }
}

function tokenFail(req) {
  const ip = clientIp(req) || '?'
  const now = Date.now()
  const st = tokenGuard.get(ip) || { n: 0, until: 0 }
  st.n += 1
  if (st.n >= TOKEN_FAIL_MAX) { st.until = now + TOKEN_FAIL_LOCK; st.n = 0 }
  tokenGuard.set(ip, st)
  if (tokenGuard.size > 5000) {
    for (const [k, v] of tokenGuard) if (!v.until || v.until <= now) tokenGuard.delete(k)
  }
  return st
}

function tokenPass(req) {
  tokenGuard.delete(clientIp(req) || '?')
}

function audit(req, action, extra) {
  if (!AUDIT_ON) return
  try {
    const line = JSON.stringify(Object.assign({
      t: new Date().toISOString(),
      ip: clientIp(req),
      uid: req.dtUid || '',
      action: action,
    }, extra || {})) + '\n'
    fs.appendFile(AUDIT_FILE, line, () => {})
  } catch (e) {}
}

// 免密密码：配了 GW_SECRET 就加密落盘；读的时候兼容历史明文
function encPwd(plain) {
  const s = String(plain == null ? '' : plain)
  if (!s || !GW_SECRET) return s
  if (s.indexOf('enc:v1:') === 0) return s
  try {
    const iv = crypto.randomBytes(12)
    const key = crypto.createHash('sha256').update(GW_SECRET).digest()
    const c = crypto.createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([c.update(s, 'utf8'), c.final()])
    return 'enc:v1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
  } catch (e) { return s }
}

function decPwd(stored) {
  const s = String(stored == null ? '' : stored)
  if (s.indexOf('enc:v1:') !== 0) return s
  if (!GW_SECRET) return ''
  try {
    const raw = Buffer.from(s.slice(7), 'base64')
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const body = raw.subarray(28)
    const key = crypto.createHash('sha256').update(GW_SECRET).digest()
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv)
    d.setAuthTag(tag)
    return Buffer.concat([d.update(body), d.final()]).toString('utf8')
  } catch (e) { return '' }
}

// DooTask 桌面客户端外壳固定跑在 localhost:22223；同源请求本来就不需要 CORS 头。
// 1.9.0 起不再回显任意 Origin，避免任意站点跨源读取内网清单与代理内容。
const CORS_ALLOW_HOSTS = new Set(['localhost:22223', '127.0.0.1:22223'])
function allowedOrigin(origin, host) {
  if (!origin) return null
  try {
    const u = new URL(origin)
    if (CORS_ALLOW_HOSTS.has(u.host)) return origin
    if (host && u.host === String(host).toLowerCase()) return origin
  } catch (e) {}
  return null
}

function joinPath(base, rest) {
  return base.replace(/\/+$/, '') + (rest.startsWith('/') ? rest : '/' + rest)
}

// 外部前缀：nginx 传 X-Forwarded-Prefix 最准；没传就退回 BASE_PATH
function extPrefix(req) {
  const raw = req.headers['x-forwarded-prefix']
  if (typeof raw === 'string' && raw.trim()) return raw.trim().replace(/\/+$/, '')
  return BASE_PATH
}

function rewriteLocation(loc, sys, prefix) {
  const origin = sys.target.origin
  if (loc.startsWith(origin)) return prefix + loc.slice(origin.length)
  const proto = '//' + sys.target.host
  if (loc.startsWith(proto)) return prefix + loc.slice(proto.length)
  if (loc.startsWith('/') && !loc.startsWith('//')) return prefix + loc
  return loc
}

function rewriteCookies(cookies, sys, prefix) {
  return cookies.map((cookie) => {
    let value = String(cookie).replace(/;\s*Domain=[^;]*/i, '')
    value = value.replace(/;\s*Path=([^;]*)/i, (m, p) => {
      const raw = (p || '/').trim()
      if (raw === '/' || raw === '') return '; Path=' + prefix
      if (raw.startsWith(prefix)) return m
      return '; Path=' + prefix + (raw.startsWith('/') ? raw : '/' + raw)
    })
    if (!/;\s*Path=/i.test(value)) value += '; Path=' + prefix
    return value
  })
}

/* ----------------------------- 免密进入（SSO） ----------------------------- */

function signSso(key, exp) {
  return crypto.createHmac('sha256', SSO_SECRET).update(key + '|' + exp).digest('hex').slice(0, 32)
}

// 注入到页面 <head> 最前面的同步脚本：先写 localStorage，再让上游自己的 JS 启动
function ssoTag(sys, prefix) {
  const exp = String(Date.now() + 10 * 60 * 1000)
  return '<script src="' + prefix + '/__gw_sso?e=' + exp + '&sig=' + signSso(sys.key, exp) + '"></script>'
}

function loginUpstream(sys) {
  return new Promise((resolve, reject) => {
    const sso = sys.sso
    const target = sys.target
    const isHttps = target.protocol === 'https:'
    const payload = JSON.stringify({ account: sso.account, password: decPwd(sso.password), remember: true })
    let settled = false
    const done = (fn, v) => { if (!settled) { settled = true; fn(v) } }
    const up = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: 'POST',
      path: joinPath(target.pathname.replace(/\/+$/, ''), sso.loginPath),
      headers: {
        host: target.host,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        accept: 'application/json',
        'accept-encoding': 'identity',
        'user-agent': 'dootask-intranet-gateway/1.14.0',
      },
      rejectUnauthorized: !tlsCheckOff(sys),
      agent: false,
    }, (pres) => {
      const chunks = []
      pres.on('data', (c) => chunks.push(c))
      pres.on('end', () => {
        let data = {}
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* 非 JSON 响应 */ }
        if (pres.statusCode >= 400) {
          return done(reject, new Error('登录接口返回 ' + pres.statusCode + (data && data.error ? '：' + data.error : '')))
        }
        const token = data && data[sso.tokenField]
        if (!token) return done(reject, new Error('登录响应里没有 ' + sso.tokenField + ' 字段'))
        done(resolve, { token: String(token) })
      })
      pres.on('error', (err) => done(reject, err))
    })
    up.on('error', (err) => done(reject, err))
    up.setTimeout(8000, () => up.destroy(new Error('登录接口 8 秒无响应')))
    up.end(payload)
  })
}

/* 1.14.0：cookie 型免密。
   老板日程（rc）这类自写服务用的是「登录接口 + 会话 cookie」，不接受注入令牌，
   所以网关改成替用户登录一次，把上游下发的会话 cookie 改写成网关前缀下的 cookie 种给浏览器，
   之后浏览器每次请求都会带上它，代理层原样转发即可。 */
const autoState = new Map() // key -> { cookie, ok, msg, at, failAt, redirectAt }

function loginUpstreamCookie(sys) {
  return new Promise((resolve, reject) => {
    const sso = sys.sso
    const target = sys.target
    const isHttps = target.protocol === 'https:'
    const body = {}
    body[sso.userField || 'username'] = sso.account
    body[sso.passField || 'password'] = decPwd(sso.password)
    const payload = JSON.stringify(body)
    let settled = false
    const done = (fn, v) => { if (!settled) { settled = true; fn(v) } }
    const up = (isHttps ? https : http).request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: 'POST',
      path: joinPath(target.pathname.replace(/\/+$/, ''), sso.loginPath),
      headers: {
        host: target.host,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        accept: 'application/json',
        'accept-encoding': 'identity',
        'user-agent': 'dootask-intranet-gateway/1.14.0',
      },
      rejectUnauthorized: !tlsCheckOff(sys),
      agent: false,
    }, (pres) => {
      const chunks = []
      pres.on('data', (c) => chunks.push(c))
      pres.on('end', () => {
        let data = {}
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* 非 JSON 响应 */ }
        if (pres.statusCode >= 400) {
          const why = (data && (data.message || data.error)) || ('HTTP ' + pres.statusCode)
          return done(reject, new Error('登录接口返回：' + why))
        }
        const cookies = pres.headers['set-cookie'] || []
        if (!cookies.length) return done(reject, new Error('登录成功但上游没有下发 cookie'))
        done(resolve, { cookies, data })
      })
      pres.on('error', (err) => done(reject, err))
    })
    up.on('error', (err) => done(reject, err))
    up.setTimeout(8000, () => up.destroy(new Error('登录接口 8 秒无响应')))
    up.end(payload)
  })
}

// 返回 true 表示已经接管这次请求（回 302），false 表示交给正常代理
async function cookieAutoLogin(req, res, sys, prefix, rest) {
  const sso = sys.sso
  if (!sso || sso.mode !== 'cookie') return false
  const st = autoState.get(sys.key) || {}
  // 浏览器已经带着上游会话 cookie，说明登录态在，直接进
  if (st.cookie && String(req.headers.cookie || '').includes(st.cookie + '=')) return false
  // 刚 302 过一次却还是没带上 cookie：5 秒内不再重试，避免把用户转成循环
  if (st.redirectAt && Date.now() - st.redirectAt < 5000) return false
  // 登录失败后 30 秒冷却，避免每次刷新都去打上游登录接口
  if (st.failAt && Date.now() - st.failAt < 30000) return false

  let got
  try {
    got = await loginUpstreamCookie(sys)
  } catch (err) {
    autoState.set(sys.key, Object.assign({}, st, { ok: false, msg: err.message, failAt: Date.now() }))
    console.warn('[gateway] ' + sys.key + ' 免密登录失败：' + err.message)
    return false
  }
  const name = String(got.cookies[0]).split('=')[0].trim()
  autoState.set(sys.key, { cookie: name, ok: true, msg: '', at: Date.now(), redirectAt: Date.now() })
  res.writeHead(302, {
    // 必须用带前缀的地址回跳：容器内看到的 req.url 可能是被 nginx 剥掉前缀的 /rc/
    location: prefix + (rest && rest !== '/' && rest !== '' ? rest : '/'),
    'set-cookie': rewriteCookies(got.cookies, sys, prefix),
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end()
  audit(req, 'auto_login', { key: sys.key, cookie: name })
  return true
}

function autoStatus(key) {
  const st = autoState.get(key)
  if (!st) return null
  return { ok: st.ok !== false, msg: st.msg || '', at: st.at || 0 }
}

function ssoJs(sys, entry) {
  return '(function(){try{window.localStorage.setItem(' + JSON.stringify(sys.sso.tokenKey) + ',' +
    JSON.stringify(entry.token) + ')}catch(e){}})();'
}

async function handleSso(req, res, url, sys) {
  const eStr = String(url.searchParams.get('e') || '')
  const sig = String(url.searchParams.get('sig') || '')
  const exp = Number(eStr)
  const jsHead = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }
  const warn = (msg) => {
    res.writeHead(200, jsHead)
    res.end('(function(){try{console.warn(' + JSON.stringify('[gateway] ' + msg) + ')}catch(e){}})();')
  }
  if (!exp || Math.abs(Date.now() - exp) > 15 * 60 * 1000) return warn('注入地址已过期，请刷新页面')

  let ok = false
  try {
    const want = signSso(sys.key, eStr)
    ok = want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))
  } catch { ok = false }
  if (!ok) {
    res.writeHead(403, jsHead)
    return res.end('(function(){try{console.warn("[gateway] 免密签名无效")}catch(e){}})();')
  }

  let entry = ssoCache.get(sys.key)
  if (!entry || entry.account !== sys.sso.account || Date.now() - entry.at > SSO_TOKEN_TTL) {
    try {
      const r = await loginUpstream(sys)
      entry = { account: sys.sso.account, token: r.token, at: Date.now() }
      ssoCache.set(sys.key, entry)
      console.log('[gateway] 免密登录成功：' + sys.key + '（' + sys.sso.account + '）')
    } catch (err) {
      ssoCache.delete(sys.key)
      console.error('[gateway] 免密登录失败：' + sys.key + ' ' + err.message)
      return warn('免密登录失败：' + err.message)
    }
  }
  res.writeHead(200, jsHead)
  res.end(ssoJs(sys, entry))
}

/* ------------------------------ 响应改写 ------------------------------ */

function buildShim(sys, prefix) {
  const P = JSON.stringify(prefix)
  const O = JSON.stringify(sys.target.origin)
  const H = JSON.stringify('//' + sys.target.host)
  return '(function(){var P=' + P + ',O=' + O + ',H=' + H + ';' +
    'function fix(u){if(typeof u!=="string")return u;if(u.indexOf(P)===0)return u;' +
    'if(u.indexOf(O)===0)return P+u.slice(O.length);if(u.indexOf(H)===0)return P+u.slice(H.length);' +
    'if(u.charAt(0)==="/"&&u.charAt(1)!=="/")return P+u;return u;}' +
    'var f=window.fetch;if(f){window.fetch=function(i,o){try{if(typeof i==="string"){i=fix(i);}' +
    'else if(i&&i.url){i=new Request(fix(i.url),i);}}catch(e){}return f.call(this,i,o);};}' +
    'var x=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){return x.call(this,m,fix(u));};' +
    '["pushState","replaceState"].forEach(function(n){var o=history[n];history[n]=function(s,t,u){return o.call(this,s,t,u==null?u:fix(u));};});' +
    'var w=window.open;window.open=function(){var a=arguments;try{if(a.length){a[0]=fix(a[0]);}}catch(e){}return w.apply(window,a);};' +
    // 运行时才生成的元素（列表卡片、播放器）里的地址：上游把 /uploads/x.mp4 这种根绝对路径直接写进 innerHTML，
    // 浏览器会按「当前域名根」去取，等于绕出网关，落到 DooTask 首页返回一段 HTML，视频自然放不了。
    'var ATTR=["src","href","poster","data-src","data-url"];' +
    'function fixEl(el){if(!el||el.nodeType!==1)return;' +
    'for(var i=0;i<ATTR.length;i++){var v=el.getAttribute(ATTR[i]);' +
    'if(v&&v.charAt(0)==="/"&&v.charAt(1)!=="/"){var nv=fix(v);if(nv!==v){try{el.setAttribute(ATTR[i],nv);}catch(e){}}}}' +
    'if(el.querySelectorAll){var ls=el.querySelectorAll("[src],[href],[poster],[data-src],[data-url]");' +
    'for(var j=0;j<ls.length;j++){if(ls[j].nodeType===1)fixEl(ls[j]);}}}' +
    // ---- 移动端播放增强（1.4.2）----
    // 上游播放器没有原生控制条、也没有全屏入口：手机上既看不到播放键也没法全屏。
    // 这里只对触屏设备补 controls + 全屏按钮，桌面保持不变。
    'var TOUCH=false;try{TOUCH=((navigator.maxTouchPoints||0)>0)||(window.matchMedia&&window.matchMedia("(pointer:coarse)").matches);}catch(e){}' +
    'var fsUntil=0;' +
    'function fsOpen(u){try{var w=window.open(u,"_blank");if(!w)location.href=u;}catch(e){try{location.href=u;}catch(e2){}}}' +
    'function full(v){var u=v.currentSrc||v.src||"";' +
    'try{if(v.webkitEnterFullscreen){v.webkitEnterFullscreen();return;}}catch(e){}' +
    'try{if(v.requestFullscreen){v.requestFullscreen().catch(function(){fsOpen(u);});return;}}catch(e){}' +
    'try{if(v.webkitRequestFullscreen){v.webkitRequestFullscreen();return;}}catch(e){}fsOpen(u);}' +
    'function tip(v,msg){if(!v)return;try{var d=v.__gwTip;if(!d){d=document.createElement("div");' +
    'd.style.cssText="position:absolute;left:8px;right:8px;bottom:64px;z-index:7;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.78);color:#ffd9d9;font-size:12px;text-align:center;line-height:1.5";' +
    '(v.parentNode||document.body).appendChild(d);v.__gwTip=d;}d.textContent=msg;}catch(e){}}' +
    'function enhVideo(v){if(!v||v.nodeType!==1||v.__gwEnh)return;v.__gwEnh=1;' +
    'try{v.setAttribute("playsinline","");v.setAttribute("webkit-playsinline","");' +
    'if(TOUCH){v.setAttribute("controls","");v.setAttribute("x5-playsinline","");' +
    'var box=v.parentNode||document.body;' +
    'if(box&&!box.querySelector(".gw-fs-btn")){var b=document.createElement("button");' +
    'b.type="button";b.className="gw-fs-btn";b.textContent="全屏";' +
    'b.style.cssText="position:absolute;right:10px;top:10px;z-index:6;padding:6px 12px;border:1px solid rgba(255,255,255,.45);border-radius:999px;background:rgba(0,0,0,.55);color:#fff;font-size:12px;line-height:1.4";' +
    'b.addEventListener("click",function(ev){ev.preventDefault();ev.stopPropagation();full(v);});box.appendChild(b);}' +
    // 上游那个 30px 的小圆点在手机（尤其 iOS 内嵌 WebView）里经常点不动，播放根本起不来：加一个大号「播放」浮层
    'var pb=box&&box.querySelector(".gw-big-play");' +
    'if(!pb){pb=document.createElement("button");pb.type="button";pb.className="gw-big-play";pb.textContent="▶ 播放";' +
    'pb.style.cssText="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:8;padding:14px 24px;border:0;border-radius:999px;background:rgba(0,0,0,.62);color:#fff;font-size:16px;letter-spacing:1px";' +
    'pb.addEventListener("click",function(ev){ev.preventDefault();ev.stopPropagation();pb.style.display="none";' +
    'var pr=null;try{pr=v.play();}catch(e){}' +
    'if(pr&&pr.catch){pr.catch(function(err){tip(v,"播放被系统拦截 "+((err&&err.name)||"")+"，已用系统播放器打开");try{fsOpen(v.currentSrc||v.src);}catch(e2){}});}' +
    '});box.appendChild(pb);}' +
    'v.addEventListener("playing",function(){try{if(pb&&pb.parentNode)pb.parentNode.removeChild(pb);}catch(e){}});' +
    'v.addEventListener("error",function(){if(!TOUCH)return;tip(v,"视频加载失败 code="+(v.error?v.error.code:"?")+"，可点右上角「全屏」用系统播放器打开");});' +
    'v.addEventListener("canplay",function(){if(v.__gwTip&&v.__gwTip.parentNode)v.__gwTip.parentNode.removeChild(v.__gwTip);v.__gwTip=null;});' +
    '}}catch(e){}}' +
    'function enhTree(el){if(!el||el.nodeType!==1)return;if(el.tagName==="VIDEO")enhVideo(el);' +
    'if(el.querySelectorAll){var vs=el.querySelectorAll("video");for(var i=0;i<vs.length;i++)enhVideo(vs[i]);}}' +
    // 手机上原生控制条会与上游自定义控制条叠在一起，触屏时隐藏后者（进度由原生控制条显示）
    'if(TOUCH){try{var st=document.createElement("style");st.textContent=".guard-bar{display:none!important}";' +
    '(document.head||document.documentElement).appendChild(st);}catch(e){}}' +
    // 进全屏时部分机型会触发 window.blur，上游会因此自动暂停；全屏前后 5 秒内放行这次 blur
    'document.addEventListener("fullscreenchange",function(){fsUntil=document.fullscreenElement?Date.now()+5000:0;},true);' +
    'window.addEventListener("webkitbeginfullscreen",function(){fsUntil=Date.now()+5000;},true);' +
    'window.addEventListener("webkitendfullscreen",function(){fsUntil=0;},true);' +
    'window.addEventListener("blur",function(e){if(Date.now()<fsUntil){try{e.stopImmediatePropagation();}catch(x){}}},true);' +
    'if(window.MutationObserver){try{var mo=new MutationObserver(function(muts){' +
    'for(var i=0;i<muts.length;i++){var m=muts[i];' +
    'if(m.type==="attributes"){fixEl(m.target);continue;}' +
    'for(var j=0;j<m.addedNodes.length;j++){var nd=m.addedNodes[j];if(nd.nodeType===1){fixEl(nd);enhTree(nd);}}}' +
    '});' +
    'mo.observe(document.documentElement,{childList:true,subtree:true,attributes:true,' +
    'attributeFilter:ATTR});}catch(e){}}' +
    'try{enhTree(document.documentElement);}catch(e){}' +
    '})();'
}

function rewriteHtml(body, sys, prefix) {
  const P = prefix
  let out = body.split(sys.target.origin).join(P)
  out = out.split('//' + sys.target.host).join(P)

  out = out.replace(
    /((?:href|src|action|formaction|poster|data-src|data-url|background)\s*=\s*)(["'])(\/(?!\/)[^"'<>]*)\2/gi,
    (m, pre, q, u) => (u.indexOf(prefix) === 0 ? m : pre + q + P + u + q)
  )
  out = out.replace(
    /((?:href|src|action|formaction)\s*=\s*)(\/(?!\/)[^\s"'<>`]+)/gi,
    (m, pre, u) => (u.indexOf(prefix) === 0 ? m : pre + P + u)
  )
  out = out.replace(/(url\(\s*)(['"]?)(\/(?!\/)[^'")]*)\2/gi,
    (m, pre, q, u) => pre + q + P + u + q)

  // <meta http-equiv="refresh" content="0;url=/login.html">
  out = out.replace(/(http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=)(\/[^"';]*)/gi,
    (m, pre, u) => pre + (u.indexOf(prefix) === 0 ? u : P + u))

  const shim = '<script src="' + prefix + '/__gw_shim.js"></script>'
  // 页面内联脚本里的跳转也要改写：<script>location.replace('/login.html')</script>
  const locSub = (m, head, q, u) => (u.indexOf(prefix) === 0 ? m : head + q + prefix + u + q)
  out = out.replace(JS_LOC_CALL_RE, locSub)
  out = out.replace(JS_LOC_ASSIGN_RE, locSub)
  if (sys.sso && (sys.sso.mode || 'token') === 'token') {
    const tag = ssoTag(sys, prefix)
    if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + tag)
    else out = tag + out
  }
  // 语义上要在 app 自己的脚本之前执行，所以放在 head 最前面
  const np = nextPatchTag(prefix)
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + np)
  else out = np + out
  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, shim + '</head>')
  return shim + out
}

/* 1.14.0：上游登录页被网关 302 过来时通常不带 next，登录成功后应用自己跳 "/" 就跳出网关前缀了
   （老板日程 login.html 第 284 行就是这么写的）。这里在 <head> 最前补上 next=<前缀>/，
   让应用原有的回跳逻辑生效，不需要改上游一行代码。 */
function nextPatchTag(prefix) {
  const js = '(function(){try{var P=' + JSON.stringify(prefix) +
    ',p=location.pathname;' +
    'if(!/\\/login(\\.html)?\\/?$/.test(p))return;' +
    'var q=new URLSearchParams(location.search);' +
    'if(q.get("next")||q.get("redirect")||q.get("returnUrl")||q.get("return"))return;' +
    'var s=location.search||"";' +
    'history.replaceState(null,"",p+s+(s?"&":"?")+"next="+encodeURIComponent(P+"/")+(location.hash||""));' +
    '}catch(e){}})();'
  return '<script>' + js + '</script>'
}

// 脚本里的跳转最容易漏：location.replace('/login.html') 之类会直接把浏览器送出网关
// 只改「跳转目标」这一种写法，不动普通字符串，避免误伤
const JS_LOC_CALL_RE = /(location\s*\.\s*(?:href|replace|assign)\s*(?:[=(]\s*))(["'])(\/(?!\/)[^"']*)\2/g
const JS_LOC_ASSIGN_RE = /((?:window\s*\.\s*)?location\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/g

function rewriteJs(body, sys, prefix) {
  let out = body.split(sys.target.origin).join(prefix)
  out = out.split('//' + sys.target.host).join(prefix)
  const sub = (m, head, q, u) => (u.indexOf(prefix) === 0 ? m : head + q + prefix + u + q)
  out = out.replace(JS_LOC_CALL_RE, sub)
  out = out.replace(JS_LOC_ASSIGN_RE, sub)
  return out
}

function rewriteCss(body, sys, prefix) {
  const P = prefix
  let out = body.split(sys.target.origin).join(P)
  out = out.replace(/(url\(\s*)(['"]?)(\/(?!\/)[^'")]*)\2/gi,
    (m, pre, q, u) => pre + q + P + u + q)
  out = out.replace(/(@import\s+)(["'])(\/(?!\/)[^"']*)\2/gi,
    (m, pre, q, u) => pre + q + P + u + q)
  return out
}

/* ------------------------------ 代理转发 ------------------------------ */

function forwardHeaders(req, sys, prefix) {
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase()
    if (HOP_BY_HOP.has(lk) || lk === 'host') continue
    headers[k] = v
  }
  headers.host = sys.target.host
  headers['accept-encoding'] = 'identity'
  headers['x-forwarded-prefix'] = prefix
  const remote = req.socket.remoteAddress || ''
  headers['x-forwarded-for'] = req.headers['x-forwarded-for']
    ? req.headers['x-forwarded-for'] + ', ' + remote
    : remote
  return headers
}

function fail(res, sys, err) {
  if (res.headersSent || res.writableEnded) return res.destroy()
  const body = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>' +
    'body{margin:0 auto;padding:36px 20px;max-width:620px;' +
    'font:14px/1.75 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#333}' +
    'h3{margin:0 0 12px;font-size:17px}p{margin:8px 0}' +
    '.k{color:#666}.m{color:#999;font-size:12px;word-break:break-all}' +
    'a.back{display:inline-block;margin-top:16px;padding:9px 18px;border-radius:8px;' +
    'background:#18a058;color:#fff;text-decoration:none;font-size:14px}' +
    '@media(max-width:600px){body{padding:24px 16px}h3{font-size:16px}}' +
    '@media(prefers-color-scheme:dark){body{background:#161a1e;color:#e6edf3}' +
    '.k{color:#a9b6c3}.m{color:#7f8c99}}' +
    '</style></head><body>' +
    '<h3>' + escapeHtml(sys.name) + ' 暂时无法访问</h3>' +
    '<p class="k">网关连不上目标系统 <b>' + escapeHtml(sys.target.host) + '</b>。</p>' +
    '<p class="m">' + escapeHtml(err.message) + '</p>' +
    '<p class="m">去「内部系统网关管理」里点“测试”确认地址是否通。</p>' +
    '<a class="back" href="' + escapeHtml(BASE_PATH + '/') + '">返回首页</a>' +
    '</body></html>'
  res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' })
  res.end(body)
}

function handleResponse(pres, req, res, sys, prefix) {
  const headers = {}
  for (const [k, v] of Object.entries(pres.headers)) {
    const lk = k.toLowerCase()
    if (HOP_BY_HOP.has(lk)) continue
    headers[lk] = v
  }

  delete headers['x-frame-options']
  for (const key of ['content-security-policy', 'content-security-policy-report-only']) {
    if (!headers[key]) continue
    const cleaned = String(headers[key])
      .split(';').map((d) => d.trim())
      .filter((d) => d && !/^frame-ancestors\b/i.test(d))
      .join('; ')
    if (cleaned) headers[key] = cleaned
    else delete headers[key]
  }

  if (headers.location) headers.location = rewriteLocation(String(headers.location), sys, prefix)
  if (headers['set-cookie']) headers['set-cookie'] = rewriteCookies(headers['set-cookie'], sys, prefix)

  const ctype = String(headers['content-type'] || '').toLowerCase()
  const isHtml = ctype.includes('text/html')
  // 免密系统的页面不做缓存：页面里的注入地址是有时效签名的
  if (isHtml && sys.sso) headers['cache-control'] = 'no-store'
  const isCss = ctype.includes('text/css')
  const isJs = ctype.includes('javascript') || ctype.includes('ecmascript')
  const noBody = pres.statusCode === 204 || pres.statusCode === 304 || req.method === 'HEAD'
  const rawLength = Number(headers['content-length'] || 0)

  if (noBody || (!isHtml && !isCss && !isJs) || rawLength > MAX_REWRITE) {
    res.writeHead(pres.statusCode, headers)
    // 上游中途断开、客户端提前取消下载时，两个流都会 emit error；不接住就是 uncaughtException
    pres.on('error', () => { try { res.destroy() } catch (e) {} })
    res.on('close', () => { try { pres.destroy() } catch (e) {} })
    pres.pipe(res)
    return
  }

  const chunks = []
  let size = 0
  let overflow = false
  pres.on('data', (chunk) => {
    if (overflow) return
    size += chunk.length
    if (size > MAX_REWRITE) { overflow = true; return }
    chunks.push(chunk)
  })
  pres.on('end', () => {
    if (overflow) {
      res.writeHead(pres.statusCode, headers)
      return res.end()
    }
    // latin1 读写：GBK 等页面同样无损，只替换 ASCII
    const text = Buffer.concat(chunks).toString('latin1')
    const out = isHtml ? rewriteHtml(text, sys, prefix)
      : (isCss ? rewriteCss(text, sys, prefix) : rewriteJs(text, sys, prefix))
    const buf = Buffer.from(out, 'latin1')
    headers['content-length'] = String(buf.length)
    res.writeHead(pres.statusCode, headers)
    res.end(buf)
  })
  pres.on('error', () => res.destroy())
}

// attempt='noSlash' 表示"上游是子路径部署、且不接受尾斜杠"时的第二次尝试
function proxyRequest(req, res, url, sys, rawRest, prefix, attempt) {
  const basePath = sys.target.pathname.replace(/\/+$/, '')
  const upstreamPath = (attempt === 'noSlash'
    ? (basePath || '') + (url.search || '')
    : joinPath(basePath, rawRest) + (url.search || ''))
  const isHttps = sys.target.protocol === 'https:'
  const options = {
    protocol: sys.target.protocol,
    hostname: sys.target.hostname,
    port: sys.target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: upstreamPath,
    headers: forwardHeaders(req, sys, prefix),
    rejectUnauthorized: !tlsCheckOff(sys),
    agent: false,
  }
  const upstream = (isHttps ? https : http).request(options)
  // 目标机器掉线/不在同网段时，TCP 连接会一直挂着（实测 jl 192.168.50.208 要等到内核超时），
  // 页面就一直转圈。这里把"建连"阶段单独限时，12 秒没连上直接给 502 页面。
  let gwPhase = 'connect'
  upstream.setTimeout(12000, () => {
    upstream.destroy(new Error(gwPhase === 'connect'
      ? '连接目标 12 秒未建立（IP 或端口不可达）'
      : '上游 10 分钟无响应'))
  })
  upstream.on('socket', (sock) => {
    if (gwPhase === 'connect') sock.setTimeout(12000)
  })
  upstream.on('response', (pres) => {
    gwPhase = 'body'
    upstream.setTimeout(600000, () => upstream.destroy(new Error('上游 10 分钟无响应')))
    // 子路径部署的上游（如 http://192.168.1.221:8899/bi）往往只认不带斜杠的精确路径，
    // 请求 /bi/ 会 403。这里对"入口页"做一次回退：/bi/ 失败就再试 /bi。
    const canRetry = !attempt &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      rawRest === '/' && basePath !== '' &&
      (pres.statusCode === 403 || pres.statusCode === 404)
    if (canRetry) {
      pres.resume()
      try { upstream.destroy() } catch (e) {}
      proxyRequest(req, res, url, sys, '', prefix, 'noSlash')
      return
    }
    handleResponse(pres, req, res, sys, prefix)
  })
  upstream.on('error', (err) => fail(res, sys, err))
  // 客户端上传中途取消时 req 也会报错，不接住同样会让进程退出
  req.on('error', () => { try { upstream.destroy() } catch (e) {} })
  // 回退请求是 GET/HEAD，没有请求体，直接结束，避免把 req 再 pipe 一次
  if (attempt === 'noSlash') upstream.end()
  else req.pipe(upstream)
}

/* ------------------------------ 管理接口 ------------------------------ */

function json(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

// 请求者身份：优先用向 DooTask 校验过的会话，其次用页面通过 SDK 带来的请求头。
// 后者可被手工伪造，所以只用于「看到什么」的过滤，不参与管理员判定。
function requestUid(req) {
  const s = String(req.dtUid || req.headers['x-gw-user-id'] || sessionUid(req) || navUid(req) || '').trim()
  return UID_RE.test(s) ? s : ''
}

// 可见范围判定。管理员始终可见全部，否则没人能管理别人建的条目。
function canSee(item, uid) {
  if (!item) return false
  const mode = item.visible || 'all'
  if (mode === 'all') return true
  const me = String(uid || '')
  if (me && item.owner && me === item.owner) return true
  if (mode === 'users' && me && (item.users || []).indexOf(me) >= 0) return true
  return false
}

// mode: 'read' 只读清单 / 'write' 改清单
// 1.10.0 身份判定优先级：
//   ① 服务端向 DooTask 校验过的会话（req.dtUid）—— 唯一可信来源
//   ② 管理口令 ADMIN_TOKEN
//   ③ 仅当未进入 enforce 且没配口令时，才退回旧的请求头/query（平滑过渡用）
function isAdmin(url, req, mode) {
  const deny = (uid, reason) => ({ ok: false, uid: uid || '', masked: true, reason })

  if (req.dtUid) {
    if (!ADMIN_USERS.size) return { ok: true, uid: req.dtUid, masked: false, reason: '未配置白名单（开放模式）' }
    if (ADMIN_USERS.has(req.dtUid)) return { ok: true, uid: req.dtUid, masked: false, reason: '' }
    return deny(req.dtUid, '当前用户（' + req.dtUid + '）不在白名单（' + [...ADMIN_USERS].join(', ') + '）')
  }

  const tk = String(req.headers['x-gw-token'] || url.searchParams.get('token') || url.searchParams.get('t') || '').trim()
  if (ADMIN_TOKEN) {
    // 1.10.3：正确的口令永远放行（顺手清零计数），猜错的才累计并锁定来源 IP
    if (tk && safeEqual(tk, ADMIN_TOKEN)) {
      tokenPass(req)
      return { ok: true, uid: 'token', masked: false, reason: '' }
    }
    const ts = tokenState(req)
    if (ts.locked) {
      return deny('', '口令错误次数过多，已锁定该来源 ' + Math.ceil(ts.left / 60) + ' 分钟')
    }
    if (tk) tokenFail(req)
    if (mode === 'read') return { ok: true, uid: '', masked: true, reason: '需要管理口令（只读）' }
    return deny('', '需要管理口令：未通过校验')
  }

  if (!TRUST_LEGACY) {
    if (mode === 'read') return { ok: true, uid: '', masked: true, reason: '未识别到 DooTask 登录态（只读）' }
    return deny('', '未识别到 DooTask 登录态，请从 DooTask 里打开本应用')
  }

  const hdrUid = String(req.headers['x-gw-user-id'] || '').trim()
  const qryUid = String(url.searchParams.get('user_id') || '').trim()
  const uid = hdrUid || qryUid
  if (!ADMIN_USERS.size) return { ok: true, uid, masked: false, reason: '未配置白名单（开放模式）' }
  if (uid && ADMIN_USERS.has(uid)) return { ok: true, uid, masked: false, reason: '' }
  if (uid) return deny(uid, '当前用户（' + uid + '）不在白名单（' + [...ADMIN_USERS].join(', ') + '）')
  if (mode === 'read') return { ok: true, uid: '', masked: true, reason: '未识别到身份，只读模式' }
  return deny('', '未识别到身份：请从 DooTask 里打开本应用再操作')
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch (e) { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

function testTarget(rawUrl, insecure) {
  return new Promise((resolve) => {
    let target
    try { target = new URL(String(rawUrl || '')) } catch { return resolve({ ok: false, message: '地址不合法' }) }
    if (!/^https?:$/.test(target.protocol)) return resolve({ ok: false, message: '只支持 http/https' })
    const isHttps = target.protocol === 'https:'
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const started = Date.now()
    let probe
    try {
      probe = (isHttps ? https : http).request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        method: 'GET',
        path: target.pathname || '/',
        headers: { host: target.host, 'user-agent': 'dootask-intranet-gateway/1.14.0', 'accept-encoding': 'identity' },
        rejectUnauthorized: !tlsCheckOff({ insecure }),
        timeout: 8000,
        agent: false,
      })
    } catch (err) {
      return finish({ ok: false, message: '请求构造失败：' + err.message })
    }
    probe.on('response', (pres) => {
      const status = pres.statusCode
      pres.destroy()
      finish({
        ok: status < 500,
        status,
        ms: Date.now() - started,
        message: status < 500 ? '连通（HTTP ' + status + '）' : '目标返回 ' + status,
      })
    })
    probe.on('timeout', () => { probe.destroy(); finish({ ok: false, message: '8 秒无响应（超时）' }) })
    probe.on('error', (err) => finish({ ok: false, message: '连不上：' + err.message }))
    probe.end()
  })
}

async function handleAdminApi(req, res, url, action) {
  const isWrite = req.method === 'POST' && (action === 'systems' || action === 'test' || action === 'restore')
  const gate = isAdmin(url, req, isWrite ? 'write' : 'read')
  // 1.10.3：没权限还来摸管理接口的，单独留痕，便于事后追查来源
  if (!gate.ok) {
    audit(req, 'admin_deny', { api: action, reason: gate.reason })
    return json(res, 403, { ok: false, error: gate.reason })
  }
  if (gate.masked) audit(req, 'admin_anon', { api: action })

  if (req.method === 'GET' && action === 'systems') {
    reloadIfChanged()
    return json(res, 200, {
      ok: true,
      // 没识别到用户时隐去内网地址，避免公开暴露内网拓扑
      systems: systems.map((s) => {
        const item = publicItem(s)
        if (gate.masked) item.url = ''
        item.auto = autoStatus(s.key)
        return item
      }),
      adminUsers: [...ADMIN_USERS],
      storeFile: STORE_FILE,
      basePath: BASE_PATH,
      restricted: ADMIN_USERS.size > 0,
      userId: gate.uid,
      idKnown: !!gate.uid,
      masked: gate.masked,
      note: gate.reason,
    })
  }

  if (req.method === 'POST' && action === 'systems') {
    let body
    try { body = await readBody(req, 1024 * 1024) } catch (err) { return json(res, 400, { ok: false, error: err.message }) }
    const { items, errors } = normalizeItems(body.systems, '提交的清单')
    if (errors.length) return json(res, 400, { ok: false, error: errors.join('；'), errors })

    // 管理页不回显密码：留空 = 沿用上一次保存的密码
    const prev = new Map(systems.map((s) => [s.key, s]))
    const missing = []
    items.forEach((it, idx) => {
      if (!it.sso) return
      const old = prev.get(it.key)
      if (!it.sso.password && old && old.sso && old.sso.account === it.sso.account) it.sso.password = old.sso.password
      if (!it.sso.password) missing.push(`第 ${idx + 1} 行的免密密码为空`)
    })
    if (missing.length) return json(res, 400, { ok: false, error: missing.join('；') })

    // 1.10.7：创建者只在第一次落盘时写定，后续谁改都不换人
    // 口令登录时 gate.uid 是 'token'，得退回页面带过来的 user_id，否则新条目没有归属
    const gateUid = String(gate.uid || '')
    const me = (gateUid && gateUid !== 'token' && UID_RE.test(gateUid)) ? gateUid : requestUid(req)
    items.forEach((it) => {
      const old = prev.get(it.key)
      if (old && old.owner) it.owner = old.owner
      else if (!it.owner && me) it.owner = me
    })

    try {
      writeStore(items)
      applyItems(items)
      console.log('[gateway] 管理员保存清单成功，共 ' + items.length + ' 个系统')
      audit(req, 'admin_save', { count: items.length, keys: items.map(function (i) { return i.key }).join(',') })
    } catch (err) {
      return json(res, 500, { ok: false, error: '写入失败：' + err.message })
    }
    return json(res, 200, { ok: true, systems: items.map(publicItem) })

  }

  if (req.method === 'POST' && action === 'test') {
    // 1.10.0：测试接口会去连任意地址，本质是内网探活工具，必须限流
    const ip = clientIp(req)
    if (rateLimited(ip, TEST_RATE_MAX, TEST_RATE_WINDOW)) {
      audit(req, 'rate_limit', { path: 'admin/api/test', ip })
      return json(res, 429, { ok: false, error: '调用过于频繁，请稍后再试（每 IP 每分钟 ' + TEST_RATE_MAX + ' 次）' })
    }
    let body
    try { body = await readBody(req, 64 * 1024) } catch (err) { return json(res, 400, { ok: false, error: err.message }) }
    const result = await testTarget(body.url, body.insecure === true)
    audit(req, 'test_target', { url: String(body.url || ''), insecure: body.insecure === true })
    return json(res, 200, { ok: true, result })
  }

  // 1.8.0：清单历史版本
  if (req.method === 'GET' && action === 'history') {
    return json(res, 200, { ok: true, items: listHistory(), keep: HISTORY_KEEP })
  }

  // 1.8.0：回滚到某个快照（写操作，需管理员）
  if (req.method === 'POST' && action === 'restore') {
    let body
    try { body = await readBody(req, 64 * 1024) } catch (err) { return json(res, 400, { ok: false, error: err.message }) }
    const file = String(body.file || '')
    if (!/^systems-[0-9A-Za-z\-]+\.json$/.test(file)) return json(res, 400, { ok: false, error: '快照文件名不合法' })
    const full = path.join(HISTORY_DIR, file)
    if (!fs.existsSync(full)) return json(res, 404, { ok: false, error: '快照不存在：' + file })
    let raw
    try { raw = JSON.parse(fs.readFileSync(full, 'utf8')) } catch { return json(res, 400, { ok: false, error: '快照内容不是合法 JSON' }) }
    const { items, errors } = normalizeItems(raw, '快照 ' + file)
    if (errors.length) return json(res, 400, { ok: false, error: errors.join('；'), errors })
    if (!items.length) return json(res, 400, { ok: false, error: '快照里没有系统条目，已中止（避免清空清单）' })
    try {
      writeStore(items)   // 内部会先把当前清单再快照一次，回滚本身也可撤销
      applyItems(items)
      console.log('[gateway] 已回滚到快照 ' + file + '，共 ' + items.length + ' 个系统')
      audit(req, 'admin_restore', { file: file, count: items.length })
    } catch (err) {
      return json(res, 500, { ok: false, error: '回滚写入失败：' + err.message })
    }
    return json(res, 200, { ok: true, file, systems: items.map(publicItem) })
  }

  return json(res, 404, { ok: false, error: '未知管理接口' })
}

/* -------------------------------- 服务 -------------------------------- */

// 兼容两种投递方式：前缀已被剥掉（/training/...）或没被剥掉（/apps/xxx/training/...）
function matchRoute(pathname) {
  const segs = pathname.split('/').filter((s) => s !== '')
  for (let i = 0; i < segs.length; i++) {
    const sys = byKey.get(segs[i])
    if (!sys) continue
    const mount = i > 0 ? '/' + segs.slice(0, i).join('/') : ''
    let rest = '/' + segs.slice(i + 1).join('/')
    if (rest !== '/' && pathname.endsWith('/')) rest += '/'
    return { sys, mount, rest }
  }
  return null
}

/* ================= 1.11.0：健康巡检 / 门户公告 / 受限系统口令 / 审计汇总 ================= */
const NOTICE_FILE = path.join(DATA_DIR, 'notice.json')
const health = new Map()

function gateSig(key, uid, exp) {
  return crypto.createHmac('sha256', NAV_SECRET).update('gate:' + String(key) + ':' + String(uid) + ':' + String(exp)).digest('hex').slice(0, 16)
}
function gateGrant(key, uid, hours) {
  const exp = Date.now() + (hours || 12) * 3600 * 1000
  return String(exp) + '.' + gateSig(key, uid, exp)
}
// mount 形如 /s/9.<sig>/u/<exp>.<sig16>
function gatePass(sys, mount, uid) {
  if (!sys.pin) return true
  if (!uid) return false
  const m = /\/u\/([0-9]{10,16})\.([a-f0-9]{16})(?:\/|$)/.exec(mount || '')
  if (!m) return false
  if (Number(m[1]) < Date.now()) return false
  return safeEqual(gateSig(sys.key, uid, m[1]), m[2])
}
function readNotice() {
  let n = {}
  try { n = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8')) || {} } catch (e) { n = {} }
  return { text: String(n.text || '').slice(0, 300), level: n.level === 'warn' ? 'warn' : 'info', at: Number(n.at || 0) }
}
// 1.13.0：健康判定从「TCP 能连上」升级为 DNS → TCP → HTTP 三段，并按状态码分级
//   state: ok(2xx) / warn(3xx·4xx) / bad(5xx·超时·连不上)
//   https 目标顺带读证书有效期，剩 30 天内前端标黄
const CERT_WARN_DAYS = 30

function readCert(sock) {
  try {
    if (!sock || typeof sock.getPeerCertificate !== 'function') return null
    const cc = sock.getPeerCertificate()
    if (!cc || !cc.valid_to) return null
    const exp = Date.parse(cc.valid_to)
    if (!exp) return null
    return {
      subject: String(cc.subject && cc.subject.CN || '').slice(0, 80),
      validTo: cc.valid_to,
      daysLeft: Math.floor((exp - Date.now()) / 86400000),
    }
  } catch (e) {
    return null
  }
}

function classifyCode(code) {
  if (code >= 200 && code < 300) return 'ok'
  if (code >= 500) return 'bad'
  return 'warn'
}

function codeHint(code) {
  if (code === 401 || code === 403) return 'HTTP ' + code + '（目标要求登录，链路是通的）'
  if (code === 404) return 'HTTP 404（根路径没有页面，链路是通的）'
  return 'HTTP ' + code
}

function errHint(code) {
  const m = {
    ENOTFOUND: 'DNS 解析失败（域名写错或不在同一 DNS）',
    EAI_AGAIN: 'DNS 暂时解析不出（DNS 服务器不可用）',
    ECONNREFUSED: '端口拒绝连接（服务没起来或端口不对）',
    EHOSTUNREACH: '主机不可达（没有路由）',
    ENETUNREACH: '网络不可达（没有路由）',
    ECONNRESET: '连接被重置（目标主动断开）',
    ETIMEDOUT: '连接超时（防火墙丢包或目标没响应）',
    CERT_HAS_EXPIRED: '证书已过期',
    DEPTH_ZERO_SELF_SIGNED_CERT: '自签证书（可在管理页勾「自签证书」）',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书链不完整（可勾「自签证书」）',
    ERR_TLS_CERT_ALTNAME_INVALID: '证书域名与地址不匹配',
  }
  return m[code] || String(code || '不可达')
}

function probeTarget(sys) {
  return new Promise((resolve) => {
    const u = sys.target
    const isHttps = u.protocol === 'https:'
    const port = Number(u.port || (isHttps ? 443 : 80))
    const host = u.hostname
    const t0 = Date.now()
    let done = false
    const prev = health.get(sys.key) || {}

    const finish = (rec) => {
      if (done) return
      done = true
      rec.at = rec.at || Date.now()
      rec.state = rec.state || 'bad'
      rec.ok = rec.state === 'ok'
      if (rec.state === 'ok') rec.lastOk = rec.at
      else rec.lastOk = prev.lastOk || 0
      if (rec.cert && typeof rec.cert.daysLeft === 'number' && rec.cert.daysLeft < 0) {
        rec.state = 'bad'
        rec.ok = false
        rec.msg = '证书已过期'
      }
      health.set(sys.key, rec)
      resolve(rec)
    }

    const sock = net.connect({ host, port })
    sock.setTimeout(4000, () => {
      try { sock.destroy() } catch (e) {}
      finish({ state: 'bad', code: 0, dns: 0, tcp: 0, ms: Date.now() - t0, msg: '连接超时（4 秒）' })
    })
    sock.on('connect', () => {
      const tcpMs = Date.now() - t0
      sock.setTimeout(0)
      try { sock.destroy() } catch (e) {}
      httpCheck(tcpMs)
    })
    sock.on('error', (e) => {
      const code = String((e && e.code) || 'unreachable')
      finish({ state: 'bad', code: 0, dns: 0, tcp: 0, ms: Date.now() - t0, msg: errHint(code) })
    })

    function httpCheck(tcpMs) {
      const lib = isHttps ? https : http
      const t1 = Date.now()
      let cert = null
      const opts = {
        protocol: u.protocol,
        hostname: host,
        port,
        path: u.pathname && u.pathname !== '/' ? u.pathname : '/',
        method: 'GET',
        timeout: 6000,
        headers: { 'user-agent': 'intranet-gateway-health/1.14.0', accept: '*/*', 'cache-control': 'no-cache' },
      }
      if (sys.insecure === true) opts.rejectUnauthorized = false
      opts.agent = false
      const req = lib.request(opts, (res) => {
        const code = Number(res.statusCode || 0)
        if (!cert && isHttps) cert = readCert(res.socket) || cert
        res.resume()
        const state = classifyCode(code)
        finish({
          state,
          code,
          dns: 0,
          tcp: tcpMs,
          ms: Date.now() - t1,
          msg: state === 'ok' ? 'HTTP ' + code : codeHint(code),
          cert,
        })
      })
      req.on('socket', (s) => {
        if (!isHttps) return
        s.on('secureConnect', () => { cert = readCert(s) || cert })
      })
      req.on('timeout', () => { try { req.destroy(new Error('ETIMEDOUT')) } catch (e) {} })
      req.on('error', (e) => {
        const code = String((e && e.code) || 'HTTPFAIL')
        finish({ state: 'bad', code: 0, dns: 0, tcp: tcpMs, ms: Date.now() - t1, msg: errHint(code), cert })
      })
      req.end()
    }
  })
}
async function sweepHealth() {
  for (const s of systems) { try { await probeTarget(s) } catch (e) {} }
}
function auditSummary(days) {
  const since = Date.now() - days * 24 * 3600 * 1000
  const byKey = new Map()
  const recent = []
  let raw = ''
  try { raw = fs.readFileSync(AUDIT_FILE, 'utf8') } catch (e) { raw = '' }
  const lines = raw.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim()
    if (!l) continue
    let rec
    try { rec = JSON.parse(l) } catch (e) { continue }
    const t = Date.parse(rec.t || '')
    if (!t || t < since) break
    const key = rec.key || (rec.path ? String(rec.path).slice(0, 40) : '-')
    const row = byKey.get(key) || { key, open: 0, deny: 0 }
    if (rec.action === 'open' || rec.action === 'gate_ok') row.open++
    else if (String(rec.action || '').indexOf('deny') === 0) row.deny++
    byKey.set(key, row)
    if (recent.length < 80) recent.push({ t, uid: rec.uid || '', action: rec.action || '', key: rec.key || rec.path || '' })
  }
  return { days, byKey: [...byKey.values()].sort((a, b) => b.open - a.open), recent }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const rawPath = url.pathname
  // DooTask 自带代理可能不剥前缀：先摘掉 /apps/<app> 这一层，static/门户/管理页按逻辑路径路由
  const mountMatch = /^\/apps\/[^/]+/.exec(rawPath)
  const appMount = mountMatch ? mountMatch[0] : ''
  const logical = appMount ? (rawPath.slice(appMount.length) || '/') : rawPath
  const basePrefix = appMount || extPrefix(req)
  const started = Date.now()

  // 1.6.8：DooTask 客户端窗口页在 http://localhost:22223 下跨源探活本应用，
  // 缺 CORS 头时预检被浏览器拦下（status 0），宿主即判定「应用加载失败」。
  // 1.9.0：放行范围收到白名单，其他 Origin 不再回显（原来任意站点都能跨源读响应）。
  const reqOrigin = req.headers.origin
  const corsOk = allowedOrigin(reqOrigin, req.headers.host)
  if (corsOk) {
    res.setHeader('Access-Control-Allow-Origin', corsOk)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
  } else if (!reqOrigin) {
    res.setHeader('Access-Control-Allow-Origin', '*')
  }
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'content-type,x-gw-user-id,x-gw-token')
  res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Content-Length, Content-Disposition')
  res.setHeader('Access-Control-Max-Age', '86400')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }

  res.on('finish', () => {
    console.log('[gateway] ' + req.method + ' ' + rawPath + ' -> ' + res.statusCode + ' ' + (Date.now() - started) + 'ms')
  })

  if (logical === '/healthz') { res.writeHead(200); return res.end('ok') }

  // 1.10.11：本应用自己签发的会话 cookie（由 /session/login 发出），不依赖 DooTask 的 cookie
  if (!req.dtUid) {
    const sid = sessionUid(req)
    if (sid) req.dtUid = sid
  }

  // 1.10.0 会话守卫：用 DooTask 的 cookie 向主程序确认身份。
  //   enforce —— 未登录直接拒（HTML 跳登录页，接口回 401）
  //   warn    —— 只记日志，不拦
  // 桌面客户端外壳（localhost:22223）的探活请求不带同域 cookie，单独放行。
  if (SESSION_GUARD !== 'off' && DOOTASK_API) {
    const sess = await verifySession(req)
    if (sess && sess.uid) req.dtUid = sess.uid
    if (!req.dtUid) {
      let probeHost = ''
      try { probeHost = reqOrigin ? new URL(reqOrigin).host : '' } catch (e) { probeHost = '' }
      const isProbe = probeHost && CORS_ALLOW_HOSTS.has(probeHost)
      // 管理口令是会话失效时的唯一兜底通道，必须能绕过会话守卫
      let hasToken = false
      if (ADMIN_TOKEN) {
        const tk = String(req.headers['x-gw-token'] || url.searchParams.get('token') || url.searchParams.get('t') || '').trim()
        hasToken = !!tk && safeEqual(tk, ADMIN_TOKEN)
      }
      if (SESSION_GUARD === 'enforce' && !isProbe && !hasToken) {
        audit(req, 'deny', { path: rawPath })
        const wantsHtml = String(req.headers.accept || '').indexOf('text/html') >= 0
        if (wantsHtml) {
          res.writeHead(302, { location: '/login' })
          return res.end()
        }
        return json(res, 401, { ok: false, error: '需要登录 DooTask' })
      }
      if (SESSION_GUARD !== 'enforce') {
        console.log('[guard] 未识别会话 ' + rawPath + ' cookie=' + (req.headers.cookie ? '有' : '无') + ' origin=' + (reqOrigin || '-'))
      }
    }
  }

  // 1.8.0：当前用户是否管理员，供门户页决定要不要显示「管理」齿轮
  if (logical === '/api/me') {
    const gate = isAdmin(url, req, 'read')
    const bySession = !!req.dtUid
    const tokenOk = gate.uid === 'token'
    return json(res, 200, {
      ok: true,
      uid: gate.uid || '',
      admin: gate.ok && !gate.masked,
      restricted: ADMIN_USERS.size > 0,
      reason: gate.reason || '',
      // 1.10.0：告知前端当前鉴权模式，用于决定要不要提示输入口令
      guard: SESSION_GUARD,
      bySession: bySession,
      needToken: !!ADMIN_TOKEN && !tokenOk && !(bySession && gate.ok && !gate.masked),
      // 1.10.1：现场诊断。说明为什么没认出身份，不含任何凭据内容
      diag: req.dtDiag || null,
      guardOn: !!DOOTASK_API && SESSION_GUARD !== 'off',
    })
  }

  // 自检：能返回这段 JSON，说明请求确实进到了网关容器
  // 1.8.0：自检信息含内网拓扑，只对白名单里的管理员开放
  if (logical === '/diag' || logical === '/__diag') {
    const diagGate = isAdmin(url, req, 'read')
    if (!diagGate.ok || diagGate.masked) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('forbidden')
    }
    const hit = matchRoute(rawPath)
    let mounts = []
    try {
      mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8')
        .split('\n')
        .filter((l) => l.includes(' /data '))
        .map((l) => l.split(' - ')[1] || l.trim())
    } catch { /* 非 linux 忽略 */ }
    let storeExists = false
    let storeBytes = 0
    try {
      storeBytes = fs.statSync(STORE_FILE).size
      storeExists = true
    } catch { /* 不存在 */ }
    return json(res, 200, {
      ok: true,
      path: rawPath,
      logical: logical,
      host: req.headers.host || '',
      forwardedPrefix: req.headers['x-forwarded-prefix'] || '',
      forwardedFor: req.headers['x-forwarded-for'] || '',
      basePath: BASE_PATH,
      keys: systems.map((s) => s.key),
      matchedKey: hit ? hit.sys.key : null,
      ssoKeys: systems.filter((s) => s.sso).map((s) => s.key),
      storeFile: STORE_FILE,
      storeExists,
      storeBytes,
      dataMounted: mounts.length > 0,
      mounts,
    })
  }
  if (logical === '/favicon.ico') { res.writeHead(204); return res.end() }

  // 1.11.0：不带斜杠时补一个斜杠，否则页面里的相对接口（systems.json 等）会落到上一级
  if (appMount && rawPath === appMount && req.method === 'GET') {
    res.writeHead(302, { location: appMount + '/' + (url.search || '') })
    return res.end()
  }
  if (logical === '/' || logical === '/index.html') {
    reloadIfChanged()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(PORTAL)
  }

  // 1.10.11：门户页在 DooTask 里握手拿到用户 token 后交到这里，换成会话 cookie。
  // 服务端只信 DooTask 主程序给的 userid，不信浏览器自称的身份。
  if (logical === '/session/login' && req.method === 'POST') {
    let b = {}
    try { b = await readBody(req, 8 * 1024) } catch (e) { return json(res, 413, { ok: false, reason: 'bad_body' }) }
    const tk = String((b && b.token) || '').trim()
    if (!tk) return json(res, 400, { ok: false, reason: 'no_token' })
    const v = await verifyToken(tk)
    if (!v.ok) {
      console.log('[session] 换身份失败：' + v.reason)
      return json(res, 200, { ok: false, reason: v.reason })
    }
    res.setHeader('Set-Cookie', sessionCookieHeader(req, v.uid))
    res.setHeader('x-gw-uid', v.uid)
    console.log('[session] 已识别 ' + v.uid + '（' + (v.name || '-') + '）')
    return json(res, 200, { ok: true, uid: v.uid, name: v.name || '' })
  }
  if (logical === '/session/logout') {
    res.setHeader('Set-Cookie', SESS_COOKIE + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax')
    return json(res, 200, { ok: true })
  }

  if (logical === '/notice.json') {
    return json(res, 200, readNotice())
  }
  if (logical === '/api/notice' && req.method === 'POST') {
    const g = isAdmin(url, req, 'write')
    if (!g.ok || g.masked) return json(res, 403, { ok: false, reason: g.reason || 'forbidden' })
    let b = {}
    try { b = await readBody(req, 4 * 1024) } catch (e) { return json(res, 413, { ok: false }) }
    const data = { text: String((b && b.text) || '').slice(0, 300), level: (b && b.level === 'warn') ? 'warn' : 'info', at: Date.now() }
    try { fs.writeFileSync(NOTICE_FILE, JSON.stringify(data)) } catch (e) { return json(res, 500, { ok: false, error: 'write_failed' }) }
    console.log('[notice] notice updated')
    return json(res, 200, { ok: true, notice: data })
  }
  if (logical === '/health.json') {
    const out = {}
    for (const s of systems) {
      const h = health.get(s.key)
      out[s.key] = h
        ? {
            state: h.state || (h.ok ? 'ok' : 'bad'),
            ok: !!h.ok,
            code: h.code || 0,
            ms: h.ms || 0,
            tcp: h.tcp || 0,
            at: h.at || 0,
            lastOk: h.lastOk || 0,
            msg: h.msg || '',
            cert: h.cert || null,
          }
        : null
    }
    return json(res, 200, out)
  }

  // 1.13.0：单个系统的连通性自检（DNS / TCP / HTTP / 证书 四段），点卡片上的「自检」调它
  if (logical === '/api/probe') {
    reloadIfChanged()
    const key = String(url.searchParams.get('key') || '').trim()
    const sys = byKey.get(key)
    if (!sys) return json(res, 404, { ok: false, reason: 'no_sys' })
    const gate = isAdmin(url, req, 'read')
    const adminAll = gate.ok && !gate.masked
    const uid = requestUid(req)
    if (!adminAll && !canSee(sys, uid)) return json(res, 403, { ok: false, reason: 'forbidden' })
    const rec = await probeTarget(sys)
    audit(req, 'probe', { key })
    return json(res, 200, {
      ok: true,
      key,
      name: sys.name,
      url: sys.url,
      tls: sys.target.protocol === 'https:',
      insecure: sys.insecure === true,
      state: rec.state,
      httpCode: rec.code || 0,
      tcpMs: rec.tcp || 0,
      httpMs: rec.ms || 0,
      at: rec.at,
      lastOk: rec.lastOk || 0,
      msg: rec.msg || '',
      cert: rec.cert || null,
      certWarnDays: CERT_WARN_DAYS,
    })
  }
  if (logical === '/api/gate' && req.method === 'POST') {
    reloadIfChanged()
    let b = {}
    try { b = await readBody(req, 4 * 1024) } catch (e) { return json(res, 413, { ok: false }) }
    const key = String((b && b.key) || '')
    const sys0 = byKey.get(key)
    if (!sys0 || !sys0.pin) return json(res, 400, { ok: false, reason: 'no_pin' })
    const uid = requestUid(req)
    if (!uid) return json(res, 403, { ok: false, reason: 'no_uid' })
    if (String((b && b.pin) || '') !== String(sys0.pin)) {
      audit(req, 'deny_pin', { key })
      return json(res, 200, { ok: false, reason: 'bad_pin' })
    }
    const grant = gateGrant(key, uid, 12)
    const path = basePrefix + '/' + navSeg(uid) + '/u/' + grant + '/' + key + '/?' + navQuery(uid)
    audit(req, 'gate_ok', { key })
    return json(res, 200, { ok: true, hours: 12, path })
  }
  if (logical === '/api/audit') {
    const g = isAdmin(url, req, 'read')
    if (!g.ok || g.masked) return json(res, 403, { ok: false, reason: g.reason || 'forbidden' })
    const days = Math.max(1, Math.min(30, Number(url.searchParams.get('days') || 7) || 7))
    return json(res, 200, auditSummary(days))
  }
  if (logical === '/ops' || logical === '/ops/') {
    const g = isAdmin(url, req, 'read')
    if (!g.ok || g.masked) {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(OPS_NOAUTH)
    }
    reloadIfChanged()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(OPS_PAGE)
  }
  if (logical === '/systems.json') {
    reloadIfChanged()
    // 1.10.7：门户只列「这个人能看的」。管理员看全部。
    const gate = isAdmin(url, req, 'read')
    const adminAll = gate.ok && !gate.masked
    const uid = requestUid(req)
    // 1.10.11：path 里带上签名身份，点进去才不会因为「GET 带不了请求头」被判 403
    // 1.10.12：身份同时写进路径前缀，子资源（/status、/api/…）也跟着带上
    const seg = uid ? navSeg(uid) : ''
    const list = systems
      .filter((s) => adminAll || canSee(s, uid))
      .map((s) => {
        const nq = uid ? '?' + navQuery(uid) : ''
        const head = seg ? '/' + seg : ''
        const hh = health.get(s.key)
        return { key: s.key, name: s.name, note: s.note, embed: s.embed, landscape: s.landscape === true ? true : (s.landscape === 'auto' ? 'auto' : false), insecure: s.insecure === true, visible: s.visible || 'all', gated: !!s.pin, health: hh ? { state: hh.state || (hh.ok ? 'ok' : 'bad'), ok: !!hh.ok, code: hh.code || 0, at: hh.at, ms: hh.ms, tcp: hh.tcp || 0, lastOk: hh.lastOk || 0, msg: hh.msg, cert: hh.cert || null } : null, path: basePrefix + head + '/' + s.key + '/' + nq, nav: seg }
      })
    // 1.10.11：让门户知道服务端到底认没认出这个人（前端据此提示「只显示公开入口」）
    res.setHeader('x-gw-uid', uid || '-')
    res.setHeader('access-control-expose-headers', 'x-gw-uid')
    return json(res, 200, list)
  }

  // 1.10.11：身份自检。只回「有没有认出来、从哪条通道认出来的」，不回声任何密钥/口令
  if (logical === '/whoami' || logical === '/whoami/') {
    const gate = isAdmin(url, req, 'read')
    const given = String(url.searchParams.get('t') || url.searchParams.get('token') || req.headers['x-gw-token'] || '').trim()
    return json(res, 200, {
      uid: requestUid(req) || null,
      admin: gate.ok && !gate.masked,
      via: {
        cookie: !!req.dtUid,
        session: !!sessionUid(req),
        header: !!req.headers['x-gw-user-id'],
        nav: !!navUid(req),
        token: !!(ADMIN_TOKEN && given && given === ADMIN_TOKEN),
      },
      api: !!DOOTASK_API,
      cookieNames: String(req.headers.cookie || '').split(';').map((s) => s.split('=')[0].trim()).filter(Boolean).slice(0, 8),
      ua: String(req.headers['user-agent'] || '').slice(0, 60),
    })
  }

  // 横屏容器：给 BI / 大屏类系统用，手机打开时强制横向呈现
  if (logical === '/view' || logical === '/view/') {
    reloadIfChanged()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(VIEW_PAGE)
  }

  if (logical === '/admin' || logical === '/admin/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(ADMIN_PAGE)
  }

  if (logical.startsWith('/admin/api/')) {
    const action = logical.slice('/admin/api/'.length).replace(/\/+$/, '')
    return handleAdminApi(req, res, url, action).catch((err) => json(res, 500, { ok: false, error: err.message }))
  }

  // 放在 matchRoute 之前：清单热加载后 sys 才是最新的（否则刚配好的免密要等一次请求才生效）
  reloadIfChanged()
  const hit = matchRoute(rawPath)
  if (!hit) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('未知系统入口: ' + rawPath + '（可用 key：' + systems.map((s) => s.key).join(', ') + '）')
  }
  const sys = hit.sys
  const prefix = extPrefix(req) + hit.mount + '/' + sys.key

  // 1.10.7：入口同样受可见范围约束。只在门户里隐藏不算数——直接敲地址也能进就白做了。
  if (sys.visible && sys.visible !== 'all') {
    const gate = isAdmin(url, req, 'read')
    const adminAll = gate.ok && !gate.masked
    if (!adminAll && !canSee(sys, requestUid(req))) {
      audit(req, 'deny_visible', { key: sys.key, visible: sys.visible })
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;' +
        'font:15px/1.7 system-ui,-apple-system,\'PingFang SC\',sans-serif;color:#1f2d3d;background:#f5f7f6">' +
        '<div style="text-align:center;padding:28px"><div style="font-size:17px;font-weight:600;margin-bottom:6px">没有访问权限</div>' +
        '<div style="color:#7a8794;font-size:13px">这个入口只有创建者或被授权的人能进。<br>' +
        '如果你是创建者，请从「内部系统网关」门户页点进来（直接收藏这条地址不算身份）。<br>要让别人也能进，把这条的可见范围改成「全部可见」或「指定人员」。</div></div></body>')
    }
  }

  // 1.11.0: systems with pin require a signed grant segment /u/<exp>.<sig>/
  if (sys.pin && !gatePass(sys, hit.mount, requestUid(req))) {
    audit(req, 'deny_pin', { key: sys.key })
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<body style="margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;' +
      'font:15px/1.7 system-ui,-apple-system,\'PingFang SC\',sans-serif;color:#1f2d3d;background:#f5f7f6">' +
      '<div style="text-align:center;padding:28px"><div style="font-size:17px;font-weight:600;margin-bottom:6px">\u9700\u8981\u8bbf\u95ee\u53e3\u4ee4</div>' +
      '<div style="color:#7a8794;font-size:13px">\u8fd9\u662f\u53d7\u9650\u7cfb\u7edf\u3002<br>\u8bf7\u56de\u5230\u300c\u5185\u90e8\u7cfb\u7edf\u7f51\u5173\u300d\u9996\u9875\uff0c\u70b9\u8fd9\u6761\u5165\u53e3\u540e\u8f93\u5165\u53e3\u4ee4\u3002</div>' +
      '<div style="margin-top:14px"><a href="' + escapeHtml(BASE_PATH + '/') + '" style="display:inline-block;padding:9px 18px;border-radius:8px;background:#18a058;color:#fff;text-decoration:none">\u8fd4\u56de\u9996\u9875</a></div>' +
      '</div></body>')
  }
  if (hit.rest === '/__gw_shim.js' || hit.rest === '__gw_shim.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(buildShim(sys, prefix))
  }
  if (hit.rest === '/__gw_sso' || hit.rest === '__gw_sso') {
    if (!sys.sso) {
      res.writeHead(404, { 'content-type': 'application/javascript; charset=utf-8' })
      return res.end('(function(){})();')
    }
    return handleSso(req, res, url, sys).catch((err) => {
      console.error('[gateway] 免密接口异常：' + err.message)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end('(function(){})();')
    })
  }
  const continueProxy = () => {
    // 只在进系统入口页时记一次审计，避免静态资源把日志写爆
    if (hit.rest === '/' || hit.rest === '') audit(req, 'open', { key: sys.key })
    proxyRequest(req, res, url, sys, hit.rest, prefix)
  }
  // cookie 型免密：入口页先看浏览器有没有上游会话，没有就替用户登录一次并种 cookie
  if (sys.sso && sys.sso.mode === 'cookie' && req.method === 'GET' && (hit.rest === '/' || hit.rest === '')) {
    return cookieAutoLogin(req, res, sys, prefix, hit.rest)
      .then((handled) => { if (!handled) continueProxy() })
      .catch(() => continueProxy())
  }
  continueProxy()
})

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost')
  const hit = matchRoute(url.pathname)
  if (!hit) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
    return
  }
  const sys = hit.sys
  // 1.10.7：WebSocket 走同一套可见范围，不然内嵌页面的长连接能绕过入口检查
  if (sys.visible && sys.visible !== 'all') {
    const gate = isAdmin(url, req, 'read')
    const adminAll = gate.ok && !gate.masked
    if (!adminAll && !canSee(sys, requestUid(req))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
  }
  if (sys.pin && !gatePass(sys, hit.mount, requestUid(req))) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }
  const prefix = extPrefix(req) + hit.mount + '/' + sys.key
  const basePath = sys.target.pathname.replace(/\/+$/, '')
  const upstreamPath = joinPath(basePath, hit.rest) + (url.search || '')
  const port = Number(sys.target.port || (sys.target.protocol === 'https:' ? 443 : 80))
  const onConnect = () => {
    const lines = [req.method + ' ' + upstreamPath + ' HTTP/1.1']
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === 'host') continue
      lines.push(k + ': ' + v)
    }
    lines.push('Host: ' + sys.target.host, 'X-Forwarded-Prefix: ' + prefix, '', '')
    conn.write(lines.join('\r\n'))
    if (head && head.length) conn.write(head)
    conn.pipe(socket)
    socket.pipe(conn)
  }
  const conn = sys.target.protocol === 'https:'
    ? tls.connect({ host: sys.target.hostname, port, servername: sys.target.hostname, rejectUnauthorized: !tlsCheckOff(sys) }, onConnect)
    : net.connect({ host: sys.target.hostname, port }, onConnect)
  conn.on('error', () => socket.destroy())
  socket.on('error', () => conn.destroy())
  conn.on('close', () => socket.destroy())
  socket.on('close', () => conn.destroy())
})

// 畸形请求头 / 半包请求不再抛到进程顶层，只回 400 并断开
server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch (e) {}
})

sweepHealth().catch(() => {})
setInterval(() => { sweepHealth().catch(() => {}) }, 60000)

server.listen(PORT, () => {
  console.log('[gateway] listening :' + PORT + ' base=' + BASE_PATH + ' data=' + STORE_FILE +
    ' admin=' + (ADMIN_USERS.size ? [...ADMIN_USERS].join(',') : 'unrestricted') +
    ' systems=' + systems.map((s) => s.key).join(','))
})








