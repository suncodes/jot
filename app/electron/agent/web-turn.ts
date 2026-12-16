import { ulid } from 'ulid'
import type { ChatMessage, WebCitation } from '@shared/types'
import { httpUrl } from '@shared/web-links'
import { readWebPage, type WebPage, type WebView } from '../web/read'
import { estimateInputTokens } from './budget'
import { ToolInputError } from './tool-errors'

const PAGE_LENGTH = 8000
const MAX_CALLS = 8
const LINK = /https?:\/\/[^\s<>"'`，。！？；、）】》」』]+/gi

function linkText(value: string): string {
  const closing: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const pending: string[] = []
  let end = 0
  for (; end < value.length; ++end) {
    const char = value[end]!
    if (closing[char]) pending.push(closing[char])
    else if (')]}'.includes(char) && pending.pop() !== char) break
  }
  return value.slice(0, end).replace(/[.,!?;:]+$/, '')
}

function addressKey(url: URL): string {
  const key = new URL(url)
  key.hash = ''
  return key.href
}

export interface ReadUrlArgs {
  url: string
  view?: WebView
  start?: number
}

export type ReadUrlTool = (args: ReadUrlArgs, signal?: AbortSignal) => Promise<{ output: string; summary: string }>

export function createWebReadTurn(question: string, history: ChatMessage[], cite: (marker: string, source: WebCitation) => void, cancel: AbortSignal) {
  const allowed = new Set<string>()
  for (const text of [question, ...history.filter(message => message.role === 'user').map(message => message.text)]) {
    for (const match of text.matchAll(LINK)) {
      const url = httpUrl(linkText(match[0]))
      if (url) allowed.add(addressKey(url))
    }
  }
  if (!allowed.size) return undefined

  const pages = new Map<string, Promise<WebPage>>()
  let calls = 0
  let inputRoom = 0
  const read: ReadUrlTool = async ({ url: input, view = 'auto', start = 0 }, toolSignal) => {
    const url = httpUrl(input)
    if (!url || !allowed.has(addressKey(url))) throw new ToolInputError('请使用用户在对话中提供的 HTTP(S) 链接')
    if (calls >= MAX_CALLS) throw new ToolInputError('本轮已达到网页读取次数上限')
    ++calls
    const signal = toolSignal ? AbortSignal.any([cancel, toolSignal]) : cancel
    const key = `${view}:${url.href}`
    let pending = pages.get(key)
    if (!pending) {
      pending = readWebPage(url, view, signal)
      pages.set(key, pending)
    }
    const { text, ...source } = await pending
    if (start >= text.length) throw new ToolInputError('起始位置超出网页正文范围')
    const marker = 'web-' + ulid()
    const serialize = (end: number) => JSON.stringify({ ...source, requestedUrl: input, citation: `[^${marker}]`, text: text.slice(start, end), nextStart: end < text.length ? end : undefined })
    const cost = (output: string) => estimateInputTokens([{ role: 'tool', content: output }])
    // 为工具调用参数和模型的续答留余量，分页和并行读取都计入本轮余量。
    const available = inputRoom - 1024
    let end = Math.min(start + PAGE_LENGTH, text.length)
    if (cost(serialize(end)) > available) {
      let low = start, high = end
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (cost(serialize(middle)) <= available) low = middle
        else high = middle - 1
      }
      end = low
    }
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n\n', end - 2) + 2
      if (paragraph > start + (end - start) / 2) end = paragraph
      if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) --end
    }
    if (end <= start) throw new ToolInputError('当前轮的模型输入预算不足，请根据已有材料回答或在新一轮继续')
    const output = serialize(end)
    inputRoom -= cost(output)
    const excerpt = text.slice(start, end)
    cite(marker, { ...source, excerpt: excerpt.trim().slice(0, 320) })
    return { output, summary: source.title }
  }
  return { read, setInputRoom: (tokens: number) => { inputRoom = tokens } }
}
