# Agent Note: Codex Aeon 移植吸收 Magpie 插件的实测行为

Status: implemented

## Problem

copilot-api 的 Aeon 是 Magpie codex-aeon 插件的早期移植子集。真机行为
对上之后有几处不是"少个功能"的缺口，而是现版会**静默做错**：

- 客户端工具与云端内置工具同名时（如 `exec_command`、`apply_patch`、
  `functions` 命名空间），云沙箱同名内置工具遮蔽客户端工具，只会以
  "No execution environment" 失败，整轮看起来像模型不会用工具。
- RPC 层在 HTTP 200 + `{code, message}` 时抛裸 `Error`，状态全丢；
  停靠工具调用过期走 `RespondServerRequest` 的 404 回退永远触发不了
  （回退分支按 `HTTPError` 状态判断），过期结果会被当成硬错误。
- `tool_choice: "none"` 仍把工具全量递给上游；`reasoning.effort:
  "ultra"` 被原样发出（上游档位词表里没有 `ultra`，Codex 客户端的
  `ultra` 对应上游 `max`）；系统默认速度档（含 ultrafast 目录判定）
  在 Aeon 路径完全不生效，与 `/responses` 路径不一致。
- Attach 流在推理阶段被上游掐断（EOF、零输出）时回一个空的已完成
  回答；只有 `itemCompleted` 没有 delta 时正文整段丢失。
- `previous_response_id` 链式请求一律回落 `/responses`，Aeon 对
  Crush 这类链式客户端等于没开。

## Decision

以 `C:\Users\meimingqi222\Downloads\magpie plugins` 的
`lib/aeon-client.mjs` / `lib/translator.mjs` / `lib/constants.mjs`
（D:\code\magpie 主仓没有 Aeon 实现，只有 Codex 请求归一化的权威版
`internal/provider/codex_request.go`，两边互相印证）为准，移植：

- `rpc.ts`：`AeonRpcError`（继承 `HTTPError`）统一载体——gRPC code
  （数字与命名）映射回 HTTP 状态、通知内嵌的 OpenAI 错误信封解包
  （保 status/type/code/param）、`codexErrorInfo` 提取与
  context-window-exceeded 判定、Retry-After 透传；账号 id 与 FedRAMP
  标记从 access token 的 JWT claim 取（`sanitize` 后回落存储值）；
  Attach 校验 `application/x-ndjson`，NDJSON 行上限 32MiB，abort 时
  显式 cancel reader。
- `turn.ts`：云内置同名工具与 `functions`/`collaboration` 命名空间
  在 Prewarm 前别名 `local__*` 并在基指令里写明路由，工具调用回来按
  线名映射回客户端名/命名空间（custom 工具的 `{input}` 参数成形、
  `callId` 清洗）；命名空间工具保持分组下发；`tool_choice: none`
  不下发任何动态工具，`required`/指定工具写进基指令提示；
  effort 走别名折叠（`ultra`/`persistent`→`max`、`extended`→`high`
  等）+ `clampEffortForModel`，与路由层同一套；service tier 走
  `resolveCodexRequestServiceTier`（payload > `X-Codex-Service-Tier`
  头 > 系统默认）再映射到 ASB 词表；工具输出 80K 头尾截断且剥掉
  内嵌 data-URI 图片；Prewarm 403 时去掉 sandbox/approval 覆盖重试
  一次并记住该 principal；复用线程前先 `Resume`（best-effort）。
- 流处理：`itemReasoningTextDelta`、`turnStarted` 锚定 turnId、
  `itemCompleted` 按已发增量对账补齐、错误通知按 turnId 过滤且
  `TURN_STATUS_FAILED`/`codexErrorInfo` 成错、续跑工具轮丢弃陈旧
  usage 重放、停靠时无 usage 时合成估算 usage；EOF 时零输出重
  Attach 一次，已有最终输出但无 `turnCompleted` 按完成处理，否则
  502，不再回空答案。
- 停靠续轮的判定先于配置指纹：客户端第二轮常省略第一轮的
  `tool_choice`，若指纹不匹配就新开线程重放，模型会无视 transcript
  里的工具结果重新调用——CCS 真机复现过（`dc5a9076` 修）。续轮仍
  要求历史前缀哈希对齐；漂移时落盘保留线程 Prewarm 时的指纹，
  不要把续轮的新配置写成线程指纹。
- `previous_response_id`：响应 id 仍是稳定的 `resp_<threadId>`
  （线程键的一部分，不要改成每轮唯一）；`shouldUseAeon` 认本连接
  已登记的链，`planAeonChainedTurn` 把 delta 直接落到云线程。
  链式轮的前缀本机从未见过，所以落盘状态的 `historyHash` 是
  `null`、只记 `historyLength`——之后的全量历史请求无法证明前缀，
  必然新开线程重放，这是故意的，**不要**为省一次重放把 hash
  猜回来。

## Alternatives considered

**预热线程池（standby pool）。** 插件有按 principal/model/tier 隔离
的空闲预热池，但 `canStandby` 只对无工具无基指令的请求生效，
copilot-api 的 Aeon 请求几乎总带工具，收益接近零而生命周期风险高，
不移植。

**链式轮也存完整历史以便后续增量复用。** 要在内存里留 500 个线程
的全部历史 parts 才能重算 hash；链式客户端本来就一直发 delta，
全量客户端在 hash 为 null 时新开线程重放一次即可，可接受。

**中途 context 超限自动换新线程重放。** 中途错误时流已经发给
客户端（`message_start` 已出），无法无痕重试；现状是抛带状态的
错误（普通 400 而非泛化 500）让客户端压缩后自重试，新线程重放
在那一轮自然发生。

## Consequences

Aeon 与插件在真机上验证过的行为对齐：同名工具不再被云内置
遮蔽、停靠过期回退在两种 404 形态下都成立、错误状态不丢、
链式客户端可直接走 Aeon。代价是 `turn.ts` 显著变长（通知处理
拆到 `notificationEvents` 以守复杂度上限）。

未移植：预热池、ListModels 发现（copilot-api 的 Codex 模型目录
已含 6.x）、插件的直连图片生成（已有 `create-images.ts` 路径）、
结构化输出 schema 的严格校验（现状透传 `outputSchema`）。

## Verification

- `tests/codex-aeon.test.ts`

Proved: 13/13 通过 —— 原 3 个（增量复用、停靠应答/过期回退、
编辑历史重放）加上本批 10 个（含 `tool_choice` 漂移不绑架停靠续轮）：
RPC 200+code5 的停靠过期回退、
内置工具别名与 custom 往返、命名空间分组往返、工具输出截断、
`ultra`→`max` 与 `priority`→`fast`、链式 delta 复用与外来 id
拒绝、空 EOF 重 Attach 与 `itemCompleted` 对账、`tool_choice:
none` 不下发、Prewarm 403 去覆盖重试。`lint`、`typecheck`、
`knip`、`prettier --check`（改动文件）全过；`reasoning-effort.test.ts`
有一个与本改动无关的既有失败（Windows `EBUSY` 删临时目录，
stash 掉本改动后同样复现）。
真机：CCS（`gpt-6.2-sol`，Aeon 账号）强制 `read_file` 两轮——
修复前第二轮重复调用工具，修复后直接以工具结果作答。
