/**
 * dsh-auto-continue
 *
 * 在轮次即将关闭时判定「模型空转」，命中则用 steering 让模型再干一次。
 *
 * 判定规则：只有「可见正文为空」才算空转——纯思考不落结论，或彻底没输出。
 * 缺 reasoning 不算空转：很多路由本就不返回 reasoning。
 * 排除：用户打断 / 子 agent / effort=off 或未设置 / 本 step 有 tool-call / 超上限 / 上游错误文案。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'auto-continue'

const TRACE_FILE = join(tmpdir(), 'dsh-auto-continue.trace.log')
const DECISION_FILE = join(tmpdir(), 'dsh-auto-continue.decisions.jsonl')
const DECISION_MAX_BYTES = 2 * 1024 * 1024

/** 写文件追踪：Cordis logger 不落盘，用文件确认运行时轨迹。 */
function trace(msg) {
  try {
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} ${msg}\n`, 'utf8')
  } catch {
    // 追踪失败不影响功能
  }
}

/**
 * 判定记录：每次 turn-stopping 落一行 JSONL（含正文预览），
 * 供事后统计误判，例如 `jq -r .action` 分组计数、按 textPreview 挑样本。
 * 超过 2MB 轮转一份 .1，避免无限增长。
 */
function decide(record) {
  try {
    try {
      if (statSync(DECISION_FILE).size > DECISION_MAX_BYTES) {
        renameSync(DECISION_FILE, `${DECISION_FILE}.1`)
      }
    } catch {
      // 首次运行时文件还不存在
    }
    appendFileSync(DECISION_FILE, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // 记录失败不影响功能
  }
}

/** 拼接 assistant 的全部可见正文，用于整段判定（不截断）。 */
function visibleText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && !isBlank(block.text)) parts.push(block.text.trim())
  }
  return parts.join('\n').trim()
}

/** 取 assistant 正文前若干字，作为误判样本的判据。 */
function preview(message, limit = 80) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && !isBlank(block.text)) parts.push(block.text.trim())
  }
  return parts.join(' ⏎ ').replace(/\s+/g, ' ').slice(0, limit)
}

/**
 * 上游/网关失败落成的「伪正文」。
 *
 * 失败时 DSH 会把错误写进一条普通 assistant 文本（实例：「[上游错误] AI服务异常」），
 * 内容是纯错误、不是模型产出；对它续跑只会再打一次上游、再失败一次，
 * 一次故障被放大成两条错误气泡。所以这类文本一律视为「有输出、不可续跑」。
 *
 * 全部锚定在正文开头，避免正常长回答里偶尔提到「服务异常」被误伤。
 */
const UPSTREAM_ERROR_PATTERNS = [
  /^\[上游错误\]/,
  /^上游错误/,
  /^\[?AI\s*服务异常\]?$/,
  /^\[?服务异常\]?$/,
  /^\[?(?:upstream|gateway)\s+error\]?/i,
  /^\[?service\s+(?:is\s+)?unavailable\]?/i,
  /^\[?(?:error|错误)\]\s*[:：]/i,
]

function looksLikeUpstreamError(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed === '') return false
  return UPSTREAM_ERROR_PATTERNS.some(re => re.test(trimmed))
}

const MAX_PER_TURN = 1
const MAX_CONSECUTIVE_TURNS = 2
const COOLDOWN_TURNS = 10

const STEER_TEXT =
  '请继续完成任务。若任务已完成，请直接给出结论；不要只输出你自己的分析或思考过程。'

/** 内容审核拦截的续跑文案。用户定：两个字就够，别写长文案。 */
const FILTER_STEER_TEXT = '继续执行'

/**
 * 可续跑的失败类型白名单。
 *
 * 只接管 content_filter：它是「请求被上游审核掐断」，原样任务其实还该继续。
 * 其余错误各有归属，不能抢：
 * - 429 / RATE_LIMIT / QUOTA —— 额度问题，重试只会继续撞墙（用户会自己换模型）
 * - TIMEOUT / SERVER / NETWORK —— 归 dsh-llm-retry 的请求级重试
 * - MALFORMED_RESPONSE —— 同上，且重发同一请求可能再度畸变
 * - UNKNOWN / 其它 —— 原因不明，贸然续跑可能放大故障
 */
const RETRYABLE_FILTER_PATTERNS = [
  /finish_reason:\s*content_filter/i,
  /\bcontent_filter\b/i,
]

/**
 * SSE 帧 JSON 畸变的正文特征。
 *
 * 锚定 openai SDK 的原文案，并保留宽松兜底：某些网关会把 SDK 错误包一层再抛出，
 * 文案变成 `...: Error reading response: malformed server-sent event JSON.`，
 * 用 `includes` 语义（不加 `^`）才能覆盖。
 */
const MALFORMED_SSE_PATTERNS = [
  /malformed server-sent event JSON/i,
]

function isContentFilterError(error) {
  if (error === null || typeof error !== 'object') return false
  const message = typeof error.message === 'string' ? error.message : ''
  if (message === '') return false
  return RETRYABLE_FILTER_PATTERNS.some(re => re.test(message))
}

/**
 * Cloudflare 源站故障（origin_bad_gateway）的自动续跑上限。
 *
 * DSH 自带请求级重试（llm-retry）耗尽后整轮直接断掉。这类源站故障重发同一请求
 * 就能过，所以失败即续跑，不设延时：每次失败 → 等 agent idle → 立刻发「继续」。
 * 用户 2026-12-14 定：连续 3 次仍失败就标记失败、停止续跑。
 */
const CF_MAX_ATTEMPTS = 3
const CF_STEER_TEXT = '继续'

/**
 * 可自愈的 Cloudflare 源站故障 `error_name` 白名单。
 *
 * 两者都是「源站这次没答好」，重发同一请求就能过，且同属 `error_category: 'origin'`
 * + `retryable: true`，所以放在同一分支、共用同一份额度：
 *
 * - `origin_bad_gateway`（502）—— 源站回了 Cloudflare 无法解析的响应。
 * - `unknown_origin_error`（520）—— 源站回了空响应 / 畸形响应头。
 *   2026-12-14 实测：jarvis-gpt 520 报的就是这个，原先只认 502 的名字，导致漏接管。
 *
 * 不匹配 `ray_id` / `timestamp` / `instance`（每次都变），也不靠英文描述文案。
 */
const CLOUDFLARE_ORIGIN_ERROR_NAMES = ['origin_bad_gateway', 'unknown_origin_error']

/**
 * SSE 帧 JSON 畸变的自动续跑上限。
 *
 * 这是**代理层拆包**造成的畸变（openai SDK `core/streaming.js` 抛
 * `Error reading response: malformed server-sent event JSON.`），不是模型协议违规。
 * 重发同一请求会重新采样一条新流，大概率是干净的，所以值得重试；
 * 但畸形若来自固定坏包/坏网关，重试也救不回来，故上限只给 2 次。
 */
const SSE_MAX_ATTEMPTS = 2
const SSE_STEER_TEXT = '继续'

/**
 * 从错误正文里取出 Cloudflare 附带的 JSON 结构。
 *
 * DSH 把整个响应体拼进 message（`jarvis-gpt API error (502): 502 {...}`），
 * 所以按第一个 `{` 截断再解析；解析失败说明不是这个形态。
 */
function cloudflareBody(message) {
  const start = message.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(message.slice(start))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Cloudflare 源站故障的精确签名。
 *
 * 只判断「502」会把所有 502 都吞进来（普通网关错误、上游业务 502 都算），
 * 所以要求整组字段同时成立：Cloudflare 自己生成、源站类、可重试、且属于 jarvisai.to。
 * 不匹配 ray_id / timestamp / instance 这些每次都变的值。
 */
function isCloudflareOriginError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.code !== 'SERVER') return false
  const message = typeof error.message === 'string' ? error.message : ''
  if (message === '') return false
  const body = cloudflareBody(message)
  if (body === undefined) return false
  return body.cloudflare_error === true
    && CLOUDFLARE_ORIGIN_ERROR_NAMES.includes(body.error_name)
    && body.error_category === 'origin'
    && body.retryable === true
    && body.zone === 'jarvisai.to'
}

/**
 * SSE 帧 JSON 畸变。
 *
 * openai SDK 在 `core/streaming.js` 里对坏帧直接抛
 * `SyntaxError('Error reading response: malformed server-sent event JSON.')`；
 * 经 `classifyPiAiError` 后不命中 5xx / timeout / transport 任何规则，
 * 落成 `PI_AI_ERROR`，因此**不在** `dsh-llm-retry` 的默认重试集里，一次畸变整轮就断。
 *
 * 与 MALFORMED_RESPONSE 区分：那个是模型产出了协议违规内容，重发会再犯；
 * 这个是传输层帧被拆坏，重发是新的一条流，值得再试。
 */
function isMalformedSseError(error) {
  if (error === null || typeof error !== 'object') return false
  const message = typeof error.message === 'string' ? error.message : ''
  if (message === '') return false
  return MALFORMED_SSE_PATTERNS.some(re => re.test(message))
}

function isBlank(value) {
  return typeof value !== 'string' || value.replace(/[\s\u3000]/g, '') === ''
}

function summarize(message) {
  let reasoning = 0
  let text = 0
  let toolCalls = 0
  const content = Array.isArray(message?.content) ? message.content : []
  for (const block of content) {
    if (block?.type === 'reasoning') {
      if (!isBlank(block.text)) reasoning += block.text.trim().length
    } else if (block?.type === 'text') {
      if (!isBlank(block.text)) text += block.text.trim().length
    } else if (block?.type === 'tool-call') {
      toolCalls += 1
    }
  }
  return { reasoning, text, toolCalls }
}

function inspect(data) {
  if (data?.interrupted === true) return { hit: false, why: 'interrupted' }
  const stats = summarize(data?.message)
  if (stats.toolCalls > 0) return { hit: false, why: 'has-toolcall' }
  if (looksLikeUpstreamError(visibleText(data?.message))) {
    return { hit: false, why: 'upstream-error', reasoning: stats.reasoning, text: stats.text }
  }
  // 有可见正文 = 模型给了输出，正常收尾。reasoning 缺失不算空转：
  // 很多路由本就不返回 reasoning（实测 no-reasoning 判定 4/4 全误判）。
  if (stats.text > 0) return { hit: false, why: 'has-text', reasoning: stats.reasoning, text: stats.text }
  if (stats.reasoning > 0) return { hit: true, why: 'no-text', reasoning: stats.reasoning, text: stats.text }
  return { hit: true, why: 'empty', reasoning: stats.reasoning, text: stats.text }
}

export function apply(ctx) {
  const logger = ctx.logger ?? console
  trace('=== apply() 已执行 ===')

  /** @type {Map<string, {turn:number,retries:number,consecutive:number,cooldown:number,lastAssistant?:object,lastAssistantStep?:number,pendingFilter?:{turn:number,message:string},pendingCf?:{turn:number,attempt:number},cfAttempts:number,cfExhausted:boolean,pendingSse?:{turn:number,attempt:number},sseAttempts:number,sseExhausted:boolean}>} */
  const state = new Map()

  function stateOf(key) {
    let entry = state.get(key)
    if (entry === undefined) {
      entry = {
        turn: 0, retries: 0, consecutive: 0, cooldown: 0,
        pendingFilter: undefined, pendingCf: undefined, cfAttempts: 0, cfExhausted: false,
        pendingSse: undefined, sseAttempts: 0, sseExhausted: false,
      }
      state.set(key, entry)
    }
    return entry
  }

  function keyOf(session) {
    return session?.id
  }

  // 记录每个 turn 最后一条 assistant/message。
  ctx.on('session/event', (session, event) => {
    try {
      const key = keyOf(session)
      if (key === undefined) return
      if (event?.type === 'turn/start') {
        const entry = stateOf(key)
        entry.turn = event.data?.turn ?? entry.turn
        entry.retries = 0
        entry.lastAssistant = undefined
        // 冷却按 turn 递减：每个新 turn 消耗一格。放在这里而不是 idle 分支，
        // 否则冷却只在「又被拦一次」时才减，熔断后永远恢复不了。
        if (entry.cooldown > 0) entry.cooldown -= 1
        trace(`turn/start key=${key} turn=${entry.turn} cooldown=${entry.cooldown}`)
        return
      }
      // 正常收尾才重置失败计数；错误轮次不算恢复。
      if (event?.type === 'turn/end') {
        if (event.data?.reason?.kind === 'completed') {
          const entry = stateOf(key)
          if (entry.cfAttempts > 0 || entry.cfExhausted) {
            trace(`turn/end completed key=${key} 重置 cfAttempts ${entry.cfAttempts} -> 0，解除失败标记`)
            entry.cfAttempts = 0
            entry.cfExhausted = false
          }
          if (entry.sseAttempts > 0 || entry.sseExhausted) {
            trace(`turn/end completed key=${key} 重置 sseAttempts ${entry.sseAttempts} -> 0，解除失败标记`)
            entry.sseAttempts = 0
            entry.sseExhausted = false
          }
        }
        return
      }
      if (event?.type !== 'assistant/message') return
      const entry = stateOf(key)
      entry.lastAssistant = event.data
      entry.lastAssistantStep = event.data?.step
      trace(`assistant/message key=${key} turn=${event.data?.turn} step=${event.data?.step}`)
    } catch (error) {
      trace(`session/event 异常: ${error?.message ?? error}`)
    }
  })

  function currentEffort(session) {
    try {
      const effort = session?.requestHeader?.()?.config?.reasoningEffort
      return typeof effort === 'string' && effort !== '' ? effort : undefined
    } catch {
      return undefined
    }
  }

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const rec = {
      ts: new Date().toISOString(),
      turn,
      session: null,
      step: null,
      hit: null,
      why: null,
      reasoningLen: 0,
      textLen: 0,
      textPreview: '',
      retries: 0,
      consecutive: 0,
      action: 'error',
    }
    const done = (action, extra) => {
      rec.action = action
      if (extra !== undefined) Object.assign(rec, extra)
      decide(rec)
    }
    try {
      trace(`turn-stopping 触发 turn=${turn} aborted=${signal?.aborted}`)
      if (signal?.aborted) { trace('  跳过: 用户打断'); done('skip:aborted'); return }
      const session = agent?.session
      const key = keyOf(session)
      if (key === undefined) { trace('  跳过: 无 session key'); done('skip:no-session'); return }
      rec.session = key
      if (session.header?.origin === 'subagent') { trace('  跳过: 子 agent'); done('skip:subagent'); return }

      const effort = currentEffort(session)
      if (effort === undefined || effort === 'off') {
        trace(`  跳过: effort=${effort}`)
        done(`skip:effort-${effort ?? 'undefined'}`)
        return
      }

      const entry = stateOf(key)
      if (entry.turn !== turn) {
        entry.turn = turn
        entry.retries = 0
        entry.lastAssistant = undefined
        trace('  换 turn 重置 lastAssistant')
      }
      rec.retries = entry.retries
      rec.consecutive = entry.consecutive
      rec.step = entry.lastAssistantStep ?? null
      if (entry.cooldown > 0) {
        entry.cooldown -= 1
        trace(`  跳过: 冷却中 ${entry.cooldown}`)
        done(`skip:cooldown-${entry.cooldown}`)
        return
      }
      if (entry.retries >= MAX_PER_TURN) { trace('  跳过: 已达单轮上限'); done('skip:turn-cap'); return }

      const stats = summarize(entry.lastAssistant?.message)
      const verdict = inspect(entry.lastAssistant)
      trace(`  判定: ${JSON.stringify(verdict)} lastAssistantStep=${entry.lastAssistantStep}`)
      const observed = {
        hit: verdict.hit,
        why: verdict.why,
        reasoningLen: stats.reasoning,
        textLen: stats.text,
        textPreview: preview(entry.lastAssistant?.message),
      }
      if (!verdict.hit) { entry.consecutive = 0; done('no-action', observed); return }

      if (entry.consecutive >= MAX_CONSECUTIVE_TURNS) {
        entry.cooldown = COOLDOWN_TURNS
        entry.consecutive = 0
        logger.warn(`[auto-continue] 连续 ${MAX_CONSECUTIVE_TURNS} 个 turn 空转，冷却 ${COOLDOWN_TURNS} 个 turn`)
        trace(`  熔断: 冷却 ${COOLDOWN_TURNS}`)
        done('skip:circuit-breaker', observed)
        return
      }

      entry.retries += 1
      entry.consecutive += 1
      logger.warn(`[auto-continue] 自动续跑：session=${key} turn=${turn} reason=${verdict.why}`)
      trace(`  >>> 注入 steering id=auto-continue-${key}-${turn}-${entry.retries}`)

      agent.steer({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: STEER_TEXT }],
        source: { kind: 'user' },
      })
      done('injected', { ...observed, retries: entry.retries, consecutive: entry.consecutive })
    } catch (error) {
      trace(`turn-stopping 异常: ${error?.message ?? error}`)
      done(`error:${error?.message ?? error}`)
    }
  })

  /**
   * 上游审核拦截 → 自动重试。两段式，缺一不可：
   *
   * ① `agent/error` 只**记因**，不立刻 steer。
   *    content_filter 在 agent.ts 走 `catch` → `throwError()`（agent.ts:408-424），
   *    这条路径**不发** `agent/turn-stopping`，所以空转逻辑永远看不到它；
   *    但此刻 phase 仍是 running、`phase.abort.signal` 未 abort，
   *    `steer()` → `send(wakeup=true)` → `wakingAfterAbort=false`，
   *    进 `wakeDriver(false)` 时 `phase.kind==='maintenance'||wakeAfterAbort` 为假
   *    （agent.ts:242-244），**`wakeRequested` 不会被置位**；于是 `kick()` 的
   *    finally 里 `wakeRequested` 为假（agent.ts:284），driver 不重启，
   *    消息会烂在 inbox 里 —— 在这里 steer 是无效的。
   *
   * ② `agent/status` 变成 `idle` 时才 steer。
   *    那正是 `kick()` finally 里 `setPhase({kind:'idle'})` 之后（agent.ts:283），
   *    此时 `steer()` → `wakeDriver` 走 idle 分支**立即拉起新 driver**
   *    （agent.ts:246-256），消息被 `claim('next-turn')` 认领并开新 turn。
   *
   * 不做 effort 门禁：空转判定需要它（无 reasoning 时无意义），但
   * content_filter 是上游失败，与思考档位无关，门禁会误伤 effort=off 的用户。
   */
  ctx.on('agent/error', ({ agent, turn, error }) => {
    try {
      if (isCloudflareOriginError(error)) {
        const cfKey = keyOf(agent?.session)
        if (cfKey === undefined) return
        const cfEntry = stateOf(cfKey)
        // 已判定失败后不再续跑；等下一轮正常完成才解除（见 turn/end completed）。
        if (cfEntry.cfExhausted) {
          trace(`agent/error cloudflare key=${cfKey} 已标记失败，忽略`)
          return
        }
        cfEntry.cfAttempts += 1
        if (cfEntry.cfAttempts > CF_MAX_ATTEMPTS) {
          cfEntry.pendingCf = undefined
          cfEntry.cfExhausted = true
          logger.warn(`[auto-continue] Cloudflare 源站故障续跑 ${CF_MAX_ATTEMPTS} 次仍失败，已标记失败、停止续跑：session=${cfKey}`)
          trace(`  cloudflare 已达上限 ${CF_MAX_ATTEMPTS}，标记失败`)
          return
        }
        // 不设延时：等 agent/status=idle 立刻续跑。
        cfEntry.pendingCf = { turn, attempt: cfEntry.cfAttempts }
        trace(`agent/error cloudflare key=${cfKey} turn=${turn} attempt=${cfEntry.cfAttempts} 等 idle 立即续跑`)
        return
      }
      if (isMalformedSseError(error)) {
        const sseKey = keyOf(agent?.session)
        if (sseKey === undefined) return
        const sseEntry = stateOf(sseKey)
        if (sseEntry.sseExhausted) {
          trace(`agent/error malformed-sse key=${sseKey} 已标记失败，忽略`)
          return
        }
        sseEntry.sseAttempts += 1
        if (sseEntry.sseAttempts > SSE_MAX_ATTEMPTS) {
          sseEntry.pendingSse = undefined
          sseEntry.sseExhausted = true
          logger.warn(`[auto-continue] SSE 帧畸变续跑 ${SSE_MAX_ATTEMPTS} 次仍失败，已标记失败、停止续跑：session=${sseKey}`)
          trace(`  malformed-sse 已达上限 ${SSE_MAX_ATTEMPTS}，标记失败`)
          return
        }
        sseEntry.pendingSse = { turn, attempt: sseEntry.sseAttempts }
        trace(`agent/error malformed-sse key=${sseKey} turn=${turn} attempt=${sseEntry.sseAttempts} 等 idle 立即续跑`)
        return
      }
      if (!isContentFilterError(error)) return
      const key = keyOf(agent?.session)
      if (key === undefined) return
      const entry = stateOf(key)
      entry.pendingFilter = {
        turn,
        message: String(error?.message ?? '').slice(0, 120),
      }
      trace(`agent/error content_filter key=${key} turn=${turn} 已记录，等 idle 再续跑`)
    } catch (caught) {
      trace(`agent/error 记录异常: ${caught?.message ?? caught}`)
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const rec = {
      ts: new Date().toISOString(),
      turn: null,
      session: null,
      step: null,
      hit: null,
      why: 'content-filter',
      reasoningLen: 0,
      textLen: 0,
      textPreview: '',
      retries: 0,
      consecutive: 0,
      action: 'error',
    }
    const done = (action, extra) => {
      rec.action = action
      if (extra !== undefined) Object.assign(rec, extra)
      decide(rec)
    }
    try {
      const key = keyOf(agent?.session)
      if (key === undefined) { done('skip:no-session'); return }
      const entry = stateOf(key)

      // 非 idle：新一轮已经开始跑，旧的拦截记录作废（避免下次 idle 时补跑陈旧的）。
      if (status !== 'idle') {
        if (entry.pendingFilter !== undefined) {
          trace(`agent/status=${status} 丢弃旧 pendingFilter key=${key}`)
          entry.pendingFilter = undefined
        }
        if (entry.pendingSse !== undefined) {
          trace(`agent/status=${status} 丢弃旧 pendingSse key=${key}`)
          entry.pendingSse = undefined
        }
        return
      }

      // Cloudflare 源站故障：等 kick() finally 置 idle 后立刻 steer。
      const pendingCf = entry.pendingCf
      if (pendingCf !== undefined) {
        entry.pendingCf = undefined
        if (agent?.session?.header?.origin === 'subagent') {
          done('skip:subagent')
        } else if (agent?.inbox?.hasPending === true) {
          trace('  cloudflare 续跑取消：用户已介入')
          done('skip:inbox-pending')
        } else {
          agent.steer({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: CF_STEER_TEXT }],
            source: { kind: 'user' },
          })
          logger.warn(`[auto-continue] Cloudflare 源站故障续跑已发送（第 ${pendingCf.attempt}/${CF_MAX_ATTEMPTS} 次）：session=${key}`)
          trace(`  >>> 注入 cloudflare 续跑 steering attempt=${pendingCf.attempt}`)
          rec.why = 'cloudflare-origin'
          done('injected', { turn: pendingCf.turn, session: key, textPreview: 'cloudflare origin error' })
        }
        return
      }

      // SSE 帧畸变：同样等 idle 后立刻续跑，额度独立于 Cloudflare。
      const pendingSse = entry.pendingSse
      if (pendingSse !== undefined) {
        entry.pendingSse = undefined
        if (agent?.session?.header?.origin === 'subagent') {
          done('skip:subagent')
        } else if (agent?.inbox?.hasPending === true) {
          trace('  malformed-sse 续跑取消：用户已介入')
          done('skip:inbox-pending')
        } else {
          agent.steer({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: SSE_STEER_TEXT }],
            source: { kind: 'user' },
          })
          logger.warn(`[auto-continue] SSE 帧畸变续跑已发送（第 ${pendingSse.attempt}/${SSE_MAX_ATTEMPTS} 次）：session=${key}`)
          trace(`  >>> 注入 malformed-sse 续跑 steering attempt=${pendingSse.attempt}`)
          rec.why = 'malformed-sse'
          done('injected', { turn: pendingSse.turn, session: key, textPreview: 'malformed server-sent event JSON' })
        }
        return
      }

      const pending = entry.pendingFilter
      if (pending === undefined) { done('skip:no-pending-filter'); return }
      entry.pendingFilter = undefined
      rec.session = key
      rec.turn = pending.turn
      rec.textPreview = pending.message

      if (agent?.session?.header?.origin === 'subagent') { done('skip:subagent'); return }
      // 用户在报错后已经自己发了消息（inbox 有待处理），不要插队重复续跑。
      if (agent?.inbox?.hasPending === true) { done('skip:inbox-pending'); return }

      if (entry.cooldown > 0) {
        done(`skip:cooldown-${entry.cooldown}`)
        return
      }
      if (entry.retries >= MAX_PER_TURN) { done('skip:turn-cap'); return }
      if (entry.consecutive >= MAX_CONSECUTIVE_TURNS) {
        entry.cooldown = COOLDOWN_TURNS
        entry.consecutive = 0
        logger.warn(`[auto-continue] 连续 ${MAX_CONSECUTIVE_TURNS} 次被审核拦截，冷却 ${COOLDOWN_TURNS} 个 turn`)
        trace(`  熔断(content-filter): 冷却 ${COOLDOWN_TURNS}`)
        done('skip:circuit-breaker')
        return
      }

      entry.retries += 1
      entry.consecutive += 1
      logger.warn(`[auto-continue] 审核拦截后自动重试：session=${key} turn=${pending.turn}`)
      trace('  >>> 注入 content-filter steering（idle 后）')

      agent.steer({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: FILTER_STEER_TEXT }],
        source: { kind: 'user' },
      })
      done('injected', { retries: entry.retries, consecutive: entry.consecutive })
    } catch (caught) {
      trace(`agent/status 异常: ${caught?.message ?? caught}`)
      done(`error:${caught?.message ?? caught}`)
    }
  })

  ctx.on('session/disposed', (session) => {
    const key = keyOf(session)
    if (key === undefined) return
    state.delete(key)
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => state.clear(), 'auto-continue: clear per-session state')
  }
}
