import { parse, type DefaultTreeAdapterTypes } from 'parse5'

type Element = DefaultTreeAdapterTypes.Element
type Node = DefaultTreeAdapterTypes.Node

const OMIT = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'aside', 'footer', 'form', 'button'])
const BLOCK = new Set(['article', 'section', 'div', 'p', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'ul', 'ol', 'table'])

function element(root: Node, tag: string): Element | undefined {
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    if ('tagName' in node && node.tagName === tag) return node
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; --index) pending.push(node.childNodes[index]!)
    }
  }
}

function text(root: Element): string {
  const parts: string[] = []
  function visit(node: Node, preformatted: boolean, depth: number): void {
    if ('value' in node) {
      parts.push(preformatted ? node.value : node.value.replace(/\s+/g, ' '))
      return
    }
    if (depth > 128 || !('tagName' in node) || OMIT.has(node.tagName)
      || node.attrs.some(attr => attr.name === 'hidden' || attr.name === 'aria-hidden' && attr.value === 'true')) return
    const tag = node.tagName
    const heading = /^h[1-6]$/.test(tag)
    const block = BLOCK.has(tag) || heading
    if (block || tag === 'li' || tag === 'br' || tag === 'tr') parts.push('\n')
    if (heading) parts.push('#'.repeat(Number(tag[1])) + ' ')
    if (tag === 'li') parts.push('- ')
    for (const child of node.childNodes) visit(child, preformatted || tag === 'pre', depth + 1)
    if (block || tag === 'li') parts.push('\n')
    if (tag === 'td' || tag === 'th') parts.push('\t')
  }
  visit(root, false, 0)
  return parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+\n/g, '\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function extractHtml(source: string): { title: string; text: string } {
  const document = parse(source)
  const title = element(document, 'title')
  const main = element(document, 'main') ?? element(document, 'article') ?? element(document, 'body')
  return { title: title ? text(title) : '', text: main ? text(main) : '' }
}
