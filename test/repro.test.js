/**
 * 用真实会话里出现过的消息块形态（session-5a3a70d7 seq 239 / seq 637）钉住判定行为。
 * node --test test/repro.test.js
 *
 * 注意：B1 规则（只有 text 为空才续跑）下，seq239/seq637 这两次「把分析当正文吐出来」
 * 不再被拦截——这是用户 2026-11-27 明确选择的取舍，用例保留为行为快照。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const MODULE = new URL('../lib/index.js', import.meta.url)
let seq = 100
async function fresh() { seq += 1; return import(MODULE.href + '?r=' + seq) }

function makeCtx() {
  const handlers = new Map()
  const logs = []
  return {
    logs,
    ctx: {
      logger: { warn: (m) => logs.push(m), info: () => {} },
      on: (e, h) => { const l = handlers.get(e) ?? []; l.push(h); handlers.set(e, l) },
      effect: () => {},
    },
    fire: (e, ...a) => { for (const h of handlers.get(e) ?? []) h(...a) },
  }
}

function agent(effort) {
  const steered = []
  const session = {
    id: 'sess-5a3a70d7',
    header: { isSeeded: false },
    requestHeader: () => ({ config: { provider: 'tkapi-cn', model: 'deepseek-v4.1-flash-1017', reasoningEffort: effort } }),
  }
  return { agent: { id: 'sess-5a3a70d7', session, steer: (m) => steered.push(m) }, session, steered }
}

/** seq 239 的真实形态：有 reasoning 块但内容只有空格，text 3365 字，无 tool-call。 */
function seq239(turn) {
  return {
    type: 'assistant/message',
    data: {
      turn, step: 21,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: ' ' },
          { type: 'text', text: '<thinking>All source tasks that were used in 重新进设计 are STOP...（3365 字自述）' },
        ],
        source: { kind: 'model', provider: 'tkapi-cn', model: 'deepseek-v4.1-flash-1017' },
      },
      stream: [],
      usage: { inputTokens: 1878, outputTokens: 604 },
    },
  }
}

/** seq 637 的真实形态：完全没有 reasoning 块，text 25889 字，无 tool-call。 */
function seq637(turn) {
  return {
    type: 'assistant/message',
    data: {
      turn, step: 21,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '<analysis>让我按时间顺序梳理这次会话...（25889 字整场复盘）' },
        ],
        source: { kind: 'model', provider: 'tkapi-cn', model: 'deepseek-v4.1-flash-1017' },
      },
      stream: [],
      usage: { inputTokens: 72979, outputTokens: 328 },
    },
  }
}

/** 真实里唯一确认的空转形态：只吐思考、正文为空。 */
function reasoningOnly(turn) {
  return {
    type: 'assistant/message',
    data: {
      turn, step: 21,
      message: {
        role: 'assistant',
        content: [{ type: 'reasoning', text: '想了很多，但没写结论' }],
        source: { kind: 'model', provider: 'tkapi-cn', model: 'deepseek-v4.1-flash-1017' },
      },
      stream: [],
    },
  }
}

async function play(event) {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent('max')
  fire('session/event', session, { type: 'turn/start', data: { turn: 5 } })
  fire('session/event', session, event)
  fire('agent/turn-stopping', { agent: a, turn: 5, signal: { aborted: false } })
  return steered
}

test('seq 239（reasoning 空白 + 3365 字正文）-> B1 下不续跑', async () => {
  const steered = await play(seq239(5))
  assert.equal(steered.length, 0, '有正文即视为正常收尾')
})

test('seq 637（无 reasoning + 25889 字正文）-> B1 下不续跑', async () => {
  const steered = await play(seq637(5))
  assert.equal(steered.length, 0, '有正文即视为正常收尾')
})

test('只吐思考、正文为空 -> 续跑（B1 唯一命中形态之一）', async () => {
  const steered = await play(reasoningOnly(5))
  assert.equal(steered.length, 1, '应命中并续跑一次')
})

test('正常回答（reasoning+text 都有）-> 不打扰', async () => {
  const mod = await fresh()
  const { ctx, fire } = makeCtx()
  mod.apply(ctx)
  const { agent: a, session, steered } = agent('max')
  fire('session/event', session, { type: 'turn/start', data: { turn: 5 } })
  fire('session/event', session, {
    type: 'assistant/message',
    data: {
      turn: 5, step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '用户想知道 A，我先查 B。' },
          { type: 'text', text: '结论：A 是这样的。' },
        ],
        source: { kind: 'model' },
      },
      stream: [],
    },
  })
  fire('agent/turn-stopping', { agent: a, turn: 5, signal: { aborted: false } })
  assert.equal(steered.length, 0)
})
