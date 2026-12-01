import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  browserSignIn,
  chromeCandidates,
  chromeRunning,
  defaultChromeUserData,
  findChrome,
  findKiraToken,
  openKiraPage,
  readKiraTokens
} from './browser.mjs'

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6ImFiYyJ9.c2lnbmF0dXJl'

function varint(n) {
  const out = []
  while (n > 127) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

// 照着 Chrome 写 Local Storage 的样子造一份 .log
function makeLog(token) {
  const value = Buffer.concat([Buffer.from([1]), Buffer.from(token, 'latin1')])
  return Buffer.concat([Buffer.from('_https://kiraai.vn\u0000\u0001token', 'latin1'), varint(value.length), value])
}

function makeUserData(dir, { profile = 'Default', token = JWT } = {}) {
  const leveldb = join(dir, profile, 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(join(leveldb, '000005.log'), makeLog(token))
  return leveldb
}

test('浏览器：三个平台都能找到候选可执行文件', () => {
  const win = chromeCandidates({ PROGRAMFILES: 'C:\\Program Files' }, 'win32')
  assert.ok(win.some((p) => /Google[\\/]Chrome[\\/]Application[\\/]chrome\.exe$/.test(p)))
  assert.ok(win.some((p) => /msedge\.exe$/.test(p)))
  const mac = chromeCandidates({}, 'darwin')
  assert.ok(mac.some((p) => p.includes('Google Chrome.app')))
  const linux = chromeCandidates({}, 'linux')
  assert.ok(linux.includes('/usr/bin/google-chrome'))
})

test('浏览器：CHROME_PATH 与 KIRA_BROWSER_PATH 优先', () => {
  const exists = (p) => p === '/custom/chrome'
  assert.equal(findChrome({ env: { CHROME_PATH: '/custom/chrome' }, exists, platform: 'linux' }), '/custom/chrome')
  assert.equal(findChrome({ env: { KIRA_BROWSER_PATH: '/custom/chrome' }, exists, platform: 'linux' }), '/custom/chrome')
  assert.equal(findChrome({ env: { KIRA_BROWSER_PATH: '/nope', CHROME_PATH: '/custom/chrome' }, exists, platform: 'linux' }), '/custom/chrome')
})

test('浏览器：findChrome 取第一个存在的', () => {
  const [first, second] = chromeCandidates({}, 'linux')
  assert.equal(findChrome({ env: {}, exists: (p) => p === second, platform: 'linux' }), second)
  assert.equal(findChrome({ env: {}, exists: () => false, platform: 'linux' }), null)
})

test('浏览器：Chrome 的 User Data 位置按平台给', () => {
  assert.match(defaultChromeUserData({ LOCALAPPDATA: 'C:\\L' }, 'win32'), /C:\\L[\\/]Google[\\/]Chrome[\\/]User Data/)
  assert.match(defaultChromeUserData({}, 'darwin'), /Library[\\/]Application Support[\\/]Google[\\/]Chrome/)
  assert.match(defaultChromeUserData({}, 'linux'), /google-chrome/)
})

test('浏览器：认得出 Chrome 是不是开着', () => {
  assert.equal(chromeRunning({ platform: 'win32', run: () => '"chrome.exe","1234","Console"' }), true)
  assert.equal(chromeRunning({ platform: 'win32', run: () => 'INFO: no tasks' }), false)
  assert.equal(chromeRunning({ platform: 'linux', run: () => '4242' }), true)
  assert.equal(
    chromeRunning({
      platform: 'linux',
      run: () => {
        throw new Error('pgrep exit 1')
      }
    }),
    false
  )
})

test('浏览器：Chrome 没开就拉起来并最大化，开着就只开个标签页', () => {
  const spawned = []
  const ran = []
  const spawnImpl = (exe, args) => {
    spawned.push({ exe, args })
    return { unref() {} }
  }
  const runImpl = (cmd, args) => ran.push([cmd, args])

  const fresh = openKiraPage({ url: 'https://kiraai.vn/login/', chrome: '/chrome', running: false, spawnImpl, runImpl, platform: 'win32' })
  assert.equal(fresh, 'window')
  assert.equal(spawned.length, 1, '没开的时候才自己拉起来')
  assert.deepEqual(spawned[0].args, ['--start-maximized', '--new-window', 'https://kiraai.vn/login/'])
  assert.equal(ran.length, 0)

  const busy = openKiraPage({ url: 'https://kiraai.vn/login/', chrome: '/chrome', running: true, spawnImpl, runImpl, platform: 'win32' })
  assert.equal(busy, 'tab')
  assert.equal(spawned.length, 1, 'Chrome 开着时绝不另起一个浏览器')
  assert.equal(ran.length, 1)
  assert.deepEqual(ran[0][1], ['/c', 'start', '', 'https://kiraai.vn/login/'])
})

test('浏览器：能从 Local Storage 里读出 Kira 的令牌', () => {
  const root = mkdtempSync(join(tmpdir(), 'kira-ud-'))
  const leveldb = makeUserData(root)
  assert.deepEqual(readKiraTokens(leveldb), [JWT])
  const found = findKiraToken(root)
  assert.equal(found.token, JWT)
  assert.equal(found.dir, leveldb)
  assert.equal(findKiraToken(join(root, 'nope')), null, '目录不存在时不炸')
})

test('浏览器：多个 profile 里挑有令牌的那个', () => {
  const root = mkdtempSync(join(tmpdir(), 'kira-multi-'))
  mkdirSync(join(root, 'Profile 1', 'Local Storage', 'leveldb'), { recursive: true })
  makeUserData(root, { profile: 'Profile 2' })
  const found = findKiraToken(root)
  assert.ok(found, '要找得到')
  assert.match(found.dir, /Profile 2/)
})

test('浏览器：等到令牌就返回，窗口一直不关', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kira-wait-'))
  const spawnImpl = (exe, args) => {
    // 模拟浏览器启动一会儿之后才把令牌写进磁盘
    setTimeout(() => makeUserData(root), 30)
    return { unref() {}, kill: () => { throw new Error('不该关窗口') } }
  }
  const out = await browserSignIn({
    signInUrl: 'https://kiraai.vn/login/',
    userData: root,
    chrome: '/fake/chrome',
    chromeRunningImpl: () => false,
    spawnImpl,
    runImpl: () => {},
    platform: 'win32',
    pollMs: 5,
    timeoutMs: 5000,
    takeToken: async () => ({ user: { username: 'u' } })
  })
  assert.equal(out.token, JWT)
  assert.equal(out.mode, 'window')
  assert.equal(out.keptWindow, true)
})

test('浏览器：等不到令牌时报错，但依然不关窗口', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kira-timeout-'))
  let killed = 0
  const spawnImpl = () => ({ unref() {}, kill: () => (killed += 1) })
  await assert.rejects(
    browserSignIn({
      signInUrl: 'https://kiraai.vn/login/',
      userData: root,
      chrome: '/fake/chrome',
      chromeRunningImpl: () => false,
      spawnImpl,
      runImpl: () => {},
      platform: 'win32',
      pollMs: 5,
      timeoutMs: 40,
      takeToken: async () => ({ user: null })
    }),
    /登录页给你留着/
  )
  assert.equal(killed, 0, '超时也不关窗口')
})

test('浏览器：旧票验不过就接着等新票', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kira-verify-'))
  makeUserData(root, { token: JWT })
  const fresh = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6Im5ldyJ9.bmV3c2ln'
  const tried = []
  const out = await browserSignIn({
    signInUrl: 'https://kiraai.vn/login/',
    userData: root,
    chrome: '/fake/chrome',
    chromeRunningImpl: () => true,
    spawnImpl: () => {
      throw new Error('Chrome 开着时不该自己起浏览器')
    },
    runImpl: () => {},
    platform: 'win32',
    pollMs: 5,
    timeoutMs: 3000,
    takeToken: async (token) => {
      tried.push(token)
      if (token === JWT) {
        // 页面里还留着过期的旧票，用户这会儿才登录完
        setTimeout(() => makeUserData(root, { token: fresh }), 10)
        return null
      }
      return { user: null }
    }
  })
  assert.equal(out.mode, 'tab')
  assert.equal(out.token, fresh)
  assert.deepEqual(tried, [JWT, fresh], '旧票只验一次，新票再验')
})

test('浏览器：没装浏览器时给出可操作的错误', async () => {
  await assert.rejects(
    browserSignIn({ signInUrl: 'https://kiraai.vn/login/', findChromeImpl: () => null, chromeRunningImpl: () => false }),
    (error) => error.code === 'no_browser'
  )
})
