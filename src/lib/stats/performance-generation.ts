// "解码 TPS"（首字后速率）的共享计算。
//
// 与 `usage_stats.tps` 的端到端口径不同：这里的耗时从**首个有效输出**算起，
// 不含首字等待（TTFT），等价于 1000/TPOT。三个性能视图（按模型 / 按供应商 /
// 按通道）必须共用同一套判定与钳位，否则同一份数据会算出三个不同的速率。

import type { RequestPerformance } from "~/lib/request-performance"
import type { UsageRawRow } from "~/lib/stats/types"

/**
 * 最短可测生成窗口：整块吐出（整段回答落在几毫秒内）没有解码速度可言，
 * 该样本不参与解码 TPS。
 *
 * 不能用固定的 tok/s 上限来判定突发：Fireworks Nexus 的 ultrafast 模型
 * 实测可持续跑到 1000–2700 tok/s；按 800 tok/s 过滤会把快样本全部删掉，
 * 只剩慢样本，聚合出的解码 TPS 反而低于端到端 TPS。
 */
const MIN_GENERATION_WINDOW_MS = 100

/**
 * 异常值保险：短窗口内涌入几千 token 的分片突发仍可能算出几万 tok/s。
 * 与前端 `formatTps` / `getChannelTps` 的钳位一致。
 */
const MAX_PLAUSIBLE_TPS = 10_000

interface GenerationSample {
  tokens: number
  generationMs: number
}

/**
 * 该行的"首输出后"生成样本。返回 undefined 表示这行不参与解码 TPS：
 * 非流式行没有首输出边界，历史行没有 performance_json，零输出行没有意义。
 * 已知缓冲或突发样本不参与；不能用端到端 TPS 替代缺失的解码速度。
 */
export function readGenerationSample(
  row: UsageRawRow,
): GenerationSample | undefined {
  const metrics = readRequestPerformance(row)
  if (!metrics || metrics.decodeTpsEligible === false) return undefined
  const generationMs = metrics.generationMs
  if (
    row.streaming !== 1
    || typeof generationMs !== "number"
    || !Number.isFinite(generationMs)
    || generationMs < MIN_GENERATION_WINDOW_MS
    || row.completion_tokens <= 0
    // 整块吐出（几毫秒内落下整段输出）没有解码速度可言，直接排除；用端到端
    // TPS 反推耗时会把首字等待混进解码口径，把该供应商的解码速度压低。
    || row.completion_tokens / (generationMs / 1000) > MAX_PLAUSIBLE_TPS
  )
    return undefined
  return { tokens: row.completion_tokens, generationMs }
}

// 一次性能请求会把同一批行对象依次交给按模型 / 按供应商 / 按通道三个聚合函数，
// 用行对象身份缓存解析结果，避免同一段 JSON 被 parse 三遍。
const parsedByRow = new WeakMap<UsageRawRow, RequestPerformance | null>()

export function readRequestPerformance(
  row: UsageRawRow,
): RequestPerformance | undefined {
  const cached = parsedByRow.get(row)
  if (cached !== undefined) return cached ?? undefined
  const parsed = parseRequestPerformance(row.performance_json)
  parsedByRow.set(row, parsed ?? null)
  return parsed
}

function parseRequestPerformance(
  raw: string | null | undefined,
): RequestPerformance | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<RequestPerformance> | null
    if (
      value?.version !== 1
      || typeof value.endpoint !== "string"
      || (value.transport !== "http" && value.transport !== "ws")
      || typeof value.translated !== "boolean"
    )
      return undefined
    return value as RequestPerformance
  } catch {
    return undefined
  }
}
