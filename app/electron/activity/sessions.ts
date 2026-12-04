import fs from 'node:fs/promises'
import path from 'node:path'
import Database from 'better-sqlite3'
import { JotError } from '@shared/result'
import { insidePath, samePath } from '../agent/file-paths'
import { activityFiles, jsonObject, readLines } from './read'
import { fields, sessionItems, sessionTime, string } from './session-events'
import { activityId, activityText, environmentPath, matchesActivityTopics } from './system'
import type { ActivityEvent, ActivitySessionReference, ActivitySource, SessionContext, SessionCursor } from './types'

const EVIDENCE_VERSION = 1
const GEMINI_LIMIT = 24 * 1024 * 1024

function sessionFile(source: ActivitySource, name: string): boolean {
  if (source.cli === 'Gemini CLI') return /^session-.+\.json$/i.test(name)
  if (source.cli === 'Grok') return name === 'session_search.sqlite' || /\.sqlite$/i.test(name)
  return /\.jsonl$/i.test(name) && (source.cli !== 'Codex' || name.startsWith('rollout-'))
}

function collectGrok(file: string, source: ActivitySource, since: number): ActivityEvent[] {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 800 })
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_docs'").get()
    if (!table) return []
    const rows = db.prepare('SELECT session_id, cwd, updated_at, title FROM session_docs WHERE updated_at>=? ORDER BY updated_at').all(Math.floor(since / 1000))
    return rows.flatMap(value => {
      const row = fields(value)
      const session = string(row.session_id)
      const at = sessionTime(row.updated_at)
      const title = activityText(row.title)
      return session && at && Date.parse(at) >= since
        ? [{ key: activityId(source.id, session, at, title), at, cli: source.cli, session, sessionKey: activityId(source.id, session),
          cwd: string(row.cwd), source: path.basename(file), description: title ? '会话索引 · ' + title : '会话索引已更新' }]
        : []
    })
  } finally { db.close() }
}

async function geminiEntries(file: string): Promise<{ context: SessionContext; entries: unknown[] } | null> {
  const document = jsonObject(await fs.readFile(file, 'utf8'))
  if (!document) return null
  const marker = await fs.readFile(path.join(path.dirname(path.dirname(file)), '.project_root'), 'utf8').catch(() => '')
  return { context: { id: string(document.sessionId), cwd: string(document.cwd ?? document.projectRoot) ?? string(marker.trim()) },
    entries: Array.isArray(document.messages) ? document.messages : [] }
}

export async function collectSessions(source: ActivitySource, cursors: Record<string, SessionCursor>, since: number,
  signal: AbortSignal, evidenceSince = since): Promise<{ events: ActivityEvent[]; next: Record<string, SessionCursor> }> {
  const next: Record<string, SessionCursor> = {}
  const events: ActivityEvent[] = []
  const files = (await Promise.all(source.roots.map(root => activityFiles(root, name => sessionFile(source, name), source.cli === 'Gemini CLI' ? 2 : 5)))).flat()
  for (const file of files) {
    signal.throwIfAborted()
    const stat = await fs.stat(file).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!stat?.isFile()) continue
    const key = activityId(source.id, file)
    const previous = cursors[key]
    if (!previous && stat.mtimeMs < since) continue
    const backfill = previous && previous.evidenceVersion !== EVIDENCE_VERSION && stat.mtimeMs >= evidenceSince
    if (previous && !backfill && previous.size === stat.size && previous.mtime === stat.mtimeMs && previous.birthtime === stat.birthtimeMs
      && source.cli !== 'Grok') {
      next[key] = previous.file ? previous : { ...previous, file }
      continue
    }
    if (source.cli === 'Grok') {
      events.push(...collectGrok(file, source, since))
      continue
    }
    const continued = previous && previous.birthtime === stat.birthtimeMs && previous.size <= stat.size && previous.mtime <= stat.mtimeMs
      && !(previous.size === stat.size && previous.mtime !== stat.mtimeMs)
    let context: SessionContext = continued && !backfill ? structuredClone(previous.context) : {}
    let offset = continued && !backfill ? previous.offset : 0
    const read = (entry: Record<string, unknown>, position: number): void => {
      const items = sessionItems(source.cli, entry, context)
      const at = sessionTime(entry.timestamp ?? fields(entry.message).timestamp ?? fields(entry.payload).timestamp)
      if (!at || Date.parse(at) < since || !items.length) return
      const session = context.id ?? path.basename(file)
      const marker = string(entry.uuid ?? entry.id) ?? String(entry.ordinal ?? position)
      for (const [index, item] of items.entries()) {
        // 旧游标重读会话时保留已登记的事实，只补入成果证据。
        const replayed = backfill && continued && (source.cli === 'Gemini CLI' || position < previous.offset)
        if (replayed && (item.evidence ? Date.parse(at) < evidenceSince : source.cli !== 'Gemini CLI')) continue
        const identity = item.evidence ? [item.evidence, item.description] : [String(index)]
        events.push({
          ...item, key: activityId(source.id, session, marker, ...identity), at, cwd: context.cwd,
          session, sessionKey: activityId(source.id, session), source: path.basename(file), cli: source.cli, model: context.model,
        })
      }
    }
    if (source.cli === 'Gemini CLI') {
      if (stat.size > GEMINI_LIMIT) throw new Error('Gemini 会话文件超过 24 MB 采集上限')
      const data = await geminiEntries(file)
      if (!data) {
        if (previous) next[key] = previous
        continue
      }
      context = data.context
      data.entries.forEach((entry, index) => read(fields(entry), index))
      offset = stat.size
    } else {
      offset = await readLines(file, offset, stat.size, (line, position) => {
        const entry = jsonObject(line)
        if (entry) read(entry, position)
      }, signal)
    }
    next[key] = { file, offset, size: stat.size, mtime: stat.mtimeMs, birthtime: stat.birthtimeMs, context, evidenceVersion: EVIDENCE_VERSION }
  }
  return { events, next }
}

export interface SessionReadPosition { file: string; offset: number }

interface SessionExcerpt {
  at: string
  type: 'request' | 'conclusion' | 'tool'
  text: string
}

async function transcriptFiles(source: ActivitySource, reference: ActivitySessionReference, cursors: Record<string, SessionCursor>, signal?: AbortSignal) {
  const known = Object.entries(cursors).flatMap(([key, cursor]) => cursor.file && key === activityId(source.id, cursor.file)
    && reference.files.includes(path.basename(cursor.file)) ? [cursor.file] : [])
  const files: { file: string; cursor: SessionCursor }[] = []
  for (const root of source.roots) {
    signal?.throwIfAborted()
    const realRoot = await fs.realpath(root).catch(() => undefined)
    if (!realRoot) continue
    const available = known.filter(file => insidePath(file, root))
    const legacy = reference.files.some(name => !available.some(file => path.basename(file) === name))
      ? await activityFiles(root, name => reference.files.includes(name) && sessionFile(source, name), source.cli === 'Gemini CLI' ? 2 : 5)
      : []
    for (const candidate of new Set([...available, ...legacy])) {
      signal?.throwIfAborted()
      if (!sessionFile(source, path.basename(candidate))) continue
      const stat = await fs.lstat(candidate).catch(() => undefined)
      const saved = cursors[activityId(source.id, candidate)]
      if (!stat?.isFile() || !saved || saved.birthtime !== stat.birthtimeMs || stat.size < saved.size) continue
      if ((stat.size === saved.size || source.cli === 'Gemini CLI') && stat.mtimeMs !== saved.mtime) continue
      const file = await fs.realpath(candidate).catch(() => undefined)
      if (file && insidePath(file, realRoot) && !files.some(existing => samePath(existing.file, file))) files.push({ file, cursor: saved })
    }
  }
  return files
}

export async function readCollectedSession(source: ActivitySource, reference: ActivitySessionReference, cursors: Record<string, SessionCursor>,
  date: string, topics: readonly string[], allowed: (file: string) => boolean, position?: SessionReadPosition, signal?: AbortSignal) {
  if (source.cli === 'Grok') throw new JotError('UNSUPPORTED_FORMAT', '该来源只采集会话索引，缺少可读取的问答记录')
  const found = await transcriptFiles(source, reference, cursors, signal)
  if (!found.length) throw new JotError('NOT_FOUND', '对应的原始 CLI 会话文件已移动、删除或不可读')
  const files = found.filter(({ file }) => allowed(file))
  if (!files.length) throw new JotError('WRITE_DENIED', '原始 CLI 会话超出本轮限定材料，请使用活动记录中已有的证据')
  const positionIndex = position ? files.findIndex(({ file }) => activityId(file) === position.file) : 0
  if (positionIndex < 0) throw new JotError('CONFLICT', '会话文件已变化，请重新读取')
  const items: SessionExcerpt[] = []
  const context: SessionContext = {}
  const { file, cursor } = files[positionIndex]!, offset = position?.offset ?? 0
  let valid = false, inTopic = !topics.length, characters = 0
  const read = (entry: Record<string, unknown>, index: number): void | false => {
    signal?.throwIfAborted()
    const events = sessionItems(source.cli, entry, context, true)
    if ((context.id ?? path.basename(file)) !== reference.session) return
    valid = true
    const at = sessionTime(entry.timestamp ?? fields(entry.message).timestamp ?? fields(entry.payload).timestamp)
    for (const event of events) {
      const request = event.description.startsWith('用户任务 · ')
      if (request) inTopic = matchesActivityTopics(event.description, topics)
      const directory = context.cwd ? environmentPath(context.cwd, source.distribution) : undefined
      if (!at?.startsWith(date + 'T') || index < offset || directory && reference.directories.length && !reference.directories.some(value => samePath(directory, value))) continue
      if (!inTopic && !matchesActivityTopics(event.description, topics)) continue
      const type = request ? 'request' : event.evidence === 'assistant' ? 'conclusion' : 'tool'
      if (request || event.evidence === 'assistant' || event.evidence === 'tool' || /^(?:执行检查|工具调用|文件操作) · /.test(event.description)) {
        items.push({ at, type, text: event.description })
        characters += event.description.length
      }
    }
    if (index >= offset && (items.length >= 12 || characters >= 5200)) return false
  }
  let next: SessionReadPosition | null = null
  if (source.cli === 'Gemini CLI') {
    if ((await fs.stat(file)).size > GEMINI_LIMIT) throw new JotError('UNSUPPORTED_FORMAT', 'Gemini 会话超过 24 MB 读取上限')
    const data = await geminiEntries(file)
    if (data) {
      Object.assign(context, data.context)
      const index = data.entries.findIndex((entry, index) => read(fields(entry), index) === false)
      if (index >= 0 && index + 1 < data.entries.length) next = { file: activityId(file), offset: index + 1 }
    }
  } else {
    const size = cursor.offset
    if (offset > size) throw new JotError('CONFLICT', '会话分页位置超出已采集范围，请重新读取')
    let stopped = false
    const end = await readLines(file, 0, size, (line, index) => {
      const entry = jsonObject(line)
      if (entry && read(entry, index) === false) { stopped = true; return false }
    }, signal)
    if (stopped && end < size) next = { file: activityId(file), offset: end }
  }
  if (!next && positionIndex + 1 < files.length) next = { file: activityId(files[positionIndex + 1]!.file), offset: 0 }
  if (!valid && !next) throw new JotError('NOT_FOUND', '原始会话标识与活动记录不一致')
  return { cli: source.cli, session: reference.session, date, items, next }
}
