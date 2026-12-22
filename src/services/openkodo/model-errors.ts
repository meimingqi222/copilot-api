/**
 * OpenKodo 的「这个模型不能用」判定。
 *
 * OpenKodo 会对账号不提供的模型回 404：
 *
 * ```json
 * {"error":{"code":"model_not_found","message":"Model \"MiniMax-M3.1-Flash\" ..."}}
 * ```
 *
 * 这不是请求写错了，是**这个账号没有这个模型**（模型目录和账号能用的清单
 * 不同步，或者该模型刚下线）。所以它要换 provider 重试，而不是把错误原样
 * 丢给客户端。
 *
 * 只冷却这个模型：账号本身健康，别的模型照常可用。
 */

/** 账号不提供该模型时的业务码。 */
const MODEL_NOT_FOUND = "model_not_found"

/** 账号的并发额度用尽时的业务码。 */
const CONCURRENCY_LIMIT = "concurrency_limit"

function parseError(body: string): {
  code?: string
  message?: string
} {
  try {
    const parsed = JSON.parse(body) as {
      code?: unknown
      message?: unknown
      error?: { code?: unknown; message?: unknown }
    }
    return {
      ...(typeof parsed.error?.code === "string" ? { code: parsed.error.code }
      : typeof parsed.code === "string" ? { code: parsed.code }
      : {}),
      ...(typeof parsed.error?.message === "string" ?
        { message: parsed.error.message }
      : typeof parsed.message === "string" ? { message: parsed.message }
      : {}),
    }
  } catch {
    return {}
  }
}

/**
 * OpenKodo 回答「这个模型不在你的账号里」。
 *
 * 404 的 body 里带 `model_not_found` 才是模型不可用；别的 404（比如路径写错）
 * 不是，那仍然是请求问题。
 */
export function isOpenKodoModelUnavailable(body: string): boolean {
  if (!body) return false
  const { code, message } = parseError(body)
  if (code === MODEL_NOT_FOUND) return true
  // 旧版本没有 code 时靠文案兜底。
  return (
    typeof message === "string"
    && /model[_ ]not[_ ]found|model\s+.*\s+not\s+found/i.test(message)
  )
}

/**
 * OpenKodo 回答「这个账号的并发额度用尽」。
 *
 * 它回 429 带 `concurrency_limit`：账号还有额度，但同时能跑的请求数满了。
 * 换 provider 重试是对的，而且该账号要短暂歇一下。
 */
export function isOpenKodoConcurrencyLimit(body: string): boolean {
  if (!body) return false
  const { code, message } = parseError(body)
  if (code === CONCURRENCY_LIMIT) return true
  return (
    typeof message === "string"
    && /concurrency[_ ]limit|too many concurrent/i.test(message)
  )
}
