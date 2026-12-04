import { EXTENSION_IDENTIFIER } from '@shared/commands'
import { calendarDate } from '@shared/date-paths'
import { JotError } from '@shared/result'
import { z } from 'zod'
import { workReportPaths, workReportRequest, appExtensionId } from '../extensions/schema'
import { workReportCoverage } from '../operations/work-reports'
import { operation } from './operation-base'
import type { WorkReportSource } from '@shared/work-reports'

const source: z.ZodType<WorkReportSource> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('profile'), extensionId: appExtensionId, profileId: z.string().min(1).max(80).regex(EXTENSION_IDENTIFIER) }).strict(),
  z.object({ kind: z.literal('paths'), paths: workReportPaths }).strict(),
])
const example = { source: { kind: 'profile' as const, extensionId: 'work-diary', profileId: 'today' }, request: { kind: 'daily' as const, date: '2026-11-24' } }
const topics = z.array(z.string().trim().min(1).max(100)).max(12).optional()
const sessionKey = z.string().regex(/^[a-f0-9]{64}$/)
const date = z.string().superRefine((value, ctx) => {
  try { calendarDate(value) }
  catch (error) { ctx.addIssue({ code: 'custom', message: (error as Error).message }) }
})

const progressDateLabel = /^(?!完成|工作|进展|成果|推进)(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*日|昨[天日晚]|前一日|上一日|当[天日]|今[天日]|晚间|夜间|加班|补[报记]|补记录|跨[日天]|完成|工作|进展|成果|推进|[\s，、·-])+$/

function mergeProgressLabels(body: string): string {
  let inProgress = false
  return body.split(/(?<=\n)/).flatMap(line => {
    if (/^#{1,2}\s/.test(line)) inProgress = /^##\s+今日进展(?:\s|$)/.test(line)
    const subheading = /^#{3,6}\s+(.+?)\s*$/.exec(line)
    if (inProgress && subheading && progressDateLabel.test(subheading[1]!)) return []
    if (!inProgress) return [line]
    const content = line.replace(/^([ \t]*(?:(?:[-*+]|\d+[.、])[ \t]+)?)(\*\*)?(?:[（(【\[]([^）)】\]\r\n]+)[）)】\]][：:]?|([^：:\r\n]+)[：:])(\*\*)?[ \t]*/,
      (whole, prefix: string, bold?: string, bracketed?: string, inline?: string, close?: string) => {
        const label = (bracketed ?? inline ?? '').trim()
        if (!progressDateLabel.test(label.replace(/\*\*$/, '').trim())) return whole
        return prefix + (bold && !close && !label.endsWith('**') ? bold : '')
      })
      .replace(/[（(【\[]([^（()）【】[\]\r\n]+)[）)】\]]/g,
        (whole, label: string) => progressDateLabel.test(label.trim()) ? '' : whole)
    return content !== line && /^(?:\s|[-*+]|\d+[.、]|#{3,6})*$/.test(content) ? [] : [content]
  }).join('')
}

export const workReportActions = [
  operation('work_reports.profiles', '只读工作日记入口名称、启停和路径；多入口需选择。停用不阻止读取已配置路径；不含模板正文或密钥。', z.object({}).strict(), {}, false,
    (_input, context) => context.app.workReports.profiles(), '查看报告配置'),
  operation('work_reports.prepare', '计算报告范围与正式目标，返回 source 和 request 供后续使用。只有一个已配置入口时可省略 source；也可传已查询的 profile 或明确 paths。日报提供前一日路径供跨日补记。', z.object({ source: source.optional(), request: workReportRequest }).strict(), example, false,
    async (input, context) => {
      const selected = input.source ?? context.workReport?.previousWrite?.source ?? await context.app.workReports.configuredSource()
      const plan = await context.app.workReports.prepare(selected, input.request)
      if (context.workReport && plan.kind === 'daily') {
        context.workReport.plan = plan
        context.workReport.source = selected
        context.workReport.topics = await context.app.workReports.draftTopics(plan, path => context.files.allowed(path, context.scope))
      }
      return { ...plan, source: selected, ...(context.workReport?.topics?.length ? { topics: context.workReport.topics } : {}) }
    }, '确定报告范围'),
  operation('work_reports.activity', '按日期读取本库活动摘要、其后积累的成果证据及已登记的 CLI 会话引用。topics 可传项目名或事项关键词，省略时沿用 prepare 从目标日草稿提取的工作主线。按 nextRead 继续。', z.object({
    date,
    topics, lineStart: z.number().int().positive().optional(), columnStart: z.number().int().positive().optional(),
  }).strict(), { date: '2026-11-24' }, false,
  async ({ date, topics, ...range }, context) => {
    const report = context.workReport
    const prior = report?.previousWrite
    if (report && !report.plan && prior) {
      report.plan = await context.app.workReports.prepare(prior.source, prior.request)
      report.source = prior.source
      report.topics = await context.app.workReports.draftTopics(report.plan, path => context.files.allowed(path, context.scope))
    }
    if (report?.plan && date !== report.plan.date && (!report.includePrevious || date !== report.plan.previousDay?.date)) {
      throw new JotError('WRITE_DENIED', '本轮日报的取材范围以目标日和用户明确要求的跨日补记为准')
    }
    const allowed = (path: string) => context.files.allowed(path, context.scope)
    const selectedTopics = topics?.length ? topics : report?.topics ?? []
    const result = await context.app.workReports.activity(date, range, selectedTopics, allowed, context.signal)
    report?.readDates.add(date)
    for (const session of result.sessions ?? []) context.registerSession?.(session.activityPath, session.sessionKey)
    if (report?.verifySessions && result.sessions?.length && range.lineStart === undefined) {
      const excerpts = []
      for (const session of result.sessions.slice(0, selectedTopics.length ? 2 : 1)) {
        try {
          const page = await context.app.workReports.session(session.activityPath, session.sessionKey, selectedTopics, allowed, undefined, context.signal)
          excerpts.push({ ...session, items: page.items, nextRead: page.nextRead })
        } catch (error) {
          context.signal?.throwIfAborted()
          excerpts.push({ ...session, issue: error instanceof JotError ? error.message : '原始会话不可读，请沿活动记录核对' })
        }
      }
      return { ...result, excerpts }
    }
    return result
  }, '读取当天活动成果'),
  operation('work_reports.session', '用本轮 work_reports.activity 结果中的活动记录路径和 sessionKey 回溯选定来源的原始 Agent CLI 会话。只读活动日期的目标、结论和关键工具结果，按 nextRead 继续。topics 可复用相关项目词。', z.object({
    activityPath: z.string().min(1).max(1000), sessionKey, topics,
    position: z.object({ file: sessionKey, offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict().optional(),
  }).strict(), { activityPath: 'content/活动记录/无仓库/2026/2026-11/2026-11-24.md', sessionKey: '0'.repeat(64) }, false,
  ({ activityPath, sessionKey, topics = [], position }, context) => {
    if (context.readSession && !context.readSession(activityPath, sessionKey)) throw new JotError('WRITE_DENIED', '请先读取对应日期的活动记录，使用本轮返回的会话引用')
    return context.app.workReports.session(activityPath, sessionKey, topics, path => context.files.allowed(path, context.scope), position, context.signal)
  }, '核对原始 CLI 会话'),
  operation('work_reports.continuity', '读取目标日报的覆盖记录和上一日报已明确登记的顺延事项。includePrevious 仅在用户要求加班或跨日补记时设为 true，以查看上一日报的覆盖范围和保存时间。遵守本轮材料范围。', z.object({ source, date, includePrevious: z.boolean().optional() }).strict(),
    { source: example.source, date: example.request.date }, false,
    (input, context) => context.app.workReports.continuity(input.source, input.date, input.includePrevious === true && context.workReport?.includePrevious !== false,
      path => context.files.allowed(path, context.scope), context.signal), '读取日报覆盖与顺延'),
  operation('work_reports.write', '保存单个正式报告并保留属性。source 和 request 直接复用 prepare 返回值；同一日报追改可同时省略两者，沿用本次准备或上次成功保存的目标。body 只传正文，日报默认省略来源。coverage.covered 填已汇报成果，deferred 填明确顺延的实际结果和下一步。', z.object({ source: source.optional(), request: workReportRequest.optional(), body: z.string().min(1).max(500000), coverage: workReportCoverage.optional() }).strict(),
    { ...example, body: '# 工作日报\n\n已完成有材料依据的工作。', coverage: { covered: ['完成接口联调'], deferred: [] } }, true,
    async (input, context) => {
      const report = context.workReport
      const fallback = report?.plan && report.source ? { source: report.source, request: report.plan.request } : report?.previousWrite
      const target = input.source && input.request ? { source: input.source, request: input.request } : !input.source && !input.request ? fallback : undefined
      if (!target) throw new JotError('INVALID_INPUT', '请沿用 work_reports.prepare 返回的 source 和 request。修订同一日报时可省略两者')
      if (report?.plan && (JSON.stringify(report.source) !== JSON.stringify(target.source)
        || report.plan.request.kind !== target.request.kind || report.plan.request.date !== target.request.date)) {
        throw new JotError('INVALID_INPUT', '请沿用本轮 prepare 的 source 和 request，或同时省略两者使用已选定的日报目标')
      }
      if (target.request.kind === 'daily' && report?.deferRequested && !input.coverage?.deferred.length) {
        throw new JotError('INVALID_INPUT', '本轮要求顺延。请在 coverage.deferred 填写实际结果 result 和下一步 next，再保存日报')
      }
      if (report && !report.plan && (report.includePrevious || report.deferRequested || input.coverage) && target.request.kind === 'daily') {
        report.plan = await context.app.workReports.prepare(target.source, target.request)
        report.source = target.source
      }
      if (input.coverage && report?.plan?.date && !report.readDates.has(report.plan.date)) {
        throw new JotError('INVALID_INPUT', '请先调用 work_reports.activity 读取目标日的相关活动，再保存完整日报')
      }
      const previous = report?.plan?.previousDay?.date
      if (input.coverage && report?.includePrevious && previous && !report.readDates.has(previous)) {
        throw new JotError('INVALID_INPUT', '本轮包含跨日补记，请先用 work_reports.activity 核对前一日相关进展')
      }
      const body = target.request.kind === 'daily' && report?.includePrevious && !report.showActivityDates ? mergeProgressLabels(input.body) : input.body
      return context.app.workReports.write(target.source, target.request, body, context.signal, input.coverage)
    }, '保存工作报告'),
]
