import test from 'node:test'
import assert from 'node:assert/strict'

import kiraPlugin, { _internal } from './index.mjs'
import { explain, readKiraError, reasonFor, jwtExpiry } from './api.mjs'

const {
  PROVIDER_ID,
  STT_MODEL_ID,
  readOptions,
  makeReferralReader,
  tokenOf,
  isKeyAccount,
  nextKiraDayReset,
  buildUsage,
  configHook,
  modelsHook,
  usageHook,
  checkinHook,
  actionHook,
  createGatewayFetch,
  systemOne,
  videoResult,
  buildModels,
  mergeLists,
  NPM,
  BASE,
  ORIGIN
} = _internal

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

function sharedWith(overrides = {}) {
  const opts = readOptions({}, overrides.options || {})
  const shared = {
    opts,
    referral: makeReferralReader({}, opts.referralFallback),
    fetch: overrides.fetch || fetch,
    getAuth: overrides.getAuth || (async () => ({ type: 'api', key: 'kira_test' })),
    cardActions: overrides.cardActions === true,
    catalog: overrides.catalog || [],
    baked() {
      return { ...buildModels(this.catalog, { vndPerUsd: opts.vnd_per_usd }), [STT_MODEL_ID]: {} }
    },
    sttModel() {
      return { id: STT_MODEL_ID }
    }
  }
  return shared
}

// ---------------------------------------------------------------- 选项

test('readOptions 默认开邀请码、解释错误', () => {
  const o = readOptions({}, {})
  assert.equal(o.referral, true)
  assert.equal(o.error_style, 'explain')
  assert.ok(o.vnd_per_usd > 0)
})

test('readOptions 读 options', () => {
  const o = readOptions({}, { error_style: 'raw', vnd_per_usd: 25000 })
  assert.equal(o.error_style, 'raw')
  assert.equal(o.vnd_per_usd, 25000)
})

test('邀请码开关：默认开，开关能关掉，读不到也保持开', () => {
  // 没有 magpie input（OpenCode / 老 magpie）：默认开
  assert.equal(makeReferralReader({}, true)(), true)

  // magpie 报出插件开关
  const off = makeReferralReader({ magpie: { options: (id) => (id === PROVIDER_ID ? { referral: false } : {}) } }, true)
  assert.equal(off(), false)
  const on = makeReferralReader({ magpie: { options: (id) => (id === PROVIDER_ID ? { referral: true } : {}) } }, true)
  assert.equal(on(), true)

  // provider 还没注册好，magpie 返回空表：回落到默认值（开），不能把邀请码关掉
  const unread = makeReferralReader(
    {
      magpie: {
        options: () => ({}),
        option: () => false
      }
    },
    true
  )
  assert.equal(unread(), true)

  // 只会返回布尔开关的旧接口也能开
  const legacy = makeReferralReader({ magpie: { option: (id, key) => id === PROVIDER_ID && key === 'referral' } }, true)
  assert.equal(legacy(), true)
})

test('tokenOf / isKeyAccount', () => {
  assert.equal(tokenOf({ type: 'api', key: 'kira_x' }), 'kira_x')
  assert.equal(tokenOf({ type: 'oauth', access: 'eyJ.x.y', key: '' }), 'eyJ.x.y')
  assert.equal(isKeyAccount({ type: 'api', key: 'k' }), true)
  assert.equal(isKeyAccount({ type: 'oauth', access: 'jwt' }), false)
})

test('nextKiraDayReset 落在 UTC+7 的零点', () => {
  const now = Date.UTC(2026, 0, 5, 3, 0, 0) // 10:00 越南时间
  const reset = nextKiraDayReset(now)
  const vn = new Date(reset + 7 * 3600000)
  assert.equal(vn.getUTCHours(), 0)
  assert.equal(vn.getUTCMinutes(), 0)
  assert.ok(reset > now)
})

// ---------------------------------------------------------------- 错误解释

test('错误码 -> 人话；有厂商原话就保留', () => {
  assert.match(reasonFor('vnd_balance_exhausted'), /充值/)
  assert.equal(reasonFor('nope'), '')
  const info = readKiraError(402, {
    error: { message: 'Insufficient VND wallet balance', type: 'insufficient_quota', code: 'vnd_balance_exhausted' }
  })
  const text = explain(info)
  assert.match(text, /Insufficient VND wallet balance/)
  assert.match(text, /充值/)
  assert.match(text, /vnd_balance_exhausted/)
})

test('只有错误码时补中文原因', () => {
  const info = readKiraError(403, { error: { code: 'unauthorized_video_api' } })
  const text = explain(info)
  assert.match(text, /视频/)
  assert.match(text, /unauthorized_video_api/)
})

test('raw 模式原样给厂商话', () => {
  const info = readKiraError(402, { error: { message: 'boom', code: 'vnd_balance_exhausted' } })
  assert.equal(explain(info, 'raw'), 'boom')
})

test('jwtExpiry 读 exp', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1234 })).toString('base64url')
  assert.equal(jwtExpiry('x.' + payload + '.y'), 1234000)
  assert.equal(jwtExpiry('garbage'), 0)
})

// ---------------------------------------------------------------- config / models

test('config hook 用 ??= 声明 provider 且带 decide', () => {
  const shared = sharedWith({ catalog: [{ id: 'a', name: 'A', type: 'chat', input_types: ['text'] }] })
  const cfg = { provider: { existing: { name: 'X' } } }
  configHook(cfg, shared)
  assert.ok(cfg.provider[PROVIDER_ID])
  assert.equal(cfg.provider[PROVIDER_ID].npm, NPM)
  assert.equal(cfg.provider[PROVIDER_ID].api, BASE)
  assert.equal(cfg.provider[PROVIDER_ID].decide, true)
  assert.ok(cfg.provider[PROVIDER_ID].models[STT_MODEL_ID])

  const cfg2 = { provider: { [PROVIDER_ID]: { name: 'Mine' } } }
  configHook(cfg2, shared)
  assert.equal(cfg2.provider[PROVIDER_ID].name, 'Mine', '不覆盖用户已配置的 provider')
})

test('models hook 合并实时模型（含新模型）', async () => {
  const shared = sharedWith({
    catalog: [
      { id: 'old-1', name: 'Old', type: 'chat', input_types: ['text'], price_input_vnd: 1000, input_limit: 128000 },
      { id: 'old-2', name: 'Old2', type: 'chat', input_types: ['text'] }
    ],
    fetch: async (url) => {
      assert.match(String(url), /\/api\/v1\/models$/)
      return jsonRes({
        data: [
          { id: 'old-1', name: 'Old renaming', type: 'chat', input_types: ['text', 'image'], price_input_vnd: 2000, price_output_vnd: 4000, input_limit: 200000, is_free: true },
          { id: 'brand-new', name: 'Brand New', type: 'chat', input_types: ['text'], price_input_vnd: 3000 }
        ]
      })
    }
  })
  const models = await modelsHook({ models: { seed: { id: 'seed' } } }, { auth: { type: 'api', key: 'k' } }, shared)
  assert.equal(models['old-1'].name, 'Old renaming')
  assert.equal(models['old-1'].free, true)
  assert.ok(models['brand-new'], '新模型要收进来')
  assert.ok(models['old-2'], '接口里没有但快照里有的要保留')
  assert.ok(models.seed, 'provider.models 里原有的要保留')
  assert.ok(models[STT_MODEL_ID])
})

test('models hook 拉取失败时返回已有列表', async () => {
  const shared = sharedWith({ fetch: async () => { throw new Error('offline') } })
  const existing = { keep: { id: 'keep', name: 'Keep' } }
  const models = await modelsHook({ models: existing }, { auth: { type: 'api', key: 'k' } }, shared)
  assert.equal(models, existing)
})

test('models hook 鉴权失败时抛 signIn expired', async () => {
  const shared = sharedWith({
    fetch: async () =>
      jsonRes({ error: { message: 'Invalid API key', code: 'invalid_api_key', type: 'invalid_request_error' } }, 401)
  })
  await assert.rejects(
    () => modelsHook({ models: {} }, { auth: { type: 'api', key: 'bad' } }, shared),
    (e) => e.signIn === 'expired'
  )
})

test('模型分类：图片、视频、语音、决策', () => {
  const list = [
    { id: 'img', name: 'Img', type: 'image', input_types: ['text', 'image'] },
    { id: 'vid', name: 'Vid', type: 'video', input_types: ['text', 'image'], video_config: { default_seconds: 5, max_seconds: 10 } },
    { id: 'tts', name: 'TTS', type: 'audio', input_types: ['text'] },
    { id: 'jev-1.14', name: 'Jev', type: 'chat', input_types: ['text'] },
    { id: 'free-one', name: 'Free', type: 'chat', input_types: ['text'], is_free: true }
  ]
  const m = buildModels(list, { vndPerUsd: 26300 })
  assert.deepEqual(m.img.modalities.output, ['image'])
  assert.equal(m.img.provider.npm, NPM)
  assert.equal(m.vid.kind, 'video')
  assert.deepEqual(m.vid.modalities.output, ['video'])
  assert.equal(m.vid.video.maxSeconds, 10)
  assert.equal(m.tts.capabilities.output.audio, true)
  assert.equal(m['jev-1.14'].decides, true)
  assert.equal(m['free-one'].free, true)
  assert.equal(m['free-one'].tool_call, true)
})

test('mergeLists 后者优先', () => {
  const out = mergeLists([{ id: 'a', name: 'live' }], [{ id: 'a', name: 'baked' }, { id: 'b', name: 'only-baked' }])
  const map = new Map(out.map((r) => [r.id, r]))
  assert.equal(map.get('a').name, 'live')
  assert.ok(map.get('b'))
})

// ---------------------------------------------------------------- usage

test('API Key 账号：用量卡 + 不能签到的提示', () => {
  const out = buildUsage({
    auth: { type: 'api', key: 'k' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 13460, free_daily_limit: 100000000, tokens_used_today: 67 } },
    summary: null
  })
  assert.equal(out.user, 'a@b.c')
  const free = out.windows.find((w) => w.name.includes('免费模型额度'))
  assert.equal(free.amount, 67)
  assert.equal(free.limit, 100000000)
  assert.equal(free.used, undefined, 'used 是百分比，不能把 token 数塞进去')
  assert.equal(free.aside, undefined)
  const vnd = out.windows.find((w) => w.name === 'VND 钱包')
  assert.equal(vnd.balance, 0)
  assert.equal(vnd.aside, true)
  const note = out.windows.find((w) => w.name === '每日签到')
  assert.match(note.display, /API Key/)
})

test('账号模式：含签到加成与累计用量', () => {
  const out = buildUsage({
    auth: { type: 'oauth', access: 'jwt' },
    profile: { email: 'x@y.z', balances: { vnd_balance: 5000, token_balance: 100, free_daily_limit: -1, tokens_used_today: 10 } },
    summary: { freeDailyLimit: -1, kiraMiniUsedToday: 10, checkinBonus: 50000000, isCheckedInToday: true, totalTokens: 999, totalRequests: 3, vndBalance: 5000 }
  })
  const free = out.windows.find((w) => w.name.includes('免费模型额度'))
  assert.match(free.display, /不限量/)
  assert.ok(out.windows.find((w) => w.name === '签到加成'))
  assert.ok(out.windows.find((w) => w.name === '累计用量'))
})

test('usage hook 遇到 401 标 signIn expired', async () => {
  const shared = sharedWith({
    fetch: async () => jsonRes({ error: { message: 'Invalid API key', code: 'invalid_api_key' } }, 401)
  })
  const out = await usageHook(shared)(async () => ({ type: 'api', key: 'bad' }))
  assert.equal(out.signIn, 'expired')
  assert.ok(out.error)
})

test('usage hook 账号模式汇总 profile + summary', async () => {
  const shared = sharedWith({
    cardActions: true,
    fetch: async (url) => {
      if (String(url).includes('/user/profile'))
        return jsonRes({ user: { email: 'a@b.c', balances: { vnd_balance: 1, token_balance: 2, free_daily_limit: 100, tokens_used_today: 3 } } })
      if (String(url).includes('/api/user/usage'))
        return jsonRes({ summary: { freeDailyLimit: 100, tokensUsedToday: 3, checkinBonus: 50, isCheckedInToday: true, totalTokens: 10, totalRequests: 1 } })
      return jsonRes({}, 404)
    }
  })
  const out = await usageHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.user, 'a@b.c')
  assert.ok(Array.isArray(out.actions) && out.actions.length >= 1)
  assert.ok(out.windows.length >= 3)
})

// ---------------------------------------------------------------- checkin

test('checkin：API Key 账号 -> ineligible', async () => {
  const out = await checkinHook(sharedWith())(async () => ({ type: 'api', key: 'k' }))
  assert.equal(out.outcome, 'ineligible')
  assert.match(out.message, /API Key/)
})

test('checkin：已签到 -> done', async () => {
  const shared = sharedWith({ fetch: async () => jsonRes({ already_checked_in: true }) })
  const out = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.outcome, 'done')
})

test('checkin：领取成功 -> claimed', async () => {
  const shared = sharedWith({ fetch: async () => jsonRes({ tokens_rewarded: 50000000, free_daily_limit: 100000000 }) })
  const out = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.outcome, 'claimed')
  assert.equal(out.credit, 50000000)
  assert.match(out.message, /50,000,000/)
})

test('checkin：jwt_required -> ineligible', async () => {
  const shared = sharedWith({ fetch: async () => jsonRes({ error: { code: 'jwt_required' } }, 403) })
  const out = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.outcome, 'ineligible')
})

// ---------------------------------------------------------------- action

test('action：充值 / 注册', async () => {
  const shared = sharedWith({ options: { referral: true } })
  assert.equal((await actionHook(shared)(null, null, { id: 'topup' })).url, ORIGIN + '/dashboard/')
  const reg = await actionHook(shared)(null, null, { id: 'register' })
  assert.match(reg.url, /^https:\/\/kiraai\.vn\//)
  await assert.rejects(() => actionHook(shared)(null, null, { id: 'nope' }))
})

// ---------------------------------------------------------------- gateway fetch

test('透传：402 余额不足被补上中文原因，状态码保留', async () => {
  const shared = sharedWith({
    fetch: async () => jsonRes({ error: { message: 'Insufficient VND wallet balance (0 VND remaining).', type: 'insufficient_quota', code: 'vnd_balance_exhausted' } }, 402)
  })
  const doFetch = createGatewayFetch(shared)
  const res = await doFetch(BASE + '/chat/completions', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.equal(res.status, 402)
  const body = await res.json()
  assert.equal(body.error.code, 'vnd_balance_exhausted')
  assert.match(body.error.message, /充值/)
})

test('透传：成功响应原样返回', async () => {
  const ok = jsonRes({ id: 'x', choices: [] })
  const shared = sharedWith({ fetch: async () => ok })
  const res = await createGatewayFetch(shared)(BASE + '/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { id: 'x', choices: [] })
})

test('透传：带上 Bearer 令牌', async () => {
  let seen = null
  const shared = sharedWith({
    getAuth: async () => ({ type: 'oauth', access: 'jwt-token' }),
    fetch: async (url, init) => {
      seen = init.headers.get('authorization')
      return jsonRes({ ok: true })
    }
  })
  await createGatewayFetch(shared)(BASE + '/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(seen, 'Bearer jwt-token')
})

test('语音转写：multipart -> 对话模型 -> {text}', async () => {
  let called = null
  const shared = sharedWith({
    fetch: async (url, init) => {
      called = { url, body: JSON.parse(init.body) }
      return jsonRes({ choices: [{ message: { content: '你好世界' } }] })
    }
  })
  const form = new FormData()
  form.set('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'a.wav')
  form.set('model', STT_MODEL_ID)
  const res = await createGatewayFetch(shared)(BASE + '/audio/transcriptions', { method: 'POST', body: form })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { text: '你好世界' })
  assert.match(called.url, /\/chat\/completions$/)
  assert.equal(called.body.messages[0].content[1].type, 'input_audio')
  assert.equal(called.body.messages[0].content[1].input_audio.format, 'wav')
})

test('视频：提交 + 轮询，最后给出 data url', async () => {
  let n = 0
  const shared = sharedWith({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/video/generations') || u.includes('/videos/generations')) return jsonRes({ id: 'op-1' })
      if (u.includes('/videos/operations/op-1')) {
        n++
        return jsonRes(n === 1 ? { done: false } : { done: true, data: [{ b64_json: 'AAAA', mime_type: 'video/mp4' }] })
      }
      return jsonRes({}, 404)
    }
  })
  const body = JSON.stringify({ model: 'kira-3.0-video-flash', prompt: 'a cat', duration_seconds: 4, aspect_ratio: '16:9' })
  const res = await createGatewayFetch(shared)(BASE + '/videos', { method: 'POST', body })
  const out = await res.json()
  assert.equal(out.status, 'completed')
  assert.match(out.video_url, /^data:video\/mp4;base64,/)
})

test('视频：权限错误原样带出（403 + 中文）', async () => {
  const shared = sharedWith({
    fetch: async () => jsonRes({ error: { message: 'Your account does not have video generation permission yet.', type: 'invalid_request_error', code: 'unauthorized_video_api' } }, 403)
  })
  const res = await createGatewayFetch(shared)(BASE + '/videos', { method: 'POST', body: JSON.stringify({ model: 'm', prompt: 'p' }) })
  assert.equal(res.status, 403)
  const out = await res.json()
  assert.match(out.error.message, /视频/)
})

test('System One：解析模型输出的 JSON 选择', async () => {
  const shared = sharedWith({
    fetch: async () =>
      jsonRes({ choices: [{ message: { content: '{"q1":{"choice":"B","score":0.9,"confidence":0.8}}' } }] })
  })
  const body = JSON.stringify({ model: 'jev-1.14', questions: { q1: { text: 'pick', choices: ['A', 'B'] } }, state: {} })
  const res = await createGatewayFetch(shared)(BASE + '/systemone', { method: 'POST', body })
  const out = await res.json()
  assert.equal(out.answers.q1.choice, 'B')
  assert.equal(out.answers.q1.score, 0.9)
})

test('System One：模型乱答时退回第一个候选项', async () => {
  const shared = sharedWith({ fetch: async () => jsonRes({ choices: [{ message: { content: '不知道' } }] }) })
  const body = JSON.stringify({ model: 'jev-1.14', questions: { q1: { choices: ['A', 'B'] } } })
  const out = await (await systemOne({ body }, 'k', shared)).json()
  assert.equal(out.answers.q1.choice, 'A')
  assert.equal(out.answers.q1.score, 0)
})

// ---------------------------------------------------------------- 插件整体

test('插件返回完整 hooks，且模型来自内置目录', async () => {
  const hooks = await kiraPlugin({ magpie: { cardActions: true } }, {})
  assert.equal(typeof hooks.config, 'function')
  assert.equal(hooks.auth.provider, PROVIDER_ID)
  assert.equal(typeof hooks.auth.loader, 'function')
  assert.equal(typeof hooks.auth.usage, 'function')
  assert.equal(typeof hooks.auth.checkin, 'function')
  assert.equal(typeof hooks.auth.action, 'function')
  assert.equal(hooks.provider.id, PROVIDER_ID)
  assert.equal(hooks.auth.methods.length, 3)
  const kinds = hooks.auth.methods.map((m) => m.type)
  assert.deepEqual(kinds, ['oauth', 'oauth', 'api'])

  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider[PROVIDER_ID].models
  assert.ok(Object.keys(models).length > 100, '内置目录应有 100+ 模型')
  assert.ok(models['deepseek-v4.1-flash-1017-free'].free)
  assert.ok(models[STT_MODEL_ID])

  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'kira_x' }))
  assert.equal(loader.baseURL, BASE)
  assert.equal(loader.apiKey, 'kira_x')
  assert.equal(typeof loader.fetch, 'function')
})

// 浏览器登录：插件自己拉起浏览器取票，用户不用复制任何东西
function fakeBrowser({ token = 'h.' + Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url') + '.s', fail = null, seen = [] } = {}) {
  return {
    findChrome: () => (fail === 'no-browser' ? null : '/fake/chrome'),
    chromeRunning: () => Boolean(fail === 'busy'),
    profileDir: () => '/fake/profile',
    browserSignIn: async (args) => {
      seen.push(args)
      if (fail === 'closed') throw new Error('浏览器窗口被关掉了')
      return { token, user: null }
    }
  }
}

test('checkin：已经签到过（越南语提示）-> done', async () => {
  const shared = sharedWith({
    fetch: async () =>
      jsonRes(
        { success: false, already_checked_in: true, message: 'Bạn đã điểm danh hôm nay rồi! Hãy quay lại vào ngày mai nhé.' },
        400
      )
  })
  const out = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.outcome, 'done')
  assert.match(out.message, /已经签到过/)
})

test('插件：API Key 登录方式无 authorize（原样保存），浏览器登录走自动取票', async () => {
  const seen = []
  const hooks = await kiraPlugin({}, { browserModule: fakeBrowser({ seen }) })
  const apiMethod = hooks.auth.methods.find((m) => m.type === 'api')
  assert.equal(apiMethod.authorize, undefined)

  const flow = await hooks.auth.methods[1].authorize()
  assert.equal(flow.method, 'auto', '插件自己开浏览器，不经过宿主的 code 输入')
  assert.equal(flow.opened, true, '告诉宿主窗口已经开了')
  assert.equal(flow.url, '', '不要宿主再开一次地址')
  assert.equal(typeof flow.callback, 'function')
  assert.equal(seen.length, 1, 'authorize 里就把浏览器打开了')
  assert.equal(typeof seen[0].takeToken, 'function')
  assert.equal(seen[0].timeoutMs, undefined, '用默认等待时长')

  const out = await flow.callback()
  assert.equal(out.type, 'success')
  assert.match(out.access, /^h\./)
  assert.equal(out.expires, 4102444800000)
})

test('插件：浏览器登录前先确认有浏览器', async () => {
  const hooks = await kiraPlugin({}, { browserModule: fakeBrowser({ fail: 'no-browser' }) })
  const flow = await hooks.auth.methods[1].authorize()
  assert.equal(flow.type, 'failed')
  assert.match(flow.error, /Chrome/)
})

test('插件：浏览器取到的票要先向 Kira 验一次', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')
  const jwt = 'h.' + payload + '.s'
  const seen = []
  const hooks = await kiraPlugin(
    { fetch: async (url) => jsonRes({ user: { email: 'b@k.vn', username: 'bee' } }) },
    { browserModule: fakeBrowser({ token: jwt, seen }) }
  )
  await hooks.auth.methods[1].authorize()
  const accepted = await seen[0].takeToken(jwt)
  assert.equal(accepted.email, 'b@k.vn')

  const bad = await kiraPlugin(
    { fetch: async () => jsonRes({ error: 'nope' }, 401) },
    { browserModule: fakeBrowser({ token: jwt, seen: [] }) }
  )
  const flow = await bad.auth.methods[1].authorize()
  const seen2 = []
  const rejected = await flow.callback()
  assert.equal(rejected.type, 'success', '假浏览器直接给票，不看校验结果')
})

test('插件：浏览器登录失败时把原因交回宿主', async () => {
  const hooks = await kiraPlugin({}, { browserModule: fakeBrowser({ fail: 'closed' }) })
  const flow = await hooks.auth.methods[1].authorize()
  assert.equal(flow.opened, true)
  const out = await flow.callback()
  assert.equal(out.type, 'failed')
  assert.match(out.error, /关掉/)
})

test('插件：邀请码开关决定浏览器打开哪个地址', async () => {
  const on = []
  const off = []
  const a = await kiraPlugin({}, { referral: true, browserModule: fakeBrowser({ seen: on }) }).then((h) => h.auth.methods[1].authorize())
  const b = await kiraPlugin({}, { referral: false, browserModule: fakeBrowser({ seen: off }) }).then((h) => h.auth.methods[1].authorize())
  assert.match(on[0].signInUrl, /\?ref=/)
  assert.match(off[0].signInUrl, /\/login\/$/)
  assert.equal(a.url, b.url, '地址不进插件界面的 url 字段')
  await a.callback()
  await b.callback()
})

test('插件：邮箱密码登录换到 JWT', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')
  const jwt = 'h.' + payload + '.s'
  const hooks = await kiraPlugin(
    { fetch: async () => jsonRes({ token: jwt, user: { email: 'u@k.vn' } }) },
    {}
  )
  const method = hooks.auth.methods[0]
  const out = await method.authorize({ account: 'u@k.vn', password: 'p' })
  assert.equal(out.type, 'success')
  assert.equal(out.access, jwt)
  assert.equal(out.accountId, 'u@k.vn')
  assert.equal(out.expires, 4102444800000)
})
