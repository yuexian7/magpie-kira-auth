// 浏览器登录：打开一个由插件自己启动的 Chrome，等用户在网页里登录好，
// 直接从页面的 localStorage 里取 Kira 的登录令牌（JWT）——用户不需要复制任何东西。
//
// 取令牌用的是 Chrome DevTools 协议（CDP）：以 --remote-debugging-port=0 启动，
// 端口由 Chrome 写进 profile 目录的 DevToolsActivePort（随机、只监听本机），
// 连上之后在这个页面里执行 Runtime.evaluate 读 localStorage.token。
// 浏览器用一个专属 profile（存在用户配置目录），下次登录时网页会话通常还在，
// 打开就能直接取到票、随即关窗。
import { spawn, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 配置根目录：Windows 用 %APPDATA%，macOS 用 ~/Library/Application Support，其余 ~/.config。 */
export function configRoot(env = process.env, platform = process.platform) {
  if (env.XDG_CONFIG_HOME) return env.XDG_CONFIG_HOME
  if (platform === "win32") return env.APPDATA || join(homedir(), "AppData", "Roaming")
  if (platform === "darwin") return join(homedir(), "Library", "Application Support")
  return join(homedir(), ".config")
}

/** 登录专用浏览器 profile：留着，下次登录可以直接复用网页会话。 */
export function profileDir(env = process.env, platform = process.platform) {
  const custom = env.KIRA_BROWSER_PROFILE
  if (custom) return custom.replace(/^~(?=$|[\\/])/, homedir())
  return join(configRoot(env, platform), "magpie", "kira-browser-profile")
}

/** 用户平时那个 Chrome 的 User Data 目录（登录态都在这里）。 */
export function defaultChromeUserData(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    return join(local, "Google", "Chrome", "User Data")
  }
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "Google", "Chrome")
  return join(homedir(), ".config", "google-chrome")
}

/**
 * Chrome 是不是正开着。占着同一个 User Data 目录的时候，再启动一个 Chrome 只会把网址
 * 交给已经开着的那个，插件连不上它，所以先看一眼。
 */
export function chromeRunning({ run = defaultRun, platform = process.platform, env = process.env } = {}) {
  try {
    if (platform === "win32") {
      const out = run("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/FO", "CSV"]).toString()
      return /chrome\.exe/i.test(out)
    }
    run("pgrep", ["-x", "chrome"])
    return true
  } catch {
    return false
  }
}

const defaultRun = (cmd, args) => {
  const out = spawnSync(cmd, args, { encoding: "utf8" })
  if (out.status !== 0) throw new Error("probe failed")
  return out.stdout || ""
}

/** 可能装了 Chromium 内核浏览器的地方，按顺序试。 */
export function chromeCandidates(env = process.env, platform = process.platform) {
  const out = []
  if (env.KIRA_BROWSER_PATH) out.push(env.KIRA_BROWSER_PATH)
  if (env.CHROME_PATH) out.push(env.CHROME_PATH)
  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files"
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
    const local = env.LOCALAPPDATA || ""
    out.push(
      join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      local && join(local, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      local && join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      local && join(local, "Chromium", "Application", "chrome.exe")
    )
  } else if (platform === "darwin") {
    out.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    )
  } else {
    out.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium"
    )
  }
  return out.filter(Boolean)
}

/** 找到第一个真的存在的浏览器可执行文件，没有就返回 null。 */
export function findChrome(options = {}) {
  const candidates = options.candidates || chromeCandidates(options.env || process.env, options.platform || process.platform)
  const exists = options.exists || existsSync
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate
    } catch {
      /* 没有权限就看下一个 */
    }
  }
  return null
}

/** 启动参数：专属 profile、随机调试端口、不要引导页。 */
export function chromeArgs({ profile, url, headless = false, extra = [] }) {
  const args = [
    "--remote-debugging-port=0",
    "--user-data-dir=" + profile,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--window-size=1180,840",
    ...extra
  ]
  if (headless) args.push("--headless=new", "--disable-gpu")
  args.push(url || "about:blank")
  return args
}

/** Chrome 的 DevToolsActivePort 第一行是端口，第二行是浏览器级 ws 路径。 */
export async function readDevtoolsPort(profile, { timeoutMs = 20000, signal, pollMs = 100 } = {}) {
  const file = join(profile, "DevToolsActivePort")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消")
    if (existsSync(file)) {
      try {
        const [port] = readFileSync(file, "utf8").split("\n")
        const value = Number(String(port).trim())
        if (Number.isInteger(value) && value > 0) return value
      } catch {
        /* 文件正写到一半，下一轮再读 */
      }
    }
    await sleep(pollMs)
  }
  throw new Error("浏览器没有在预期时间内打开调试端口")
}

/** 和某个页面建立 CDP 连接，只有一个 evaluate 就够用。 */
async function connectPage(port, { timeoutMs = 15000, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
  const deadline = Date.now() + timeoutMs
  let target
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl("http://127.0.0.1:" + port + "/json/list")
      if (res.ok) {
        const list = await res.json()
        const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === "page" && t.webSocketDebuggerUrl)
        target = pages.find((t) => /kiraai\.vn/i.test(t.url || "")) || pages[0]
        if (target) break
      }
    } catch {
      /* 端口刚打开还没就绪 */
    }
    await sleep(200)
  }
  if (!target) throw new Error("没能连上浏览器里的页面")
  const ws = new WebSocketImpl(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error("没能连上浏览器里的页面"))
  })
  let nextId = 1
  const pending = new Map()
  ws.onmessage = (event) => {
    let message
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    const waiter = pending.get(message.id)
    if (waiter) {
      pending.delete(message.id)
      waiter(message)
    }
  }
  const send = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (reply?.error) throw new Error(reply.error.message || "页面脚本执行失败")
    const result = reply?.result
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text || "页面脚本执行失败")
    return result?.result?.value
  }
  return {
    evaluate,
    navigate: (url) => send("Page.navigate", { url }),
    close: () => {
      try {
        ws.close()
      } catch {
        /* 已经断了 */
      }
    }
  }
}

/**
 * 打开浏览器让用户登录，人在网页里登录成功后自动取 localStorage 里的令牌。
 * 返回 { token, user }：user 由 takeToken 校验令牌时给出。
 */
export async function browserSignIn({
  url,
  signInUrl = url,
  profile = profileDir(),
  chrome,
  headless = false,
  timeoutMs = 300000,
  pollMs = 700,
  signal,
  takeToken,
  onStatus,
  preferDefaultProfile = true,
  keepWindow = true,
  chromeRunningImpl = chromeRunning,
  env = process.env,
  platform = process.platform,
  findChromeImpl = findChrome,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  spawnImpl = spawn
} = {}) {
  const exe = chrome || findChromeImpl()
  if (!exe) {
    throw Object.assign(new Error("没找到 Chrome、Edge 或 Brave，请先安装，或者改用 API Key 登录"), { code: "no_browser" })
  }
  // 优先用用户平时那个 Chrome 的 profile：里面已经登录着 Kira / Google，
  // 打开就不用再登一次。但 Chrome 正开着的时候接管不了它（新进程只会把网址
  // 交给已经开着的那个），这时退回插件自己的 profile。
  const busy = preferDefaultProfile ? Boolean(chromeRunningImpl({ platform, env })) : true
  const activeProfile = preferDefaultProfile && !busy ? defaultChromeUserData(env, platform) : profile
  const profileKind = activeProfile === profile ? "plugin" : "your-chrome"
  onStatus?.({ stage: "profile", kind: profileKind, profile: activeProfile })
  mkdirSync(activeProfile, { recursive: true })
  // 上一次运行可能留下一个已经失效的 DevToolsActivePort，先清掉
  try {
    rmSync(join(activeProfile, "DevToolsActivePort"), { force: true })
  } catch {
    /* 没有就算了 */
  }
  const child = spawnImpl(exe, chromeArgs({ profile: activeProfile, url: signInUrl, headless }), {
    stdio: "ignore",
    windowsHide: false,
    detached: false
  })
  let exited = false
  child.once?.("exit", () => {
    exited = true
  })
  let cdp
  let keep = false
  const cleanup = (force) => {
    try {
      cdp?.close()
    } catch {
      /* 已经断了 */
    }
    if (force || !keep) {
      try {
        child.kill()
      } catch {
        /* 已经退了 */
      }
    }
  }
  try {
    onStatus?.({ stage: "opened", browser: exe })
    let port
    try {
      port = await readDevtoolsPort(activeProfile, { timeoutMs: 25000, signal })
    } catch (error) {
      if (exited) {
        throw new Error("浏览器没能启动：这个登录 profile 可能已经有一个 Chrome 在运行，把那个窗口关掉再试一次")
      }
      throw error
    }
    cdp = await connectPage(port, { fetchImpl, WebSocketImpl })
    await cdp.navigate(signInUrl).catch(() => {})
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      if (exited) throw new Error("浏览器窗口被关掉了")
      let token = null
      try {
        token = await cdp.evaluate("localStorage.getItem('token')")
      } catch {
        /* 页面正在跳转，下一轮再读 */
      }
      if (token && token !== last) {
        last = token
        onStatus?.({ stage: "token" })
        const accepted = await takeToken?.(String(token))
        if (accepted) {
          // 窗口留给用户自己关：他可能还想在里面看看
          keep = keepWindow
          cleanup(!keepWindow)
          return {
            token: String(token),
            user: accepted.user || null,
            email: accepted.email || "",
            browser: exe,
            profile: activeProfile,
            profileKind,
            keptWindow: keepWindow
          }
        }
      }
      await sleep(pollMs)
    }
    throw new Error("等了很久也没等到登录完成，请重新登录一次")
  } finally {
    cleanup(!keep)
  }
}

/** 测试与排错用：删掉登录 profile。 */
export function forgetProfile(profile = profileDir()) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {
    /* 没删掉也没关系 */
  }
}
