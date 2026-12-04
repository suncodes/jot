import fs from 'node:fs'
import { z } from 'zod'
import { planWorkReport, type WorkReportPlan, type WorkReportRequest, type WorkReportSource } from '@shared/work-reports'
import { JotError } from '@shared/result'
import { activityDocuments, activityReportMaterial, activitySessionReferences, readActivity } from '../activity/documents'
import type { SessionReadPosition } from '../activity/sessions'
import { readPage, type ReadRange } from '../agent/read-page'
import { hashText } from '../vault/vault'
import { writeJson } from '../util/fs'
import type { Core } from '../core'

const reportIndexPath = '.jot/work-report-coverage.json'
export const workReportCoverage = z.object({
  covered: z.array(z.string().trim().min(1).max(250)).max(40),
  deferred: z.array(z.object({ result: z.string().trim().min(1).max(300), next: z.string().trim().min(1).max(250) }).strict()).max(15),
}).strict()
type Coverage = z.infer<typeof workReportCoverage>
const coverageIndexSchema = z.record(z.string(), z.array(z.object({ bodyHash: z.string(), savedAt: z.string(), coverage: workReportCoverage })))
type CoverageIndex = z.infer<typeof coverageIndexSchema>

export class WorkReportService {
  constructor(private readonly core: Core) {}

  profiles() { return this.core.extensions.workReportProfiles() }

  async prepare(source: WorkReportSource, request: WorkReportRequest) {
    const paths = source.kind === 'paths' ? source.paths : await this.profilePaths(source)
    return planWorkReport(paths, request, this.core.now())
  }

  async draftTopics(plan: WorkReportPlan, allowed: (path: string) => boolean): Promise<string[]> {
    const draft = plan.days.find(day => day.date === plan.date)?.draftPath
    if (!draft || !allowed(draft) || !await this.core.vault.noteTargetExists(draft)) return []
    const { body } = await this.core.vault.read({ path: draft })
    const topics = new Set<string>()
    for (const line of body.split(/\r?\n/)) {
      const label = /^(?:#{3,6}\s+|[-*]\s+|\d+[.、]\s*)(.+)/.exec(line.trim())
      if (!label) continue
      const name = label[1]!.split(/[:：]/, 1)[0]!.replace(/[*_`]/g, '').trim()
      if (name.length < 2 || name.length > 40 || /^(?:今日|明日|后续|待办|工程进展|工作日志|日报|记录|计划|进展|OKR)/i.test(name)) continue
      if (!/^#{3,6}\s+|[:：]/.test(line.trim())) continue
      topics.add(name)
      if (topics.size >= 12) break
    }
    return [...topics]
  }

  private async coverageIndex(): Promise<CoverageIndex> {
    try { return coverageIndexSchema.parse(JSON.parse(await fs.promises.readFile(this.core.vault.abs(reportIndexPath), 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw new JotError('IO_ERROR', '日报覆盖记录无法读取，请检查本库的工作报告数据')
    }
  }

  async continuity(source: WorkReportSource, date: string, includePrevious: boolean, allowed: (path: string) => boolean, signal?: AbortSignal) {
    return this.core.mutate(async () => {
      signal?.throwIfAborted()
      const plan = await this.prepare(source, { kind: 'daily', date })
      const index = await this.coverageIndex()
      const read = async (path: string, onlyDeferred = false) => {
        signal?.throwIfAborted()
        const candidates = index[path]?.filter(record => !onlyDeferred || record.coverage.deferred.length) ?? []
        if (!candidates.length || !allowed(path) || !await this.core.vault.noteTargetExists(path)) return null
        const doc = await this.core.vault.read({ path })
        const matched = candidates.find(record => record.bodyHash === hashText(doc.body))
        if (!matched) return null
        return { path, deferred: matched.coverage.deferred, ...(!onlyDeferred ? { covered: matched.coverage.covered, savedAt: matched.savedAt } : {}) }
      }
      return { current: await read(plan.path), previous: plan.previousDay ? await read(plan.previousDay.reportPath, !includePrevious) : null }
    })
  }

  async activity(date: string, range: ReadRange, topics: readonly string[], allowed: (path: string) => boolean, signal?: AbortSignal) {
    await this.core.idle()
    return this.core.mutate(async () => {
      const blocks: string[] = []
      const references: { line: number; activityPath: string; sessionKey: string }[] = []
      let line = 1
      for (const doc of activityDocuments(this.core.index, date)) {
        signal?.throwIfAborted()
        if (!allowed(doc.path)) continue
        const current = await readActivity(this.core.vault, doc.path)
        if (!current) continue
        const material = activityReportMaterial(current, topics)
        const sessions = activitySessionReferences(current, topics).sort((a, b) => b.lastAt.localeCompare(a.lastAt))
        if (!material && !sessions.length) continue
        const cues = sessions.map((item, index) => {
          references.push({ line: line + index + 2, activityPath: doc.path, sessionKey: item.sessionKey })
          return `${item.cli} ${item.session} · sessionKey ${item.sessionKey} · ${item.firstAt}–${item.lastAt}`
        })
        const block = ['来源文件 · ' + doc.path, cues.length ? '可回溯的 CLI 会话\n' + cues.join('\n') : '', material].filter(Boolean).join('\n')
        blocks.push(block)
        line += block.split('\n').length + 1
      }
      const page = readPage({ body: blocks.join('\n\n'), bodyStartLine: 1 }, range)
      const sessions = references.filter(item => item.line >= page.lineStart && item.line <= page.lineEnd)
        .map(({ activityPath, sessionKey }) => ({ activityPath, sessionKey }))
      return { date, text: page.text, ...(sessions.length ? { sessions } : {}), nextRead: page.next ? { date, ...page.next, ...(topics.length ? { topics } : {}) } : null }
    })
  }

  async configuredSource(): Promise<WorkReportSource> {
    const { profiles, issues } = await this.profiles()
    const configured = profiles.filter(profile => profile.paths.root)
    const profile = configured[0]
    if (configured.length !== 1 || !profile) throw new JotError('INVALID_INPUT',
      issues[0]?.message ?? '请调用 work_reports.profiles 后指定可用工作日记入口，或提供完整 paths')
    return { kind: 'profile', extensionId: profile.extensionId, profileId: profile.profileId }
  }

  async session(activityPath: string, sessionKey: string, topics: readonly string[], allowed: (path: string) => boolean,
    position?: SessionReadPosition, signal?: AbortSignal) {
    const root = this.core.vault.path
    await this.core.idle()
    signal?.throwIfAborted()
    if (root !== this.core.vault.path) throw new JotError('CONFLICT', '笔记库已切换，请重新查询活动记录')
    if (!allowed(activityPath)) throw new JotError('WRITE_DENIED', '活动记录超出本轮限定材料')
    const doc = await readActivity(this.core.vault, activityPath)
    signal?.throwIfAborted()
    if (root !== this.core.vault.path) throw new JotError('CONFLICT', '笔记库已切换，请重新查询活动记录')
    if (!doc) throw new JotError('NOT_FOUND', '活动记录已不存在')
    const reference = activitySessionReferences(doc).find(item => item.sessionKey === sessionKey)
    const date = doc.properties?.activity_date
    if (!reference || typeof date !== 'string') throw new JotError('NOT_FOUND', '此活动记录中没有该 CLI 会话')
    if (!activityDocuments(this.core.index, date).some(entry => entry.path === activityPath)) throw new JotError('NOT_FOUND', '活动记录未登记，请重新查询')
    const result = await this.core.activity.readSession(reference, date, topics, allowed, position, signal)
    const { next, ...page } = result
    return { ...page, nextRead: next ? { activityPath, sessionKey, topics, position: next } : null }
  }

  private async profilePaths(source: Extract<WorkReportSource, { kind: 'profile' }>) {
    const result = await this.profiles()
    const profile = result.profiles.find(profile => profile.extensionId === source.extensionId && profile.profileId === source.profileId)
    if (!profile) throw new JotError('NOT_FOUND', '工作日记入口不存在或不可用，请重新查询 work_reports.profiles。'
      + result.issues.filter(issue => issue.extensionId === source.extensionId).map(issue => issue.message).join('；'))
    return profile.paths
  }

  async write(source: WorkReportSource, request: WorkReportRequest, body: string, signal?: AbortSignal, coverage?: Coverage) {
    if (signal?.aborted) throw new JotError('CANCELLED', '操作已停止')
    if (coverage && request.kind !== 'daily') throw new JotError('INVALID_INPUT', '覆盖和顺延记录只用于工作日报')
    const target = await this.prepare(source, request)
    const result: { updated: string[]; failed: { path: string; message: string }[] } = { updated: [], failed: [] }
    await this.core.mutate(async () => {
      if (signal?.aborted) throw new JotError('CANCELLED', '操作已停止')
      try {
        const vault = this.core.vault
        const present = await vault.noteTargetExists(target.path)
        const current = coverage && present ? await vault.read({ path: target.path }) : undefined
        if (coverage) {
          const index = await this.coverageIndex(), bodyHash = hashText(body)
          const previous = current && index[target.path]?.find(record => record.bodyHash === hashText(current.body))
          const savedAt = previous?.bodyHash === bodyHash ? previous.savedAt : this.core.now().toISOString()
          index[target.path] = [{ bodyHash, savedAt, coverage }, ...(previous && previous.bodyHash !== bodyHash ? [previous] : [])]
          await writeJson(vault.abs(reportIndexPath), index)
        }
        signal?.throwIfAborted()
        if (present) await vault.saveCurrentBody(target.path, body, current?.body)
        else await vault.createText(target.path, body)
        const saved = await vault.read({ path: target.path })
        if (saved.body !== body) throw new JotError('IO_ERROR', '报告已写入，但回读正文与本次提交不一致，请检查当前文件后再处理')
        result.updated.push(target.path)
      } catch (error) { result.failed.push({ path: target.path, message: (error as Error).message }) }
    })
    await this.core.idle()
    return { path: target.path, ...result,
      ...(result.updated.includes(target.path) ? { link: '[' + target.path.split('/').at(-1) + '](' + encodeURI(target.path).replace(/[?#()[\]]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()) + ')' } : {}) }
  }
}
