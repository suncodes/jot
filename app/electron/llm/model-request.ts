import { createRequire } from 'node:module'
import type { Dispatcher } from 'undici'

export const MODEL_REQUEST_TIMEOUT_MS = 10 * 60_000

// Node 24 的早期版本通过旧 Dispatcher 注册环境代理。加载 Undici 8 时保留原路由。
const legacyDispatcherKey = Symbol.for('undici.globalDispatcher.1')
const runtime = globalThis as typeof globalThis & { [legacyDispatcherKey]?: Dispatcher }
const nodeDispatcher = runtime[legacyDispatcherKey]
const { Dispatcher1Wrapper, getGlobalDispatcher }: typeof import('undici') = createRequire(import.meta.url)('undici')
if (nodeDispatcher && runtime[legacyDispatcherKey] !== nodeDispatcher) runtime[legacyDispatcherKey] = nodeDispatcher

// Node 默认的 HTTP 首包和流式空闲超时是 5 分钟。仅在模型请求中调整。
const dispatcher = new Dispatcher1Wrapper((nodeDispatcher ?? getGlobalDispatcher()).compose(dispatch => (options, handler) =>
  dispatch({ ...options, headersTimeout: MODEL_REQUEST_TIMEOUT_MS, bodyTimeout: MODEL_REQUEST_TIMEOUT_MS }, handler)))
export const fetchModel: typeof fetch = (input, init) => {
  const deadline = AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS)
  const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const signal = upstream ? AbortSignal.any([upstream, deadline]) : deadline
  // dispatcher 是 Node 内置 fetch 的扩展，DOM 的 RequestInit 不声明该字段。
  const options = { ...init, dispatcher, signal }
  return fetch(input, options as RequestInit)
}
