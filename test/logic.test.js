/**
 * 判定逻辑自测：直接 import 插件模块，mock ctx 驱动 apply()。
 * 运行：node --test test/logic.test.js
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const MODULE = new URL('../lib/index.js', import.meta.url)

/** 每个测试用独立 query 打破模块缓存，避免状态串味。 */
let seq = 0
async function freshModule() {
  seq += 1
  return import(MODULE.href + '?t=' + seq)
}

/**
 * 最小 ctx mock：记录监听器与日志。
 */
function makeCtx() {
  const handlers = new Map()
  const logs = []
  const ctx = {
    logger: { warn: (msg) => logs.push(msg), info: () => {} },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    effect(fn) { fn() },
  }
  const fire = (event, ...args) => {
    for (const handler of handlers.get(event) ?? []) handler(...args)
  }
  return { ctx, fire, logs }
}

/**
 * 构造假 session + agent。
 * 真实 Agent 的 steer 在 agent 上，不在 inbox 上（inbox 只有 append/prepend/splice）。
 * @param {object} opts
 * @param {string} [opts.origin]
 * @param {string|undefined} [opts.effort]
 */
function makeAgent({ origin, effort } = {}) {
  const steered = []
  const session = {
    id: 'sess-1',
    header: origin === undefined ? { isSeeded: false } : { isSeeded: false, origin },
    requestHeader: () => (effort === undefined ? undefined : { config: { reasoningEffort: effort } }),
  }
  const agent = { id: 'sess-1', session, steer: (m) => steered.push(m) }
  return { agent, session, steered }
}

/** 构造 assistant/message 事件。 */
function assistantEvent(turn, reasoning, text, extra = {}) {
  const content = []
  if (reasoning !== null) content.push({ type: 'reasoning', text: reasoning })
  if (text !== null) content.push({ type: 'text', text })
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      message: { role: 'assistant', content, source: { kind: 'model' } },
      stream: [],
      ...extra,
    },
  }
}

function turnStart(turn) {
  return { type: 'turn/start', data: { turn } }
}

/**
 * 跑一次完整 turn：turn/start -> assistant/message -> turn-stopping。
 */
async function runTurn({ reasoning, text, turn = 1, origin, effort, extra, aborted = false, mod }) {
  const m = mod ?? await freshModule()
  const { ctx, fire, logs } = makeCtx()
  m.apply(ctx)
  const { agent, session, steered } = makeAgent({ origin, effort })
  fire('session/event', session, turnStart(turn))
  fire('session/event', session, assistantEvent(turn, reasoning, text, extra))
  fire('agent/turn-stopping', { agent, turn, signal: { aborted } })
  return { steered, logs, fire, session, agent }
}

test('reasoning 与 text 都有 -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: '想了想', text: '答案是 42', effort: 'max' })
  assert.equal(steered.length, 0)
})

test('只有 text 没有 reasoning -> 不干预（真实路由常态，旧版误判源）', async () => {
  const { steered } = await runTurn({ reasoning: null, text: '一大段正常回答', effort: 'max' })
  assert.equal(steered.length, 0)
})

test('只有 reasoning 没有 text -> 命中', async () => {
  const { steered } = await runTurn({ reasoning: '想了很久', text: null, effort: 'max' })
  assert.equal(steered.length, 1)
})

test('完全空响应 -> 命中', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null, effort: 'max' })
  assert.equal(steered.length, 1)
})

test('steering 消息带唯一 id 与 user source', async () => {
  const { steered } = await runTurn({ reasoning: '想了很久', text: null, effort: 'max' })
  assert.equal(steered.length, 1)
  assert.ok(typeof steered[0].id === 'string' && steered[0].id !== '')
  assert.equal(steered[0].role, 'user')
  assert.deepEqual(steered[0].source, { kind: 'user' })
  assert.equal(steered[0].content[0].type, 'text')
})

test('单轮最多续 1 次', async () => {
  const mod = await freshModule()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent, session, steered } = makeAgent({ effort: 'max' })
  fire('session/event', session, turnStart(1))
  fire('session/event', session, assistantEvent(1, '想了很久', null))
  fire('agent/turn-stopping', { agent, turn: 1, signal: { aborted: false } })
  fire('agent/turn-stopping', { agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 1)
})

test('reasoningEffort=off -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null, effort: 'off' })
  assert.equal(steered.length, 0)
})

test('无 requestHeader（effort 未设置）-> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null })
  assert.equal(steered.length, 0)
})

test('用户打断 signal.aborted -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null, effort: 'max', aborted: true })
  assert.equal(steered.length, 0)
})

test('子 agent -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null, origin: 'subagent', effort: 'max' })
  assert.equal(steered.length, 0)
})

test('消息带 interrupted -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: null, effort: 'max', extra: { interrupted: true } })
  assert.equal(steered.length, 0)
})

test('本 step 有 tool-call（concluded 路径）-> 不干预', async () => {
  const { steered } = await runTurn({
    reasoning: null,
    text: null,
    effort: 'max',
    extra: {
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '只有正文' },
          { type: 'tool-call', id: 'c1', name: 'x', arguments: '{}' },
        ],
        source: { kind: 'model' },
      },
    },
  })
  assert.equal(steered.length, 0)
})

test('空白字符不算内容 -> 命中', async () => {
  const { steered } = await runTurn({ reasoning: '   ', text: '\n\t  ', effort: 'max' })
  assert.equal(steered.length, 1)
})

test('上游错误文案 -> 不干预', async () => {
  const { steered } = await runTurn({ reasoning: null, text: '[上游错误] AI服务异常', effort: 'max' })
  assert.equal(steered.length, 0)
})

test('正文中间提到服务异常 -> 不干预（锚定开头，不误伤）', async () => {
  const { steered } = await runTurn({ reasoning: null, text: '排查结论：服务异常来自上游 502', effort: 'max' })
  assert.equal(steered.length, 0)
})

test('连续 2 个 turn 命中后冷却，第 3 个 turn 不干预', async () => {
  const mod = await freshModule()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent, session, steered } = makeAgent({ effort: 'max' })

  for (const turn of [1, 2, 3]) {
    fire('session/event', session, turnStart(turn))
    fire('session/event', session, assistantEvent(turn, '想了很久', null))
    fire('agent/turn-stopping', { agent, turn, signal: { aborted: false } })
  }
  // turn 1 和 turn 2 各续一次；turn 3 因熔断冷却不续
  assert.equal(steered.length, 2)
})

test('正常 turn 会把连续计数归零', async () => {
  const mod = await freshModule()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent, session, steered } = makeAgent({ effort: 'max' })

  const play = (turn, reasoning, text) => {
    fire('session/event', session, turnStart(turn))
    fire('session/event', session, assistantEvent(turn, reasoning, text))
    fire('agent/turn-stopping', { agent, turn, signal: { aborted: false } })
  }

  play(1, '想', null)          // 空转 -> 续
  play(2, '想', '正常')        // 正常 -> 连续归零
  play(3, '想', null)          // 空转 -> 续
  play(4, '想', '正常')
  play(5, '想', null)          // 空转 -> 续（未达熔断，因为中间被清零）
  assert.equal(steered.length, 3)
})

test('session/disposed 清理状态', async () => {
  const mod = await freshModule()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent, session, steered } = makeAgent({ effort: 'max' })
  fire('session/event', session, turnStart(1))
  fire('session/event', session, assistantEvent(1, '想了很久', null))
  fire('agent/turn-stopping', { agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 1)
  fire('session/disposed', session)
  // 释放后同 id 再触发应重新开始计数
  fire('session/event', session, turnStart(2))
  fire('session/event', session, assistantEvent(2, '想了很久', null))
  fire('agent/turn-stopping', { agent, turn: 2, signal: { aborted: false } })
  assert.equal(steered.length, 2)
})
