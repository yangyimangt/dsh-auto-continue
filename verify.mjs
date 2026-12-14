/**
 * 在线实证：用当前 profile 的私有点，直接在当前进程外模拟 DSH 的
 * turn-stopping 调用序列，验证插件真的会注入 steering。
 *
 * 与逻辑测试的区别：这里从 node_modules 的真实安装位置（bundle 解析后的
 * 路径）导入，验证的是「bundle 装好了、模块能被执行」这一段。
 *
 * 运行：node verify.mjs
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

/** 从 profile 的 node_modules 解析 —— 与 DSH 的 bundle 解析同一条路径。 */
let entry
try {
  entry = require.resolve('dsh-auto-continue', {
    paths: [resolve(here, '..', '..')],
  })
} catch {
  entry = resolve(here, 'lib', 'index.js')
}

console.log('=== 1. 解析到的模块 ===')
console.log(entry)

const mod = await import(pathToFileURL(entry).href)
console.log('\n=== 2. 模块导出 ===')
console.log('name   =', mod.name)
console.log('apply  =', typeof mod.apply)

if (typeof mod.apply !== 'function') {
  console.error('\n❌ apply 不是函数，插件无法加载')
  process.exit(1)
}

function makeCtx() {
  const handlers = new Map()
  const logs = []
  return {
    logs,
    ctx: {
      logger: { warn: (m) => logs.push(String(m)), info: () => {} },
      on: (e, h) => { const l = handlers.get(e) ?? []; l.push(h); handlers.set(e, l) },
      effect: () => {},
    },
    fire: (e, ...a) => { for (const h of handlers.get(e) ?? []) h(...a) },
    handlers,
  }
}

function makeAgent(effort, origin) {
  const steered = []
  const session = {
    id: 'verify-session',
    header: origin === undefined ? { isSeeded: false } : { isSeeded: false, origin },
    requestHeader: () => (effort === undefined ? undefined : { config: { reasoningEffort: effort } }),
  }
  return {
    agent: { id: 'verify-session', session, steer: (m) => steered.push(m) },
    session,
    steered,
  }
}

function assistantEvent(turn, reasoning, text) {
  const content = []
  if (reasoning !== null) content.push({ type: 'reasoning', text: reasoning })
  if (text !== null) content.push({ type: 'text', text })
  return {
    type: 'assistant/message',
    data: { turn, step: 1, message: { role: 'assistant', content, source: { kind: 'model' } }, stream: [] },
  }
}

/** 跑一轮，返回是否注入 steering。 */
async function trial({ reasoning, text, effort = 'max', origin, aborted = false }) {
  const { ctx, fire, handlers } = makeCtx()
  mod.apply(ctx)
  if (!handlers.get('agent/turn-stopping')) throw new Error('未注册 agent/turn-stopping')
  // NO_HEADER 哨兵：显式表达「requestHeader 返回 undefined」，
  // 因为解构默认值会把 effort: undefined 重新变成 'max'。
  const { agent, session, steered } = makeAgent(effort === 'NO_HEADER' ? undefined : effort, origin)
  fire('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  fire('session/event', session, assistantEvent(1, reasoning, text))
  fire('agent/turn-stopping', { agent, turn: 1, signal: { aborted } })
  return steered.length
}

console.log('\n=== 3. 行为矩阵 ===')
const cases = [
  { label: '正常（R+T 都有）', args: { reasoning: '想了', text: '答了' }, expect: 0 },
  { label: '只有 text、无 reasoning（常见）', args: { reasoning: null, text: '长正文回答' }, expect: 0 },
  { label: '只有 text、reasoning 空白', args: { reasoning: ' ', text: '长正文回答' }, expect: 0 },
  { label: '缺 text（seq637 形态）', args: { reasoning: '整场复盘', text: null }, expect: 1 },
  { label: '全空', args: { reasoning: null, text: null }, expect: 1 },
  { label: '只有空白', args: { reasoning: '  ', text: ' \n ' }, expect: 1 },
  { label: 'effort=off', args: { reasoning: null, text: '', effort: 'off' }, expect: 0 },
  { label: '无 requestHeader', args: { reasoning: null, text: '', effort: 'NO_HEADER' }, expect: 0 },
  { label: '用户打断', args: { reasoning: null, text: null, aborted: true }, expect: 0 },
  { label: '子 agent', args: { reasoning: null, text: null, origin: 'subagent' }, expect: 0 },
  // 上游错误拦截：错误文案是「伪正文」，续跑只会再失败一次
  { label: '上游错误 [上游错误] AI服务异常', args: { reasoning: null, text: '[上游错误] AI服务异常' }, expect: 0 },
  { label: '上游错误 服务异常', args: { reasoning: null, text: ' 服务异常 ' }, expect: 0 },
  { label: '上游错误 上游错误：502', args: { reasoning: null, text: '上游错误：502 Bad Gateway' }, expect: 0 },
  { label: '上游错误 Gateway error', args: { reasoning: null, text: '[Gateway Error] upstream timeout' }, expect: 0 },
  // 锚定开头：正文中间提到「服务异常」不拦截
  { label: '正文中间提服务异常（不拦）', args: { reasoning: null, text: '排查结论：服务异常来自上游 502' }, expect: 0 },
]

let failed = 0
for (const c of cases) {
  const got = await trial(c.args)
  const ok = got === c.expect
  if (!ok) failed += 1
  console.log(`${ok ? '✅' : '❌'} ${c.label.padEnd(34)} 注入=${got} 期望=${c.expect}`)
}

console.log('\n=== 4. 结论 ===')
if (failed === 0) {
  console.log('✅ 全部通过：bundle 已正确安装，插件逻辑在真实解析路径下生效。')
  process.exit(0)
} else {
  console.error(`❌ ${failed} 项不符合预期`)
  process.exit(1)
}
