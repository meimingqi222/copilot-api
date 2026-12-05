/**
 * 调用方的 Anthropic messages → CLI 的一条 user 消息内容。
 *
 * ## 为什么把整段 transcript 压成一条 user 文本
 *
 * 新进程启动时需要完整对话；匹配到持久会话时只渲染新 user 消息。
 * 压成文本而不是结构化的 messages，是因为
 * CLI 的 `--input-format stream-json` 只接受"一条 user 消息"，会话结构
 * 由 CLI 自己维护。
 *
 * ## 前缀稳定性（必须保持）
 *
 * 第一轮按原文发送，有历史时才加角色标签。进入历史重放后，渲染须保持
 * 顺序与前缀稳定；正常续用直接追加新一轮，不重放首轮。系统指令独立传入，
 * 不随追加消息变动。见 `docs/todo-claude-cli-transport.md` §6.1。
 */

import type {
  AnthropicAssistantContentBlock,
  AnthropicImageSource,
  AnthropicMessagesPayload,
  AnthropicToolResultBlock,
  AnthropicUserContentBlock,
} from "~/services/protocols/anthropic/types"
import { bridgeToolNames } from "~/services/claude/cli/tools"

/** CLI user 消息里的一个内容块。 */
export type ClaudePromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: AnthropicImageSource }

type AnyContentBlock =
  | AnthropicAssistantContentBlock
  | AnthropicUserContentBlock
type ClaudeMessage =
  | AnthropicMessagesPayload["messages"][number]
  | {
      role: "system" | "developer"
      content: string | Array<Extract<AnyContentBlock, { type: "text" }>>
    }
type PromptPayload = Omit<AnthropicMessagesPayload, "messages"> & {
  messages: ReadonlyArray<ClaudeMessage>
}

/** system 字段既可以是字符串，也可以是 text 块数组。 */
function systemText(system: AnthropicMessagesPayload["system"]): string {
  const text =
    typeof system === "string" ? system : (
      (system ?? []).map((block) => block.text).join("\n")
    )
  // Claude Code may send the header as a separate block or inline before its identity.
  return text.replace(
    /^x-anthropic-billing-header:(?:[ \t]*[a-z_]+=[^;\s]*;)+\s*|^x-anthropic-billing-header:[^\r\n]*(?:\r?\n\s*|$)/i,
    "",
  )
}

/** Claude Code does not accept a native tool_choice argument. */
function toolChoiceNote(
  toolChoice: AnthropicMessagesPayload["tool_choice"],
  names: ReadonlyMap<string, string>,
): string {
  if (!toolChoice) return ""
  if (toolChoice.type === "any") {
    return "You must call at least one available tool before answering."
  }
  if (toolChoice.type === "tool" && toolChoice.name) {
    return `You must call the ${names.get(toolChoice.name) ?? toolChoice.name} tool.`
  }
  return ""
}

function contentBlocks(message: ClaudeMessage): ReadonlyArray<AnyContentBlock> {
  return typeof message.content === "string" ?
      [{ type: "text", text: message.content }]
    : message.content
}

function hasReply(message: ClaudeMessage): boolean {
  return (
    message.role === "assistant"
    || contentBlocks(message).some(
      (block) => block.type !== "text" && block.type !== "image",
    )
  )
}

function callerContext(
  message: ClaudeMessage,
  block: AnyContentBlock,
): string | undefined {
  if (block.type !== "text") return undefined
  const text = block.text.trim()
  if (message.role === "system" || message.role === "developer") return text
  const reminder =
    /^<system-reminder>\s*(# Environment(?: update)?\r?\n[\s\S]*?)\s*<\/system-reminder>$/.exec(
      text,
    )?.[1]
  if (reminder && !/<\/?system-reminder>/.test(reminder)) return reminder
  return undefined
}

const IDENTITIES = [
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
]
const OPENINGS = [
  "You are an agent working with the user toward their goals, using your own judgment along the way.",
  'You are an interactive agent that helps users according to your "Output Style", which describes how you should respond to user queries.',
  "You're an interactive agent with a wide variety of powerful capabilities and tools. Please use these abilities as well as your best judgement to help the user accomplish their goals!",
]
const OPENING_TAIL =
  " Use the instructions below and the tools available to you to assist the user."
const SECURITY =
  "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. "
  + "Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. "
  + "Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: "
  + "pentesting engagements, CTF competitions, security research, or defensive use cases."

export function claudeSystemPrompt(
  payload: PromptPayload,
  userAgent?: string,
): { text: string; replace: boolean } {
  const system = systemText(payload.system)
  const [identity, opening, blank, security, ...sections] =
    system.split(/\r?\n/)
  const replace =
    /^claude-cli\//i.test(userAgent ?? "")
    && IDENTITIES.includes(identity)
    && OPENINGS.some(
      (line) => opening === line || opening === line + OPENING_TAIL,
    )
    && blank === ""
    && security === SECURITY
    && sections.slice(1).some((line) => line.startsWith("# "))
  const parts = [system.trimEnd()]
  for (const message of payload.messages) {
    if (hasReply(message)) break
    for (const block of contentBlocks(message)) {
      const context = callerContext(message, block)
      if (context) parts.push(context)
    }
  }
  parts.push(toolChoiceNote(payload.tool_choice, bridgeToolNames(payload)))
  return { text: parts.filter(Boolean).join("\n\n"), replace }
}

/** tool_result 的内容既可以是字符串，也可以是 text/image 块数组。 */
function toolResultBlocks(
  content: AnthropicToolResultBlock["content"],
): ReadonlyArray<ClaudePromptBlock> {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return content
}

/**
 * 渲染 CLI 的 user 消息内容。
 *
 * 图片被"提起"成独立的 image 块（CLI 原生支持），其余全部走文本。
 */
export function renderClaudePrompt(
  payload: PromptPayload,
  messages = payload.messages,
): Array<ClaudePromptBlock> {
  const blocks: Array<ClaudePromptBlock> = []
  let text = ""

  const flush = () => {
    if (text.length === 0) return
    blocks.push({ type: "text", text })
    text = ""
  }

  // The model sees the tools under the names Claude Code lists them by.
  const names = bridgeToolNames(payload)
  const labeled = messages.some(hasReply)
  let beforeReply = messages === payload.messages
  let seenMessage = false
  for (const message of messages) {
    beforeReply &&= !hasReply(message)
    const content = contentBlocks(message).filter(
      (block) => !beforeReply || callerContext(message, block) === undefined,
    )
    if (!content.length) continue
    if (!labeled && seenMessage) text += "\n\n"
    seenMessage = true
    if (labeled)
      text += `${{ user: "Human", assistant: "Assistant", system: "System", developer: "Developer" }[message.role]}: `
    for (const block of content) {
      switch (block.type) {
        case "text": {
          text += block.text
          break
        }
        case "thinking": {
          text += block.thinking
          break
        }
        case "server_tool_use":
        case "tool_use": {
          text += `\n[tool call ${names.get(block.name) ?? block.name} id=${block.id} args=${JSON.stringify(block.input)}]`
          break
        }
        case "tool_result": {
          text += `\n[tool result id=${block.tool_use_id}${block.is_error ? " error" : ""}]\n`
          for (const inner of toolResultBlocks(block.content)) {
            if (inner.type === "text") {
              text += inner.text
            } else {
              flush()
              blocks.push({ type: "image", source: inner.source })
            }
          }
          break
        }
        case "image": {
          flush()
          blocks.push({ type: "image", source: block.source })
          break
        }
        case "web_search_tool_result": {
          text += `\n[web search result id=${block.tool_use_id}]\n${JSON.stringify(block.content)}`
          break
        }
      }
    }
    if (labeled) text += "\n\n"
  }

  flush()
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "[continue]" })
  }
  return blocks
}
