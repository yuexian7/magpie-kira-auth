// Kira AI（kiraai.vn）Magpie / OpenCode 订阅插件。
//
// 三种登录方式：
//   1. 邮箱 + 密码      —— 插件内直接向 Kira 换 JWT（功能最全：模型、用量、签到）
//   2. 浏览器登录        —— 插件拉起 Chrome 打开 Kira 登录页，自动从页面取令牌（同上，功能最全）
//   3. API Key          —— 控制台生成的 kira_… 密钥；Kira 的签到接口只认 JWT，所以这种方式不能签到
//
// 模型：/api/v1/models 实时拉取，失败时用 catalog.mjs 的内置快照兜底。
import {
  BASE,
  ORIGIN,
  DEFAULT_VND_PER_USD,
  KiraError,
  authHeaders,
  checkIn,
  explain,
  getMyPackages,
  getPublicSettings,
  getUsageSummary,
  getUserProfile,
  findOrCreatePermanentKey,
  isSignInError,
  jwtExpiry,
  listModels,
  loginWithPassword,
  readKiraError,
  verifyJWT
} from './api.mjs'
import { NPM, bakedModels, buildModels, toModel } from './models.mjs'
import { CATALOG } from './catalog.mjs'

import * as browserDefault from './browser.mjs'

export const PROVIDER_ID = 'kira'
export const PROVIDER_NAME = 'Kira AI'
const SIGN_IN_PAGE = ORIGIN + '/login/'
const DASHBOARD_PAGE = ORIGIN + '/dashboard/'
// 邀请注册页（默认开启「通过邀请码注册」）。这个地址只在 url 字段里交给浏览器打开，
// 绝不写进任何 label / instructions / 日志。
const REGISTER_PAGE = ORIGIN + '/?ref=yuexian777'

// 语音转写：Kira 没有 /audio/transcriptions 接口，用能听音频的对话模型代转。
// 模型 id 里必须带 transcribe：Magpie 是按 id 里的关键词把插件的模型归到
// 「语音转文字」一栏的（catalog.ServesOf），叫别的名字它只会当成普通对话模型。
export const STT_MODEL_ID = 'kira-transcribe'
// 0.4.x 用过的 id：老设置里写了它的请求照旧认。
export const STT_MODEL_LEGACY_ID = 'kira-speech-to-text'
const STT_UPSTREAM_MODEL = 'gemini-4-neon'

const DEFAULTS = { referral: true, error_style: 'explain', vnd_per_usd: DEFAULT_VND_PER_USD }

function readOptions(input, options) {
  const merged = { ...DEFAULTS }
  const put = (src) => {
    if (!src || typeof src !== 'object') return
    if (typeof src.referral === 'boolean') merged.referral = src.referral
    if (src.error_style === 'raw' || src.error_style === 'explain') merged.error_style = src.error_style
    const rate = Number(src.vnd_per_usd)
    if (Number.isFinite(rate) && rate > 0) merged.vnd_per_usd = rate
  }
  put(options)
  if (input?.magpie?.options && typeof input.magpie.options === 'object') put(input.magpie.options)
  merged.referralFallback = merged.referral
  return merged
}

// 「通过邀请码注册」是插件开关，默认开。magpie 给的开关值要等到 provider 的 auth
// 描述注册之后才读得到，所以这里每次调用都重新问一遍；问不到就回落到默认值（开）。
function makeReferralReader(input, fallback) {
  return function referralOn() {
    const magpie = input?.magpie
    if (!magpie) return fallback
    try {
      if (typeof magpie.options === 'function') {
        const map = magpie.options(PROVIDER_ID)
        if (map && typeof map.referral === 'boolean') return map.referral
      }
      if (typeof magpie.option === 'function') {
        const on = magpie.option(PROVIDER_ID, 'referral')
        if (on === true) return true
      }
    } catch {
      /* magpie 读不到就用默认值 */
    }
    return fallback
  }
}

function tokenOf(auth) {
  if (!auth) return ''
  const permanent = auth?.metadata?.apiKey
  if (auth?.type !== 'api' && permanent) return String(permanent)
  return String(auth.access || auth.key || '')
}

// 用量、签到这些 /api/user/*、/api/auth/* 接口只认 JWT；对话走的是长期 API Key。
// 旧凭据没有 metadata.jwt，那时 access 本身就是 JWT，继续兼容。
function jwtOf(auth) {
  if (!auth || auth.type === 'api' || (!auth.access && auth.key)) return ''
  const stored = auth?.metadata?.jwt
  if (stored) return String(stored)
  const access = String(auth.access || '')
  return access.startsWith('kira_') ? '' : access
}

// 有长期 API Key 时，JWT 过期只影响用量/签到，不应该把整个账号标成需重新登录。
function hasPermanentAccess(auth) {
  if (!auth || auth.type === 'api') return false
  return Boolean(auth?.metadata?.apiKey) || String(auth?.access || '').startsWith('kira_')
}

function flagOf(value) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  return undefined
}

function isKeyAccount(auth) {
  return auth?.type === 'api' || (!auth?.access && !!auth?.key)
}

// Kira 的一天按越南时间（UTC+7）翻页
function nextKiraDayReset(now = Date.now()) {
  const ms = 86400000
  const shifted = now + 7 * 3600000
  const startOfDay = Math.floor(shifted / ms) * ms
  return startOfDay + ms - 7 * 3600000
}

function fmt(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return String(n ?? '')
  return v.toLocaleString('en-US')
}

// ---------------------------------------------------------------- 配置

function configHook(cfg, shared) {
  if (!cfg || typeof cfg !== 'object') return
  cfg.provider ??= {}
  cfg.provider[PROVIDER_ID] ??= {
    name: PROVIDER_NAME,
    npm: NPM,
    api: BASE,
    // System One：jev-* 是决策/判别模型，路由组可以把它们当分类器
    decide: true,
    models: shared.baked()
  }
}

// ---------------------------------------------------------------- 模型

function modelsHook(provider, ctx, shared) {
  const existing = provider?.models && typeof provider.models === 'object' ? provider.models : shared.baked()
  return (async () => {
    let live = null
    try {
      const auth = ctx?.auth ?? (ctx?.getAuth ? await ctx.getAuth() : null)
      live = await listModels(tokenOf(auth), shared.fetch)
    } catch (error) {
      if (isSignInError(error)) {
        throw Object.assign(new Error(explain(error, shared.opts.error_style)), { signIn: 'expired' })
      }
      // 拉不到就沿用已有的模型表（Magpie 会保留上一次的列表）
      return existing
    }

    // 以实时数据为准：接口返回里没有的模型（下架的、改名换 id 的）一律不再显示，
    // 免费标记、价格、折扣等标注以及其它模型信息也全部用实时值，
    // 不再混入内置快照或上一次缓存的旧数据——那样会把下架的模型和过时的价格一直留在列表里。
    const models = buildModels(live, { vndPerUsd: shared.opts.vnd_per_usd })

    // 接口成功但一个模型都没解析出来（异常空响应）时保留原列表，避免把整张表误清空；
    // 真正下架的是个别模型，会体现在非空的返回里。
    if (!Object.keys(models).length) return existing

    // 保留插件自带的语音转写模型（它不是 Kira 的模型，接口里不会返回）
    models[STT_MODEL_ID] = shared.sttModel()
    return models
  })()
}

function sttModel() {
  return {
    id: STT_MODEL_ID,
    name: 'Kira 语音转写（对话模型代转）',
    api: { id: STT_UPSTREAM_MODEL, url: BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 32768, output: 4096 },
    // 输出一个都不写 true：这不是对话模型。Magpie 拿「有没有说过某种输出」
    // 决定要不要把它放进 Agent 的模型列表（pluginTalks）——全 false 就不会
    // 出现；而「语音转文字」那一栏直接读插件的模型表，照样选得到。
    modalities: { input: ['audio'], output: [] },
    reasoning: false,
    tool_call: false,
    attachment: true,
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: false,
      input: { text: false, image: false, audio: true, video: false, pdf: false },
      output: { text: false, image: false, audio: false, video: false, pdf: false },
      interleaved: false
    },
    release_date: '',
    variants: {},
    tag: 'STT'
  }
}

// ---------------------------------------------------------------- 请求转发

function headerGet(init, name) {
  const h = init?.headers
  if (!h) return ''
  if (typeof h.get === 'function') return h.get(name) || ''
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? String(h[key]) : ''
}

async function readBodyText(init) {
  const body = init?.body
  if (body == null) return ''
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (typeof body === 'object' && typeof body.getReader === 'function') {
    return new Response(body).text()
  }
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  try {
    return new Response(body).text()
  } catch {
    return ''
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function errorResponse(status, info, style, headers) {
  const res = jsonResponse(
    {
      error: {
        message: explain(info, style),
        type: info.type || 'invalid_request_error',
        code: info.code || String(status),
        param: null
      }
    },
    status
  )
  const retryAfter = headers?.get?.('retry-after')
  if (retryAfter) res.headers.set('retry-after', retryAfter)
  return res
}

function createGatewayFetch(shared) {
  return async function gatewayFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url
    const target = new URL(url)
    const path = target.pathname
    const auth = await shared.getAuth()
    const token = tokenOf(auth)
    if (!token) return errorResponse(401, { status: 401, code: 'invalid_api_key', message: '未登录 Kira' }, shared.opts.error_style)

    if (path.endsWith('/audio/transcriptions') || path.endsWith('/audio/translations')) {
      return transcribe(init, token, shared)
    }
    if (path.includes('/videos') || path.includes('/video/generations')) {
      return makeVideo(init, token, shared)
    }
    if (path.endsWith('/systemone')) {
      return systemOne(init, token, shared)
    }
    return passThrough(url, init, token, shared)
  }
}

async function passThrough(url, init, token, shared) {
  const headers = new Headers()
  const raw = init?.headers
  if (raw && typeof raw.forEach === 'function') raw.forEach((v, k) => headers.set(k, v))
  else if (raw && typeof raw === 'object') for (const k of Object.keys(raw)) headers.set(k, String(raw[k]))
  if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + token)

  const res = await shared.fetch(url, { method: init?.method || 'POST', headers, body: init?.body, signal: init?.signal })
  if (res.ok || shared.opts.error_style === 'raw') return res

  const text = await res.text().catch(() => '')
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  const info = readKiraError(res.status, body)
  if (!info.message && !info.code && text) info.message = text.slice(0, 300)
  return errorResponse(res.status, info, shared.opts.error_style, res.headers)
}

// 语音转写：把上传的音频交给能听音频的对话模型，让它逐字转写。
async function transcribe(init, token, shared) {
  let form = null
  try {
    form = init?.body instanceof FormData ? init.body : await new Response(init?.body).formData()
  } catch {
    form = null
  }
  if (!form) {
    return errorResponse(400, { status: 400, code: 'invalid_request_error', message: '缺少音频文件' }, shared.opts.error_style)
  }
  const file = form.get('file')
  if (!file || typeof file.arrayBuffer !== 'function') {
    return errorResponse(400, { status: 400, code: 'invalid_request_error', message: '缺少音频文件（字段名 file）' }, shared.opts.error_style)
  }
  const requested = String(form.get('model') || '')
  const ours = !requested || requested === STT_MODEL_ID || requested === STT_MODEL_LEGACY_ID
  const upstream = ours ? STT_UPSTREAM_MODEL : requested
  const buf = Buffer.from(await file.arrayBuffer())
  const b64 = buf.toString('base64')
  const mime = String(file.type || 'audio/wav')
  const fmtName = mime.includes('mpeg') || mime.includes('mp3') ? 'mp3' : mime.includes('ogg') ? 'ogg' : mime.includes('webm') ? 'webm' : mime.includes('m4a') || mime.includes('mp4') ? 'm4a' : 'wav'

  const body = {
    model: upstream,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '请把这段音频逐字转写成文字，只输出转写结果，不要解释、不要加引号。' },
          { type: 'input_audio', input_audio: { data: b64, format: fmtName } }
        ]
      }
    ],
    temperature: 0
  }
  const res = await shared.fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: authHeaders(token, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
    signal: init?.signal
  })
  const text = await res.text().catch(() => '')
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!res.ok) return errorResponse(res.status, readKiraError(res.status, parsed), shared.opts.error_style)
  const out = String(parsed?.choices?.[0]?.message?.content ?? '').trim()
  return jsonResponse({ text: out })
}

// 视频：Kira 是「提交 → 轮询」两段式，Magpie 要一次拿到结果。
async function makeVideo(init, token, shared) {
  let payload = {}
  try {
    const text = await readBodyText(init)
    payload = text ? JSON.parse(text) : {}
  } catch {
    payload = {}
  }
  const model = String(payload.model || payload.api_id || '')
  const prompt = String(payload.prompt || '')
  if (!prompt) {
    return errorResponse(400, { status: 400, code: 'invalid_request_error', message: '缺少 prompt' }, shared.opts.error_style)
  }
  const req = { model, prompt }
  const seconds = Number(payload.duration_seconds ?? payload.seconds ?? payload.duration ?? 0)
  if (seconds > 0) req.duration = seconds
  if (payload.aspect_ratio) req.aspect_ratio = String(payload.aspect_ratio)
  if (payload.resolution) req.resolution = String(payload.resolution)
  const refs = []
  if (Array.isArray(payload.reference_images)) refs.push(...payload.reference_images)
  if (payload.image) refs.push(payload.image)
  if (refs.length) {
    req.reference_images = refs.map((r) => {
      if (typeof r === 'string') {
        const m = /^data:([^;]+);base64,(.*)$/.exec(r)
        return m ? { mime_type: m[1], data: m[2] } : { mime_type: 'image/png', data: r }
      }
      return { mime_type: r.mime_type || 'image/png', data: r.data || r.b64_json || '' }
    })
  }

  const submit = async (path) =>
    shared.fetch(ORIGIN + path, {
      method: 'POST',
      headers: authHeaders(token, { 'content-type': 'application/json' }),
      body: JSON.stringify(req),
      signal: init?.signal
    })

  let res = await submit('/api/v1/video/generations')
  if (res.status === 404) res = await submit('/api/v1/videos/generations')
  let body = null
  try {
    body = JSON.parse(await res.text())
  } catch {
    body = null
  }
  if (!res.ok) return errorResponse(res.status, readKiraError(res.status, body), shared.opts.error_style)

  const first = body?.data?.[0]
  if (first?.b64_json || first?.url) return videoResult(body, shared)

  const id = body?.id || body?.operation_id || body?.task_id
  if (!id) return videoResult(body, shared)

  const deadline = Date.now() + 10 * 60 * 1000
  let last = body
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000))
    const poll = await shared.fetch(ORIGIN + '/api/v1/videos/operations/' + encodeURIComponent(id), {
      headers: authHeaders(token),
      signal: init?.signal
    })
    let pb = null
    try {
      pb = JSON.parse(await poll.text())
    } catch {
      pb = null
    }
    if (!poll.ok) return errorResponse(poll.status, readKiraError(poll.status, pb), shared.opts.error_style)
    last = pb || last
    if (pb?.done === true || pb?.status === 'completed' || pb?.data?.[0]?.b64_json || pb?.data?.[0]?.url) {
      return videoResult(pb, shared)
    }
    if (pb?.status === 'failed' || pb?.error) {
      return errorResponse(502, { status: 502, code: 'upstream_error', message: '视频生成失败', body: pb }, shared.opts.error_style)
    }
  }
  return videoResult(last, shared)
}

function videoResult(body, shared) {
  const item = body?.data?.[0] || {}
  const url = item.url || (item.b64_json ? 'data:video/mp4;base64,' + item.b64_json : '')
  return jsonResponse({
    id: body?.id || '',
    object: 'video',
    status: 'completed',
    model: body?.model || '',
    video_url: url,
    data: [{ url, mime_type: item.mime_type || 'video/mp4' }]
  })
}

// System One（决策/判别）：Kira 没有这个接口，用对话模型按 JSON 作答。
async function systemOne(init, token, shared) {
  let payload = {}
  try {
    const text = await readBodyText(init)
    payload = text ? JSON.parse(text) : {}
  } catch {
    payload = {}
  }
  const model = String(payload.model || 'jev-1.14')
  const questions = payload.questions && typeof payload.questions === 'object' ? payload.questions : {}
  const state = payload.state ?? null
  const keys = Object.keys(questions)
  const answers = {}
  const ask = [
    '你是一个判别器。请针对下面每个问题，从给定的候选项里选一个最合适的。',
    '只输出一个 JSON 对象，形如 {"<问题键>": {"choice": "<候选项>", "score": 0.0, "confidence": 0.0}}，不要输出别的。',
    '问题与候选项：',
    JSON.stringify({ questions, state }, null, 0)
  ].join('\n')

  try {
    const res = await shared.fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: authHeaders(token, { 'content-type': 'application/json' }),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: ask }], temperature: 0 }),
      signal: init?.signal
    })
    const body = JSON.parse(await res.text())
    if (!res.ok) return errorResponse(res.status, readKiraError(res.status, body), shared.opts.error_style)
    const content = String(body?.choices?.[0]?.message?.content ?? '')
    const m = /\{[\s\S]*\}/.exec(content)
    const parsed = m ? JSON.parse(m[0]) : {}
    for (const key of keys) {
      const hit = parsed[key] || parsed[String(key)]
      const q = questions[key]
      const choices = Array.isArray(q?.choices) ? q.choices.map((c) => (typeof c === 'string' ? c : c?.value ?? c?.label)) : []
      if (hit && hit.choice != null) {
        answers[key] = {
          choice: hit.choice,
          score: Number(hit.score) || 0,
          confidence: Number(hit.confidence) || 0
        }
      } else {
        answers[key] = { choice: choices[0] ?? '', score: 0, confidence: 0 }
      }
    }
  } catch {
    for (const key of keys) {
      const q = questions[key]
      const choices = Array.isArray(q?.choices) ? q.choices.map((c) => (typeof c === 'string' ? c : c?.value ?? c?.label)) : []
      answers[key] = { choice: choices[0] ?? '', score: 0, confidence: 0 }
    }
  }
  return jsonResponse({ model, answers })
}

// ---------------------------------------------------------------- 用量

// Kira 把额度分成三块：
//   · Free Model Tokens —— 新号赠送 / 签到 / 活动给的，按天刷新，用完才轮到钱包
//   · Kira Model Tokens —— 购买标准、专业、企业订阅送的，不按天刷新
//   · Wallet Balance    —— 钱包充值，按量付费（站内是 VND，这里按美元显示）
// 另外还有 token / 次数套餐，账户买了哪个就只显示哪个。
function numOr(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

// 免费额度按钱包余额分档（跟 kiraai.vn 网页上的算法一致）：
//   余额 ≥ 100k 档阈值 → 不限量；≥ 50k 档 → 500M/天；只要有钱 → 250M/天；没钱 → 账户默认档
function freeDailyLimitOf({ settings, publicSettings, walletVnd, fallback }) {
  const pick = (key, publicKey, def) => {
    const raw = settings?.[key] ?? publicSettings?.[publicKey]
    if (raw === undefined || raw === null || raw === '') return def
    const n = Number(raw)
    return Number.isFinite(n) ? n : def
  }
  const threshold50k = pick('limit50kThreshold', 'free_limit_threshold_1', 1000000)
  const threshold100k = pick('limit100kThreshold', 'free_limit_balance_100k', 2000000)
  const base = pick('limitDefault', 'free_limit_default', fallback)
  if (walletVnd >= threshold100k) return -1
  if (walletVnd >= threshold50k) return pick('limit50k', 'free_limit_balance_50k', base)
  if (walletVnd > 0) return pick('limitHasBalance', 'free_limit_has_balance', base)
  return base
}

function usdOf(vnd, vndPerUsd) {
  const rate = numOr(vndPerUsd, 0) > 0 ? numOr(vndPerUsd, 0) : DEFAULT_VND_PER_USD
  return Math.round((numOr(vnd) / rate) * 100) / 100
}

function money(n) {
  return '$' + Number(n || 0).toFixed(2)
}

function freeQuotaEnabledOf({ summary, publicSettings }) {
  const s = (summary && (summary.summary || summary)) || {}
  const pub = publicSettings || {}
  const a = flagOf(s.hasActiveFreeModels ?? summary?.hasActiveFreeModels)
  const b = flagOf(pub.has_active_free_models ?? pub.hasActiveFreeModels)
  if (a === false || b === false) return false
  const raw = pub.free_limit_default
  if (raw !== undefined && raw !== null && raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n <= 0) return false
  }
  return true
}

// 「今天已经签到过了」的加成、当天用量都从 summary 里读；接口把真正的数字放在 summary.summary，
// 额度分档设置放在最外层 freeLimitSettings。
function buildUsage({ auth, profile, summary, settings, publicSettings, packages, style, vndPerUsd, jwtExpired = false }) {
  const windows = []
  const key = isKeyAccount(auth)
  const balances = profile?.balances || {}
  const s = (summary && (summary.summary || summary)) || {}
  const freeSettings = summary?.freeLimitSettings || settings || {}
  const pub = publicSettings || settings?.publicSettings || {}

  const walletVnd = numOr(s.vndBalance ?? balances.vnd_balance)
  const usedToday = numOr(s.tokensUsedToday ?? balances.tokens_used_today)
  const miniUsed = numOr(s.kiraMiniUsedToday, usedToday)
  const rawKiraTokens = balances.token_balance ?? s.tokenBalance
  const kiraTokens = rawKiraTokens === null || rawKiraTokens === undefined ? null : numOr(rawKiraTokens)
  const kiraExpires = balances.token_expires_at || s.tokenExpiresAt || null
  const resetsAt = new Date(nextKiraDayReset()).toISOString()

  const freeEnabled = freeQuotaEnabledOf({ summary, publicSettings: pub })
  const freeLimit = !freeEnabled
    ? 0
    : s.freeDailyLimit !== undefined && s.freeDailyLimit !== null && s.freeDailyLimit !== '' && Number.isFinite(Number(s.freeDailyLimit))
      ? Number(s.freeDailyLimit)
      : freeDailyLimitOf({ settings: freeSettings, publicSettings: pub, walletVnd, fallback: 0 })
  const bonusTokens = numOr(s.checkinBonus)
  const checked = s.isCheckedInToday === true || s.checkedInToday === true
  const bonusSetting = pub.checkin_bonus_tokens ?? freeSettings.checkinBonus ?? s.checkinBonus
  const checkinEnabled = freeEnabled && (bonusSetting === undefined || numOr(bonusSetting) > 0)

  // 1. Free Model Tokens（今日）
  if (freeEnabled && freeLimit === -1) {
    windows.push({
      name: 'Free Model Tokens（今日）',
      display: '不限量 · 今日已用 ' + fmt(miniUsed) + ' tokens',
      resetsAt,
      span: 86400
    })
  } else if (freeEnabled && freeLimit > 0) {
    // amount / limit 是计数，used 是百分比留给 magpie 自己算
    windows.push({
      name: 'Free Model Tokens（今日）',
      amount: miniUsed,
      limit: freeLimit,
      unit: 'tokens',
      resetsAt,
      span: 86400,
      display: '今日 ' + fmt(miniUsed) + ' / ' + fmt(freeLimit) + ' tokens'
    })
  } else if (freeEnabled && usedToday > 0) {
    windows.push({ name: 'Free Model Tokens（今日）', display: '今日已用 ' + fmt(usedToday) + ' tokens' })
  }

  // 2. Kira Model Tokens（订阅送的，不按天刷新）
  if (kiraTokens === null) {
    windows.push({ name: 'Kira Model Tokens', display: '不限量' })
  } else if (kiraTokens > 0) {
    windows.push({
      name: 'Kira Model Tokens',
      balance: kiraTokens,
      unit: 'tokens',
      ...(kiraExpires ? { runsOutAt: kiraExpires } : {}),
      display: fmt(kiraTokens) + ' tokens' + (kiraExpires ? '（' + String(kiraExpires).slice(0, 10) + ' 到期）' : '')
    })
  }

  // 3. 钱包余额（站内以 VND 记账，这里按美元显示）
  const walletUsd = usdOf(walletVnd, vndPerUsd)
  windows.push({
    name: '钱包余额',
    balance: walletUsd,
    unit: 'USD',
    aside: true,
    display: money(walletUsd) + (walletVnd > 0 ? '（' + fmt(walletVnd) + ' VND）' : '')
  })

  // 「今日用量」放在最后一行，紧挨着卡片底部的总余额

  // 5. 买过的 token / 次数套餐（没买就不显示）
  for (const item of packages || []) {
    const state = String(item.display_status || item.status || 'active')
    if (state === 'expired' || state === 'cancelled' || state === 'exhausted') continue
    const name = String(item.name || item.package_name || item.title || 'Token 套餐')
    const isRequests = String(item.package_type || '') === 'requests'
    const left = isRequests ? numOr(item.requests_remaining) : numOr(item.tokens_remaining)
    if (left <= 0) continue
    windows.push({
      name,
      display: '剩余 ' + fmt(left) + (isRequests ? ' 次请求' : ' tokens')
    })
  }

  // 6. 签到
  if (!checkinEnabled) {
    windows.push({ name: '签到', display: '暂无签到', aside: true })
  } else if (key) {
    windows.push({
      name: '每日签到',
      display: 'API Key 登录不支持自动签到，请改用「邮箱 + 密码登录」或「浏览器登录」',
      aside: true
    })
  } else if (summary || checked || bonusTokens > 0) {
    windows.push({
      name: '签到',
      display: checked ? '今日已签到' + (bonusTokens > 0 ? ' +' + fmt(bonusTokens) + ' tokens' : '') : '今日未签到',
      aside: true
    })
  }

  // 浏览器登录的令牌还剩几天：Kira 不给刷新令牌，插件只能从浏览器里捡新票，
  // 到期前在 Chrome 里登录一次 kiraai.vn 就能自动续上——写在卡上，别让人莫名其妙掉线。
  if (!key && auth?.metadata?.browser && !hasPermanentAccess(auth) && Number(auth.expires) > 0) {
    const days = Math.ceil((Number(auth.expires) - Date.now()) / 86400000)
    windows.push({
      name: '登录令牌',
      display:
        days > 0
          ? '还剩 ' + days + ' 天（到期前在 Chrome 里登录一次 kiraai.vn 即可自动续上）'
          : '已过期，请在 Providers → Kira AI 里重新登录',
      aside: true
    })
  }

  if (jwtExpired) {
    windows.push({ name: '用量登录', display: '登录令牌已过期，长期 API Key 仍可对话；请重新登录 Kira 刷新用量', aside: true })
  }

  // 今日用量放最后：卡片里紧挨着底部那行总余额
  windows.push({ name: '今日用量', display: '今天用掉 ' + fmt(usedToday) + ' tokens' })

  // 总余额 = 免费额度剩余（freeDailyLimit 已含签到加成，不要再加一次）+ Kira Model Tokens
  const freeLeft = freeEnabled && freeLimit !== -1 ? Math.max(0, freeLimit - miniUsed) : 0
  const hasDirectLimit = s.freeDailyLimit !== undefined && s.freeDailyLimit !== null && s.freeDailyLimit !== '' && Number.isFinite(Number(s.freeDailyLimit))
  const bonusExtra = !hasDirectLimit && checkinEnabled && checked ? bonusTokens : 0
  const totalTokens = (freeEnabled && freeLimit !== -1 ? freeLeft : 0) + bonusExtra + numOr(kiraTokens)

  const out = {
    user: profile?.email || profile?.username || '',
    balance: freeEnabled && freeLimit === -1 ? '不限量' : fmt(totalTokens) + ' tokens',
    windows
  }

  // 用在哪种额度上，就对应哪种套餐
  const subscribed = numOr(kiraTokens) > 0 || Boolean(profile?.plan_name || profile?.plan)
  if (subscribed) out.plan = '订阅套餐'
  else if (walletUsd > 0 && (freeLimit !== -1 && freeLeft <= 0)) out.plan = '按量付费'
  else out.plan = '免费套餐'
  return out
}

function usageHook(shared) {
  return async function usage(getAuth) {
    const auth = await getAuth()
    const token = tokenOf(auth)
    if (!token) return { error: '未登录 Kira', windows: [] }
    const key = isKeyAccount(auth)
    const jwt = jwtOf(auth)
    const permanent = hasPermanentAccess(auth)
    let jwtExpired = false

    let profile = null
    try {
      profile = await getUserProfile(token, shared.fetch)
    } catch (error) {
      if (isSignInError(error) && !permanent) return { error: explain(error, shared.opts.error_style), signIn: 'expired', windows: [] }
      return { error: explain(error, shared.opts.error_style), windows: [] }
    }

    // 站内的 state.user 就是 /api/auth/me 的 user：token_balance / vnd_balance 在这里最准
    let me = null
    if (jwt) {
      try {
        me = await verifyJWT(jwt, shared.fetch)
      } catch (error) {
        if (isSignInError(error)) jwtExpired = true
      }
    }
    if (me) {
      profile = {
        ...(me || {}),
        ...(profile || {}),
        balances: {
          ...(profile?.balances || {}),
          ...(me?.token_balance === undefined ? {} : { token_balance: me.token_balance }),
          ...(me?.vnd_balance === undefined ? {} : { vnd_balance: me.vnd_balance }),
          ...(me?.token_expires_at ? { token_expires_at: me.token_expires_at } : {})
        }
      }
    }

    let summary = null
    if (jwt) {
      try {
        summary = await getUsageSummary(jwt, shared.fetch)
      } catch (error) {
        if (isSignInError(error)) {
          if (!permanent) return { error: explain(error, shared.opts.error_style), signIn: 'expired', windows: [] }
          jwtExpired = true
        }
        summary = null
      }
    }

    // 额度分档、套餐这些都是锦上添花，拿不到就算了
    let publicSettings = shared.publicSettings
    if (!publicSettings) {
      try {
        publicSettings = (await getPublicSettings(shared.fetch)) || null
      } catch {
        publicSettings = null
      }
    }
    let packages = []
    if (jwt) {
      try {
        packages = await getMyPackages(jwt, shared.fetch)
      } catch {
        packages = []
      }
    }

    return buildUsage({
      auth,
      profile,
      summary,
      settings: { ...(summary?.freeLimitSettings || {}), publicSettings },
      publicSettings,
      packages,
      jwtExpired,
      vndPerUsd: shared.opts.vnd_per_usd,
      style: shared.opts.error_style
    })
  }
}

// ---------------------------------------------------------------- 续期
//
// Kira 发的是 JWT（7 天），既没有 refresh_token，也没有滑动续期：/api/auth/me
// 只回用户资料，不回新票。所以 magpie 在票快到点时调这里，两条路各自想办法：
//   · 邮箱 + 密码登录：登录时密码留在登录记录里，这里静默再登一次，换一张新票。
//   · 浏览器登录：密码没留下，但浏览器的 Local Storage 本来也是发令牌的地方——
//     只要你在 Chrome 里重新登录过 kiraai.vn，那里就有一张更新的票，捡回来就行。
// 两条路都换不到就返回 undefined：magpie 保留原来的票继续用，下次再试。
// 抛错不会把人踢下线，只有 Kira 真的回了 401 才算过期。
//
// 提前量给足 1 小时（magpie 默认只提前 5 分钟）：浏览器登录靠的是「你什么时候
// 在网页上登录过」，多试几次才碰得上新票；票过期之后 magpie 也还在重试，
// 你在浏览器里重新登录一下，下一次续期就把账号救回来了。
const RENEW_LEAD = 60 * 60 * 1000

// 用 JWT 铸造（或复用）一把永远不过期的 API Key 作对话凭据；失败就退回 JWT 本身，
// 登录/续期不因铸造失败而中断。JWT 只留给用量与签到接口。
async function permanentKeyFor(shared, jwt, existing) {
  if (existing && String(existing).startsWith('kira_')) return String(existing)
  if (!jwt) return ''
  try {
    const r = await findOrCreatePermanentKey(jwt, shared.fetch)
    return r?.key && String(r.key).startsWith('kira_') ? String(r.key) : ''
  } catch {
    return ''
  }
}

function refreshHook(shared) {
  return async function refresh(auth) {
    const meta = auth?.metadata || {}
    const account = String(meta.account || meta.email || meta.username || '').trim()
    const password = String(meta.password || '')
    if (account && password) {
      const resp = await loginWithPassword(account, password, shared.fetch)
      if (!resp?.token) throw new Error('续期失败：Kira 没返回令牌')
      const apiKey = await permanentKeyFor(shared, resp.token, meta.apiKey)
      return {
        access: apiKey || resp.token,
        expires: jwtExpiry(resp.token) || 0,
        metadata: { ...meta, jwt: resp.token, ...(apiKey ? { apiKey } : {}) }
      }
    }
    return (await harvestBrowserToken(shared, jwtOf(auth) || tokenOf(auth), meta)) || undefined
  }
}

// harvestBrowserToken 从浏览器（Chrome / Edge / Brave 的 Local Storage）里捡一张
// 比当前更新的 Kira 票：必须还没过期、Kira 认它，而且如果是别的 Kira 账号就跳过
// ——续期不能把账号串了。读不到就回 null，交给调用方保留原来的票。
async function harvestBrowserToken(shared, current, meta) {
  const br = shared.browser
  if (!br || typeof br.findKiraToken !== 'function') return null
  let userData = ''
  try {
    userData = typeof br.defaultChromeUserData === 'function' ? br.defaultChromeUserData() : ''
  } catch {
    return null
  }
  if (!userData) return null

  const tokens = []
  const put = (t) => {
    if (typeof t === 'string' && t && t !== current && !tokens.includes(t)) tokens.push(t)
  }
  try {
    const dirs = typeof br.localStorageDirs === 'function' ? br.localStorageDirs(userData) : []
    for (const dir of dirs) {
      const found = typeof br.readKiraTokens === 'function' ? br.readKiraTokens(dir, { origin: 'kiraai.vn' }) : []
      for (const t of found || []) put(t)
    }
    if (!tokens.length) put(br.findKiraToken(userData, { origin: 'kiraai.vn' })?.token)
  } catch {
    return null
  }

  const now = Date.now()
  const ranked = tokens
    .map((token) => ({ token, expires: jwtExpiry(token) || 0 }))
    .filter((x) => !x.expires || x.expires > now)
    .sort((a, b) => b.expires - a.expires)
  const want = String(meta?.email || meta?.account || '').trim().toLowerCase()
  for (const cand of ranked.slice(0, 3)) {
    let user = null
    try {
      user = await verifyJWT(cand.token, shared.fetch)
    } catch {
      continue // 网页上刚退出登录时 localStorage 里可能还留着旧票
    }
    if (!user) continue
    const got = String(user.email || user.username || '').trim().toLowerCase()
    if (want && got && got !== want) continue
    const apiKey = await permanentKeyFor(shared, cand.token, meta?.apiKey)
    return {
      access: apiKey || cand.token,
      expires: cand.expires || jwtExpiry(cand.token) || 0,
      metadata: { ...(meta || {}), jwt: cand.token, ...(apiKey ? { apiKey } : {}) }
    }
  }
  return null
}

// ---------------------------------------------------------------- 签到

/** Kira 把「今天已经签过了」当错误返回（越南语/英语都有），判定时要忽略音调差异。 */
function isAlreadyCheckedIn(text) {
  const plain = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
  return /da diem danh|diem danh hom nay|already (checked|claimed)/.test(plain)
}

function checkinHook(shared) {
  return async function checkin(getAuth) {
    const auth = await getAuth()
    if (isKeyAccount(auth)) {
      return {
        outcome: 'ineligible',
        message: 'API Key 登录不能自动签到（Kira 的签到接口只接受账号登录）。请在 Providers 里改用「邮箱 + 密码登录」或「浏览器登录」。'
      }
    }
    const jwt = jwtOf(auth)
    if (!jwt) {
      if (hasPermanentAccess(auth)) return { outcome: 'failed', message: '登录令牌已过期，请重新登录 Kira 刷新用量与签到；长期 API Key 仍可对话' }
      return { outcome: 'failed', message: '未登录 Kira' }
    }
    const token = jwt

    // 官网没开签到/免费额度活动时直接说暂无签到，不要先去 POST 再把错误当失败。
    try {
      const summary = await getUsageSummary(token, shared.fetch).catch(() => null)
      const pub = shared.publicSettings || (await getPublicSettings(shared.fetch).catch(() => null))
      if (!freeQuotaEnabledOf({ summary, publicSettings: pub })) {
        return { outcome: 'inactive', message: '暂无签到活动' }
      }
    } catch {
      // 状态查不到就照常尝试下面的签到接口，由它给出最终结果。
    }

    let r
    try {
      r = await checkIn(token, shared.fetch)
    } catch (error) {
      if (isAlreadyCheckedIn(error?.message || error?.err?.message)) {
        return { outcome: 'done', message: '今天已经签到过了' }
      }
      if (isSignInError(error)) throw Object.assign(new Error(explain(error, shared.opts.error_style)), { signIn: 'expired' })
      return { outcome: 'failed', message: explain(error, shared.opts.error_style) }
    }
    const b = r.body || {}
    // 已经签过的时候 Kira 会回 400 + already_checked_in=true，别当成失败
    if (b.already_checked_in === true) return { outcome: 'done', message: '今天已经签到过了' }
    if (isAlreadyCheckedIn(b.error?.message || b.error || b.message)) return { outcome: 'done', message: '今天已经签到过了' }
    if (r.status === 401 || r.status === 403) {
      if (r.err?.code === 'jwt_required') {
        return { outcome: 'ineligible', message: '当前登录方式不能签到，请改用「邮箱 + 密码登录」或「浏览器登录」后签到。' }
      }
      throw Object.assign(new Error(explain(r.err, shared.opts.error_style)), { signIn: 'expired' })
    }
    if (r.status === 404 || r.status === 405 || r.status === 410) return { outcome: 'inactive', message: '暂无签到活动' }
    if (!r.ok) return { outcome: 'failed', message: explain(r.err, shared.opts.error_style) }

    const credit = Number(b.tokens_rewarded) || 0
    const limit = Number(b.free_daily_limit)
    const notes = []
    if (credit > 0) notes.push('签到 +' + fmt(credit) + ' tokens')
    if (limit === -1) notes.push('免费额度不限量')
    else if (limit > 0) notes.push('今日免费额度 ' + fmt(limit) + ' tokens')
    if (b.error) return { outcome: 'failed', message: String(b.error) }
    if (credit > 0) return { outcome: 'claimed', credit, message: notes.join(' · ') }
    return { outcome: 'done', message: notes.join(' · ') || '签到完成' }
  }
}

// ---------------------------------------------------------------- 动作

function actionHook(shared) {
  return async function action(getAuth, provider, ctx) {
    if (ctx?.id === 'topup') return { url: DASHBOARD_PAGE }
    if (ctx?.id === 'register') return { url: shared.referral() ? REGISTER_PAGE : ORIGIN }
    throw new Error('未知操作：' + String(ctx?.id))
  }
}

// ---------------------------------------------------------------- 登录方式

function describeSignIn(user) {
  const email = user?.email || user?.username || ''
  return email
}

function buildMethods(shared) {
  const methods = [
    {
      type: 'oauth',
      label: '邮箱 + 密码登录（可直接签到）',
      prompts: [
        { type: 'text', key: 'account', message: 'Kira 邮箱或用户名', placeholder: 'you@gmail.com' },
        { type: 'password', key: 'password', message: 'Kira 密码' }
      ],
      async authorize(inputs = {}) {
        const account = String(inputs?.account ?? '').trim()
        const password = String(inputs?.password ?? '')
        if (!account || !password) {
          return { type: 'failed', error: '请填写邮箱/用户名和密码' }
        }
        let resp
        try {
          resp = await loginWithPassword(account, password, shared.fetch)
        } catch (error) {
          return { type: 'failed', error: explain(error, shared.opts.error_style) }
        }
        const user = resp.user || {}
        const apiKey = await permanentKeyFor(shared, resp.token, '')
        return {
          type: 'success',
          access: apiKey || resp.token,
          expires: jwtExpiry(resp.token) || 0,
          accountId: describeSignIn(user) || account,
          // 密码也存下来：JWT 到期时 auth.refresh 靠它静默换新票，
          // 每天自动签到才不会因为票过期而失败。
          metadata: {
            email: user.email || account,
            username: user.username || '',
            account,
            password,
            jwt: resp.token,
            ...(apiKey ? { apiKey } : {})
          }
        }
      }
    },
    {
      type: 'oauth',
      label: '浏览器登录（自动取令牌）',
      // 插件自己拉起 Chrome 打开 Kira 登录页，用户在网页里登录好，
      // 插件从页面 localStorage 里取令牌并校验——不需要复制粘贴任何东西。
      async authorize(_inputs = {}, { signal } = {}) {
        if (!shared.browser.findChrome()) {
          return {
            type: 'failed',
            error:
              '没找到 Chrome、Edge 或 Brave。装一个 Chromium 内核浏览器再试，' +
              '或者改用「Kira API Key」登录（API Key 不能自动签到）。'
          }
        }
        const signInUrl = shared.referral() ? REGISTER_PAGE : SIGN_IN_PAGE
        const harvest = shared.browser.browserSignIn({
          signInUrl,
          signal,
          takeToken: async (token) => {
            try {
              const user = await verifyJWT(token, shared.fetch)
              if (!user) return null
              return { user, email: user.email || '' }
            } catch {
              // 网页上刚退出登录时 localStorage 里可能还留着旧票，继续等新票
              return null
            }
          }
        })
        // 宿主不调用 callback 时也不留下未处理的拒绝
        harvest.catch(() => {})
        return {
          url: '',
          opened: true,
          method: 'auto',
          instructions:
            '已经在你的 Chrome 里打开 Kira 登录页（Chrome 开着就开个标签页，没开就拉起来并最大化），' +
            '插件不会再另开一个独立的浏览器。里面通常已经登录着，插件会直接从浏览器数据里取到令牌；' +
            '没登录就在页面上登录一下（邮箱密码或 Google 都行）。窗口不关，你用完自己关。',
          async callback() {
            try {
              const result = await harvest
              const user = result.user || {}
              const apiKey = await permanentKeyFor(shared, result.token, '')
              return {
                type: 'success',
                access: apiKey || result.token,
                expires: jwtExpiry(result.token) || 0,
                accountId: describeSignIn(user) || result.email || 'kira',
                metadata: { email: user.email || result.email || '', username: user.username || '', browser: 'chrome', jwt: result.token, ...(apiKey ? { apiKey } : {}) }
              }
            } catch (error) {
              return { type: 'failed', error: error?.message || String(error) }
            }
          }
        }
      }
    },
    {
      type: 'api',
      label: 'Kira API Key（不能签到）',
      placeholder: 'kira_...'
    }
  ]
  return methods
}

// ---------------------------------------------------------------- 插件入口

async function kiraPlugin(input = {}, options = {}) {
  const opts = readOptions(input, options)
  const shared = {
    opts,
    // 浏览器登录用到的模块（测试可以注入假的，宿主永远传不到这里）
    browser: options?.browserModule ?? browserDefault,
    referral: makeReferralReader(input, opts.referralFallback),
    fetch: input?.fetch ?? fetch,
    getAuth: async () => null,
    cardActions: input?.magpie?.cardActions === true,
    catalog: CATALOG,
    baked() {
      return { ...buildModels(CATALOG, { vndPerUsd: opts.vnd_per_usd }), [STT_MODEL_ID]: sttModel() }
    },
    sttModel() {
      return sttModel()
    }
  }

  return {
    config: (cfg) => configHook(cfg, shared),
    auth: {
      provider: PROVIDER_ID,
      options: [
        {
          key: 'referral',
          default: true,
          label: '通过邀请码注册',
          description:
            '开着的时候，登录页会用带邀请码的地址打开，新装用户从那里注册；关掉就用普通的 Kira 首页。默认开。'
        }
      ],
      methods: buildMethods(shared),
      loader: async (getAuth) => {
        shared.getAuth = getAuth
        const auth = await getAuth()
        return {
          baseURL: BASE,
          apiKey: tokenOf(auth),
          fetch: createGatewayFetch(shared)
        }
      },
      usage: usageHook(shared),
      refresh: refreshHook(shared),
      // 提前一小时续期，理由见「续期」那段：浏览器登录要靠多试几次碰上网页里的新票
      refreshLead: RENEW_LEAD,
      checkin: checkinHook(shared),
      action: actionHook(shared)
    },
    provider: {
      id: PROVIDER_ID,
      models: (provider, ctx) => {
        if (ctx?.auth) shared.getAuth = async () => ctx.auth
        return modelsHook(provider, ctx, shared)
      }
    }
  }
}

// 同一份插件函数的具名导出：OpenCode 1.x 的入口（opencode.mjs）要它。
export { kiraPlugin as KiraAuthPlugin }
export default kiraPlugin

export const _internal = {
  PROVIDER_ID,
  PROVIDER_NAME,
  STT_MODEL_ID,
  STT_MODEL_LEGACY_ID,
  RENEW_LEAD,
  harvestBrowserToken,
  DEFAULTS,
  readOptions,
  makeReferralReader,
  tokenOf,
  jwtOf,
  hasPermanentAccess,
  freeQuotaEnabledOf,
  isKeyAccount,
  nextKiraDayReset,
  buildUsage,
  buildMethods,
  configHook,
  modelsHook,
  usageHook,
  refreshHook,
  checkinHook,
  actionHook,
  createGatewayFetch,
  passThrough,
  transcribe,
  makeVideo,
  systemOne,
  videoResult,
  sttModel,
  bakedModels,
  buildModels,
  toModel,
  NPM,
  BASE,
  ORIGIN
}
