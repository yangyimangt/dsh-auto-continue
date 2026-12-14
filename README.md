# dsh-auto-continue

DSH 插件：当模型「空转」结束一个 turn 时，自动 steering 让模型再干一次。

## 解决什么问题

reasoning 模型偶尔会在**没有产出有效回答**的情况下正常结束 turn。此时 DSH 认为这一轮
已完成（`finish.kind = 'stop'`），不会重试，用户必须手动发「继续」。

本插件在 `agent/turn-stopping` 事件里判定这种空转，命中则调用 `agent.steer()`
塞入一条 steering 消息，loop 会重读 inbox 并继续跑一步。

## 判定规则

**正常结束 = 有可见正文（text）。只看 text，不看 reasoning。**

| reasoning | text | 判定 |
|---|---|---|
| 有 | 有 | 正常，不干预 |
| 无 | 有 | 正常，不干预 |
| 有 | 空 | 空转 → 续跑 |
| 无 | 空 | 空转 → 续跑 |

### 为什么不再把 reasoning 缺失当异常

早期版本要求「reasoning 与 text 都有」，缺一即续跑。实测（2026-11-27，trace 全量样本）：
`no-reasoning` 分支命中 4 次、**全是误判**——很多路由本来就不返回 reasoning，
正常回答因此被反复续跑。改为只看 text 后，这 4 次误判全部消失。

代价：模型把分析当正文吐出来（如正文以 `<analysis>` 开头、整段复盘）不再被拦截，
需要靠 `decisions.jsonl` 事后判断是否要补规则。

### 上游错误拦截

失败时 DSH 会把错误写进一条普通 assistant 文本（如 `[上游错误] AI服务异常`）。
这类「伪正文」不是模型产出，对它续跑只会再失败一次，把一次故障放大成两条错误气泡。
`looksLikeUpstreamError()` 用锚定正文开头的正则识别（`[上游错误]`、`服务异常`、
`Upstream/Gateway error`、`Service Unavailable`、`Error:` 等），命中即不干预。
锚定开头是关键：正文中间提到「服务异常」的正常回答不会误伤。

**tool-call 次数不作为判定条件。** 能走到 `turn-stopping` 时本就几乎只有 0 工具调用的情况。

### 为什么不是「看有没有工具调用」

`0 tool-call` 是所有正常对话的默认形态（回答问题、汇报结论、反问确认都不调工具）。
用它当判据会把每一条正常回答都判成异常。而「reasoning 或 text 缺失」是真正的结构异常信号。

## 排除条件

命中任一则完全跳过，不干预：

1. **用户中途打断** — `signal.aborted`，或消息带 `interrupted: true`
2. **子 agent** — `session.header.origin === 'subagent'`
3. **思考已关闭** — `reasoningEffort` 为 `off` 或未设置（否则正常回答全是 R=0，会全量误判）
4. **本 step 有 tool-call** — 这是 `concludesTurn` 路径（plan-mode 评审被取消、subagent
   结构化输出提交），由工具主动结束，不归本插件管
5. **已达重试上限**

## 上游审核拦截（content_filter）自动重试

除了「空转」，本插件还接管**上游内容审核拦截**：`Provider finish_reason: content_filter`。
这类失败会让整轮直接报错、任务断在半路，典型场景是操作代理/翻墙类软件时被上游审核掐断。

### 为什么空转逻辑看不到它

content_filter 在 `agent.ts` 里走 `catch` → `throwError()`（`agent.ts:408-424`），
这条路径**不发 `agent/turn-stopping`**，只 append 一条
`turn/end{reason:{kind:'error'}}`。空转那套逻辑挂在 turn-stopping 上，所以永远收不到。

### 为什么是两段式（error 记因 → idle 执行）

**在 `agent/error` 里直接 `steer()` 是无效的。** `throwError()` 同步派发 `agent/error` 时，
phase 仍是 `running`、`signal` 未 abort，于是：

```
steer() → send(wakeup=true) → wakingAfterAbort=false
        → wakeDriver(false)：phase.kind==='maintenance'||wakeAfterAbort 为假
        → wakeRequested 不置位            （agent.ts:242-244）
        → kick() finally 判 wakeRequested 为假，driver 不重启（agent.ts:284）
        → 消息烂在 inbox
```

**必须等 `agent/status` 变成 `idle`**（那正是 `kick()` finally 里 `setPhase({kind:'idle'})`
之后，`agent.ts:283`），此时 `steer()` → `wakeDriver` 走 idle 分支**立即拉起新 driver**
（`agent.ts:246-256`），消息被 `claim('next-turn')` 认领并开新 turn。

### 只接管 content_filter，不接管其它错误

| 错误 | 谁处理 |
|---|---|
| `content_filter` | **本插件**（任务还该继续，只是表述被拦） |
| Cloudflare `origin_bad_gateway` / `unknown_origin_error` | **本插件**（见下一节，失败即重试，最多 3 次） |
| `malformed server-sent event JSON` | **本插件**（SSE 帧畸变，最多 2 次，额度独立） |
| 429 / RATE_LIMIT / QUOTA | 不接管。额度问题重试只会继续撞墙，用户自己换模型 |
| TIMEOUT / SERVER / NETWORK | `dsh-llm-retry` 的请求级重试 |
| MALFORMED_RESPONSE | 不接管。重发同一请求可能再度畸变 |
| UNKNOWN / 其它 | 不接管。原因不明，贸然续跑会放大故障 |

> 上表的 `SERVER` 是泛指；`origin_bad_gateway` 虽然 `code` 也是 `SERVER`，但它是可自愈的
> 源站故障，单独走下一节的逻辑，不归 `dsh-llm-retry` 管。

### 重试文案要求「换表达」而非「继续」

审核是**流式生成中途**掐断的，同一请求原样重发大概率被同一段内容再拦一次。
所以 steering 文案要求模型换措辞/拆小步/换命令写法绕开触发点，而不是简单「继续」。

### 不做 effort 门禁

空转判定需要 effort（无 reasoning 时无意义），但 content_filter 是上游失败、与思考档位无关。
若沿用 effort 门禁，`effort=off` 的用户会永远得不到重试。

### 用户已介入时不插队

若报错后用户自己发了消息（`agent.inbox.hasPending`），不再注入，避免打断用户意图。

## 上限与熔断

| 参数 | 值 | 含义 |
|---|---|---|
| `MAX_PER_TURN` | 1 | 单个 turn 最多自动续跑 1 次 |
| `MAX_CONSECUTIVE_TURNS` | 2 | 连续 2 个 turn 命中后熔断（空转与 content_filter 共用） |
| `COOLDOWN_TURNS` | 10 | 熔断后冷却 10 个 turn 再允许 |
| `CF_MAX_ATTEMPTS` | 3 | Cloudflare 源站故障最多续跑 3 次 |
| `SSE_MAX_ATTEMPTS` | 2 | SSE 帧畸变最多续跑 2 次（额度独立） |

任何一次正常 turn 都会把连续计数归零。冷却期间不干预，也不消耗重试额度。
冷却按 `turn/start` 逐 turn 递减——放在别处会导致熔断后永远恢复不了（自测里踩到过）。

## Cloudflare 源站故障（origin 类错误）自动续跑

针对 `jarvisai.to` 这类 Cloudflare 前面的中转站：源站过载时会返回 502/520，报错里带一段
Cloudflare 自己生成的 JSON（`error_category: origin`、`retryable: true`）。
这种故障通常几十秒内自愈，重发同一请求就能过，但 DSH 自带请求级重试耗尽后整轮就断在半路。

### 只认这一种异常，不是「所有 5xx」

判定要求**整组字段同时成立**，缺一不可：

| 字段 | 要求值 |
|---|---|
| `error.code` | `SERVER` |
| `cloudflare_error` | `true` |
| `error_name` | `origin_bad_gateway`（502）**或** `unknown_origin_error`（520） |
| `error_category` | `origin` |
| `retryable` | `true` |
| `zone` | `jarvisai.to` |

不匹配 `ray_id` / `timestamp` / `instance`（每次都变），也不靠英文描述文案。
普通 502（`502 Bad Gateway` 纯文本、业务侧 502、其它 Cloudflare 错误码）一律不接管。

**为什么加 `unknown_origin_error`**：2026-12-14 实测 jarvis-gpt 返回 520，其余 5 个字段
全部符合，只有 `error_name` 是 `unknown_origin_error` 而非 `origin_bad_gateway`，
导致漏接管、用户被迫手发「继续」。两者同属源站类可重试故障，共用同一份额度。

### 失败即续跑，三次即标记失败

| 第几次失败 | 动作 |
|---|---|
| 1 | 等 `agent/status=idle` → 立刻 steer「继续」 |
| 2 | 同上 |
| 3 | 同上 |
| 4+ | 标记失败（`cfExhausted`），写一条 warn 日志，不再续跑 |

**不设任何定时器，也不读 `retry_after`。** 上游写 60 秒也不等——失败就重试，重试还失败就再重试，
连续 3 次仍失败就停手。纯事件驱动（`agent/error` → `agent/status=idle`），进程退出不会丢待办。

任一轮正常 `turn/end{reason:{kind:'completed'}}` 会把计数归零并解除失败标记，之后重新获得 3 次额度。

### 注入前的现场校验

steer 前检查现场，任一不满足就跳过，不插队：

- 用户已经自己发了消息（`agent.inbox.hasPending`）
- 是子 agent

## SSE 帧 JSON 畸变自动续跑

`Error reading response: malformed server-sent event JSON.` 由 openai SDK
（`node_modules/openai/core/streaming.js`）在解析坏帧时抛出。它经 `classifyPiAiError`
后不命中 5xx / timeout / transport 任何规则，落成 `PI_AI_ERROR`，
因此**不在** `dsh-llm-retry` 的默认重试集里——一次畸变整轮直接断。

### 为什么这个该重试，而 MALFORMED_RESPONSE 不该

| 错误 | 成因 | 重发有用吗 | 谁管 |
|---|---|---|---|
| `malformed server-sent event JSON` | 代理层把 SSE 帧拆坏 | **有用**，新请求是一条新流 | 本插件（上限 2 次） |
| `MALFORMED_RESPONSE` | 模型产出协议违规内容 | 没用，会再犯 | 不接管 |

前者是传输层偶发，后者是采样结果本身有问题。混为一谈会白白重试。

### 独立额度

| 参数 | 值 |
|---|---|
| `SSE_MAX_ATTEMPTS` | 2 |
| 计数 | 独立于 Cloudflare（`sseAttempts` / `sseExhausted`） |

Cloudflare 的 3 次用完不影响 SSE 分支，反之亦然；两者都靠 `turn/end completed` 解除。
上限比 Cloudflare 低，因为畸变若来自固定坏网关，重试救不回来，2 次足够区分偶发与持续。

## 安装

以 bundle 形式装进 profile：`package.json` 的 `dsh.profile.bundles` 里有 `dsh-auto-continue`，
依赖项用 `link:` 指向本仓库，patch 由包内 `cordis.patch.yml` 提供：

```yaml
- insert:
    - id: auto-continue
      name: 'dsh-auto-continue'
```

**改完代码需要重启 DSH 才生效**（`requiresRestart: true`，实测文件改动不会热加载）。

## 校验

```sh
cd E:/IdeaCode/deepseekherness/dsh-auto-continue
node --check lib/index.js
node --test test/logic.test.js           # 18 项判定/状态机测试
node --test test/repro.test.js           # 4 项真实形态快照
node --test test/content-filter.test.js  # 17 项 content_filter 分支
node --test test/cloudflare-502.test.js  # 11 项 Cloudflare 502 分支
node --test test/cloudflare-520.test.js  # 11 项 520 接管 + SSE 畸变分支
node verify.mjs                          # 15 项行为矩阵（从 bundle 安装路径导入）
```

`test/repro.test.js` 用 session-5a3a70d7 里 seq 239 与 seq 637 的真实消息块形态做行为快照。

`verify.mjs` 走 `require.resolve('dsh-auto-continue')`，也就是 DSH 解析 bundle 时用的同一条
路径，用来确认「包确实装好了、模块能被执行」，而不只是源文件语法正确。

## 日志

落盘到系统临时目录，供事后统计与误判回溯：

| 文件 | 内容 |
|---|---|
| `%TEMP%\dsh-auto-continue.trace.log` | 逐事件运行轨迹（含跳过的原因） |
| `%TEMP%\dsh-auto-continue.decisions.jsonl` | 每次 `turn-stopping` 一行判定记录，超 2MB 轮转 `.1` |

判定记录字段：`ts / turn / session / step / hit / why / reasoningLen / textLen / textPreview / retries / consecutive / action`。

`action` 取值：`injected`｜`no-action`｜`skip:aborted|subagent|effort-xxx|cooldown-N|turn-cap|circuit-breaker|no-pending-filter|no-session|inbox-pending|not-content-filter`｜`error:xxx`。
`why` 取值：`has-text`（正常）｜`no-text`｜`empty`｜`upstream-error`｜`has-toolcall`｜`interrupted`｜`content-filter`｜`cloudflare-origin`｜`malformed-sse`。

查误判样本：

```powershell
$d = "$env:TEMP\dsh-auto-continue.decisions.jsonl"
Get-Content $d | ConvertFrom-Json | Group-Object action | Select Count,Name
Get-Content $d | ConvertFrom-Json | ? action -eq 'injected' | Select ts,turn,why,textLen,textPreview | ft
```

## 副作用

- steering 消息是**真实 user 消息**，会永久留在会话历史里。文案已写得中性简短。
- 每次续跑 = 一次完整模型请求，计入 token 成本。
- 误判代价：模型某轮只输出思考、没给正文时会多跑 1 次请求。有上限兜底。

## 已知限制

- 空转逻辑只管 `turn-stopping` 这个时点，即「轮次即将关闭」。管不到「调了工具但任务没做完」的情况。
- content_filter 重试只管 `agent/error` → `agent/status=idle` 这条路径；若上游连续拦截同一段内容，
  重试仍会失败（文案只能提示模型换表达，无法保证一定过审），连续 2 次后熔断冷却。
- 不改 `reasoningEffort`，不改任何 DSH 内置包。
- Cloudflare 源站故障分支最多续跑 3 次，不读上游 `retry_after`、不设延时；
  3 次都失败后标记 `cfExhausted` 停手，需要用户手动发「继续」或换模型。
- 标记失败后不是永久的：任一轮正常完成会解除，之后重新获得 3 次额度。
- SSE 帧畸变分支上限 2 次，同样不设延时。若畸变来自固定坏网关（每次都坏），
  2 次后即停手，此时应换路由而不是继续重试。
- 只管 `agent/error` 路径的失败。**工具层失败不接管**：工具超时
  （`tool call timed out after Nms`）、参数校验失败（`invalid justification`）、
  子 agent 路由限制等，都以工具结果形式返回给模型，不会触发 `agent/error`，
  本插件没有切入点。
- 不与 `dsh-llm-retry` 冲突：那个处理请求级失败（`TIMEOUT`/`SERVER`/`RATE_LIMIT`），
  本插件处理「请求成功但产出无效」与「内容审核拦截」。
