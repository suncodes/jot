import { modelSettings } from '../helpers/models'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { createWorkReportOptions, planWorkReport, type WorkReportPaths, type WorkReportPlan, type WorkReportProfiles, type WorkReportSource } from '@shared/work-reports'
import { AgentFiles } from '../../electron/agent/files'
import { activityPath, writeActivitySummary, writeFacts } from '../../electron/activity/documents'
import { activityId } from '../../electron/activity/system'
import { operationHelp, runOperation, type OperationContext } from '../../electron/agent/operations'
import { agentScript, isAgentRequest } from '../helpers/fake-llm'
import { testApp } from '../helpers/test-app'

let app: Awaited<ReturnType<typeof testApp>>
let context: OperationContext
let events: AgentEvent[]
let usesModel: boolean
const paths = (patch: Partial<WorkReportPaths> = {}): WorkReportPaths => ({
  root: 'content/研发/工作', draftDirectory: '草稿/{{yyyy}}年/{{MM}}月', reportDirectory: '正式/{{yyyy}}-{{MM}}',
  worklogDirectory: 'content/工程日志', filename: '{{dd}}日.md', ...patch,
})
const profileSource: WorkReportSource = { kind: 'profile', extensionId: 'work-diary', profileId: 'today' }
const explicit = (patch: Partial<WorkReportPaths> = {}): WorkReportSource => ({ kind: 'paths', paths: paths(patch) })
const invoke = <T = unknown>(operation: string, args: object = {}) => runOperation(operation, args, context) as Promise<T>
async function install(ai = false) {
  fs.cpSync(path.resolve(import.meta.dirname, '../../resources/app-extensions/work-diary'), path.join(app.appExtensionCandidates, 'work-diary'), { recursive: true })
  const preview = await app.call('extensions:previewImport', { source: { kind: 'bundled', id: 'work-diary' } })
  await app.call('extensions:confirmImport', { token: preview!.token, installAiPlugin: ai })
  if (ai) await app.call('capabilities:setPluginEnabled', { id: 'work-report', enabled: true })
}
async function configure(id = 'today', options = paths()) {
  return app.call('extensions:saveProfile', { id: 'work-diary',
    profile: { ...(id === 'today' ? { id } : {}), commandId: 'today', name: id === 'today' ? '研发工作' : '其他工作',
      options: { ...createWorkReportOptions(), ...options } } })
}
beforeEach(async () => {
  events = []; usesModel = false
  app = await testApp((event, data) => { if (event === 'agent:event') events.push(structuredClone(data as AgentEvent)) })
  app.clock('2026-11-24T12:00:00+08:00')
  const files = new AgentFiles({ vault: app.core.vault, index: app.core.index, operations: () => app.core.operations,
    mutate: run => app.core.mutate(run), changed: () => app.core.idle(), moved: paths => app.core.agent.moveReferences(paths), trashed: () => {} })
  context = { app: app.core.operations, files, scope: {}, conversationId: app.core.agent.create().conversationId, confirm: vi.fn(async () => false) }
})
afterEach(async () => {
  vi.restoreAllMocks()
  try { if (!usesModel) expect(app.fake.requests).toHaveLength(0) }
  finally { await app.close() }
})

describe('W4 工作报告配置与材料计划', () => {
  it('未安装时公开查询为空，省略来源不会创建配置或内容', async () => {
    expect(await invoke('work_reports.profiles')).toEqual({ profiles: [], issues: [] })
    expect(fs.existsSync(app.file('.jot/app-extensions.json'))).toBe(false)
    expect(await app.core.vault.listFiles()).toEqual([])
    await expect(invoke('work_reports.prepare', { request: { kind: 'daily' } })).rejects.toThrow('可用工作日记入口')
    await expect(invoke('work_reports.prepare', { source: profileSource, request: { kind: 'daily' } })).rejects.toThrow('入口不存在')
  })

  it('公开路径读取唯一配置，停用可用，不读取模板／AI包或重注册命令', async () => {
    await install(); await configure()
    const reload = vi.spyOn(app.core.extensions, 'reload')
    const templates = vi.spyOn(app.core.templates, 'read')
    const aiCatalog = vi.spyOn(app.core.capabilities, 'catalog')
    const result = await invoke<WorkReportProfiles>('work_reports.profiles')
    expect(result).toEqual({ profiles: [{ extensionId: 'work-diary', profileId: 'today', name: '研发工作', enabled: false, paths: paths() }], issues: [] })
    expect(JSON.stringify(result)).not.toMatch(/template|apiKey/)
    expect(reload).not.toHaveBeenCalled(); expect(templates).not.toHaveBeenCalled(); expect(aiCatalog).not.toHaveBeenCalled()
    const prepared = await invoke<WorkReportPlan>('work_reports.prepare', { source: profileSource, request: { kind: 'daily' } })
    expect(prepared.days[0]!.draftPath).toBe('content/研发/工作/草稿/2026年/11月/2、日报/24日.md')
    expect(prepared.request).toEqual({ kind: 'daily', date: '2026-11-24' })
    expect(await invoke('work_reports.prepare', { request: { kind: 'daily' } })).toEqual(prepared)
    expect(fs.existsSync(app.file(paths().root!))).toBe(false)
  })

  it('多入口明确选择，实时读取外部配置变动，个人日记不冒充工作配置', async () => {
    await install(); await configure(); const other = await configure('other', paths({ root: 'content/另一个工作' }))
    let result = await invoke<WorkReportProfiles>('work_reports.profiles')
    expect(result.profiles).toHaveLength(2)
    expect((await invoke<WorkReportPlan>('work_reports.prepare', { source: { ...profileSource, profileId: other.id }, request: { kind: 'daily' } })).path).toMatch(/^content\/另一个工作\//)
    const config = await app.core.extensionState.getConfiguration()
    config.extensions['work-diary']!.profiles[0]!.options = { ...createWorkReportOptions(), ...paths({ root: 'content/外部修改' }) }
    app.write('.jot/app-extensions.json', JSON.stringify(config))
    result = await invoke<WorkReportProfiles>('work_reports.profiles')
    expect(result.profiles[0]!.paths.root).toBe('content/外部修改')
    const manifestPath = '.jot/app-extensions/work-diary/extension.json'
    const manifest = JSON.parse(fs.readFileSync(app.file(manifestPath), 'utf8'))
    manifest.commands = [{ ...manifest.commands[0], action: 'daily-note', defaults: { directory: null, filename: '{{dd}}.md', template: { kind: 'none' } } }]
    app.write(manifestPath, JSON.stringify(manifest))
    const mismatched = await invoke<WorkReportProfiles>('work_reports.profiles')
    expect(mismatched.profiles).toEqual([])
    expect(mismatched.issues[0]!.message).toContain('选项与清单动作不匹配')
  })

  it('未配置根目录明确报错；损坏配置和清单不能伪装成无配置', async () => {
    await install()
    expect((await invoke<WorkReportProfiles>('work_reports.profiles')).profiles[0]!.paths.root).toBeNull()
    await expect(invoke('work_reports.prepare', { source: profileSource, request: { kind: 'daily' } })).rejects.toThrow('工作根目录')
    await configure()
    app.write('.jot/app-extensions/work-diary/extension.json', '{}')
    const result = await invoke<WorkReportProfiles>('work_reports.profiles')
    expect(result.profiles).toEqual([]); expect(result.issues).toHaveLength(1)
    await expect(invoke('work_reports.prepare', { source: profileSource, request: { kind: 'daily' } })).rejects.toThrow('不可用')
    app.write('.jot/app-extensions.json', '{"broken":true}')
    await expect(invoke('work_reports.profiles')).rejects.toThrow('配置格式无效')
  })

  it('跨年周报定位两月草稿及OKR，唯一目标在结束月，无文件操作', async () => {
    const result = await invoke<WorkReportPlan>('work_reports.prepare', { source: explicit(), request: { kind: 'weekly', date: '2025-12-31' } })
    expect(result).toMatchObject({ from: '2025-12-29', to: '2026-01-02', path: 'content/研发/工作/正式/2026-01/3、周报/2025-12-29~2026-01-02.md', worklogDirectory: 'content/工程日志' })
    expect(result.days.map(day => day.date)).toEqual(['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02'])
    expect(result.days.at(-1)!.draftPath).toBe('content/研发/工作/草稿/2026年/01月/2、日报/02日.md')
    expect(result.months.map(month => month.month)).toEqual(['2025-12', '2026-01'])
    expect(result.months[1]!.draftOkrPath).toContain('2026年/01月/1、OKR/2026年01月OKR.md')
    expect(await app.core.vault.listFiles()).toEqual([])
  })

  it('月报包含相交的跨月周报，排除不相交的上月工作周；路径及日期统一校验', async () => {
    app.clock('2026-12-15T12:00:00+08:00')
    const result = await invoke<WorkReportPlan>('work_reports.prepare', { source: explicit(), request: { kind: 'monthly', date: '2026-11-03' } })
    expect(result.days).toHaveLength(30)
    expect(result.weekly.at(-1)).toMatchObject({ from: '2026-11-30', to: '2026-12-04', path: expect.stringContaining('正式/2026-12/') })
    expect(result.weekly.some(week => week.to < result.from)).toBe(false)
    for (const invalid of [
      { source: explicit({ root: '../outside' }), request: { kind: 'daily' } },
      { source: explicit({ reportDirectory: '草稿/{{yyyy}}年/{{MM}}月' }), request: { kind: 'daily' } },
      { source: explicit(), request: { kind: 'daily', date: '2026-02-30' } },
      { source: explicit(), request: { kind: 'unknown' } },
      { source: explicit(), request: { kind: 'daily' }, path: 'content/任意.md' },
    ]) await expect(invoke('work_reports.prepare', invalid)).rejects.toThrow()
    expect(operationHelp('work_reports').map(action => 'name' in action ? action.name : '')).toEqual([
      'work_reports.profiles', 'work_reports.prepare', 'work_reports.activity', 'work_reports.session', 'work_reports.continuity', 'work_reports.write',
    ])
  })

  it('按指定日期读活动摘要与新增证据，遵守限定材料并可续读', async () => {
    const date = '2026-11-24', at = date + 'T12:00:00+08:00', other = '2026-11-23'
    const target = activityPath(date)
    const initial = { key: activityId('starts'), at, description: '用户任务 · 启动验证', cwd: 'D:/fixture/项目', cli: 'Codex' as const }
    await writeFacts(app.core.vault, target, date, [initial])
    const current = await app.core.vault.read({ path: target })
    await writeActivitySummary(app.core.vault, current, '独立样本验证进行中。', [], 'fixture', initial.key)
    await writeFacts(app.core.vault, target, date, Array.from({ length: 14 }, (_, index) => ({
      ...initial, key: activityId('evidence', String(index)), description: '工具结果 · 验证 ' + index + ' · ' + '复核数据。'.repeat(115),
    })))
    await writeFacts(app.core.vault, activityPath(other), other, [{ ...initial, key: activityId('other'), description: '会话结论 · 其他日期的工作' }])
    await app.core.syncIndex()
    type Material = { date: string; text: string; nextRead: { date: string; lineStart: number; columnStart: number } | null }
    const first = await invoke<Material>('work_reports.activity', { date })
    expect(first.text).toContain(target)
    expect(first.text).toContain('独立样本验证进行中')
    expect(first.text).toContain('工具结果 · 验证 0')
    expect(first.text).not.toMatch(/启动验证|其他日期的工作/)
    expect(first.nextRead).not.toBeNull()
    const rest = await invoke<Material>('work_reports.activity', first.nextRead!)
    expect(rest.text).toContain('工具结果 · 验证 13')
    expect(rest.nextRead).toBeNull()
    context.scope = { materials: [{ kind: 'file', value: activityPath(other) }] }
    expect(await invoke<Material>('work_reports.activity', { date })).toEqual({ date, text: '', nextRead: null })
    await expect(invoke('work_reports.activity', { date: '2026-02-30' })).rejects.toThrow()
  })

  it('按主题选取摘要和已登记会话，从原始文件中按本地日期核对，并遵守读取范围', async () => {
    const cliHome = path.join(app.tmp.dir, 'cli'), session = 'fixture-report-session', date = '2026-11-24'
    const dir = path.join(cliHome, '.codex/sessions/2026/11/24')
    const file = path.join(dir, 'rollout-report.jsonl'), unrelated = path.join(dir, 'rollout-unrelated.jsonl')
    const at = (hour: number, minute = 0) => new Date(2026, 10, 24, hour, minute).toISOString()
    const result = (timestamp: string, last_agent_message: string) => ({ type: 'event_msg', timestamp, payload: { type: 'task_complete', last_agent_message } })
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, [
      { type: 'session_meta', timestamp: at(8), payload: { id: session, cwd: app.root } },
      { type: 'event_msg', timestamp: at(8, 1), payload: { type: 'user_message', message: '验证北辰接口的真实流程' } },
      ...Array.from({ length: 14 }, (_, index) => result(at(8, 2 + index), `北辰接口第 ${index + 1} 组验证通过，真实原文细节 ${index + 1}。\napi_key=fixture-sensitive-value-${index}`)),
      result(new Date(2026, 10, 25, 0, 1).toISOString(), '北辰接口跨日范围外的证明'),
    ].map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
    fs.writeFileSync(unrelated, [
      { type: 'session_meta', timestamp: at(9), payload: { id: 'unrelated', cwd: app.root } },
      result(at(9, 1), '橘树项目完成无关发布'),
    ].map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
    const isolated = await testApp(undefined, { home: cliHome, env: {}, wsl: false })
    try {
      isolated.clock('2026-11-24T12:00:00+08:00')
      const { sources } = await isolated.core.activity.refresh()
      const codex = sources.find(item => item.cli === 'Codex')!
      await isolated.core.activity.set({ enabled: true, git: false, sourceIds: [codex.id] })
      await isolated.core.activity.run()
      fs.appendFileSync(file, JSON.stringify(result(at(11), '北辰接口尚未采集的成果')) + '\n', 'utf8')
      const activityFile = activityPath(date), key = activityId(codex.id, session)
      const doc = await isolated.core.vault.read({ path: activityFile })
      await writeActivitySummary(isolated.core.vault, doc, '## 北辰接口\n\n完成入口联调。\n\n## 橘树项目\n\n完成无关发布。', [], 'fixture')
      await isolated.core.syncIndex()
      const work = isolated.core.workReports
      const topics = ['北辰']
      const materials = await work.activity(date, {}, topics, () => true)
      expect(materials.text).toContain('完成入口联调')
      expect(materials.text).toContain(key)
      expect(materials.sessions).toEqual([{ activityPath: activityFile, sessionKey: key }])
      expect(materials.text).not.toMatch(/橘树|无关发布|fixture-sensitive-value/)
      const first = await work.session(activityFile, key, topics, () => true)
      expect(first.items[0]).toMatchObject({ type: 'request', text: expect.stringContaining('真实流程') })
      expect(first.items.some(item => item.text.includes('真实原文细节 1'))).toBe(true)
      expect(first.nextRead).not.toBeNull()
      const rest = await work.session(activityFile, key, topics, () => true, first.nextRead!.position)
      expect(rest.items.some(item => item.text.includes('真实原文细节 14'))).toBe(true)
      expect(JSON.stringify([first.items, rest.items])).not.toMatch(/fixture-sensitive-value|跨日范围外|尚未采集|橘树/)
      expect(rest.nextRead).toBeNull()
      await expect(work.session(activityFile, key, topics, p => p === activityFile)).rejects.toThrow('限定材料')
      await expect(work.session(activityFile, activityId('forged'), topics, () => true)).rejects.toThrow('没有该 CLI 会话')
      const seen = new Set<string>()
      const sessionContext = { ...context, app: isolated.core.operations,
        files: new AgentFiles({ vault: isolated.core.vault, index: isolated.core.index, operations: () => isolated.core.operations,
          mutate: run => isolated.core.mutate(run), changed: () => isolated.core.idle(), moved: () => {}, trashed: () => {} }),
        readSession: (_path: string, sessionKey: string) => seen.has(sessionKey), registerSession: (_path: string, sessionKey: string) => { seen.add(sessionKey) },
      }
      const input = { activityPath: activityFile, sessionKey: key, topics }
      await expect(runOperation('work_reports.session', input, sessionContext)).rejects.toThrow('本轮返回')
      await runOperation('work_reports.activity', { date, topics }, sessionContext)
      await expect(runOperation('work_reports.session', input, sessionContext)).resolves.toMatchObject({ session })
      await isolated.core.activity.set({ sourceIds: [] })
      await expect(work.session(activityFile, key, topics, () => true)).rejects.toThrow('未启用')
    } finally { await isolated.close() }
  })
})

describe('W4 正式报告保存边界', () => {
  it('顺延记录只随匹配的正文可见；失败重试保留旧记录，普通日报只读取已登记的顺延', async () => {
    const source = explicit(), yesterday = '2026-11-23', date = '2026-11-24'
    const plan = await invoke<WorkReportPlan>('work_reports.prepare', { source, request: { kind: 'daily', date } })
    expect(plan.previousDay?.reportPath).toContain('2026-11-23.md')
    const request = { kind: 'daily', date: yesterday }
    const coverage = { covered: ['已完成甲'], deferred: [{ result: '乙已完成基线核对', next: '对乙做样本回归' }] }
    expect(await invoke('work_reports.write', { source, request, body: '昨天的日报', coverage })).toMatchObject({ failed: [] })
    const update = vi.spyOn(app.core.vault, 'saveCurrentBody').mockRejectedValueOnce(new Error('虚构占用'))
    expect(await invoke('work_reports.write', { source, request, body: '不可见的新日报', coverage: { covered: ['未就绪'], deferred: [] } })).toMatchObject({ updated: [] })
    update.mockRestore()
    expect(await invoke('work_reports.continuity', { source, date })).toEqual({ current: null, previous: { path: plan.previousDay!.reportPath, deferred: coverage.deferred } })
    expect(await invoke('work_reports.continuity', { source, date, includePrevious: true })).toMatchObject({ previous: { ...coverage, savedAt: expect.any(String) } })
    context.scope = { materials: [{ kind: 'file', value: plan.days[0]!.draftPath }] }
    expect(await invoke('work_reports.continuity', { source, date, includePrevious: true })).toEqual({ current: null, previous: null })
    context.scope = {}
    app.write(plan.previousDay!.reportPath, '用户已修改正文')
    expect(await invoke('work_reports.continuity', { source, date, includePrevious: true })).toEqual({ current: null, previous: null })
  })

  it('整篇日报须核对对应日期，只有明确跨日时读取前一天，用户要求的顺延必须随正文保存', async () => {
    const source = explicit(), date = '2026-11-24', previous = '2026-11-23'
    const request = { kind: 'daily', date }, body = '# 日报', coverage = { covered: ['验证接口'], deferred: [] }
    const report = { includePrevious: false, verifySessions: false, deferRequested: false, readDates: new Set<string>() }
    context.workReport = report
    await invoke('work_reports.prepare', { source, request })
    await expect(invoke('work_reports.activity', { date: previous })).rejects.toThrow('取材范围')
    await expect(invoke('work_reports.write', { source, request, body, coverage })).rejects.toThrow('目标日')
    await invoke('work_reports.activity', { date })
    report.includePrevious = true
    await expect(invoke('work_reports.write', { source, request, body, coverage })).rejects.toThrow('前一日')
    await invoke('work_reports.activity', { date: previous })
    report.deferRequested = true
    await expect(invoke('work_reports.write', { source, request, body })).rejects.toThrow('coverage.deferred')
    await expect(invoke('work_reports.write', { source, request, body, coverage: {
      ...coverage, deferred: [{ result: '对比已初测', next: '复核独立样本' }],
    } })).resolves.toMatchObject({ failed: [] })
  })

  it.each([false, true])('跨日修订保留项目和成果，注明日期=%s', async showActivityDates => {
    const source = explicit(), request = { kind: 'daily', date: '2026-11-24' }
    context.workReport = { includePrevious: true, verifySessions: false, deferRequested: false, showActivityDates, readDates: new Set() }
    const plan = await invoke<WorkReportPlan>('work_reports.prepare', { source, request })
    const body = [
      '# 工作日报', '## 今日进展', '### 昨晚加班', '- 【2026-11-23 加班补报】星桥识别完成首轮微调。',
      '- **【今日进展】星桥识别** 完成联调。', '### 工作进展', '- 【北辰接口】完成验证（昨晚加班推进），保留报告（覆盖 31 页）。', '## 明日计划', '- 【11 月 25 日】样本复核。',
    ].join('\n')
    await expect(invoke('work_reports.write', { source, request, body })).resolves.toMatchObject({ failed: [] })
    expect((await app.core.vault.read({ path: plan.path })).body).toBe(showActivityDates ? body : [
      '# 工作日报', '## 今日进展', '- 星桥识别完成首轮微调。',
      '- **星桥识别** 完成联调。', '### 工作进展', '- 【北辰接口】完成验证，保留报告（覆盖 31 页）。', '## 明日计划', '- 【11 月 25 日】样本复核。',
    ].join('\n'))
  })
  it.each(['daily', 'weekly', 'monthly', 'okr'] as const)('%s只覆盖计算出的正式目标，保留属性与草稿，不触发普通覆盖确认', async kind => {
    const source = explicit({ root: 'content/工作(研发)#资料' })
    const target = await invoke<WorkReportPlan>('work_reports.prepare', { source, request: { kind } })
    const draft = target.days[0]!.draftPath
    app.write(draft, '用户草稿，不可改写')
    app.write(target.months[0]!.draftOkrPath, '原始目标，不可改写')
    app.write(target.path, '---\ntags: [工作]\ncustom: 人工属性\n---\n旧正式正文')
    const result = await invoke<{ path: string; updated: string[]; failed: unknown[]; link: string }>('work_reports.write', { source, request: target.request, body: '# 正式报告\n\n有依据的进展。' })
    expect(result).toMatchObject({ path: target.path, updated: [target.path], failed: [] })
    expect(result.link).toContain('%28'); expect(result.link).toContain('%29'); expect(result.link).toContain('%23'); expect(result.link).toContain(encodeURIComponent('资料'))
    expect((await app.core.vault.read({ path: target.path })).body).toBe('# 正式报告\n\n有依据的进展。')
    expect(fs.readFileSync(app.file(target.path), 'utf8')).toContain('custom: 人工属性')
    expect(fs.readFileSync(app.file(draft), 'utf8')).toBe('用户草稿，不可改写')
    expect(fs.readFileSync(app.file(target.months[0]!.draftOkrPath), 'utf8')).toBe('原始目标，不可改写')
    expect(context.confirm).not.toHaveBeenCalled()
    expect(app.core.index.getDoc(target.path)).toBeTruthy()
  })

  it('无应用插件可按明确路径创建报告；未配置工程日志不猜全库，旧路径不使用', async () => {
    const source = explicit({ worklogDirectory: null })
    const target = await invoke<WorkReportPlan>('work_reports.prepare', { source, request: { kind: 'daily' } })
    const result = await invoke('work_reports.write', { source, request: target.request, body: '独立技能的报告' })
    expect(result).toMatchObject({ updated: [target.path], failed: [] })
    expect(target.worklogDirectory).toBeNull()
    expect(fs.existsSync(app.file('.jot/app-extensions.json'))).toBe(false)
    expect(fs.existsSync(app.file(target.days[0]!.draftPath))).toBe(false)
    expect(fs.existsSync(app.file(target.months[0]!.draftOkrPath))).toBe(false)
  })

  it('普通文件覆盖仍须确认，不能以path、额外参数或未知入口绕过', async () => {
    app.write('content/普通.md', '用户正文')
    await expect(context.files.write([{ path: 'content/普通.md', body: '不该写' }], context.confirm)).rejects.toThrow('未同意覆盖')
    expect(context.confirm).toHaveBeenCalledOnce()
    for (const extra of [{ path: 'content/普通.md' }, { skipConfirm: true }, { overwrite: true }]) {
      await expect(invoke('work_reports.write', { source: explicit(), request: { kind: 'daily' }, body: '报告', ...extra })).rejects.toThrow('Unrecognized')
    }
    await expect(invoke('work_reports.write', { source: profileSource, request: { kind: 'daily' }, body: '报告' })).rejects.toThrow('入口不存在')
    expect(fs.readFileSync(app.file('content/普通.md'), 'utf8')).toBe('用户正文')
  })

  it('读取范围不被材料计划扩大；明确的报告输出可在另一个库内目录', async () => {
    const source = explicit()
    const plan = await invoke<WorkReportPlan>('work_reports.prepare', { source, request: { kind: 'daily' } })
    const material = plan.days[0]!.draftPath
    app.write(material, '范围内草稿'); app.write('content/机密.md', '范围外不可读取')
    context.scope = { materials: [{ kind: 'file', value: material }] }
    expect((await context.files.read(material, context.scope)).body).toBe('范围内草稿')
    await expect(context.files.read('content/机密.md', context.scope)).rejects.toThrow('限定材料')
    await expect(context.files.find({ directory: 'content' }, context.scope)).resolves.toMatchObject({ items: [{ path: material }] })
    expect(await invoke('work_reports.write', { source, request: plan.request, body: '仅根据指定草稿' })).toMatchObject({ updated: [plan.path], failed: [] })
  })

  it('实际写入失败没有成功链接，不改旧正文；停止后不继续保存', async () => {
    const source = explicit(), request = { kind: 'daily' }
    const plan = await invoke<WorkReportPlan>('work_reports.prepare', { source, request })
    app.write(plan.path, '需要保留的旧正式正文')
    vi.spyOn(app.core.vault, 'saveCurrentBody').mockRejectedValue(new Error('虚构文件占用'))
    const result = await invoke('work_reports.write', { source, request, body: '替换失败' })
    expect(result).toEqual({ path: plan.path, updated: [], failed: [{ path: plan.path, message: '虚构文件占用' }] })
    expect(fs.readFileSync(app.file(plan.path), 'utf8')).toBe('需要保留的旧正式正文')
    const controller = new AbortController(); controller.abort(); context.signal = controller.signal
    await expect(invoke('work_reports.write', { source, request, body: '不应执行' })).rejects.toThrow('已停止')
  })

  it('停止发生在配置计算之后，也不会把报告落盘', async () => {
    const controller = new AbortController(), service = app.core.workReports
    const prepare = service.prepare.bind(service)
    vi.spyOn(service, 'prepare').mockImplementation(async (source, request) => { const plan = await prepare(source, request); controller.abort(); return plan })
    context.signal = controller.signal
    await expect(invoke('work_reports.write', { source: explicit(), request: { kind: 'daily' }, body: '不应执行' })).rejects.toThrow('已停止')
    expect(await app.core.vault.listFiles()).toEqual([])
  })
})

describe('W4 通用助手实际工具流程', () => {
  it.each([
    ['沿用昨天的日报格式，今天不是加班情况。请写今天的日报。', false],
    ['昨晚加班，请把结果补进今天的日报。', true],
    ['没有加班，请把昨天漏报的工作补进今天的日报。', true],
  ])('按用户用语决定是否可读取前一天：%s', async (text, includePrevious) => {
    await install(true); await configure()
    usesModel = true
    await app.core.settings.set({ ...modelSettings({ contextWindow: 65536 }, app.core.settings.get()) })
    const source = profileSource, request = { kind: 'daily', date: '2026-11-24' }
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.prepare', args: { source, request } } } }),
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.activity', args: { date: '2026-11-23' } } } }),
      () => '已核对取材范围。',
    ]))
    const id = app.core.agent.create().conversationId
    const { runId } = await app.call('agent:send', { conversationId: id, text,
      context: { agentId: 'default', skillIds: [], strict: false, references: [] } })
    await app.core.agent.wait(runId)
    const reply = app.core.agent.get(id).messages.at(-1)!
    expect(reply.error).toBeUndefined()
    expect(reply.toolCalls).toHaveLength(2)
    expect(reply.toolCalls?.map(call => call.ok)).toEqual([true, includePrevious])
  })

  it.each(['daily', 'weekly', 'monthly', 'okr'] as const)('%s加载规则、读取当前材料并直接保存，严格范围不阻止明确报告输出', async kind => {
    await install(true); await configure()
    usesModel = true
    await app.core.settings.set({ ...modelSettings({ contextWindow: 65536 }, app.core.settings.get()) })
    const plan = planWorkReport(paths(), { kind }, app.core.now())
    const material = kind === 'daily' ? plan.days.at(-1)!.draftPath : plan.days[0]!.reportPath
    app.write(material, '---\ntags: [工作]\n---\n已完成接口静态检查，尚未联调。\n' + '过程事实。'.repeat(1300) + '\n最后事实：等待真实联调。')
    app.write(plan.path, '---\ncustom: 保留\n---\n原正式报告')
    const body = '# 正式工作报告\n\n已完成静态检查，真实联调待进行。\n\n[材料](' + path.posix.relative(path.posix.dirname(plan.path), material).split('/').map(encodeURIComponent).join('/') + ')'
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'use_skill', arguments: { name: 'work-report:work-report', path: 'references/' + kind + '.md' } } }),
      () => ({ toolCall: { name: 'app_help', arguments: { name: 'work_reports.write' } } }),
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.profiles', args: {} } } }),
      results => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.prepare', args: {
        source: { kind: 'profile', extensionId: JSON.parse(results[2]!).profiles[0].extensionId, profileId: JSON.parse(results[2]!).profiles[0].profileId }, request: { kind },
      } } } }),
      () => ({ toolCall: { name: 'find_files', arguments: { directory: path.posix.dirname(material), pattern: '*.md' } } }),
      () => ({ toolCall: { name: 'read', arguments: { path: material } } }),
      results => ({ toolCall: { name: 'read', arguments: JSON.parse(results[5]!.match(/nextRead: (.+)$/)![1]!) } }),
      results => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.write', args: { source: profileSource, request: JSON.parse(results[3]!).request, body } } } }),
      results => '已保存 ' + JSON.parse(results[7]!).link + '。尚缺真实联调结果。',
    ]))
    const id = app.core.agent.create().conversationId
    const { runId } = await app.call('agent:send', { conversationId: id, text: '$work-report:work-report 生成并保存' + kind,
      context: { agentId: 'default', skillIds: ['work-report:work-report'], strict: true, references: [{ kind: 'file', value: material, title: '指定材料' }] } })
    await app.core.agent.wait(runId)
    const reply = (await app.call('agent:get', { conversationId: id })).messages.at(-1)!
    expect(reply.error).toBeUndefined()
    expect(reply.toolCalls).toHaveLength(8)
    expect(reply.toolCalls?.every(call => call.ok)).toBe(true)
    expect(reply.toolCalls![6]!.output).toContain('最后事实')
    expect(reply.text).toContain('已保存')
    expect(reply.text).toContain(encodeURIComponent('正式'))
    expect(events.some(event => event.type === 'tool-update' && event.call.confirmation)).toBe(false)
    expect((await app.core.vault.read({ path: plan.path })).body).toBe(body)
    expect(fs.readFileSync(app.file(plan.path), 'utf8')).toContain('custom: 保留')
    expect(app.fake.requests.filter(isAgentRequest).length).toBeGreaterThan(1)
    expect((await app.call('extensions:configuration', undefined)).extensions['work-diary']!.enabled).toBe(false)
  })
})

describe('正式报告回读核验', () => {
  it('写入后被外部修改不返回成功链接，保留实际文件供用户处理', async () => {
    const source = explicit(), request = { kind: 'daily' as const }, plan = await app.core.workReports.prepare(source, request)
    app.write(plan.path, '---\ncustom: 保留\n---\n原正式正文')
    const save = app.core.vault.saveCurrentBody.bind(app.core.vault)
    vi.spyOn(app.core.vault, 'saveCurrentBody').mockImplementation(async (rel, body, expected) => {
      const result = await save(rel, body, expected)
      app.write(rel, '---\ncustom: 保留\n---\n外部修改后的正文')
      return result
    })
    const result = await invoke<{ updated: string[]; failed: { message: string }[]; link?: string }>('work_reports.write', { source, request, body: '计划保存的正文' })
    expect(result.updated).toEqual([])
    expect(result.failed[0]?.message).toContain('回读正文与本次提交不一致')
    expect(result.link).toBeUndefined()
    expect(fs.readFileSync(app.file(plan.path), 'utf8')).toContain('外部修改后的正文')
    expect(context.confirm).not.toHaveBeenCalled()
  })
})

describe('工作总结的完成前核对流程', () => {
  it('按日报规则加载资源，保存后回读发现遗漏，定向修正后再次读取并返回最终链接', async () => {
    await install(true); await configure()
    usesModel = true
    const request = { kind: 'daily' as const }, plan = await app.core.workReports.prepare(profileSource, request)
    const material = plan.days[0]!.draftPath
    app.write(material, '已完成接口静态检查，尚未真实联调；明日安排真实联调。原始计划和OKR目标未提供。')
    const activity = activityPath(plan.date), validation = 'content/工程日志/接口验证.md'
    app.write(validation, '以隔离数据完成 12 项验收，正式联调尚未开始。')
    await writeFacts(app.core.vault, activity, plan.date, [{
      key: activityId('acceptance'), at: plan.date + 'T17:00:00+08:00', cli: 'Codex',
      description: '工具结果 · 已保存接口验证结果，来源 ' + validation,
    }])
    await app.core.syncIndex()
    const incomplete = '# 工作日报\n\n## 今日进展\n完成接口静态检查，真实联调尚未进行。'
    const sourceLink = path.posix.relative(path.posix.dirname(plan.path), validation).split('/').map(encodeURIComponent).join('/')
    const final = '# 工作日报\n\n## 今日计划\n未提供明确的原始计划。\n\n## 今日进展\n完成接口静态检查，使用隔离数据通过 12 项验收。真实联调尚未进行。[验收记录](' + sourceLink + ')\n\n## 明日计划\n按记录安排真实联调。\n\n## 今日 OKR 总结\n未提供当月目标，暂不归因到具体O/K。'
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'use_skill', arguments: { name: 'work-report:work-report', path: 'references/daily.md' } } }),
      () => ({ toolCall: { name: 'read', arguments: { path: material } } }),
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.activity', args: { date: plan.date } } } }),
      () => ({ toolCall: { name: 'read', arguments: { path: validation } } }),
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.write', args: { source: profileSource, request: plan.request, body: incomplete } } } }),
      results => ({ toolCall: { name: 'read', arguments: { path: JSON.parse(results[4]!).path } } }),
      () => ({ toolCall: { name: 'app_manage', arguments: { operation: 'work_reports.write', args: { source: profileSource, request: plan.request, body: final } } } }),
      results => ({ toolCall: { name: 'read', arguments: { path: JSON.parse(results[6]!).path } } }),
      results => '已核对并保存 ' + JSON.parse(results[6]!).link + '。原始计划与OKR目标仍缺失。',
    ]))
    const id = app.core.agent.create().conversationId
    const { runId } = await app.call('agent:send', { conversationId: id, text: '$work-report:work-report 按今天草稿生成日报，并核对要求',
      context: { agentId: 'default', skillIds: ['work-report:work-report'], strict: false, references: [{ kind: 'file', value: material, title: '草稿' }] } })
    await app.core.agent.wait(runId)
    const result = app.core.agent.get(id).messages.at(-1)!
    expect(result.error).toBeUndefined()
    expect(result.toolCalls?.every(call => call.ok)).toBe(true)
    expect(result.toolCalls?.map(call => call.name)).toEqual(['use_skill', 'read', 'app_manage', 'read', 'app_manage', 'read', 'app_manage', 'read'])
    expect(result.toolCalls![0]!.output).toContain('work_reports.activity')
    const evidence = JSON.parse(result.toolCalls![2]!.output!)
    expect(evidence.text).toContain(activity)
    expect(evidence.text).toContain(validation)
    expect(result.toolCalls![3]!.output).toContain('12 项验收')
    expect(result.toolCalls![5]!.output).not.toContain('## 明日计划')
    expect(result.toolCalls![7]!.output).toContain('## 明日计划')
    expect(result.toolCalls![7]!.output).toContain('暂不归因到具体O/K')
    expect((await app.core.vault.read({ path: plan.path })).body).toBe(final)
    expect(fs.readFileSync(app.file(material), 'utf8')).toContain('原始计划和OKR目标未提供')
    expect(result.text).toContain('仍缺失')
    expect(events.some(event => event.type === 'tool-update' && event.call.confirmation)).toBe(false)
  })
})
