import { JotError } from '@shared/result'
import { fetchModelOnce, isRetryableModelStatus, isRetryableNetworkError, modelRetryAfter } from './model-request'

const FIRST_PROGRESS_MS = 90_000
const STREAM_IDLE_MS = 60_000
const SHORT_RETRIES_MS = [1000, 2000]
const TRANSIENT_RETRIES_MS = [...SHORT_RETRIES_MS, 15_000]

function hasOutputProgress(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false
  const event = data as { type?: string; choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[] }
  if (typeof event.type === 'string') {
    return /^(?:response\.(?:.+\.delta|output_item\.done)|content_block_delta|message_delta)$/.test(event.type)
  }
  return Array.isArray(event.choices) && event.choices.some(choice => choice.finish_reason
    || Object.entries(choice.delta ?? {}).some(([key, value]) => key !== 'role' && !!value))
}

/** 活动摘要的单次尝试。响应头、流式事件和超时都关联到同一个步骤。 */
export class ModelStepRequest {
  status?: number
  retryAfterMs?: number
  retryAdvice?: boolean
  networkError = false
  timedOut = false
  private timeout?: (message: string) => void
  private timer?: ReturnType<typeof setTimeout>
  private controller?: AbortController

  get phase(): 'request' | 'stream' {
    return this.status && this.status >= 200 && this.status < 300 ? 'stream' : 'request'
  }

  readonly fetch: typeof fetch = async (input, init) => {
    this.status = this.retryAfterMs = this.retryAdvice = undefined
    this.networkError = false
    this.arm(false)
    const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const ownSignal = this.controller?.signal
    const signal = ownSignal && upstream ? AbortSignal.any([ownSignal, upstream]) : ownSignal ?? upstream
    try {
      const response = await fetchModelOnce(input, { ...init, signal })
      this.status = response.status
      this.retryAfterMs = modelRetryAfter(response.headers)
      const advice = response.headers.get('x-should-retry')
      this.retryAdvice = advice === 'true' ? true : advice === 'false' ? false : undefined
      return response
    } catch (error) {
      this.networkError = isRetryableNetworkError(error)
      throw error
    }
  }

  start(onTimeout: (message: string) => void): void {
    this.status = this.retryAfterMs = this.retryAdvice = undefined
    this.networkError = this.timedOut = false
    this.controller = new AbortController()
    this.timeout = onTimeout
    this.arm(false)
  }

  onEvent(data: unknown): void {
    if (hasOutputProgress(data)) this.arm(true)
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timeout = undefined
  }

  abort(): void { this.controller?.abort() }

  private arm(streaming: boolean): void {
    if (!this.timeout) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timedOut = true
      this.timeout?.(streaming ? '模型响应流空闲超时' : '等待模型首个有效响应超时')
    }, streaming ? STREAM_IDLE_MS : FIRST_PROGRESS_MS)
    this.timer.unref()
  }
}

/** 模型调用失败后，决定本步骤何时再次尝试。 */
export function modelStepRetry(error: JotError, request: ModelStepRequest, retries: number): number | JotError {
  const message = error.message
  const status = request.status && request.status >= 400 ? request.status
    : Number(message.match(/(?:^|\bHTTP\s+|\bstatus(?: code)?\s*[:=]?\s*)([45]\d{2})\b/i)?.[1])
  if (/\b(?:context_length_exceeded|context_window_exceeded)\b/i.test(message)) return new JotError('LLM_CONTEXT_LIMIT', message)
  if ((status >= 400 && status < 500 && !isRetryableModelStatus(status)) || status === 501 || status === 505
    || /\b(?:invalid_api_key|insufficient_quota|model_not_found|authentication_error|permission_error|invalid_request_error)\b|请在支持的智能体中使用/i.test(message)) {
    return new JotError('INVALID_INPUT', message)
  }
  const transient = request.timedOut || request.networkError || request.retryAdvice === true || isRetryableModelStatus(status)
    || /\b(?:upstream_transport|overloaded(?:_error)?|temporarily unavailable|service unavailable|rate[ _]limit(?:_exceeded|_error)?|timed out|ECONNRESET|ETIMEDOUT|stream ended|socket hang up|terminated)\b|模型请求(?:超时|已超时或中断)/i.test(message)
  const backoff = (transient ? TRANSIENT_RETRIES_MS : SHORT_RETRIES_MS)[retries]
  if (request.retryAdvice === false || backoff === undefined) return new JotError('LLM_REQUEST_FAILED', message)
  const serverDelay = Math.ceil(request.retryAfterMs ?? 0)
  return Math.max(Math.round(backoff * (0.9 + Math.random() * 0.2)),
    Number.isFinite(new Date(Date.now() + serverDelay).getTime()) ? serverDelay : 0)
}
