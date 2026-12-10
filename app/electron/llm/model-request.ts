import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import type { Dispatcher } from 'undici'

export const MODEL_REQUEST_TIMEOUT_MS = 10 * 60_000
const MAX_RETRIES = 10
const MAX_SERVER_RETRY_DELAY_MS = 60_000
const RETRYABLE_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
])

export function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false
  const causes: unknown[] = error.cause instanceof AggregateError ? error.cause.errors : [error.cause]
  return causes.some(cause => cause instanceof Error && RETRYABLE_NETWORK_CODES.has((cause as NodeJS.ErrnoException).code ?? ''))
}

export function isRetryableModelStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500 && status !== 501 && status !== 505
}

function isRetryableResponse(response: Response): boolean {
  return response.headers.get('x-should-retry') !== 'false' && isRetryableModelStatus(response.status)
}

export function modelRetryAfter(headers: Headers): number | undefined {
  const retryAfterMs = headers.get('retry-after-ms')
  if (retryAfterMs && Number.isFinite(Number(retryAfterMs))) return Math.max(0, Number(retryAfterMs))
  const retryAfter = headers.get('retry-after')
  if (!retryAfter) return undefined
  const seconds = Number(retryAfter)
  const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000
  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : undefined
}

// Node 24 的早期版本通过旧 Dispatcher 注册环境代理。加载 Undici 8 时保留原路由。
const legacyDispatcherKey = Symbol.for('undici.globalDispatcher.1')
const runtime = globalThis as typeof globalThis & { [legacyDispatcherKey]?: Dispatcher }
const nodeDispatcher = runtime[legacyDispatcherKey]
const { Dispatcher1Wrapper, getGlobalDispatcher }: typeof import('undici') = createRequire(import.meta.url)('undici')
if (nodeDispatcher && runtime[legacyDispatcherKey] !== nodeDispatcher) runtime[legacyDispatcherKey] = nodeDispatcher

// Node 默认的 HTTP 首包和流式空闲超时是 5 分钟。仅在模型请求中调整。
const dispatcher = new Dispatcher1Wrapper((nodeDispatcher ?? getGlobalDispatcher()).compose(dispatch => (options, handler) =>
  dispatch({ ...options, headersTimeout: MODEL_REQUEST_TIMEOUT_MS, bodyTimeout: MODEL_REQUEST_TIMEOUT_MS }, handler)))

// dispatcher 是 Node 内置 fetch 的扩展，DOM 的 RequestInit 不声明该字段。
export const fetchModelOnce: typeof fetch = (input, init) => fetch(input, { ...init, dispatcher } as RequestInit)

export const fetchModel: typeof fetch = async (input, init) => {
  const deadline = AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS)
  const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const signal = upstream ? AbortSignal.any([upstream, deadline]) : deadline
  const options = { ...init, signal }
  const body = init?.body ?? (input instanceof Request ? input.body : null)
  const maxRetries = body == null || typeof body === 'string' ? MAX_RETRIES : 0
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < maxRetries
    const backoffMs = Math.min(500 * 2 ** attempt, 8_000)
    let response: Response
    try {
      response = await fetchModelOnce(input, options)
    } catch (error) {
      if (!canRetry || signal.aborted || !isRetryableNetworkError(error)) throw error
      await delay(backoffMs, undefined, { signal })
      continue
    }
    if (!canRetry || signal.aborted || !isRetryableResponse(response)) return response
    const delayMs = modelRetryAfter(response.headers) ?? backoffMs
    if (delayMs > MAX_SERVER_RETRY_DELAY_MS) return response
    await response.body?.cancel().catch(() => {})
    await delay(delayMs, undefined, { signal })
  }
}
