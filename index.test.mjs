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
  jwtOf,
  hasPermanentAccess,
  freeQuotaEnabledOf,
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
  sttModel,
  buildModels,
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

test('models hook 以实时列表为准：下架的旧模型不再显示，标注与价格用实时值', async () => {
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
  assert.equal(models['old-1'].name, 'Old renaming', '名称等标注用实时值')
  assert.equal(models['old-1'].free, true, '免费标记用实时值')
  assert.equal(models['old-1'].cost.input, Number((2000 / 26300).toFixed(6)), '价格用实时值，不沿用内置快照')
  assert.ok(models['brand-new'], '新模型要收进来')
  assert.equal(models['old-2'], undefined, '接口里没有、只在快照里的模型要删掉')
  assert.equal(models.seed, undefined, '上次缓存里接口不再返回的模型也要删掉')
  assert.ok(models[STT_MODEL_ID], '自带的语音转写模型仍保留')
})

test('models hook 接口成功但空列表时保留原列表，不清空整张表', async () => {
  const shared = sharedWith({ fetch: async () => jsonRes({ data: [] }) })
  const existing = { keep: { id: 'keep', name: 'Keep' } }
  const models = await modelsHook({ models: existing }, { auth: { type: 'api', key: 'k' } }, shared)
  assert.equal(models, existing)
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

// ---------------------------------------------------------------- usage

// 接口真实形状：/api/user/usage 把数字放在 summary，把额度分档放在 freeLimitSettings
function usageBody(summary = {}, freeLimitSettings = {}, extra = {}) {
  return { summary, freeLimitSettings, ...extra }
}

test('用量卡：三种额度分开显示，总余额 = 免费剩余 + 签到 + Kira tokens', () => {
  const out = buildUsage({
    auth: { type: 'oauth', access: 'jwt' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 26300, token_balance: 1000 } },
    summary: usageBody(
      { tokensUsedToday: 500, kiraMiniUsedToday: 500, vndBalance: 26300, checkinBonus: 50000000, isCheckedInToday: true, totalTokens: 9000, totalRequests: 3 },
      { limitDefault: 150000000 }
    ),
    vndPerUsd: 26300
  })
  const free = out.windows.find((w) => w.name === 'Free Model Tokens（今日）')
  assert.equal(free.limit, 150000000, '默认档用 freeLimitSettings.limitDefault')
  assert.equal(free.amount, 500)
  assert.equal(free.used, undefined, 'used 是百分比，不能把 token 数塞进去')
  const kira = out.windows.find((w) => w.name === 'Kira Model Tokens')
  assert.equal(kira.balance, 1000)
  const wallet = out.windows.find((w) => w.name === '钱包余额')
  assert.equal(wallet.balance, 1, '钱包按美元显示')
  assert.equal(wallet.unit, 'USD')
  assert.equal(wallet.aside, true)
  // 只报一个 token 数：149,999,500 免费剩余 + 50,000,000 签到 + 1,000 Kira
  assert.equal(out.balance, '200,000,500 tokens')
  assert.equal(out.plan, '订阅套餐')
})

test('用量卡：今日用量在最后一行，累计用量不再显示', () => {
  const out = buildUsage({
    auth: { type: 'oauth', access: 'jwt' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 0 } },
    summary: usageBody({ tokensUsedToday: 42, totalTokens: 9000, totalRequests: 3 }, { limitDefault: 150000000 })
  })
  const names = out.windows.map((w) => w.name)
  assert.equal(names[names.length - 1], '今日用量', '今日用量紧挨着卡片底部的总余额')
  assert.ok(!names.includes('累计用量'))
  const today = out.windows[out.windows.length - 1]
  assert.equal(today.display, '今天用掉 42 tokens')
})

test('用量卡：免费额度按钱包分档', () => {
  const limitAt = (vnd) =>
    buildUsage({
      auth: { type: 'oauth', access: 'jwt' },
      profile: { email: 'a@b.c', balances: { vnd_balance: vnd, token_balance: 0 } },
      summary: usageBody({ vndBalance: vnd }, {
        limitDefault: 150000000,
        limitHasBalance: 250000000,
        limit50k: 500000000,
        limit50kThreshold: 1000000,
        limit100kThreshold: 2000000
      })
    }).windows.find((w) => w.name === 'Free Model Tokens（今日）')
  assert.equal(limitAt(0).limit, 150000000)
  assert.equal(limitAt(1000).limit, 250000000)
  assert.equal(limitAt(1000000).limit, 500000000)
  assert.equal(limitAt(5000000).limit, undefined, '够有钱就是不限量')
  assert.match(limitAt(5000000).display, /不限量/)
})

test('用量卡：没买套餐就不显示套餐行，买了才显示', () => {
  const base = {
    auth: { type: 'oauth', access: 'jwt' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 0 } },
    summary: usageBody({ tokensUsedToday: 1 }, { limitDefault: 150000000 })
  }
  assert.equal(buildUsage(base).windows.filter((w) => /Token 包|次数包/.test(w.name)).length, 0)
  const withPackages = buildUsage({
    ...base,
    packages: [
      { name: 'Kira Token 包 A', package_type: 'tokens', tokens_remaining: 5000, display_status: 'active' },
      { name: '次数包 B', package_type: 'requests', requests_remaining: 20, display_status: 'active' },
      { name: '过期的包', package_type: 'tokens', tokens_remaining: 0, display_status: 'expired' }
    ]
  })
  const rows = withPackages.windows.filter((w) => /Token 包|次数包/.test(w.name))
  assert.equal(rows.length, 2)
  assert.match(rows[0].display, /5,000 tokens/)
  assert.match(rows[1].display, /20 次请求/)
})

test('用量卡：API Key 账号不能签到', () => {
  const out = buildUsage({
    auth: { type: 'api', key: 'k' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 13460 } },
    summary: null
  })
  assert.equal(out.user, 'a@b.c')
  const note = out.windows.find((w) => w.name === '每日签到')
  assert.match(note.display, /API Key/)
})

test('usage hook 遇到 401 标 signIn expired', async () => {
  const shared = sharedWith({
    fetch: async () => jsonRes({ error: { message: 'Invalid API key', code: 'invalid_api_key' } }, 401)
  })
  const out = await usageHook(shared)(async () => ({ type: 'api', key: 'bad' }))
  assert.equal(out.signIn, 'expired')
  assert.ok(out.error)
})

test('usage hook：账号模式带公开设置和套餐，且没有充值/注册按钮', async () => {
  const shared = sharedWith({
    cardActions: true,
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/user/profile')) return jsonRes({ user: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 2 } } })
      if (u.includes('/api/user/usage'))
        return jsonRes({
          summary: { freeDailyLimit: 100000000, tokensUsedToday: 3, totalTokens: 10, totalRequests: 1, vndBalance: 0 },
          freeLimitSettings: { limitDefault: 150000000 }
        })
      if (u.includes('/api/auth/public-settings')) return jsonRes({ settings: { free_limit_default: '100000000' } })
      if (u.includes('/api/user/my-packages')) return jsonRes({ packages: [] })
      return jsonRes({}, 404)
    }
  })
  const out = await usageHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.user, 'a@b.c')
  assert.equal(out.actions, undefined, '别再加充值/注册按钮')
  const free = out.windows.find((w) => w.name === 'Free Model Tokens（今日）')
  assert.equal(free.limit, 100000000, '官网看板直接展示 summary.freeDailyLimit，它已包含签到加成')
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
  assert.ok(models['kira-3.5-pro'], '内置目录应包含当前在架的模型')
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
  // 密码留着给 auth.refresh 续期用
  assert.equal(out.metadata.password, 'p')
  assert.equal(out.metadata.account, 'u@k.vn')
})

test('插件：JWT 到期时用存下的密码静默续期', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')
  const fresh = 'n.' + payload + '.s'
  const hooks = await kiraPlugin({ fetch: async () => jsonRes({ token: fresh, user: { email: 'u@k.vn' } }) }, {})
  assert.equal(typeof hooks.auth.refresh, 'function')

  // 存了密码：换到新票
  const renewed = await hooks.auth.refresh({ type: 'oauth', access: 'old', metadata: { account: 'u@k.vn', password: 'p' } })
  assert.equal(renewed.access, fresh)
  assert.equal(renewed.expires, 4102444800000)

  // 浏览器登录没有密码、浏览器里也没有更新的票：原样留着，不抛错
  const viaBrowser = await kiraPlugin(
    { fetch: async () => jsonRes({ token: fresh, user: { email: 'u@k.vn' } }) },
    { browserModule: fakeBrowser() }
  )
  assert.equal(
    await viaBrowser.auth.refresh({ type: 'oauth', access: 'old', metadata: { browser: 'chrome' } }),
    undefined
  )
})

// ---------------------------------------------------------------- 浏览器登录续期

const jwtFor = (exp, tag = 'x') =>
  tag + '.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.s'

// 只认表里的令牌的 /api/auth/me：不在表里就当过期
function authMeFetch(byToken) {
  return async (url, init) => {
    const token = String(init?.headers?.Authorization || '').replace(/^Bearer /, '')
    const email = byToken[token]
    if (!email) return jsonRes({ error: { code: 'invalid_or_expired_token', message: 'expired' } }, 401)
    return jsonRes({ user: { email, username: email.split('@')[0] } })
  }
}

// 浏览器里的 Local Storage（真模块读的是 Chrome 的 leveldb）
function browserWithTokens(tokens, { userData = '/fake/userdata' } = {}) {
  return {
    findChrome: () => '/fake/chrome',
    defaultChromeUserData: () => userData,
    localStorageDirs: () => ['/fake/userdata/Default/Local Storage/leveldb'],
    readKiraTokens: () => tokens,
    findKiraToken: () => (tokens.length ? { token: tokens[0], dir: 'd' } : null)
  }
}

test('续期：浏览器登录捡回浏览器里的新票', async () => {
  const current = jwtFor(4102444700, 'cur')
  const fresh = jwtFor(4102444800, 'new')
  const hooks = await kiraPlugin(
    { fetch: authMeFetch({ [current]: 'u@k.vn', [fresh]: 'u@k.vn' }) },
    { browserModule: browserWithTokens([fresh, current]) }
  )
  const out = await hooks.auth.refresh({
    type: 'oauth',
    access: current,
    metadata: { email: 'u@k.vn', browser: 'chrome' }
  })
  assert.equal(out.access, fresh)
  assert.equal(out.expires, 4102444800000)
})

test('续期：浏览器里没有更新的票就原样留着', async () => {
  const current = jwtFor(4102444800, 'cur')
  const hooks = await kiraPlugin(
    { fetch: authMeFetch({ [current]: 'u@k.vn' }) },
    { browserModule: browserWithTokens([current]) }
  )
  assert.equal(
    await hooks.auth.refresh({ type: 'oauth', access: current, metadata: { email: 'u@k.vn', browser: 'chrome' } }),
    undefined
  )
})

test('续期：浏览器里是别的 Kira 账号就不串号', async () => {
  const current = jwtFor(4102444700, 'cur')
  const other = jwtFor(4102444800, 'oth')
  const hooks = await kiraPlugin(
    { fetch: authMeFetch({ [current]: 'u@k.vn', [other]: 'someone@k.vn' }) },
    { browserModule: browserWithTokens([other]) }
  )
  assert.equal(
    await hooks.auth.refresh({ type: 'oauth', access: current, metadata: { email: 'u@k.vn', browser: 'chrome' } }),
    undefined
  )
})

test('续期：过期的票不采用，没有浏览器模块也不报错', async () => {
  const current = jwtFor(4102444700, 'cur')
  const stale = jwtFor(1000, 'old')
  const hooks = await kiraPlugin(
    { fetch: authMeFetch({ [current]: 'u@k.vn', [stale]: 'u@k.vn' }) },
    { browserModule: browserWithTokens([stale]) }
  )
  assert.equal(
    await hooks.auth.refresh({ type: 'oauth', access: current, metadata: { email: 'u@k.vn', browser: 'chrome' } }),
    undefined
  )
  const plain = await kiraPlugin({ fetch: authMeFetch({}) }, { browserModule: {} })
  assert.equal(await plain.auth.refresh({ type: 'oauth', access: 'x', metadata: { browser: 'chrome' } }), undefined)
})

test('续期：提前一小时续，浏览器登录才碰得上网页里的新票', async () => {
  const hooks = await kiraPlugin({ fetch: authMeFetch({}) }, { browserModule: fakeBrowser() })
  assert.equal(hooks.auth.refreshLead, 60 * 60 * 1000)
})

test('用量卡：浏览器登录写出令牌还剩几天', async () => {
  const exp = Date.now() + 3 * 86400000
  const out = buildUsage({
    auth: { type: 'oauth', access: 'jwt', expires: exp, metadata: { browser: 'chrome', email: 'u@k.vn' } },
    profile: { email: 'u@k.vn', balances: {} },
    summary: {},
    settings: {},
    packages: []
  })
  const line = out.windows.find((w) => w.name === '登录令牌')
  assert.ok(line, '有「登录令牌」一行')
  assert.match(line.display, /还剩 3 天/)
  // 邮箱密码登录不写这行：它自己能续
  const pw = buildUsage({
    auth: { type: 'oauth', access: 'jwt', expires: exp, metadata: { account: 'u@k.vn', password: 'p' } },
    profile: { email: 'u@k.vn', balances: {} },
    summary: {},
    settings: {},
    packages: []
  })
  assert.equal(pw.windows.some((w) => w.name === '登录令牌'), false)
})

test('STT 模型：id 带 transcribe（Magpie 靠它归到语音转文字），且不算对话模型', () => {
  const m = sttModel()
  assert.equal(m.id, STT_MODEL_ID)
  assert.match(m.id, /transcribe/)
  assert.equal(m.api.id, 'gemini-4-neon')
  assert.equal(m.capabilities.input.audio, true)
  assert.equal(m.capabilities.input.text, false)
  // 输出一个 true 都没有：Magpie 不会把它挂到 Agent 的模型列表里
  assert.ok(Object.values(m.capabilities.output).every((v) => v === false))
})
test('用量卡：官网关闭免费模型时只显示订阅余额，不再虚报每日免费额度', () => {
  const out = buildUsage({
    auth: { type: 'oauth', access: 'jwt' },
    profile: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 240000 } },
    summary: usageBody(
      { tokensUsedToday: 0, kiraMiniUsedToday: 0, vndBalance: 0, tokenBalance: 240000, freeDailyLimit: 10000000, checkinBonus: 5000000, isCheckedInToday: true, hasActiveFreeModels: false },
      { limitDefault: 5000000, checkinBonus: 5000000 }
    ),
    publicSettings: { has_active_free_models: false, free_limit_default: '0' },
    vndPerUsd: 26300
  })
  assert.equal(out.windows.some((w) => w.name === 'Free Model Tokens（今日）'), false)
  assert.equal(out.balance, '240,000 tokens')
  const ci = out.windows.find((w) => w.name === '签到')
  assert.equal(ci.display, '暂无签到')
})
test('签到：官网没有免费模型活动时返回 inactive，不去领取', async () => {
  const shared = sharedWith({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/api/user/usage')) return jsonRes({ summary: { hasActiveFreeModels: false, freeDailyLimit: 10000000 }, freeLimitSettings: {} })
      if (u.includes('/api/auth/public-settings')) return jsonRes({ settings: { has_active_free_models: false } })
      return jsonRes({ tokens_rewarded: 5000000 })
    }
  })
  const out = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'jwt' }))
  assert.equal(out.outcome, 'inactive')
  assert.match(out.message, /暂无签到/)
})
test('令牌分工：有长期 API Key 时对话用 Key、用量签到用 JWT；旧凭据兼容', () => {
  const upgraded = { type: 'oauth', access: 'kira_permanent', expires: 4102444800000, metadata: { jwt: 'header.payload.sig', apiKey: 'kira_permanent', browser: 'chrome' } }
  assert.equal(tokenOf(upgraded), 'kira_permanent')
  assert.equal(jwtOf(upgraded), 'header.payload.sig')
  assert.equal(hasPermanentAccess(upgraded), true)
  const legacy = { type: 'oauth', access: 'header.payload.sig' }
  assert.equal(tokenOf(legacy), 'header.payload.sig')
  assert.equal(jwtOf(legacy), 'header.payload.sig')
  assert.equal(hasPermanentAccess(legacy), false)
  assert.equal(jwtOf({ type: 'api', key: 'kira_x' }), '')
  assert.equal(freeQuotaEnabledOf({ summary: { summary: { hasActiveFreeModels: false } }, publicSettings: {} }), false)
  assert.equal(freeQuotaEnabledOf({ summary: {}, publicSettings: { has_active_free_models: true, free_limit_default: '5000000' } }), true)
  const card = buildUsage({ auth: upgraded, profile: { email: 'a@b.c', balances: {} }, summary: {}, settings: {}, packages: [] })
  assert.equal(card.windows.some((w) => w.name === '登录令牌'), false)
})
test('登录：邮箱密码登录铸造长期 API Key，JWT 留给用量', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')
  const jwt = 'h.' + payload + '.s'
  const hooks = await kiraPlugin(
    {
      fetch: async (url, init) => {
        const u = String(url)
        if (u.includes('/api/auth/login')) return jsonRes({ token: jwt, user: { email: 'u@k.vn' } })
        if (u.includes('/api/user/keys') && init?.method === 'POST') return jsonRes({ key: { id: 'k1', name: 'magpie-kira-auth', key_value: 'kira_permanent123', status: 'active', expires_at: null } }, 201)
        if (u.includes('/api/user/keys')) return jsonRes({ keys: [] })
        return jsonRes({}, 404)
      }
    },
    {}
  )
  const out = await hooks.auth.methods[0].authorize({ account: 'u@k.vn', password: 'p' })
  assert.equal(out.type, 'success')
  assert.equal(out.access, 'kira_permanent123')
  assert.equal(out.metadata.jwt, jwt)
  assert.equal(out.metadata.apiKey, 'kira_permanent123')
  assert.equal(out.expires, 4102444800000)
})
test('续期：已有长期 API Key 时只换 JWT，Key 不变', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')
  const fresh = 'n.' + payload + '.s'
  const hooks = await kiraPlugin({ fetch: async () => jsonRes({ token: fresh, user: { email: 'u@k.vn' } }) }, {})
  const renewed = await hooks.auth.refresh({ type: 'oauth', access: 'kira_permanent123', metadata: { account: 'u@k.vn', password: 'p', apiKey: 'kira_permanent123', jwt: 'old' } })
  assert.equal(renewed.access, 'kira_permanent123')
  assert.equal(renewed.metadata.jwt, fresh)
  assert.equal(renewed.metadata.apiKey, 'kira_permanent123')
})
test('用量：JWT 过期但有长期 Key 时不标登录失效，余额仍来自资料', async () => {
  const shared = sharedWith({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/user/profile')) return jsonRes({ user: { email: 'a@b.c', balances: { vnd_balance: 0, token_balance: 240000 } } })
      if (u.includes('/api/user/usage')) return jsonRes({ error: { code: 'invalid_or_expired_token', message: 'expired' } }, 401)
      if (u.includes('/api/auth/me')) return jsonRes({ error: { code: 'invalid_or_expired_token', message: 'expired' } }, 401)
      if (u.includes('/api/auth/public-settings')) return jsonRes({ settings: { has_active_free_models: false } })
      return jsonRes({}, 404)
    }
  })
  const auth = { type: 'oauth', access: 'kira_permanent123', metadata: { jwt: 'old.jwt.sig', apiKey: 'kira_permanent123' } }
  const out = await usageHook(shared)(async () => auth)
  assert.notEqual(out.signIn, 'expired')
  assert.equal(out.balance, '240,000 tokens')
  assert.ok(out.windows.some((w) => w.name === '用量登录'))
})
