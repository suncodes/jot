import { lookup } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, fetch, type Response } from 'undici'
import { httpUrl } from '@shared/web-links'
import type { WebCitation } from '@shared/types'
import { extractHtml } from './html'

const TIMEOUT_MS = 15_000
const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const REDIRECT = new Set([301, 302, 303, 307, 308])
const nonPublic = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublic.addSubnet(address, bits)
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) nonPublic.addSubnet(address, bits, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function publicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !nonPublic.check(address)
  return family === 6 && globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6')
}

// DNS 校验和连接使用同一批解析结果，重定向也走此连接器。
const lookupPublic: LookupFunction = (hostname, options, done) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error, '', 0)
    const allowed = addresses.filter(result => publicAddress(result.address))
    const selected = allowed[0]
    if (!selected) return done(new Error('目标没有可用的公开 IP 地址'), '', 0)
    if (options.all) return done(null, allowed)
    done(null, selected.address, selected.family)
  })
}

function publicUrl(value: string): URL {
  const url = httpUrl(value)
  if (!url) throw new Error('只支持无凭据的 HTTP(S) 链接')
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '')
  if (isIP(host) ? !publicAddress(host) : !host.includes('.') || /\.(localhost|local)$/.test(host)) {
    throw new Error('只允许访问公开网络地址')
  }
  return url
}

interface Download {
  url: URL
  contentType: string
  bytes: Buffer
}

class HttpFailure extends Error {
  constructor(readonly status: number) { super(`网页请求失败（HTTP ${status}）`) }
}

async function readBody(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, bytes)
      bytes += chunk.value.byteLength
      if (bytes > MAX_BYTES) throw new Error('网页响应超过 2 MiB')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function download(address: URL, dispatcher: Agent, signal: AbortSignal, accept = 'text/html,application/xhtml+xml,text/*,application/json'): Promise<Download> {
  let url = address
  for (let redirects = 0; redirects <= MAX_REDIRECTS; ++redirects) {
    url = publicUrl(url.href)
    const response = await fetch(url, { dispatcher, signal, redirect: 'manual', credentials: 'omit', headers: { Accept: accept, 'User-Agent': 'Jot' } })
    try {
      if (REDIRECT.has(response.status)) {
        const location = response.headers.get('location')
        if (!location) throw new Error('网页重定向缺少目标地址')
        url = new URL(location, url)
        continue
      }
      if (!response.ok) throw new HttpFailure(response.status)
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType && !/^(text\/|application\/(?:xhtml\+xml|json|vnd\.github\+json)(?:\s*;|$))/i.test(contentType)) throw new Error('该地址未返回可读的网页或文本')
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('网页响应超过 2 MiB')
      return { url, contentType, bytes: await readBody(response) }
    } finally {
      if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
    }
  }
  throw new Error('网页重定向次数过多')
}

function decode({ contentType, bytes }: Download): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(bytes.toString('latin1', 0, 4096))?.[1]
  if (charset) {
    try { return new TextDecoder(charset).decode(bytes) } catch { /* 按 UTF-8 读取未识别的编码标记 */ }
  }
  return new TextDecoder().decode(bytes)
}

export interface WebPage extends Omit<WebCitation, 'excerpt'> { text: string }
export type WebView = 'auto' | 'page'

export async function readWebPage(address: URL, view: WebView, cancel?: AbortSignal): Promise<WebPage> {
  const url = publicUrl(address.href)
  const deadline = AbortSignal.timeout(TIMEOUT_MS)
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline
  const dispatcher = new Agent({ connect: { lookup: lookupPublic } })
  const page = (source: URL, title: string, body: string): WebPage => {
    const text = body.replace(/\r\n?/g, '\n').trim()
    if (!text) throw new Error('网页未返回可读正文，页面可能需要登录或脚本渲染')
    return { url: source.href, title: (title || source.hostname).replace(/\s+/g, ' ').trim().slice(0, 160), readAt: new Date().toISOString(), text }
  }
  try {
    const github = view === 'auto' && url.hostname === 'github.com' && !url.port
    const repo = github ? /^\/([\w.-]+)\/([\w.-]+)\/?$/.exec(url.pathname) : null
    if (repo) {
      const name = `${repo[1]}/${repo[2]}`
      const api = new URL(`https://api.github.com/repos/${name}/readme`)
      try {
        const result = await download(api, dispatcher, signal, 'application/vnd.github+json')
        const data = JSON.parse(decode(result)) as { html_url?: string; encoding?: string; content?: string }
        const source = typeof data.html_url === 'string' ? httpUrl(data.html_url) : undefined
        if (source?.origin === 'https://github.com' && source.pathname.toLowerCase().startsWith(`/${name.toLowerCase()}/blob/`)
          && data.encoding === 'base64' && typeof data.content === 'string') {
          source.hash = url.hash
          return page(source, `${name} README`, Buffer.from(data.content, 'base64').toString('utf8'))
        }
      } catch (error) {
        if (!(error instanceof HttpFailure) || ![403, 404, 429].includes(error.status)) throw error
      }
    }
    const blob = github ? /^\/([\w.-]+\/[\w.-]+)\/blob\/(.+)$/.exec(url.pathname) : null
    const target = blob ? new URL(`https://github.com/${blob[1]}/raw/${blob[2]}`) : url
    const result = await download(target, dispatcher, signal)
    const body = decode(result)
    const html = /^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(result.contentType)
      || !result.contentType && /^\s*<(?:!doctype\s+html|html\b)/i.test(body)
    if (html) {
      const parsed = extractHtml(body)
      return page(result.url, parsed.title, parsed.text)
    }
    return page(blob ? url : result.url, blob ? url.pathname.split('/').at(-1) ?? '' : '', body)
  } catch (error) {
    if (cancel?.aborted) throw new Error('已停止读取网页')
    if (deadline.aborted) throw new Error('网页读取超时')
    if (error instanceof TypeError && error.cause instanceof Error) throw new Error(`网页连接失败：${error.cause.message}`)
    throw error
  } finally {
    await dispatcher.destroy().catch(() => {})
  }
}
