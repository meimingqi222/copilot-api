import { asRecord } from "~/lib/json-shape"

export const KIRO_SEARCH_TYPE = "web_search_20250305"
export const KIRO_SEARCH_NAME = "web_search"
export const KIRO_SEARCH_QUERY = 200
export const KIRO_SEARCH_USES = 10
export const KIRO_SEARCH_RESULTS = 20
export const KIRO_SEARCH_BODY = 1 << 20
export const KIRO_SEARCH_TIMEOUT = 30_000
export const KIRO_SEARCH_PURPOSE = "__tool_use_purpose"

/** kiro-cli's web_search tool, as its agent offers it. */
export const KIRO_SEARCH_SPEC = {
  name: KIRO_SEARCH_NAME,
  description:
    "WebSearch looks up information that is outside the model's training data or cannot be reliably inferred from the current codebase/context.",
  inputSchema: {
    json: {
      type: "object",
      properties: {
        query: {
          type: "string",
          maxLength: KIRO_SEARCH_QUERY,
          description:
            "Search query (max 200 chars) - use concise keywords, not full sentences",
        },
        [KIRO_SEARCH_PURPOSE]: {
          type: "string",
          description: "A brief explanation why you are making this tool use.",
        },
      },
      required: ["query"],
    },
  },
}

export interface KiroHostedSearch {
  tool: unknown
  uses: number
  allowed: Array<string>
  blocked: Array<string>
}

export type KiroHostedSearchResult = KiroHostedSearch | { error: string } | null

function toolNameFor(value: unknown): string {
  const name = typeof value === "string" ? value : ""
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name
  return name.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
}

/** The request's hosted web search, as it asks for it. */
export function hostedSearch(req: {
  tools?: Array<unknown>
}): KiroHostedSearchResult {
  const tools = req.tools ?? []
  const searches = tools.filter((tool) => {
    const type = asRecord(tool)?.type
    return typeof type === "string" && type.startsWith("web_search")
  })
  const odd = searches.find((tool) => {
    const record = asRecord(tool)
    return (
      record?.type !== KIRO_SEARCH_TYPE || record?.name !== KIRO_SEARCH_NAME
    )
  })
  if (odd) {
    const record = asRecord(odd)
    return {
      error: `the hosted web search on Kiro is {type: "${KIRO_SEARCH_TYPE}", name: "${KIRO_SEARCH_NAME}"}, not {type: ${JSON.stringify(record?.type)}, name: ${JSON.stringify(record?.name ?? null)}}`,
    }
  }
  if (searches.length > 1) {
    return { error: "web_search is offered more than once" }
  }
  const tool = searches[0]
  if (!tool) return null
  if (
    tools.some(
      (candidate) =>
        candidate !== tool
        && toolNameFor(asRecord(candidate)?.name) === KIRO_SEARCH_NAME,
    )
  ) {
    return {
      error:
        "two tools are named web_search: the hosted web search and another",
    }
  }
  const record = asRecord(tool) ?? {}
  if (record.user_location) {
    return { error: "web_search's user_location isn't supported on Kiro" }
  }
  const list = (value: unknown): Array<string> =>
    Array.isArray(value) ?
      value
        .filter(
          (item): item is string => typeof item === "string" && !!item.trim(),
        )
        .map((item) => item.trim())
    : []
  const allowed = list(record.allowed_domains)
  const blocked = list(record.blocked_domains)
  if (allowed.length && blocked.length) {
    return {
      error: "web_search takes allowed_domains or blocked_domains, not both",
    }
  }
  const maxUses = record.max_uses
  if (
    maxUses !== null
    && maxUses !== undefined
    && !(Number.isInteger(maxUses) && (maxUses as number) > 0)
  ) {
    return {
      error: "web_search's max_uses must be a whole number of at least 1",
    }
  }
  return {
    tool,
    uses: Math.min(
      typeof maxUses === "number" ? maxUses : KIRO_SEARCH_USES,
      KIRO_SEARCH_USES,
    ),
    allowed,
    blocked,
  }
}

/** Anthropic domain filter semantics: host + subdomains, optional path. */
export function inKiroDomain(url: URL, domain: string): boolean {
  const slash = domain.indexOf("/")
  const host = (slash < 0 ? domain : domain.slice(0, slash))
    .replace(/^\*\./, "")
    .toLowerCase()
  const path = slash < 0 ? "" : domain.slice(slash)
  const hostname = url.hostname.toLowerCase()
  return (
    (hostname === host || hostname.endsWith(`.${host}`))
    && (!path || url.pathname.startsWith(path))
  )
}

const SEARCH_ERRORS: Record<string, string> = {
  invalid_tool_input: "the search query was missing or not text",
  query_too_long: `the search query was longer than ${KIRO_SEARCH_QUERY} characters`,
  max_uses_exceeded:
    "no more searches are allowed for this request; answer with what was found",
  too_many_requests: "the search service is rate limited",
  unavailable: "the search service is unavailable",
}

export function kiroSearchFailedText(code: string | undefined): string {
  return (
    "Web search failed: "
    + (SEARCH_ERRORS[code ?? ""] ?? String(code ?? "unavailable"))
  )
}

/** Strip token-shaped text and bound what an error may carry. */
export function kiroSecretless(value: unknown): string {
  return String(value ?? "")
    .replaceAll(/Bearer\s+\S+/gi, "Bearer …")
    .replaceAll(/\b(ksk_|aoa|aor)[A-Za-z0-9._-]{8,}/g, "…")
    .slice(0, 200)
}

const searched = new Map<string, string>()
const SEARCHED_KEEP = 64

export function keepKiroSearched(id: string, text: string): void {
  searched.set(id, text)
  if (searched.size > SEARCHED_KEEP) {
    searched.delete(searched.keys().next().value!)
  }
}

export function kiroSearchedText(id: string): string | undefined {
  return searched.get(id)
}

/** A web_search_tool_result told as text for the model; null when error. */
export function kiroSearchedResultText(
  block: Record<string, unknown>,
): string | null {
  if (!Array.isArray(block.content)) return null
  const kept = searched.get(String(block.tool_use_id ?? ""))
  if (kept) return kept
  if (block.content.length === 0) return "No results."
  return block.content
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => Boolean(item?.url))
    .map((item, index) => {
      const title =
        typeof item.title === "string" && item.title ? item.title : item.url
      const age =
        typeof item.page_age === "string" && item.page_age ?
          `\nPublished: ${item.page_age}`
        : ""
      return `[${index + 1}] ${title}\nURL: ${item.url}${age}`
    })
    .join("\n\n")
}

export function resetKiroSearchCacheForTest(): void {
  searched.clear()
}
