import fs from 'node:fs/promises'
import path from 'node:path'
import Database from 'better-sqlite3'
import { activityFiles, jsonObject, readLines } from './read'
import { fields, sessionItems, sessionTime, string } from './session-events'
import { activityId, activityText } from './system'
import type { ActivityEvent, ActivitySource, SessionContext, SessionCursor } from './types'

const EVIDENCE_VERSION = 1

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
      next[key] = previous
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
      if (stat.size > 24 * 1024 * 1024) throw new Error('Gemini 会话文件超过 24 MB 采集上限')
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
    next[key] = { offset, size: stat.size, mtime: stat.mtimeMs, birthtime: stat.birthtimeMs, context, evidenceVersion: EVIDENCE_VERSION }
  }
  return { events, next }
}
