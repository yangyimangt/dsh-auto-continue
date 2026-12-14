/**
 * content_filter 自动重试分支的自测。
 * 运行：node --test test/content-filter.test.js
 *
 * 关键时序（来自 agent-loop 源码 agent.ts）：
 * - content_filter 走 catch → throwError()，不发 agent/turn-stopping
 * - 在 agent/error 里 steer 无效（phase 仍 running，wakeRequested 不置位）
 * - 必须等 agent/status=idle（kick() finally 里 setPhase 之后）再 steer 才能重拉 driver
 *
 * 所以这里用「只发 error 不发 idle → 不注入」钉死第一段，
 * 用「error + idle → 注入」钉死第二段。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const MODULE = new URL('../lib/index.js', import.meta.url)
let seq = 500
async function fresh() { seq += 1; return import(MODULE.href + '?cf=' + seq) }

function makeCtx() {
  const handlers = new Map()
  const logs = []
  return {
    logs,
    ctx: {
      logger: { warn: (m) => logs.push(m), info: () => {} },
      on: (e, h) => { const l = handlers.get(e) ?? []; l.push(h); handlers.set(e, l) },
      effect: (fn) => { fn() },
    },
    fire: (e, ...a) => { for (const h of handlers.get(e) ?? []) h(...a) },
  }
}

/** 真实 DSH 会话里出现过的 content_filter 错误形态。 */
function contentFilterError() {
  return { message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' }
}

function agent({ origin, hasPending = false, effort = 'max' } = {}) {
  const steered = []
  const session = {
    id: 'sess-cf',
    header: origin === undefined ? { isSeeded: false } : { isSeeded: false, origin },
    requestHeader: () => ({ config: { reasoningEffort: effort } }),
  }
  const inbox = { get hasPending() { return hasPending } }
  return {
    agent: { id: 'sess-cf', session, inbox, steer: (m) => steered.push(m) },
    session,
    steered,
  }
}

/** 完整时序：turn/start → assistant/message → agent/error → agent/status=idle。 */
async function play({ error = contentFilterError(), origin, hasPending = false, effort = 'max', idle = true } = {}) {
  const mod = await fresh()
  const { ctx, fire, logs } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent({ origin, hasPending, effort })

  fire('session/event', session, { type: 'turn/start', data: { turn: 7 } })
  fire('session/event', session, {
    type: 'assistant/message',
    data: {
      turn: 7, step: 3,
      message: { role: 'assistant', content: [{ type: 'reasoning', text: '想' }], source: { kind: 'model' } },
      stream: [],
    },
  })
  fire('agent/error', { agent: a, turn: 7, step: 3, error })
  if (idle) fire('agent/status', { agent: a, status: 'idle' })
  return { steered, logs, fire, agent: a, session }
}

test('content_filter 且随后 idle -> 注入一次重试', async () => {
  const { steered } = await play()
  assert.equal(steered.length, 1)
})

test('只在 agent/error 里不注入（必须等 idle 才有 driver 可重拉）', async () => {
  const { steered } = await play({ idle: false })
  assert.equal(steered.length, 0, 'error 时 steer 无效，必须等 status=idle')
})

test('重试文案就是「继续执行」', async () => {
  const { steered } = await play()
  assert.equal(steered.length, 1)
  assert.equal(steered[0].content[0].text, '继续执行')
})

test('steering 消息是合法 user 消息', async () => {
  const { steered } = await play()
  assert.ok(typeof steered[0].id === 'string' && steered[0].id !== '')
  assert.equal(steered[0].role, 'user')
  assert.deepEqual(steered[0].source, { kind: 'user' })
  assert.equal(steered[0].content[0].type, 'text')
})

test('非 content_filter 错误（429 限流）-> 不接管', async () => {
  const { steered } = await play({
    error: { message: 'workbuddy 上游失败：被限流（http 429）', code: 'QUOTA' },
  })
  assert.equal(steered.length, 0, '额度问题重试只会继续撞墙')
})

test('非 content_filter 错误（TIMEOUT）-> 不接管，留给 llm-retry', async () => {
  const { steered } = await play({
    error: { message: 'Request timed out after 600000ms', code: 'TIMEOUT' },
  })
  assert.equal(steered.length, 0)
})

test('非 content_filter 错误（MALFORMED_RESPONSE）-> 不接管', async () => {
  const { steered } = await play({
    error: { message: 'Unexpected non-whitespace character after JSON at position 84', code: 'MALFORMED_RESPONSE' },
  })
  assert.equal(steered.length, 0)
})

test('子 agent 被拦截 -> 不接管', async () => {
  const { steered } = await play({ origin: 'subagent' })
  assert.equal(steered.length, 0)
})

test('用户已经自己发了消息（inbox 有待处理）-> 不插队', async () => {
  const { steered } = await play({ hasPending: true })
  assert.equal(steered.length, 0, '用户已介入时不要重复续跑')
})

test('effort=off 也接管（审核拦截与思考档位无关，不做 effort 门禁）', async () => {
  const { steered } = await play({ effort: 'off' })
  assert.equal(steered.length, 1, '与空转分支不同，这里不该被 effort 挡住')
})

test('单轮最多重试 1 次', async () => {
  const { steered, fire, agent: a } = await play()
  assert.equal(steered.length, 1)
  // 同一 turn 再被拦一次 + idle
  fire('agent/error', { agent: a, turn: 7, step: 4, error: contentFilterError() })
  fire('agent/status', { agent: a, status: 'idle' })
  assert.equal(steered.length, 1, '已达单轮上限')
})

test('同一轮内重复 idle 不会重复注入', async () => {
  const { steered, fire, agent: a } = await play()
  assert.equal(steered.length, 1)
  fire('agent/status', { agent: a, status: 'idle' })
  fire('agent/status', { agent: a, status: 'idle' })
  assert.equal(steered.length, 1, 'pendingFilter 取用后即清空')
})

test('连续 2 轮被拦后熔断，第 3 轮不再注入', async () => {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent()

  for (const turn of [1, 2, 3]) {
    fire('session/event', session, { type: 'turn/start', data: { turn } })
    fire('agent/error', { agent: a, turn, step: 1, error: contentFilterError() })
    fire('agent/status', { agent: a, status: 'idle' })
  }
  assert.equal(steered.length, 2, 'turn 1、2 各重试一次，turn 3 熔断')
})

test('熔断后冷却 10 个 turn，冷却耗尽才恢复', async () => {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent()

  // turn 1、2 连续被拦 -> 熔断，cooldown = COOLDOWN_TURNS(10)
  for (const turn of [1, 2]) {
    fire('session/event', session, { type: 'turn/start', data: { turn } })
    fire('agent/error', { agent: a, turn, step: 1, error: contentFilterError() })
    fire('agent/status', { agent: a, status: 'idle' })
  }
  assert.equal(steered.length, 2, 'turn 1、2 各重试一次')

  // 冷却期内再被拦：不注入（cooldown 由每个 turn/start 递减）
  let turn = 3
  for (let i = 0; i < 5; i += 1, turn += 1) {
    fire('session/event', session, { type: 'turn/start', data: { turn } })
    fire('agent/error', { agent: a, turn, step: 1, error: contentFilterError() })
    fire('agent/status', { agent: a, status: 'idle' })
  }
  assert.equal(steered.length, 2, '冷却期内不注入')

  // 继续消耗剩余冷却（turn 8..12，共 5 格），第 13 个 turn 应恢复
  for (let i = 0; i < 5; i += 1, turn += 1) {
    fire('session/event', session, { type: 'turn/start', data: { turn } })
  }
  fire('session/event', session, { type: 'turn/start', data: { turn } })
  fire('agent/error', { agent: a, turn, step: 1, error: contentFilterError() })
  fire('agent/status', { agent: a, status: 'idle' })
  assert.equal(steered.length, 3, '冷却耗尽后应恢复重试')
})

test('running 状态会丢弃陈旧的 pendingFilter', async () => {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent()

  fire('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  // 记了 error 但没等到 idle，就直接又开始跑了
  fire('agent/error', { agent: a, turn: 1, step: 1, error: contentFilterError() })
  fire('agent/status', { agent: a, status: 'running' })
  fire('agent/status', { agent: a, status: 'idle' })
  assert.equal(steered.length, 0, '旧记录应已被 running 丢弃')
})

test('session/disposed 清理后重新计数', async () => {
  const { steered, fire, agent: a, session } = await play()
  assert.equal(steered.length, 1)
  fire('session/disposed', session)
  fire('session/event', session, { type: 'turn/start', data: { turn: 9 } })
  fire('agent/error', { agent: a, turn: 9, step: 1, error: contentFilterError() })
  fire('agent/status', { agent: a, status: 'idle' })
  assert.equal(steered.length, 2)
})

test('空转分支不受影响（回归）', async () => {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent()

  fire('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  fire('session/event', session, {
    type: 'assistant/message',
    data: {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'reasoning', text: '想很久' }], source: { kind: 'model' } },
      stream: [],
    },
  })
  fire('agent/turn-stopping', { agent: a, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 1, '空转仍然照常续跑')
  assert.match(steered[0].content[0].text, /^请继续完成任务/)
})
