#!/usr/bin/env node
'use strict'

/**
 * DooTask「内网系统网关」1.3.3
 * - 门户页 + 管理员配置页（应用内维护系统清单，热生效）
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

const PORT = Number(process.env.PORT || 8080)
const BASE_PATH = (process.env.BASE_PATH || '/apps/gateway').replace(/\/+$/, '')
const DATA_DIR = process.env.DATA_DIR || '/data'
const STORE_FILE = path.join(DATA_DIR, 'systems.json')
const ADMIN_USERS = new Set(
  String(process.env.ADMIN_USERS || '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
)
const MAX_REWRITE = 20 * 1024 * 1024
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,30}$/
const RESERVED = new Set(['admin', 'systems.json', 'healthz', 'favicon.ico', '__gw_shim.js'])

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/* ----------------------------- 清单校验 ----------------------------- */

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
      url: target.href.replace(/\/+$/, ''),
      target,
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
    url: item.url,
    target: new URL(item.url),
    prefix: BASE_PATH + '/' + item.key,
  }
}

function publicItem(item) {
  return {
    key: item.key,
    name: item.name,
    note: item.note,
    embed: item.embed,
    url: item.url,
  }
}

/* ------------------------------ 清单存储 ------------------------------ */

let systems = []
let byKey = new Map()
let storeMtime = 0

function applyItems(items) {
  systems = items.map(decorate)
  byKey = new Map(systems.map((s) => [s.key, s]))
}

function writeStore(items) {
  const payload = JSON.stringify(items.map(publicItem), null, 2)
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
    seed = items.map(publicItem)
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

/* ------------------------------ 通用工具 ------------------------------ */

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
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
  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, shim + '</head>')
  return shim + out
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
  const body = '<!doctype html><meta charset="utf-8"><body style="font:14px/1.7 system-ui;padding:40px;color:#333">' +
    '<h3 style="margin:0 0 12px">' + escapeHtml(sys.name) + ' 暂时无法访问</h3>' +
    '<p style="color:#666">网关连不上目标系统 <b>' + escapeHtml(sys.target.host) + '</b>。</p>' +
    '<p style="color:#999;font-size:12px">' + escapeHtml(err.message) + '</p>' +
    '<p style="color:#999;font-size:12px">去「内网系统管理」里点“测试”确认地址是否通。</p></body>'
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
  const isCss = ctype.includes('text/css')
  const isJs = ctype.includes('javascript') || ctype.includes('ecmascript')
  const noBody = pres.statusCode === 204 || pres.statusCode === 304 || req.method === 'HEAD'
  const rawLength = Number(headers['content-length'] || 0)

  if (noBody || (!isHtml && !isCss && !isJs) || rawLength > MAX_REWRITE) {
    res.writeHead(pres.statusCode, headers)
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

function proxyRequest(req, res, url, sys, rawRest, prefix) {
  const basePath = sys.target.pathname.replace(/\/+$/, '')
  const upstreamPath = joinPath(basePath, rawRest) + (url.search || '')
  const isHttps = sys.target.protocol === 'https:'
  const options = {
    protocol: sys.target.protocol,
    hostname: sys.target.hostname,
    port: sys.target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: upstreamPath,
    headers: forwardHeaders(req, sys, prefix),
    rejectUnauthorized: false,
    agent: false,
  }
  const upstream = (isHttps ? https : http).request(options)
  upstream.on('response', (pres) => handleResponse(pres, req, res, sys, prefix))
  upstream.on('error', (err) => fail(res, sys, err))
  upstream.setTimeout(600000, () => upstream.destroy(new Error('上游 10 分钟无响应')))
  req.pipe(upstream)
}

/* ------------------------------ 管理接口 ------------------------------ */

function json(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

// mode: 'read' 只读清单 / 'write' 改清单
function isAdmin(url, req, mode) {
  const uid = String(url.searchParams.get('user_id') || req.headers['x-gw-user-id'] || '').trim()
  if (!ADMIN_USERS.size) return { ok: true, uid, masked: false, reason: '未配置白名单（开放模式）' }
  if (uid && ADMIN_USERS.has(uid)) return { ok: true, uid, masked: false, reason: '' }
  if (uid) return { ok: false, uid, masked: true, reason: '当前用户（' + uid + '）不在白名单（' + [...ADMIN_USERS].join(', ') + '）' }
  // 没带 user_id：读可以看（但隐去内网地址），写一律拒绝
  if (mode === 'read') return { ok: true, uid: '', masked: true, reason: '缺少 user_id，只读模式' }
  return { ok: false, uid: '', masked: true, reason: '缺少 user_id：请从 DooTask 菜单打开本页再操作' }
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

function testTarget(rawUrl) {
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
        headers: { host: target.host, 'user-agent': 'dootask-intranet-gateway/1.3', 'accept-encoding': 'identity' },
        rejectUnauthorized: false,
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
  const isWrite = req.method === 'POST' && (action === 'systems' || action === 'test')
  const gate = isAdmin(url, req, isWrite ? 'write' : 'read')
  if (!gate.ok) return json(res, 403, { ok: false, error: gate.reason })

  if (req.method === 'GET' && action === 'systems') {
    reloadIfChanged()
    return json(res, 200, {
      ok: true,
      // 没识别到用户时隐去内网地址，避免公开暴露内网拓扑
      systems: systems.map((s) => {
        const item = publicItem(s)
        if (gate.masked) item.url = ''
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
    try {
      writeStore(items)
      applyItems(items)
      console.log('[gateway] 管理员保存清单成功，共 ' + items.length + ' 个系统')
    } catch (err) {
      return json(res, 500, { ok: false, error: '写入失败：' + err.message })
    }
    return json(res, 200, { ok: true, systems: items.map(publicItem) })

  }

  if (req.method === 'POST' && action === 'test') {
    let body
    try { body = await readBody(req, 64 * 1024) } catch (err) { return json(res, 400, { ok: false, error: err.message }) }
    const result = await testTarget(body.url)
    return json(res, 200, { ok: true, result })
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const rawPath = url.pathname
  // DooTask 自带代理可能不剥前缀：先摘掉 /apps/<app> 这一层，static/门户/管理页按逻辑路径路由
  const mountMatch = /^\/apps\/[^/]+/.exec(rawPath)
  const appMount = mountMatch ? mountMatch[0] : ''
  const logical = appMount ? (rawPath.slice(appMount.length) || '/') : rawPath
  const basePrefix = appMount || extPrefix(req)
  const started = Date.now()

  res.on('finish', () => {
    console.log('[gateway] ' + req.method + ' ' + rawPath + ' -> ' + res.statusCode + ' ' + (Date.now() - started) + 'ms')
  })

  if (logical === '/healthz') { res.writeHead(200); return res.end('ok') }
  // 自检：能返回这段 JSON，说明请求确实进到了网关容器
  if (logical === '/diag' || logical === '/__diag') {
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
      storeFile: STORE_FILE,
      storeExists,
      storeBytes,
      dataMounted: mounts.length > 0,
      mounts,
    })
  }
  if (logical === '/favicon.ico') { res.writeHead(204); return res.end() }

  if (logical === '/' || logical === '/index.html') {
    reloadIfChanged()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(PORTAL)
  }

  if (logical === '/systems.json') {
    reloadIfChanged()
    const list = systems.map((s) => ({ key: s.key, name: s.name, note: s.note, embed: s.embed, path: basePrefix + '/' + s.key + '/' }))
    return json(res, 200, list)
  }

  if (logical === '/admin' || logical === '/admin/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(ADMIN_PAGE)
  }

  if (logical.startsWith('/admin/api/')) {
    const action = logical.slice('/admin/api/'.length).replace(/\/+$/, '')
    return handleAdminApi(req, res, url, action).catch((err) => json(res, 500, { ok: false, error: err.message }))
  }

  const hit = matchRoute(rawPath)
  if (!hit) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('未知系统入口: ' + rawPath + '（可用 key：' + systems.map((s) => s.key).join(', ') + '）')
  }
  const sys = hit.sys
  const prefix = (hit.mount || extPrefix(req)) + '/' + sys.key
  if (hit.rest === '/__gw_shim.js' || hit.rest === '__gw_shim.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(buildShim(sys, prefix))
  }
  reloadIfChanged()
  proxyRequest(req, res, url, sys, hit.rest, prefix)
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
  const prefix = (hit.mount || extPrefix(req)) + '/' + sys.key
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
    ? tls.connect({ host: sys.target.hostname, port, servername: sys.target.hostname, rejectUnauthorized: false }, onConnect)
    : net.connect({ host: sys.target.hostname, port }, onConnect)
  conn.on('error', () => socket.destroy())
  socket.on('error', () => conn.destroy())
  conn.on('close', () => socket.destroy())
  socket.on('close', () => conn.destroy())
})

server.listen(PORT, () => {
  console.log('[gateway] listening :' + PORT + ' base=' + BASE_PATH + ' data=' + STORE_FILE +
    ' admin=' + (ADMIN_USERS.size ? [...ADMIN_USERS].join(',') : 'unrestricted') +
    ' systems=' + systems.map((s) => s.key).join(','))
})
