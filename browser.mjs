// 浏览器登录：直接用你平时那个 Chrome，不另起一个干净实例，也绝不替你关窗口。
//
// 取令牌的方式是读 Chrome 自己存在磁盘上的 Local Storage（leveldb）：
// 这样 Chrome 开着（插件插不进正在运行的浏览器）也能拿到页面里的 token。
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 配置根目录（%APPDATA% / ~/.config）。 */
export function configRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  return join(homedir(), '.config')
}

/** 你平时那个 Chrome 的 User Data 目录。 */
export function defaultChromeUserData(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(local, 'Google', 'Chrome', 'User Data')
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
  return join(homedir(), '.config', 'google-chrome')
}

/** 可能装了 Chromium 内核浏览器的地方，按顺序试。 */
export function chromeCandidates(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA, env.APPDATA].filter(Boolean)
    const out = []
    for (const root of roots) {
      for (const rel of [
        ['Google', 'Chrome', 'Application', 'chrome.exe'],
        ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
        ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe']
      ]) {
        out.push(join(root, ...rel))
      }
    }
    return out
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser']
}

/** 找到第一个存在的浏览器（CHROME_PATH / KIRA_BROWSER_PATH 优先）。 */
export function findChrome(options = {}) {
  const exists = options.exists || existsSync
  const env = options.env || process.env
  const platform = options.platform || process.platform
  for (const key of ['KIRA_BROWSER_PATH', 'CHROME_PATH']) {
    const custom = env[key]
    if (custom) {
      const path = custom.replace(/^~(?=$|[\\/])/, homedir())
      if (exists(path)) return path
    }
  }
  for (const path of chromeCandidates(env, platform)) {
    if (exists(path)) return path
  }
  return null
}

/** Chrome 是不是正开着（占着同一个 User Data 时，插件拦不住它）。 */
export function chromeRunning({ run = defaultRun, platform = process.platform } = {}) {
  try {
    if (platform === 'win32') return /chrome\.exe/i.test(run('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV']))
    run('pgrep', ['-x', 'chrome'])
    return true
  } catch {
    return false
  }
}

const defaultRun = (cmd, args) => {
  const out = spawnSync(cmd, args, { encoding: 'utf8' })
  if (out.status !== 0) throw new Error('probe failed')
  return out.stdout || ''
}

function varint(buf, p) {
  let result = 0
  let shift = 0
  let byte
  do {
    byte = buf[p++]
    result += (byte & 0x7f) * Math.pow(2, shift)
    shift += 7
  } while (byte & 0x80)
  return [result, p]
}

function snappy(src) {
  let p = 0
  let ulen
  ;[ulen, p] = varint(src, p)
  const out = new Uint8Array(ulen)
  let o = 0
  while (p < src.length && o < ulen) {
    const tag = src[p++]
    const kind = tag & 3
    if (kind === 0) {
      let len = tag >> 2
      if (len < 60) {
        len += 1
      } else {
        const extra = len - 59
        let v = 0
        for (let i = 0; i < extra; i++) v += src[p + i] * Math.pow(2, 8 * i)
        p += extra
        len = v + 1
      }
      out.set(src.subarray(p, p + len), o)
      o += len
      p += len
    } else {
      let len
      let offset
      if (kind === 1) {
        len = ((tag >> 2) & 7) + 4
        offset = ((tag >> 5) << 8) | src[p++]
      } else if (kind === 2) {
        len = (tag >> 2) + 1
        offset = src[p] | (src[p + 1] << 8)
        p += 2
      } else {
        len = (tag >> 2) + 1
        offset = src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)
        p += 4
      }
      for (let i = 0; i < len && o < ulen; i++) {
        out[o] = out[o - offset]
        o++
      }
    }
  }
  return Buffer.from(out.subarray(0, o))
}

function blockEntries(raw) {
  const entries = []
  if (raw.length < 8) return entries
  // leveldb 的 block 尾部是 restart 数组：若干 4 字节偏移 + 一个 4 字节的个数。
  // 早先只按「最后 4 字节」剥，数组剩下的那截会被当成条目解析，尾部全是垃圾键，
  // 值也就跟着串位了。这里按个数把整段剥掉。
  const restarts = raw.readUInt32LE(raw.length - 4)
  const tail = 4 + 4 * restarts
  if (tail >= raw.length) return entries
  const body = raw.subarray(0, raw.length - tail)
  let p = 0
  let key = Buffer.alloc(0)
  while (p < body.length) {
    let shared
    let unshared
    let vlen
    ;[shared, p] = varint(body, p)
    ;[unshared, p] = varint(body, p)
    ;[vlen, p] = varint(body, p)
    const delta = body.subarray(p, p + unshared)
    p += unshared
    key = Buffer.concat([key.subarray(0, shared), delta])
    const value = body.subarray(p, p + vlen)
    p += vlen
    entries.push([key, value])
  }
  return entries
}

function readTable(buf) {
  const out = []
  if (buf.length < 48) return out
  // leveldb 的 footer 最后 48 字节：先是 metaindex handle，再是 index handle
  // （各一对 varint），然后是 padding 和 8 字节 magic。要的是后面那对 index——
  // 早先读成第一对（metaindex），合并过的 .ldb 里一个条目都读不出来，
  // 只能在还没合并的 .log 里碰运气。
  const footer = buf.subarray(buf.length - 48)
  let p = 0
  let off
  let size
  ;[off, p] = varint(footer, p)
  ;[size, p] = varint(footer, p)
  ;[off, p] = varint(footer, p)
  ;[size, p] = varint(footer, p)
  const readBlock = (offset, length) => {
    // BlockHandle 的 size 不含末尾那 5 字节（4 CRC + 1 压缩类型），要自己加上，
    // 否则整段都往前错 5 字节，restart 数组和最后一条都读歪。
    const raw = buf.subarray(offset, offset + length + 5)
    if (raw.length < 11) return Buffer.alloc(0)
    const type = raw[raw.length - 5]
    const body = raw.subarray(0, raw.length - 5)
    try {
      return type === 1 ? snappy(body) : body
    } catch {
      return Buffer.alloc(0)
    }
  }
  const index = blockEntries(readBlock(off, size))
  for (const [, handle] of index) {
    let i = 0
    let dataOff
    let dataSize
    ;[dataOff, i] = varint(handle, i)
    ;[dataSize, i] = varint(handle, i)
    out.push(...blockEntries(readBlock(dataOff, dataSize)))
  }
  return out
}

const KIRA_KEY = Buffer.from('_https://kiraai.vn', 'latin1')

function readLog(buf) {
  const out = []
  let i = buf.indexOf(KIRA_KEY)
  while (i >= 0) {
    let p = i + KIRA_KEY.length
    if (buf[p] === 0 && buf[p + 1] === 1) {
      const at = buf.indexOf('token', p + 2)
      if (at >= 0 && at - (p + 2) < 8) {
        let q = at + 5
        let vlen
        ;[vlen, q] = varint(buf, q)
        out.push(buf.subarray(q, q + vlen))
      }
    }
    i = buf.indexOf(KIRA_KEY, i + 1)
  }
  return out
}

function decodeValue(value) {
  if (!value || value.length < 2) return ''
  const enc = value[0]
  const body = value.subarray(1)
  return enc === 0 ? body.toString('utf16le') : body.toString('latin1')
}

const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/

/** 从 Chrome 的 Local Storage 目录里把 Kira 的令牌抠出来（新的文件优先）。 */
export function readKiraTokens(leveldbDir, options = {}) {
  const readdir = options.readdir || readdirSync
  const read = options.read || readFileSync
  let names
  try {
    names = readdir(leveldbDir)
  } catch {
    return []
  }
  const files = names.filter((n) => /\.(ldb|log)$/.test(n)).sort().reverse()
  // 只看某个站点的键：leveldb 的值里全是各种站点的 JWT，不筛的话会给出一堆
  // 别家的票，续期那边还得挨个拿去 Kira 验。
  const origin = typeof options.origin === 'string' && options.origin ? Buffer.from(options.origin, 'latin1') : null
  const tokens = []
  for (const name of files) {
    let buf
    try {
      buf = read(join(leveldbDir, name))
    } catch {
      continue
    }
    const values = name.endsWith('.ldb') ? readTable(buf).filter(([k]) => !origin || k.includes(origin)).map(([, v]) => v) : readLog(buf)
    for (const value of values) {
      const hit = JWT.exec(decodeValue(value))
      if (hit && !tokens.includes(hit[0])) tokens.push(hit[0])
    }
  }
  return tokens
}

/** 这个 User Data 下所有 profile 的 Local Storage 目录。 */
export function localStorageDirs(userData, options = {}) {
  const exists = options.exists || existsSync
  const readdir = options.readdir || readdirSync
  const out = []
  let names = []
  try {
    names = readdir(userData)
  } catch {
    return out
  }
  for (const name of names) {
    if (name !== 'Default' && !/^Profile \d+$/.test(name)) continue
    const dir = join(userData, name, 'Local Storage', 'leveldb')
    if (exists(dir)) out.push(dir)
  }
  return out
}

/**
 * 能不能读到这个 User Data：'ok'（有 profile 且可读）、'denied'（被系统拒绝，
 * macOS 的「App 数据」隐私保护会这样）、'missing'（没有目录）。
 * 被拒时读 Chrome 永远拿不到票，登录前先看一眼，好直接说明原因。
 */
const readHead = (path) => {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(16)
    readSync(fd, buf, 0, buf.length, 0)
    return buf
  } finally {
    closeSync(fd)
  }
}

export function chromeDataAccess(userData = defaultChromeUserData(), options = {}) {
  const readdir = options.readdir || readdirSync
  const read = options.read || readHead
  if (!userData) return 'missing'
  const denied = (error) =>
    error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOTCAPABLE'
  const dirs = []
  let names
  try {
    names = readdir(userData)
  } catch (error) {
    return denied(error) ? 'denied' : 'missing'
  }
  for (const name of names) {
    if (name !== 'Default' && !/^Profile \d+$/.test(name)) continue
    dirs.push(join(userData, name, 'Local Storage', 'leveldb'))
  }
  // 目录列表有时不可信（有的运行时会把被拒的 readdir 吞成空列表），空的时候直接挑
  // 默认 profile 试读。leveldb 目录里一定有 LOCK / CURRENT / LOG：读得到就是读得到，
  // 读不到（EPERM/EACCES）就是系统不让读——列目录能过、读文件被拒，正是 macOS
  // 「App 数据」保护的样子。
  if (!dirs.length) dirs.push(join(userData, 'Default', 'Local Storage', 'leveldb'))
  for (const dir of dirs) {
    let files = []
    try {
      files = readdir(dir)
    } catch (error) {
      if (denied(error)) return 'denied'
    }
    const candidates = files.filter((n) => /\.(ldb|log)$/.test(n))
    for (const name of [...candidates, 'LOCK', 'CURRENT', 'LOG']) {
      try {
        read(join(dir, name))
        return 'ok'
      } catch (error) {
        if (denied(error)) return 'denied'
      }
    }
  }
  return 'missing'
}

/** 在默认 Chrome 的所有 profile 里找 Kira 的令牌。 */
export function findKiraToken(userData, options = {}) {
  for (const dir of localStorageDirs(userData, options)) {
    const tokens = readKiraTokens(dir, options)
    if (tokens.length) return { token: tokens[0], dir }
  }
  return null
}

/** 在用户的浏览器里打开登录页：Chrome 没开就自己拉起来（最大化），开着就扔个标签页进去。 */
export function openKiraPage({ url, chrome, running, spawnImpl = spawn, runImpl = defaultRun, platform = process.platform } = {}) {
  if (running) {
    // 不另起浏览器：把网址交给已经开着的那个 Chrome
    if (platform === 'win32') runImpl('cmd', ['/c', 'start', '', url])
    else if (platform === 'darwin') runImpl('open', [url])
    else runImpl('xdg-open', [url])
    return 'tab'
  }
  const args = ['--start-maximized', '--new-window', url]
  const child = spawnImpl(chrome, args, { stdio: 'ignore', windowsHide: false, detached: true })
  child?.unref?.()
  return 'window'
}

/**
 * 打开 Kira 登录页，然后等页面里的令牌出现。
 * 不管是成功还是超时，都不关窗口——窗口是你的。
 */
export async function browserSignIn({
  signInUrl,
  takeToken,
  timeoutMs = 300000,
  pollMs = 800,
  signal,
  onStatus,
  userData,
  chrome,
  findChromeImpl = findChrome,
  chromeRunningImpl = chromeRunning,
  spawnImpl = spawn,
  runImpl = defaultRun,
  env = process.env,
  platform = process.platform
} = {}) {
  const exe = chrome || findChromeImpl()
  if (!exe) {
    throw Object.assign(new Error('没找到 Chrome、Edge 或 Brave，请先安装，或者改用 API Key 登录'), { code: 'no_browser' })
  }
  const root = userData || defaultChromeUserData(env, platform)
  const running = Boolean(chromeRunningImpl({ platform, env }))
  const mode = openKiraPage({ url: signInUrl, chrome: exe, running, spawnImpl, runImpl, platform })
  onStatus?.({ stage: 'opened', mode, browser: exe })

  const deadline = Date.now() + timeoutMs
  const tried = new Set()
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消')
    const found = findKiraToken(root)
    if (found && !tried.has(found.token)) {
      tried.add(found.token)
      onStatus?.({ stage: 'token' })
      const accepted = await takeToken?.(found.token)
      if (accepted) {
        return {
          token: found.token,
          user: accepted.user || null,
          email: accepted.email || '',
          browser: exe,
          mode,
          keptWindow: true
        }
      }
    }
    await sleep(pollMs)
  }
  throw new Error('还没拿到令牌。登录页给你留着，登录好之后再点一次登录就行。')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
