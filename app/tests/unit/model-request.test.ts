import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchModel } from '../../electron/llm/model-request'

const url = 'https://model.invalid/v1/chat/completions'
afterEach(() => vi.restoreAllMocks())

describe('公共模型请求', () => {
  it('临时连接异常和限流后沿用同一载荷与限时', async () => {
    const failure = new TypeError('fetch failed', { cause: Object.assign(new Error('连接断开'), { code: 'ECONNRESET' }) })
    const throttled = new Response('请求过多', { status: 429, headers: { 'retry-after-ms': '0' } })
    const cancel = vi.spyOn(throttled.body!, 'cancel')
    const send = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(failure).mockResolvedValueOnce(throttled)
      .mockResolvedValueOnce(new Response('已恢复'))

    const body = JSON.stringify({ model: 'fixture', stream: true })
    expect(await (await fetchModel(url, { method: 'POST', body })).text()).toBe('已恢复')
    expect(send).toHaveBeenCalledTimes(3)
    expect(cancel).toHaveBeenCalledOnce()
    for (const [input, options] of send.mock.calls) {
      expect(input).toBe(url)
      expect(options).toMatchObject({ method: 'POST', body })
      expect(options?.signal).toBe(send.mock.calls[0]![1]?.signal)
    }
  })

  it.each([
    { status: 401 },
    { status: 503, headers: { 'x-should-retry': 'false' } },
    { status: 429, headers: { 'retry-after': '61' } },
  ])('保留无法立即重试的 HTTP $status 原始错误', async options => {
    const response = new Response('原始错误信息', options)
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    expect(await fetchModel(url)).toBe(response)
    expect(await response.text()).toBe('原始错误信息')
    expect(send).toHaveBeenCalledOnce()
  })

  it('取消时结束退避等待', async () => {
    const upstream = new AbortController()
    const response = new Response('服务繁忙', { status: 503, headers: { 'retry-after': '60' } })
    const cancel = vi.spyOn(response.body!, 'cancel')
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    const pending = fetchModel(url, { signal: upstream.signal })
    try {
      await expect.poll(() => cancel.mock.calls.length).toBe(1)
    } finally { upstream.abort() }
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(send).toHaveBeenCalledOnce()
  })
})
