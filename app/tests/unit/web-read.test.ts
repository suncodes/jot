import { lookup, type LookupAddress, type LookupAllOptions } from 'node:dns'
import { fetch, Response } from 'undici'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readWebPage } from '../../electron/web/read'

vi.mock('undici', async (importOriginal) => ({ ...await importOriginal<typeof import('undici')>(), fetch: vi.fn() }))
vi.mock('node:dns', async (importOriginal) => ({ ...await importOriginal<typeof import('node:dns')>(), lookup: vi.fn() }))

const request = vi.mocked(fetch)
const start = new URL('https://public.example/topic')
const text = (body: string, type = 'text/plain') => new Response(body, { headers: { 'content-type': type } })

beforeEach(() => request.mockReset())

describe('网页读取', () => {
  it('跟随公开重定向，返回静态正文与最终出处', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/article' } }))
      .mockResolvedValueOnce(text('<title>示例 &amp; 文档</title><nav>导航</nav><main><h2>安装</h2><p>第一步。</p><script>脚本</script><p hidden>隐藏</p></main>', 'text/html; charset=UTF-8'))
    const result = await readWebPage(start, 'auto')
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([start.href, 'https://public.example/article'])
    expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'manual' })
    expect(result).toMatchObject({ url: 'https://public.example/article', title: '示例 & 文档', text: '## 安装\n\n第一步。', readAt: expect.any(String) })
  })

  it('仓库地址读取默认分支的 README，并使用实际文件的出处', async () => {
    const url = 'https://github.com/demo/project/blob/stable/docs/README.md'
    const body = '# 示例\n\n```sh\npnpm install\n```'
    request.mockResolvedValueOnce(text(JSON.stringify({ html_url: url, content: Buffer.from(body).toString('base64'), encoding: 'base64' }), 'application/json'))
    const result = await readWebPage(new URL('https://github.com/demo/project'), 'auto')
    expect(String(request.mock.calls[0]?.[0])).toBe('https://api.github.com/repos/demo/project/readme')
    expect(result).toMatchObject({ url, title: 'demo/project README', text: body })
  })

  it('指定分支文件时保留路径和出处，主页模式直接读取页面', async () => {
    const file = new URL('https://github.com/demo/project/blob/feature/docs/GUIDE.md#setup')
    request.mockResolvedValueOnce(text('## 安装指南')).mockResolvedValueOnce(text('项目主页'))
    await expect(readWebPage(file, 'auto')).resolves.toMatchObject({ url: file.href, text: '## 安装指南' })
    expect(String(request.mock.calls[0]?.[0])).toBe('https://github.com/demo/project/raw/feature/docs/GUIDE.md')
    const repo = new URL('https://github.com/demo/project')
    await expect(readWebPage(repo, 'page')).resolves.toMatchObject({ url: repo.href, text: '项目主页' })
    expect(String(request.mock.calls[1]?.[0])).toBe(repo.href)
  })

  it('连接前拒绝本地目标，也校验重定向与 DNS 结果', async () => {
    await expect(readWebPage(new URL('http://127.0.0.1'), 'auto')).rejects.toThrow('公开网络地址')
    await expect(readWebPage(new URL('http://[::ffff:127.0.0.1]'), 'auto')).rejects.toThrow('公开网络地址')
    expect(request).not.toHaveBeenCalled()

    request.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/data' } }))
    await expect(readWebPage(start, 'auto')).rejects.toThrow('公开网络地址')
    expect(request).toHaveBeenCalledTimes(1)

    vi.mocked(lookup).mockImplementationOnce(((_host: string, _options: LookupAllOptions, callback: (error: Error | null, addresses: LookupAddress[]) => void) => {
      callback(null, [{ address: '127.0.0.1', family: 4 }])
    }) as typeof lookup)
    request.mockImplementationOnce((await vi.importActual<typeof import('undici')>('undici')).fetch)
    await expect(readWebPage(start, 'auto')).rejects.toThrow('没有可用的公开 IP 地址')
  })

  it('约束响应体并响应用户取消', async () => {
    request.mockResolvedValueOnce(new Response(new Uint8Array(2 * 1024 * 1024 + 1)))
    await expect(readWebPage(start, 'auto')).rejects.toThrow('超过 2 MiB')
    const controller = new AbortController()
    request.mockImplementationOnce((_input, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
    const pending = readWebPage(start, 'auto', controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow('已停止读取网页')
  })
})
