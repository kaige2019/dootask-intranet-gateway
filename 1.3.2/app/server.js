#!/usr/bin/env node
'use strict'

/**
 * DooTask「内网系统网关」1.3.2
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

  const shim = '<script src="' + prefix + '/__gw_shim.js"></script>'
  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, shim + '</head>')
  return shim + out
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
一米
