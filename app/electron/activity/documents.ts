import fs from 'node:fs/promises'
import path from 'node:path'
import { ACTIVITY_CLIS, ACTIVITY_DIRECTORY, ACTIVITY_PROPERTY, isActivityDocument } from '@shared/activity'
import { JotError } from '@shared/result'
import type { Doc } from '@shared/types'
import type { IndexService } from '../index/index'
import { localIso } from '../util/time'
import { stringifyDoc } from '../vault/frontmatter'
import type { VaultService } from '../vault/vault'
import { activityId, activityText, matchesActivityTopics } from './system'
import type { ActivityEvent, ActivityRepository, ActivitySessionReference } from './types'

const facts = /<!-- jot-activity:facts -->\n([\s\S]*?)\n<!-- \/jot-activity:facts -->/
const summary = /<!-- jot-activity:summary -->\n([\s\S]*?)\n<!-- \/jot-activity:summary -->/
const entries = /<!-- jot-event ([a-f0-9]{64}) ([a-f0-9]{64}|-) (\d+) ([\w-]+) -->/g
const factTitle = '## 已采集记录'
const usageHeader = /^使用情况 · .+\n+/m
const reportFact = /^- \d{2}:\d{2}:\d{2} · (?:(?:本机提交|仓库提交) · |[^·\n]+ · (?:会话结论|工具结果) · )/
const markdown = (text: string): string => text.replace(/[\\`*_[\]{}<>|]/g, '\\$&')
const unescapeMarkdown = (text: string): string => text.replace(/\\([\\`*_[\]{}<>|])/g, '$1')

export function activityPath(date: string, repository?: ActivityRepository): string {
  const name = repository
    ? repository.name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/[. ]+$/, '').slice(0, 64) + '-' + repository.id.slice(0, 8)
    : '无仓库'
  return [ACTIVITY_DIRECTORY, name, date.slice(0, 4), date.slice(0, 7), date + '.md'].join('/')
}

export async function readActivity(vault: VaultService, rel: string): Promise<Doc | null> {
  if (!rel.startsWith(ACTIVITY_DIRECTORY + '/') || !rel.endsWith('.md') || vault.metadata.isAttachment(rel)) {
    throw new JotError('INVALID_INPUT', '请选择活动记录文档')
  }
  const state = await fs.lstat(vault.abs(rel)).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!state) return null
  if (!state.isFile() || state.isSymbolicLink()) throw new JotError('CONFLICT', '活动记录位置被其他文件占用')
  const document = await vault.read({ path: rel })
  if (document.invalidProperties || !isActivityDocument(document.properties)) throw new JotError('CONFLICT', '活动记录位置被其他文档占用')
  return document
}

function factLine(event: ActivityEvent): string {
  const label = event.sha ? (event.localCommit ? '本机提交' : '仓库提交') : event.cli ?? 'Git'
  const details = [
    event.sha ? 'SHA ' + event.sha : '',
    event.sha ? '分支 ' + (event.branch ?? '未核实') : '',
    event.author ? '作者 ' + event.author : '',
    event.session ? '会话 ' + event.session : '',
    event.source ? '来源 ' + event.source : '',
    event.cwd ? '工作目录 ' + activityText(event.cwd, 700) : '',
    event.model ? '模型 ' + event.model : '',
    event.tokens ? 'Token ' + event.tokens : '',
  ].filter(Boolean)
  const text = '- ' + event.at.slice(11, 19) + ' · ' + label + ' · ' + markdown(event.description)
    + (details.length ? ' · ' + details.map(markdown).join(' · ') : '')
  const files = (event.files ?? []).map(file => '  - ' + markdown(file))
  return [text + ' <!-- jot-event ' + event.key + ' ' + (event.sessionKey ?? '-') + ' ' + (event.tokens ?? 0) + ' '
    + (event.cli?.replaceAll(' ', '-') ?? 'Git') + ' -->', ...files].join('\n')
}

function usageLine(body: string): string {
  const counts = new Map<string, { sessions: Set<string>; tokens: number }>()
  for (const match of body.matchAll(entries)) {
    if (match[2] === '-') continue
    const name = match[4]!.replaceAll('-', ' ')
    const item = counts.get(name) ?? { sessions: new Set(), tokens: 0 }
    item.sessions.add(match[2]!)
    item.tokens += Number(match[3])
    counts.set(name, item)
  }
  return [...counts].map(([name, stat]) => name + ' ' + stat.sessions.size + ' 个会话'
    + (stat.tokens ? ' · ' + stat.tokens + ' Token' : '')).join('，')
}

export function activityMaterial(doc: Doc, full: boolean, endAt?: string): { text: string; previous?: string; through?: string } {
  const content = facts.exec(doc.body)?.[1] ?? ''
  const events = [...content.matchAll(entries)]
  const newest = events.at(-1)
  const endEvent = endAt === undefined ? newest : events.find(event => event[1] === endAt)
  const previous = full ? undefined : summary.exec(doc.body)?.[1]
  const last = previous ? events.find(event => event[1] === doc.properties?.activity_summary_through) : undefined
  const start = last ? content.indexOf('\n- ', last.index + last[0].length) : 0
  const end = endEvent && endEvent !== newest ? content.indexOf('\n- ', endEvent.index + endEvent[0].length) : content.length
  const text = !endEvent || start < 0 || end < 0 ? '' : content.slice(start, end).replace(/ <!-- jot-event .*? -->/g, '').replace(usageHeader, '').trim()
  return { text, through: endEvent?.[1], previous: last ? previous : undefined }
}

export function isActivityAppend(previous: Doc, current: Doc): boolean {
  const original = facts.exec(previous.body)?.[1]?.replace(usageHeader, '')
  const updated = facts.exec(current.body)?.[1]?.replace(usageHeader, '')
  return original !== undefined && (updated === original || updated?.startsWith(original + '\n') === true)
    && summary.exec(previous.body)?.[1] === summary.exec(current.body)?.[1]
    && previous.properties?.activity_summary_through === current.properties?.activity_summary_through
    && previous.properties?.activity_summary_body === current.properties?.activity_summary_body
    && previous.properties?.activity_repository === current.properties?.activity_repository
    && previous.properties?.activity_date === current.properties?.activity_date
}

export function canWriteActivitySummary(document: Doc): boolean {
  const previous = summary.exec(document.body)?.[1]
  return previous === undefined || activityId(previous) === document.properties?.activity_summary_body
}

export function activityDocuments(index: IndexService, date: string) {
  return index.allDocs().filter(doc => isActivityDocument(doc.properties) && doc.properties?.activity_date === date
    && doc.path.startsWith(ACTIVITY_DIRECTORY + '/'))
}

function factBlocks(text: string): string[] {
  return text.split(/(?=^- \d{2}:\d{2}:\d{2} · )/m)
}

export function activitySessionReferences(doc: Doc, topics: readonly string[] = []): ActivitySessionReference[] {
  const references = new Map<string, ActivitySessionReference>()
  const block = facts.exec(doc.body.replaceAll('\r\n', '\n'))?.[1] ?? ''
  const relevant = new Set<string>()
  for (const match of block.matchAll(/^- (\d{2}:\d{2}:\d{2}) · ([^·\n]+?) · (.+) <!-- jot-event [a-f0-9]{64} ([a-f0-9]{64}) \d+ [\w-]+ -->$/gm)) {
    const at = match[1]!, label = match[2]!, text = match[3]!, sessionKey = match[4]!
    const cli = ACTIVITY_CLIS.find(name => name === label)
    const source = /.* · 会话 ([^·]+) · 来源 ([^·]+?)(?: · 工作目录 ([^·]+?))?(?: · 模型 [^·]+)?(?: · Token \d+)?$/.exec(text)
    if (!cli || cli === 'Grok' || !source) continue
    const session = unescapeMarkdown(source[1]!.trim()), file = unescapeMarkdown(source[2]!.trim())
    if (session.length > 200 || !file || file !== path.basename(file)) continue
    const directory = unescapeMarkdown(source[3]?.trim() ?? '')
    const item = references.get(sessionKey) ?? { sessionKey, cli, session, firstAt: at, lastAt: at, files: [], directories: [] }
    if (at < item.firstAt) item.firstAt = at
    item.lastAt = at > item.lastAt ? at : item.lastAt
    if (!item.files.includes(file)) item.files.push(file)
    if (directory && !item.directories.includes(directory)) item.directories.push(directory)
    references.set(sessionKey, item)
    if (matchesActivityTopics(unescapeMarkdown(text), topics)) relevant.add(sessionKey)
  }
  return [...references.values()].filter(item => relevant.has(item.sessionKey))
}

/** 先提供成果和提交，任务目标与常规执行记录随后作为背景。 */
export function prioritizeActivityMaterial(text: string): string {
  const primary: string[] = [], context: string[] = []
  for (const block of factBlocks(text)) {
    if (reportFact.test(block)) primary.push(block.trimEnd())
    else if (/^- \d{2}:\d{2}:\d{2} · /.test(block) && !/^- [^·]+ · [^·]+ · 模型用量(?: · |$)/.test(block)) context.push(block.trimEnd())
  }
  return [...primary, ...context].filter(Boolean).join('\n')
}

/** 两种日报取同一份活动摘要和摘要之后的成果记录。 */
export function activityReportMaterial(doc: Doc, topics: readonly string[] = []): string {
  const saved = summary.exec(doc.body.replaceAll('\r\n', '\n'))?.[1]?.replace(/^## AI 活动摘要\s+/, '').trim()
  const matches = (text: string) => matchesActivityTopics(unescapeMarkdown(text), topics)
  let inTopic = false
  const selected = !saved || !topics.length ? saved : saved.split(/\n{2,}|\n(?=#{1,6}\s|[-*] |\d+\. )/).filter(section => {
    if (/^#{1,6}\s/.test(section)) inTopic = matches(section.split('\n', 1)[0]!)
    return inTopic || matches(section)
  }).join('\n\n')
  const pending = factBlocks(activityMaterial(doc, !saved).text).filter(block => reportFact.test(block) && matches(block)).join('').trim()
  return [selected && '已保存的活动摘要\n' + selected, pending && '待核对的活动证据\n' + pending].filter(Boolean).join('\n\n')
}

export async function writeFacts(vault: VaultService, rel: string, date: string, events: ActivityEvent[], repository?: ActivityRepository): Promise<boolean> {
  const document = await readActivity(vault, rel)
  const block = document ? facts.exec(document.body) : undefined
  if (document && !block) throw new JotError('CONFLICT', '活动记录的采集区已被移除')
  const existing = block?.[1] ?? factTitle
  const seen = new Set([...existing.matchAll(entries)].map(match => match[1]))
  const added = events.sort((a, b) => a.at.localeCompare(b.at)).filter(event => {
    if (seen.has(event.key)) return false
    seen.add(event.key)
    return true
  })
  if (!added.length) return false
  const separator = '\n'
  const content = existing.replace(usageHeader, '') + separator + added.map(factLine).join(separator)
  const counts = usageLine(content)
  const rendered = counts ? content.replace(factTitle, factTitle + '\n\n使用情况 · ' + counts + '\n') : content
  const section = '<!-- jot-activity:facts -->\n' + rendered + '\n<!-- /jot-activity:facts -->'
  const body = document && block
    ? document.body.slice(0, block.index) + section + document.body.slice(block.index + block[0].length)
    : '# ' + markdown(repository?.name ?? '无仓库') + ' · ' + date + '\n\n' + section + '\n'
  await vault.writeExport(rel, stringifyDoc({
    ...document?.properties, [ACTIVITY_PROPERTY]: true, occurred_at: date, activity_date: date, activity_repository: repository?.id,
  }, body), document?.hash ?? null)
  return true
}

export async function writeActivitySummary(vault: VaultService, document: Doc, text: string, tags: string[], model: string, through?: string): Promise<void> {
  const previous = summary.exec(document.body)
  if (!canWriteActivitySummary(document)) {
    throw new JotError('CONFLICT', '活动摘要已被手动编辑，已保留现有正文')
  }
  const body = '## AI 活动摘要\n\n' + text.replace(/<!--\s*\/?jot-activity:/gi, '&lt;!-- jot-activity:').trim()
  const section = '<!-- jot-activity:summary -->\n' + body + '\n<!-- /jot-activity:summary -->'
  const next = previous
    ? document.body.slice(0, previous.index) + section + document.body.slice(previous.index + previous[0].length)
    : document.body.trimEnd() + '\n\n' + section + '\n'
  await vault.writeExport(document.path, stringifyDoc({
    ...document.properties, activity_summary_body: activityId(body), activity_summary_through: through,
    activity_summary_model: model, activity_summary_at: localIso(),
    tags: [...new Set([...document.classification.tags, ...tags.map(tag => activityText(tag, 40)).filter(Boolean)])],
  }, next), document.hash)
}
