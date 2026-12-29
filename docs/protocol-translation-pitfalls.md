# 协议转换陷阱（Chat / Messages / Responses）

状态：**生效中**
日期：2026-09-30
关联：`docs/translation-conventions.md`、`docs/protocol-ir-refactor-plan.md`

本文记录三种客户端/上游协议（OpenAI Chat Completions、Anthropic Messages、
OpenAI Responses）互转时的信息落差，以及历史回归。下文列出的旧翻译函数
是问题来源和测试索引；新跨端点执行路径以 `src/services/ir/` 和协议 codec 为准。

改动 `src/services/ir/**`、`src/services/protocols/**` 或相关 adapter 前先读这里。
不可移植的语义需要预检、转换或明确记录损失；不把旧行为当作必须保留的缺陷。
第 3 节列出的回归用例应继续锁定目标语义。

---

## 1. 可达性矩阵

`src/lib/route-target/build.ts` 的 `resolveEndpoints()` 枚举一个请求 endpoint 能落到
的所有上游 endpoint。当前候选表：

| 请求 endpoint | 可落到的上游 endpoint                                      |
| ------------- | ---------------------------------------------------------- |
| `chat`        | `chat`（原生）、`responses`、`messages`、`gemini`          |
| `messages`    | `messages`（原生）、`chat`、`responses`、`gemini`          |
| `responses`   | `responses`（原生）、`chat`、`messages`、`gemini`          |
| `gemini`      | `gemini`（原生）、`chat`、`messages`、`responses`          |
| `embeddings`  | `embeddings`（同 wire 的 adapter 候选池，失败可 failover） |

`messages ↔ responses` 已开放（§4），两个方向不经 Chat 串联，与 Gemini 的六个方向一样
由 dispatch 直接调用 `src/services/protocols/wire-pairs.ts` 的表驱动路径
（`createTranslatedCall`）。
**新增跨 wire 组合时优先往那张表加 `WireSpec` 项**，不要再写一份手写 wrapper；
只有该组合需要专属行为（缓存断点、结构化流 twin、memory trace、SSE 帧形状）时
才值得单独成文件——`chat-via-messages`、`messages-via-chat`、`responses-via-chat`
因这些专属行为保留；`chat-via-responses` 则负责把 Codex/xAI 原生 adapter 的 Chat
方法接到共享翻译路径。

### 选路层级

`selectRouteTarget()`（`src/lib/route-target/select.ts`）先选择专用候选，仅当没有
专用候选时才使用通配候选。在该层内，显式 `connectionPriority` 优先于是否需要
协议转换；只有同一优先级内才优先原生 endpoint：

```
专用 / 通配分层 → 可用容量与额度 → connectionPriority → 原生 / 转换 → 策略选取
```

回退到非原生 endpoint 的 target 由 `build.ts` 打上 `RouteTarget.isTranslated`。
**不要**把 `isTranslated` 或 `isWildcard` 编码成 priority 标量偏移——历史上的
`WILDCARD_PRIORITY_BASE` 就是这么写的，已经废弃。failover 把原生候选 exclude 之后，
转换 target 仍会作为后备被选中；同一连接同时支持 Responses 和 Messages 时，
Chat 翻译先尝试 Responses，再尝试 Messages。

---

## 2. 不可修的协议落差

### 2.1 chat → responses：合成的 reasoning item 没有 `encrypted_content`

`encodeResponsesResult()`（`src/services/ir/codecs/responses/result.ts`）
用上游的 `reasoning_content` 合成一个 `{ type: "reasoning", id, summary }` item。

**为什么不可修**：`encrypted_content` 是 OpenAI 服务端签发的密文，Chat Completions
上游根本不产出。没有它，Responses 客户端（Codex CLI）下一轮 replay 时丢失推理上下文，
`src/lib/cache/reasoning-replay-cache.ts` 在这条路上也帮不上忙——它缓存的是
codex-native 直连路径拿到的真实 blob。

**不要做**：不要伪造 `encrypted_content`（上游会拒），不要为了"补全"去调
codex-native 拿一个不属于本次对话的 blob。

### 2.2 chat → messages：无签名的历史 thinking 会被剥离

chat→messages 请求路径（`src/services/ir/codecs/messages-chat/request.ts` 的
`encodeMessagesRequest`）只在 `signature` 存在且对该文本有效时才生成 `thinking`
block；剥空的 assistant turn 用 `EMPTY_TEXT_PLACEHOLDER`（`"(no content)"`）兜底，
因为 Anthropic 拒绝空 content 数组和纯空白 text block。
**占位符必须是非空白文本**（见 §3.9）。连续 assistant turn 合并时，占位符只在
**合并后的整 turn 为空**时注入，不在中间 turn 之间垫占位块（语义等价、更干净）。

**为什么不可修**：Anthropic 拒收无签名的历史 thinking block（400）。响应侧
（`response.ts` / `stream.ts`）**已经**把签名透出去了——非流式在顶层
`signature`（单块）或 `reasoning_details[].signature`（多块），流式在
`delta.signature`——但绝大多数 OpenAI 客户端不会回传这两个字段。落差在客户端，
不在本仓库。

**后果**：转换路径重建出的 assistant turn 与 Claude 实际产出的 block 序列不一致。
对 prompt cache 无害（缓存断点写在上一轮请求末尾，在该 turn 之前），但推理上下文会丢。

**不要做**：不要为了"保住" thinking 而伪造 signature；不要移除
`EMPTY_TEXT_PLACEHOLDER` 兜底。

**DeepSeek Messages 例外**：它接受无签名的明文 thinking，并要求工具续轮保留
完整历史思考。实际 DeepSeek 目标由共享 replay 策略识别，编码器保留独立
thinking blocks，但不携带其他服务的签名。该例外不放宽 Claude 的签名边界。

### 2.3 messages → chat：`cache_control` 断点被丢弃

Chat Completions 上游没有显式缓存断点的概念，只能吃上游自己的隐式前缀缓存。
这是**正确行为**，不要试图把 `cache_control` 塞进 chat payload。

### 2.4 stop_reason 映射是多对一，不可逆

messages→chat 的 stop 映射（`src/services/ir/codecs/messages-chat/response.ts` 的
`chatFinishReason`）把 `end_turn` / `stop_sequence` / `pause_turn` / `refusal`
全部收敛成 `"stop"`。`refusal` 的拒绝文本本身保留在 content 里。往返转换不会
还原原始值。

---

## 3. 已修复的坑（不要回退）

### 3.1 同优先级下不要让协议转换抢占原生 endpoint

**症状**：两个 connection 同 `priority`、提供同一模型，一个只暴露 `messages`、
一个只暴露 `chat`。chat 请求会按 fill-first 的 `connectionId` 字典序选中前者，
白白走一趟协议转换。

**锁定**：`RouteTarget.isTranslated` + `selectRouteTarget` 的分层过滤。
测试：`tests/unified-routing.test.ts` →
`"native-endpoint target wins over a same-priority translated target"`。

### 3.2 chat → messages 必须自己放缓存断点

Chat Completions schema 无法表达 `cache_control`，而 `anthropic-compatible` adapter
是纯透传、自己不放断点。不补的话上游收到**零个**断点，只能吃隐式缓存，命中率明显低于
客户端自己放断点的 `/v1/messages` 直连路径。

`withPromptCacheBreakpoints()`（`src/services/protocols/chat-via-messages.ts`）补齐：

- 复用 `applyPromptCaching()`（`src/services/claude/prompt-cache.ts`，上限 4 个断点）
- `system` 从字符串提升成单个 text block 以便挂断点
- TTL 用 `{ type: "ephemeral" }`（默认 5m）。**不要**改成 `ttl: "1h"`——那需要
  `extended-cache-ttl` beta，第三方 Anthropic 兼容端点不一定认
- `SELF_CACHING_PROTOCOLS` 白名单跳过 `claude-native`，它在
  `create-messages-once.ts` 里有自己的 CC 布局（含 1h TTL）；预置断点会把它抑制掉。
  **新增会自行放断点的 protocol 时，记得加进这个集合。**

客户端若按 OpenRouter 约定在 content part 里放了 `cache_control`，会被透传并优先于
自动放置（`applyPromptCaching` 先 `countBreakpoints` 再跳过已有的）。

测试：`tests/chat-via-messages.test.ts` → `"places prompt-cache breakpoints…"` /
`"preserves a client-supplied cache_control breakpoint…"` /
`"leaves claude-native payloads alone…"`。

### 3.3 responses → chat：`input` 里的 reasoning item 不能落到 tool 分支

**症状**：`translateResponsesInputToMessages()` 曾用 if/if/else 结构，reasoning item
落进最后的 `function_call_output` 分支，产出
`{ role: "tool", tool_call_id: undefined, content: undefined }`。Codex CLI 每轮都
replay reasoning item，于是每次多轮请求都往 prefix 中间插一条畸形消息——严格上游 400，
宽松上游前缀被污染、缓存对不齐。

**锁定**：`ResponsesInputItem` 联合类型显式建模 `reasoning` 变体，翻译改成
`switch` + 显式 `default: break`。**新增 Responses input item 类型时必须同时更新这两处**，
否则会重新落进兜底分支。

测试：`tests/chat-to-responses-reasoning.test.ts` →
`"never emits a tool message without tool_call_id"`。

### 3.4 reasoning 字段的三种拼写必须一致处理

`reasoning_text` / `reasoning_content` / `reasoning` 都要认。流式侧的
`getReasoningDelta()` 一直是对的；非流式侧的 `getChatMessageReasoningText()`
曾只读 `reasoning_text`，导致 DeepSeek/Kimi/Qwen/GLM 这类只发 `reasoning_content`
的上游在 `/v1/responses` 非流式路径上思考被静默丢弃。

**规约**：新增任何读取 reasoning 的代码，stream 与 non-stream 必须走同一套字段优先级
（`docs/translation-conventions.md` 规则 R2）。

**顺序也是规约的一部分**：顶层别名 → `reasoning_details` → content parts，取第一个
非空的，**不拼接**。拼接会把同时回显两处的上游（OpenRouter 常见）的思考在用户可见的
summary 里翻倍。`getReasoningDelta()` 与 `getChatMessageReasoningText()` 走同一顺序。

测试：`tests/chat-to-responses-reasoning.test.ts` →
`"picks up message.reasoning_content, not just reasoning_text"` /
`"picks up delta.reasoning_details when no top-level alias is set"` /
`"does not duplicate reasoning echoed under both an alias and details"`。

### 3.5 多个 thinking block 必须逐块保签名

签名只对**签发它的那段原文**有效。旧翻译器曾把一个 assistant turn 里的多个
thinking block `join("\n\n")` 成单个 `reasoning_content`，签名用 `.find(...)`
只取第一个 —— 这段"拼接文本 + 第一个签名"的组合送回任何会校验签名的 Anthropic 上游
都会 400。

**锁定**：2 个及以上 thinking block 时额外输出有序的 `reasoning_details`
（`{ type: "reasoning.text", text, signature }` 逐块一条）。chat→messages 的
`decodeChatRequest()`（`src/services/ir/codecs/messages-chat/request.ts`）
优先读这个字段并逐块还原。

**只有一个 block 时不输出 `reasoning_details`** —— 此时 `reasoning_content` + 顶层
`signature` 已经是无损的，保持原有 wire format 不变，避免给不认识该字段的上游增加
风险。新增读取历史 reasoning 的代码请沿用这个"仅在会丢信息时才加字段"的取舍。
请求方向（`encodeChatRequest`）与响应方向（`encodeChatResponse`）在 IR 里已统一为
这一约定。

测试：`tests/anthropic-request.test.ts` →
`"multiple thinking blocks round-trip with their own signatures"`（含经枢纽往返的
逐块还原断言）。

**Devin / Windsurf 原生协议例外**：每个 prompt 的 field 11/12/18 分别携带一块
思考原文、签名和签名类型，但一个请求可以包含多个 prompt。不能因此把整轮思考合并，
也不能把不同块的签名串起来当成整轮签名。IR → Windsurf 的 Chat 中间表示保留有序
thinking/text parts，再逐块编码；其他 Chat 上游保持既有字段约定。
响应 field 10 只在当前思考块内拼接，field 21 的类型在进程内有界缓存中按完整签名
保存，回传时写入 field 18。未知、被淘汰或重启后丢失的类型按 Magpie 回退为
`anthropic`，不宣称能跨进程无损恢复非默认类型。

### 3.6 Responses `output` 里 reasoning item 必须排在最前

Responses 客户端按 `output` 顺序 replay，reasoning item 必须出现在它所解释的
`message` / `function_call` **之前**。顺序：`reasoning → message → function_call`。

测试：`tests/chat-to-responses-reasoning.test.ts` →
`"emits the reasoning item before the message and function_call"`。

### 3.7 空字符串在 reasoning 别名链里等于「缺失」

上游在**不使用**的那个拼写上回填 `""` 是常态：一轮没有思考的对话会带回
`reasoning_content: ""`，而真正的思考在 `reasoning_text` 里。因此
`~/lib/thinking` 的三个 extractor 一律用 `||` 而非 `??`。

`routes/chat-completions/normalize.ts` 曾用 `delta.reasoning_content !== undefined`
判定"已存在"，把 `""` 当成有值直接短路返回，与别名链的语义相反 —— 客户端拿到空的
`reasoning_content`，真文本就在隔壁字段里。

**规约**：任何"这个 reasoning 字段有没有值"的判断都用真值判断，不要用
`!== undefined` / `!= null`。

测试：`tests/chat-completions-normalize.test.ts` →
`"an empty reasoning_content does not shadow a populated alias"`。

### 3.8 chat → messages：远程图片翻成 `url` source，不要丢弃

`image_url` 里的 http(s) URL 曾被直接 `return undefined` 跳过，理由是"Anthropic 只收
base64"。这已经过时：Anthropic 支持 `source: { type: "url", url }` 并自行抓取。丢弃的
后果是模型在没有任何线索的情况下用纯文本回答图片问题 —— 静默降级比一个响亮的 400
更难排查。

**锁定**：`AnthropicImageBlock.source` 是 `base64 | url` 的联合类型，消费方必须
`switch` 在 `source.type` 上（反向的 `imageToChat` 会把两者收敛回 OpenAI 单一的
`url` 字段）。既不是 `data:` 也不是 http(s) 的（`blob:` / `file:`）以及 Anthropic
不接受的 media type，由 messages 编码器（`imageToMessages`）**丢弃**而非拒绝整个
请求——chat 客户端重放带浏览器本地 `blob:` 图片的历史时，拒绝会卡死整段对话，
丢弃只损失那一张本来就无处可去的图。user turn 只要携带过图片（即使全被丢弃）就
保持 block 数组形态，纯文本 turn 折叠为字符串，维持客户端发出的 wire 形状。

测试：`tests/chat-via-messages.test.ts` →
`"maps base64 image parts to base64 sources and remote URLs to url sources"` /
`"drops data: images whose media type Anthropic does not accept"`。

### 3.9 空 turn 占位符不能是空白字符

`EMPTY_TEXT_PLACEHOLDER` 曾是单个空格。Anthropic 同时拒绝两件事：空 content 数组，
以及**结尾带空白的末条 assistant 消息**（"final assistant content cannot end with
trailing whitespace"）。剥空的 assistant turn 若正好落在数组末尾（prefill），单空格
等于把一个 400 换成了另一个 400。

**规约**：占位符必须是非空白文本（当前 `"(no content)"`）。

测试：`tests/chat-via-messages.test.ts` →
`"placeholder is not whitespace, so a trailing assistant turn is a valid prefill"`。

### 3.10 responses → chat：reasoning 只归属紧随其后的 assistant turn

`pendingReasoning` 曾只在 assistant / function_call 分支被消费，user 消息和
`function_call_output` 都不清它。于是一条没等到 assistant turn 的 reasoning item
会一直挂着，最终贴到**后面某个不相关的** assistant turn 上 —— 上一轮的思考被当成
这一轮的报告出去。

**规约**：任何 push 非 assistant 消息的分支都要 `pendingReasoning = undefined`。

测试：`tests/chat-to-responses-reasoning.test.ts` →
`"does not carry a summary past an intervening tool result"` /
`"does not carry a summary past an intervening user turn"`。

---

### 3.11 Responses 续接与 Windsurf 指令角色

Chat、Messages 和 Gemini 没有 Responses 续接状态。代理为每个转换结果生成
独立的 `resp_` ID，按调用方和传输会话保存完整历史。收到 `previous_response_id`
后，先还原历史，再把本轮增量转给目标。HTTP 的 `store: false` 不留记录。
WebSocket 的 `store: false` 仅在当前连接内可续接，断线后客户端需重放完整历史。

本地历史缺失时，禁止只发增量，也不向同一上游重复尝试。未知 ID 返回 400
`previous_response_not_found`。若客户端引用的是当前 WebSocket 刚确认的上一轮，
代理丢失了这份历史，返回 503 和同一错误码，标记 `retryable: true`。恢复时须去掉
`previous_response_id` 并重发完整输入。原生服务能自行解析的 ID 仍可透传。

`conversation` 同理：它是服务端会话，转换目标拿不到会话里的历史条目，必须在
发起上游调用前返回 `conversation_not_found`，要求完整重放，不能只发增量。
原生 Responses 透传保持原样。

Windsurf 只有一个 `system_prompt` 字段，必须合并 Chat 的 system 和 developer
指令。developer 不得作为普通用户 prompt，也不得影响用户轮次边界。
`tests/windsurf-responses-translation.test.ts` 从 HTTP 与 WebSocket 入口验证
这些边界，以及实际发出的 Protobuf、工具历史和返回的 Responses 事件。

---

### 3.12 工具流生命周期、拒绝正文和签名来源

- Chat 流式解码按 content 数组顺序读取 `{type:"thinking"|"reasoning"}` parts
  （含 Mistral 的 `thinking: TextChunk[]` 形态与逐块签名），并在同一 chunk 的
  `reasoning_details` 数组逐条保留带签名的块；顶层别名与 details 回显同一段
  文本时不重复拼接。流式 `normalizeChunk` 与 `normalizeResponse` 使用同一套
  content-part 提取规则。
- Chat assistant 的空字符串／纯空白正文不能生成 Messages 空 text block；
  有工具调用时只保留工具，整轮为空才放非空占位符。只有 `reasoning_details`
  而没有顶层 reasoning 别名时，仍须逐块保留带签名的原文。
- Chat 并行工具调用的参数可以交错到达。IR 不能在第二个工具开始时结束第一个工具；
  Messages 编码器按开始顺序串行输出内容块，只缓冲与当前块重叠的后续块，
  不允许 stop 后再发 delta。Responses 最终快照也必须结束仍打开的正文块。
- Gemini 的 functionCall 需要完整对象：按 partId 累积初始参数和参数增量，
  在该块结束时输出一次，不能在开始时输出空对象后忽略增量。Gemini 的 STOP
  若伴随 functionCall，应转成 tool_calls／tool_use，而非普通回答结束；
  MAX_TOKENS 和安全拒绝仍保留原有优先级。
- Responses 的 refusal 正文在响应、历史重放和流式中都要保留。
  refusal.done 是完整快照，只补尚未发送的后缀，不能重复 delta 中的正文。
  Chat 的 `message.refusal`／`delta.refusal` 同理：IR 没有独立拒绝块，正文按
  text part／text delta 保留，不能因为 `content` 为 null 就整轮丢失。
- Gemini 的 `functionResponse` 落在 user content 里，不是独立 tool 角色。
  Messages 目标必须把它编成同一 user 轮的 `tool_result`（`is_error` 一并保留），
  不能因为该轮没有 text part 就输出 `(no content)` 占位符。
- Chat `reasoning_details` 中不透明密文（`reasoning.encrypted` 或只有
  `data`、没有可读文本与签名的条目）不能降成正文或伪造可读思考。Messages
  `redacted_thinking`、Responses reasoning 项的 `encrypted_content` 与它共用
  IR 的 `IRThinkingPart.sealed`（记录 `by`/`issuer`/原始 payload）。sealed 块
  只回放到相同 wire 且同一 issuer；跨 wire/issuer 在预检记录 `sealed_reasoning`
  的 `drop`，编码器同样跳过，不能把密文塞进别家字段或可读摘要。响应和流式
  都逐块保留；只发给不承载该密文的客户端时，可读部分照常输出。
- Gemini 的 `thoughtSignature` 不仅出现在 thought part：`functionCall`、text
  与 `inlineData`/`fileData` 媒体 part 也携带签名。非 thinking part 的签名进入
  `IRPartSignature`（含来源 wire /issuer），thinking 仍由 `source.wire` 与
  `signedText` 约束。签名只对原 wire 和原 issuer 回放，Anthropic 签名、Chat
  签名与 Gemini `thoughtSignature` 互不兑换：编码到 Chat/Messages 目标时，
  Gemini 来源的 thinking 签名被丢弃而保留可读文本（消息对象的 `signature`、
  `reasoning_details[].signature` 和流式 `signature` delta 都不出现）。Chat/Messages/
  Responses 客户端没有这些 part 签名字段时，`GeminiSignatureReplay` 按调用者、
  连接、凭证与上游模型隔离，在下一轮用工具调用 ID、完全一致的文本或媒体内容
  哈希（base64/URL）恢复签名；改文本、换连接/凭证/模型都不恢复。
- Gemini google_search 的布尔意图足以在 Responses 中声明 web_search，
  不能要求一定存在 webSearchOptions 才发送搜索工具。
- Anthropic signature 与 Gemini thoughtSignature 不可互换，响应和流式同样遵守
  这一来源边界。Gemini 的后续 SSE error 必须保留错误码和原因，不能降成普通截断。

回归：`tests/ir-messages-chat.test.ts`、`tests/ir-responses.test.ts`、
`tests/ir-gemini.test.ts`。

---

### 3.13 Coding 客户端扩展与文件边界

Responses 的 `custom` 工具通过单个 `input` 字符串参数映射为函数，返回时恢复
`custom_tool_call`，流式逐段解码 JSON 字符串，不能把包装 JSON 发给客户端。
客户端执行的 `tool_search` 映射为函数，返回 `tool_search_call`；搜索发现的工具
以及 Lite `additional_tools` 中的工具补入声明。Lite 项常带 `role: developer`，
必须先识别类型，不能误当普通指令。展开 `functions` namespace 时，工具声明、
历史调用和 tool_choice 必须使用相同名字。

配置更新应用到当前 effort；agent 消息按 user 输入保留。中途 developer 指令
保留位置，转换为 user 的 system-reminder。不可解密的压缩摘要与未知可选块继续
通过 decode loss/丢弃记录；Messages 的 `redacted_thinking` 是 sealed reasoning
（见 §3.12），保留原块而不是落成 tool_call。压缩触发请求与必选工具不能静默降级。

Messages 的 PDF `document`（包括 tool_result 内）进入 IR 文件类型，不能误当图片。
支持文件的 Responses 目标保留内容；不支持文件的 Chat 目标在预检阶段拒绝。
user 消息中的工具结果转换为独立 Responses 项，周围文字的顺序保持不变。

回归：`tests/ir-responses.test.ts`、`tests/ir-messages-chat.test.ts`。
决策：`.agents/notes/implemented/architecture/2026-11-01-coding-client-ir-compatibility.md`。

### 3.14 Chat/Messages 客户端访问 Responses 上游时保留原生推理状态

Chat 的 `reasoning_content` 或 Messages 的无签名 thinking 不能代替 Responses
上游的原始 reasoning item。仅删除历史推理正文回填，还不能保证 Grok 等模型的
工具循环具有推理连续性。

`wire-pairs.ts` 在 Chat/Messages → 非 DeepSeek-readable Responses 路径请求
`reasoning.encrypted_content`，通过 `responses-tool-replay.ts` 保存上游原始
reasoning/function-call 快照，并以不超过 64 字符的工具 ID 引用跨过标准 Chat
（`tool_calls[].id`）或 Messages（`tool_use.id`）客户端。下一轮依据引用恢复
原 ID、原始参数和对应推理的位置；并行工具不重复插入同一段推理。流式和非流式
使用同一回放契约，不要求客户端另传 session header。Responses 推理项的
`encrypted_content` 在 IR 中是 sealed reasoning，重建回原始 item（保留 ID
与原始字段）只对同一 Responses wire 且同一 issuer 生效；跨 issuer 预检记录
`sealed_reasoning` 的 `drop`。Chat/Messages 客户端拿不到密文时，仍由工具调用
ID 的原始快照路径恢复。

缓存按调用者、连接、协议、base URL、凭证 ID/凭证值摘要和实际上游模型隔离，
使用已有持久 TTL map，格式为 `responses-tool-replay-v1`。最多保存 256 个批次，
每批不超过 120 KiB，滑动有效期一小时。修改调用的工具名或参数会使该批次失效；
过期、丢失、超限、未完成或作用域不符时不注入原生状态，保留调用与结果的 ID 配对。
客户端不会收到明文自定义密文字段，也不会将推理降格为普通正文。

这与为任意 Chat 历史伪造 reasoning item 不同。普通外来推理继续记录转换损失，
DeepSeek 明文推理回放与原生 Responses 客户端的路径保持各自契约。旧会话中已经
成为正文的历史标记不会被自动清理；部署后应以新的隔离会话验证模型行为。

回归：`tests/messages-via-responses.test.ts`。
决策：`.agents/notes/implemented/spec-change/2026-11-09-responses-foreign-thinking-replay.md`。

### 3.15 请求侧生成参数与工具开关按 IR 字段保真

- **Chat 工具 `strict`**：Chat 与 Responses 都有 `function.strict`，IR 用
  `IRTool.strict` 表示。解码与编码都必须带上显式布尔值，不能丢：Chat 默认
  non-strict，而 Responses 省略 `strict` 会尝试 strict 归一化，丢掉 `false`
  等于改了上游行为。Chat 请求缺省 `strict` 时按 `false` 显式写入 IR。
  Messages/Gemini 没有该字段，不适用。
- **`store` / `metadata`**：IR 的 `IRGenerationOptions.store/metadata` 由 Responses
  读写；Chat 请求同样支持二者（Chat 的 `store` 默认 false，Responses 默认 true），
  解码必须写入、编码写回，否则跨 wire 会改变上游是否保存响应。
- **思考配置**：Chat 请求的 `thinking: {type:"enabled", budget_tokens}`、
  `thinking: {type:"adaptive"}` 与 `reasoning: {effort}` 解码进
  `generation.reasoning`（`mode`/`budgetTokens`/`effort`），与顶层
  `reasoning_effort` 同一套语义，不能静默丢弃。
- **Messages `top_k`**：解码写入 `generation.topK` 后，Messages 编码必须写回
  `top_k`（Gemini 编码已读写）；否则 Gemini→Messages 丢采样参数。

## 4. messages ↔ responses（已开放）

IR 不经 Chat 枢纽，两个方向各自直连，没有专属行为，因此不设 wrapper：
`src/services/dispatch/shared.ts` 用 `wireExecutor()` 绑定目标 adapter 的
`createResponses` / `createMessages`，交给 `createTranslatedCall` 翻译与回译。

开放时验证过的契约，回归时不要回退：

1. **请求历史不是新生成的推理输出**：`encodeResponsesRequest()` 仅将 Responses
   来源的 thinking 编为原生 reasoning 回放。Chat、Messages、Gemini 来源的历史
   thinking 不转成 assistant `output_text`，也不伪造 summary 或
   `encrypted_content`；预检记录 `drop` + `foreign_reasoning_dropped`。
   Chat/Messages 客户端经工具调用 ID 引用上一轮 Responses 原生 reasoning 的
   `ResponsesToolReplay` 回放不在此列：它恢复的是上游原始 item，不是把外来
   thinking 伪装成原生输出。正常正文、工具声明及调用/结果配对保留，直接 Chat
   上游的推理字段不受影响。
   新响应的 thinking 仍由结果/流编码器作为推理输出；Responses summary 转
   Messages 时不伪造 Anthropic 签名。旧会话已经保存成正文的推理不会自动还原，
   不要靠删除标记或输出去重冒充修复，复测使用干净会话。
   **DeepSeek Responses 例外**：它接收 `content: [{type: "reasoning_text", text}]`，
   不接收 OpenAI 的 `summary` / `encrypted_content` 回放。共享策略只对兼容协议的
   DeepSeek 官方站点或非排除站点上的 DeepSeek 上游模型启用明文回传，客户端别名
   不参与识别；OpenAI、xAI、Copilot、Azure、Anthropic 官方站点不启用。
   同协议 Responses 重放也规范化历史 summary，优先已有完整 reasoning_text；
   只有密文、没有可读文本时不伪造思考。响应侧同时读取 JSON content.reasoning_text
   和 SSE response.reasoning_text.delta，避免下一轮因思考未下发而无法回传。
   每个连续 assistant 步骤的首个可读 reasoning 必须置于该步骤正文/调用之前，
   不能越过用户、指令、工具结果或未知项目边界。连续 reasoning 按块累积，空块
   不得抹掉前文。流式 done/completed 快照按 output item 补齐已发前缀的剩余
   内容，不能因一个块已发就跳过所有 reasoning；终态才出现的后续块也要恢复。
   空 done 可等待最终快照，已结束的非空块不可再追加或改写，矛盾快照明确报错。
2. Messages 的 `cache_control` 断点在 Responses 目标上按 §3 的能力表记录损失
   （`drop` + `cache_breakpoint_unsupported`）；Responses 的 `file_id` 只留给
   同发行方可识别的目标，否则在预检阶段 `reject`。
3. namespace、allowed_tools、tool_result 图片和 usage/stop/error 的转换有双向
   测试（`tests/messages-via-responses.test.ts`、
   `tests/responses-via-messages.test.ts`）。
4. 语义不兼容时由 `planTranslation` 拒绝并交给 failover 尝试其他候选，**不计入
   目标凭证冷却**（`LocalPayloadUnsupportedError` → `semantic_unsupported`）。

## 5. Gemini（generateContent）

Gemini 是新公共协议，不是某个既有 wire 的方言，因此它在
`WIRE_CAPABILITIES` 里有独立一列，`IRWire` 也增至四个值。

- **流式由方法名决定**：`POST /v1beta/models/{model}:generateContent` 与
  `:streamGenerateContent` 是同一 body 的两个方法。路由在 dispatch 前把
  `stream` 写进 payload，下游 codec/adapter 只读该字段。
- **签名用途不同**：Gemini 用 `thoughtSignature` 标记 thought part，也可出现在
  `functionCall`、text 和媒体 part 上，只能回放给同一 Gemini wire 和 issuer
  （`IRPartSignature` / thinking `source.wire !== "gemini"` 时预检 `drop`）。
  反向也成立：Anthropic/Chat/Responses 签名不能当作 `thoughtSignature` 发出去。
  流式签名增量同样按 by/issuer 校验；跨协议客户端通过工具 ID、精确文本或媒体
  内容哈希恢复的路径见 §3.12 的 `GeminiSignatureReplay`。
- **工具结果与媒体**：Gemini 用 `functionResponse` part 而非独立 tool 角色；
  `inlineData`/`fileData` 按 MIME 区分图片与文件（`application/pdf` 等进入 IR
  `file`，`gemini.files: true`），工具结果里的文件编码为同一 user content 中
  紧邻 `functionResponse` 的媒体 part。工具结果图片仍不可表达
  （`toolResultImages: false`）→ 当前轮 `reject`。`functionCall.id` 与
  `functionResponse.id` 写回 Gemini wire；无 id 的同名并行调用在解码时分配
  `<name>` / `<name>_2` 等唯一 ID，并按名称队列把无 id 的 `functionResponse`
  配回对应调用。
- **结构化输出**：`generationConfig.responseMimeType: "application/json"` ↔
  `json_object`；`responseSchema`/`responseJsonSchema` 的 schema 与
  `json_schema` 的 `jsonSchema` 互转（`gemini.structuredOutput: true`）。缺省
  时仍按原样透传。不认识的 Gemini 工具声明（如 `code_execution`）、
  `contents`/`systemInstruction` 里 IR 无法表达的 part（如 `executableCode`、
  `codeExecutionResult`、系统指令里的 `inlineData`）进入 `decodeLosses`，
  不会静默消失。
- **`google_search` 只表达意图**：接地检索的结果以 `groundingMetadata` 返回，
  IR 不建模，因此 Gemini 的 `serverToolUse` / `webSearchResults` 都是 `false`。

## 6. web_search：代理级编排

编排实现在 `src/services/search/`。分工原则：**目标 wire 自己能承载搜索就透传，不能就由代理接管**。

判定只看目标 wire（`needsSearchOrchestration`）：messages / responses / gemini 的 wire 本身能表达搜索
（`WIRE_CAPABILITIES[wire].webSearch` 为 `true`），只有 **chat** 不能 —— 因此只有 chat 目标会触发循环，
其余路径保持单次调用。`createTranslatedCall` 先判 `needsSearchOrchestration`，命中才调用
`listSearchers()`。

原生 chat → chat 路径（`dispatch/shared.ts` 的 `chatSearchDetour`）先用
`chatRequestsWebSearch()`（`plugins` 含 `web`，与 `decodeChatRequest` 写入
`generation.webSearch` 的条件同一个函数）判断意图；没有意图时立即透传，不查 searcher、
不解码 IR。`clearUsagePricingRounds` 在判断之前执行，每次调用都重置上一候选的计价轮次。

**代理循环**（`orchestrate.ts`，最多 6 轮）：往目标请求注入内部工具
`web_search`（与客户端工具重名时降级为 `__proxy_web_search`），模型每要一次搜索，代理就用一个
**会搜索的账号**执行（`execute/executeWebSearch`），把 `assistant(tool_call)` + `tool(tool_result)`
追加进历史再问；收尾时把内部 tool_call 换成 `server_tool_use` + `web_search_result`（Responses 目标折进
`web_search_call.action.sources`）。

searcher 优先级（`searcher.ts`，`SEARCH_PROTOCOLS`）：**codex 账号** → claude 账号 →
xAI / Grok 账号（`xai-native`，Responses 原生搜索）→ `anthropic-compatible` → `openai-responses-compatible`。codex 排第一是因为它的 ChatGPT 后端原生支持
Responses `web_search`，且本仓库 `services/codex/` 已透明透传该工具。用 `SEARCH_ORCHESTRATION=0` 整体关闭。

回归时不要回退的契约：

1. **内部工具名绝不下发**：客户端不得看到 `tool_use` / `function_call` 形式的 `web_search`；chat 客户端
   只看得到正文（搜索结果以 `Sources:` 文本喂给模型，不是喂给客户端）。
2. **搜索失败不得让用户请求失败**：单个 searcher 失败时 `executeWebSearch` 换下一个；全部失败则该轮
   tool result 标 `isError` 并把 `Search failed: …` 交给模型自答。只有「一个 searcher 都没有」才回到
   `web_search_unsupported` 的语义拒绝。
3. **搜索子请求不得污染调用方会话**：`execute.ts` 的 `searchContext()` 故意不带
   `transcriptScopeId` / `executionSessionId` / `downstreamWebsocket` / `memoryTraceId` —— 否则搜索轮会
   被写进调用方的 Codex 转录缓存。
4. **直调 adapter 必须自行补偿限流**：编排绕过 `executeWithFailover`，所以 `executeWebSearch` 自己做
   `checkRateLimit`、429 上报与 401/403 冷却；漏掉这步会让被限流的 searcher 反复挨打。
5. **流式必须重编号**：每轮上游 index 从 0 重开，shim 统一重编号并只透传第一个 `message_start`、
   屏蔽中间 `message_end`、usage 求和（`encodeMessagesStream` 直接用 `event.index` 当
   `content_block.index`，冲突会让客户端收到重号块）。
6. **声明版本按 wire 校验**：`web_search_20250305`（Anthropic）与 `web_search` /
   `web_search_preview`（Responses）前缀相同，各自用正则限定，避免把 Anthropic 的版本号塞进
   Responses 请求。

IR 侧的意图与事件语义仍然是基础，下述规则不变：

- **意图**：`generation.webSearch` + `webSearchOptions`（`wireType`、`maxUses`、
  `allowedDomains`、`blockedDomains`）。messages 的 `web_search_20250305` server
  tool、responses 的 `web_search`、Gemini 的 `google_search` 都归一到此。
  目标是 chat 时按 §3 的 `reject`（"target has no native or orchestrated web
  search"）——绝不静默丢弃。
- **事件**：`IRServerToolUsePart`（上游自己执行的调用，对应 Anthropic
  `server_tool_use` 与 Responses `web_search_call`）和 `IRWebSearchResultPart`
  （Anthropic `web_search_tool_result`）。

区分要点：`server_tool_use` / `web_search_result` 出现在**当前轮**时是调用方在请求
一次新的搜索，能力不足必须 `reject`；出现在**历史**时只是回放，能力不足按 `drop`
记录即可（`planTranslation` 用 `feature.current` 区分）。把它们当成普通
`tool_call` / `tool_result` 处理会让客户端以为要自己执行搜索。

## 7. 结构化输出的 wire 边界

Responses 的 JSON schema 配置使用 `text.format = { type: "json_schema", name, schema, strict? }`，不能套用 Chat 的 `response_format.json_schema` 嵌套结构。Messages 来源没有 schema 名称，转换时使用 `response`；调用方提供的名称及 strict 保留。

Gemini 把 `textFormat` 映射为 `generationConfig.responseMimeType: "application/json"` 加可选的 `responseSchema`（`json_object` 只写 MIME 类型，`json_schema` 取 `jsonSchema.schema ?? jsonSchema`），解码时反过来读 `responseJsonSchema`/`responseSchema` 与 `responseMimeType`，因此 Gemini 目标同样支持结构化输出。Messages 能承载 JSON schema，但不能原生表达无 schema 的 JSON object 模式，默认仍必须拒绝；不认识的托管工具声明（Messages 的非 `web_search` server tool、Gemini 的 `code_execution` 等）在各来源解码时记为 `decodeLosses`。原生 Gemini 透传与普通文本转换不受影响。

Chat → `minimax-native` 的 `json_object` 由代理兼容：保留调用方指令，并要求最终正文为单个 JSON 对象；代理收齐正文后验证，普通最终文本无效时返回 502 而非成功。客户端仍可使用 SSE，但该模式须验证完才开始发帧。工具调用与拒绝不是最终 JSON 答案，不按正文验证。其他 Messages 目标的预检规则不变。

回归：`tests/ir-structured-output.test.ts`、`tests/messages-via-responses.test.ts`、`tests/oauth-minimax.test.ts`。决策：`.agents/notes/implemented/bug-fix/2026-10-08-structured-output-wire-contract.md`。
