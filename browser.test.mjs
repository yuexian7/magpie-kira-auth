// browser.mjs 的离线用例：不启动真浏览器，不联网。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  browserSignIn,
  chromeArgs,
  chromeCandidates,
  configRoot,
  findChrome,
  profileDir,
  readDevtoolsPort
} from './browser.mjs'

const tempProfile = () => mkdtempSync(join(tmpdir(), 'kira-browser-test-'))

test('浏览器：三个平台都能找到候选可执行文件', () => {
  const win = chromeCandidates({ ProgramFiles: 'C:\\P', 'ProgramFiles(x86)': 'C:\\P86', LOCALAPPDATA: 'C:\\L' }, 'win32')
  assert.ok(win.some((p) => p.endsWith('chrome.exe')))
  assert.ok(win.some((p) => p.endsWith('msedge.exe')))
  assert.ok(win.every((p) => p.startsWith('C:')))

  const mac = chromeCandidates({}, 'darwin')
  assert.ok(mac.some((p) => p.includes('Google Chrome.app')))

  const linux = chromeCandidates({}, 'linux')
  assert.ok(linux.includes('/usr/bin/google-chrome'))
})

test('浏览器：CHROME_PATH 与 KIRA_BROWSER_PATH 优先', () => {
  const out = chromeCandidates({ CHROME_PATH: '/opt/my-chrome', KIRA_BROWSER_PATH: '/opt/kira-chrome' }, 'linux')
  assert.deepEqual(out.slice(0, 2), ['/opt/kira-chrome', '/opt/my-chrome'])
})

test('浏览器：findChrome 取第一个存在的', () => {
  const candidates = ['/a', '/b', '/c']
  assert.equal(findChrome({ candidates, exists: (p) => p === '/b' }), '/b')
  assert.equal(findChrome({ candidates, exists: () => false }), null)
})

test('浏览器：启动参数带随机调试端口和专属 profile', () => {
  const args = chromeArgs({ profile: 'P', url: 'https://kiraai.vn/login/' })
  assert.ok(args.includes('--remote-debugging-port=0'))
  assert.ok(args.includes('--user-data-dir=P'))
  assert.equal(args.at(-1), 'https://kiraai.vn/login/')
  assert.ok(!args.includes('--headless=new'))
  assert.ok(chromeArgs({ profile: 'P', url: 'u', headless: true }).includes('--headless=new'))
})

test('浏览器：profile 目录按平台与 KIRA_BROWSER_PROFILE 决定', () => {
  assert.equal(configRoot({ XDG_CONFIG_HOME: '/x' }, 'linux'), '/x')
  assert.equal(profileDir({ KIRA_BROWSER_PROFILE: '/tmp/kira-profile' }, 'linux'), '/tmp/kira-profile')
  assert.match(profileDir({ XDG_CONFIG_HOME: '/x' }, 'linux'), /magpie[\\/]kira-browser-profile$/)
})

test('浏览器：读 DevToolsActivePort 拿到端口', async () => {
  const profile = tempProfile()
  writeFileSync(join(profile, 'DevToolsActivePort'), '61268\n/devtools/browser/abc\n')
  assert.equal(await readDevtoolsPort(profile, { timeoutMs: 1000 }), 61268)
  await assert.rejects(readDevtoolsPort(tempProfile(), { timeoutMs: 300 }), /调试端口/)
})

// 假浏览器：spawn 只记参数，CDP 由假 WebSocket 回应
function fakeHarness({ tokens = [null, 'eyJhb.eyJleHAiOjQxMDI0NDQ4MDB9.sig'] } = {}) {
  const profile = tempProfile()
  writeFileSync(join(profile, 'DevToolsActivePort'), '5000\n/devtools/browser/x\n')
  const state = { killed: false, spawnArgs: null, evaluated: 0, wsClosed: false }
  const spawnImpl = (exe, args) => {
    state.spawnArgs = { exe, args }
    return {
      once: () => {},
      kill: () => {
        state.killed = true
      }
    }
  }
  const fetchImpl = async () => ({
    ok: true,
    json: async () => [{ type: 'page', url: 'https://kiraai.vn/login/', webSocketDebuggerUrl: 'ws://127.0.0.1:5000/devtools/page/1' }]
  })
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.()
      }, 0)
    }
    send(raw) {
      const msg = JSON.parse(raw)
      let value = null
      if (msg.method === 'Runtime.evaluate') {
        const index = Math.min(state.evaluated++, tokens.length - 1)
        value = tokens[index]
      }
      setTimeout(() => {
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { result: { value } } }) })
      }, 0)
    }
    close() {
      state.wsClosed = true
    }
  }
  return { profile, state, spawnImpl, fetchImpl, WebSocketImpl: FakeWebSocket }
}

test('浏览器：等人在网页里登录，取到票就关窗', async () => {
  const harness = fakeHarness()
  const seen = []
  const out = await browserSignIn({
    signInUrl: 'https://kiraai.vn/login/',
    profile: harness.profile,
    chrome: '/fake/chrome',
    pollMs: 5,
    timeoutMs: 3000,
    spawnImpl: harness.spawnImpl,
    fetchImpl: harness.fetchImpl,
    WebSocketImpl: harness.WebSocketImpl,
    takeToken: async (token) => {
      seen.push(token)
      return { user: { email: 'c@k.vn' }, email: 'c@k.vn' }
    }
  })
  assert.match(out.token, /^eyJhb/)
  assert.equal(out.email, 'c@k.vn')
  assert.equal(out.user.email, 'c@k.vn')
  assert.equal(seen.length, 1)
  assert.equal(harness.state.killed, true, '取到票之后要关掉自己开的浏览器')
  assert.equal(harness.state.wsClosed, true)
  assert.ok(harness.state.spawnArgs.args.includes('--remote-debugging-port=0'))
})

test('浏览器：验票没通过就继续等新票', async () => {
  const harness = fakeHarness({ tokens: ['stale', 'fresh'] })
  let calls = 0
  const out = await browserSignIn({
    profile: harness.profile,
    chrome: '/fake/chrome',
    pollMs: 5,
    timeoutMs: 3000,
    spawnImpl: harness.spawnImpl,
    fetchImpl: harness.fetchImpl,
    WebSocketImpl: harness.WebSocketImpl,
    takeToken: async (token) => {
      calls++
      return token === 'fresh' ? { user: null } : null
    }
  })
  assert.equal(out.token, 'fresh')
  assert.equal(calls, 2)
})

test('浏览器：没装浏览器时给出可操作的错误', async () => {
  await assert.rejects(
    browserSignIn({ chrome: null, findChromeImpl: () => null }),
    (error) => error.code === 'no_browser' && /Chrome/.test(error.message)
  )
})

test('浏览器：窗口被关掉时不再等', async () => {
  const harness = fakeHarness()
  const profile = tempProfile()
  writeFileSync(join(profile, 'DevToolsActivePort'), '5001\n/devtools/browser/y\n')
  await assert.rejects(
    browserSignIn({
      profile,
      chrome: '/fake/chrome',
      pollMs: 5,
      timeoutMs: 2000,
      spawnImpl: (exe, args) => ({
        once: (event, fn) => {
          if (event === 'exit') setTimeout(fn, 10)
        },
        kill: () => {}
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => [{ type: 'page', url: 'https://kiraai.vn/login/', webSocketDebuggerUrl: 'ws://127.0.0.1:5001/devtools/page/1' }]
      }),
      WebSocketImpl: harness.WebSocketImpl,
      takeToken: async () => null
    }),
    /关掉/
  )
})
