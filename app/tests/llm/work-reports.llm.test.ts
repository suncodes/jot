import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createWorkReportOptions, type WorkReportSource } from '@shared/work-reports'
import { Core } from '../../electron/core'
import { activityPath } from '../../electron/activity/documents'
import { loadDevModelDefaults } from '../../electron/env'
import { makeTmpDir } from '../helpers/tmp'

const config = loadDevModelDefaults(path.resolve(import.meta.dirname, '../../..'))
const skill = 'work-report:work-report'
const source: WorkReportSource = { kind: 'profile', extensionId: 'work-diary', profileId: 'today' }
const previous = '2026-11-23', today = '2026-11-24', tomorrow = '2026-11-25'
const stamp = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).toISOString()

it.skipIf(!config)('真实模型按工作主题自动取材，按用户要求回溯跨日会话并顺延下一阶段', async () => {
  const tmp = makeTmpDir('work-report-llm'), cliHome = path.join(tmp.dir, 'cli'), vault = path.join(tmp.dir, 'vault')
  let now = new Date(2026, 10, 24, 16)
  const core = new Core({ now: () => now, userDataDir: path.join(tmp.dir, 'user'), devModel: { ...config!, contextWindow: 65_536 },
    secrets: { encrypt: () => 'test-model-credential', decrypt: () => config!.apiKey }, emit: () => {},
    activityDiscovery: { home: cliHome, env: {}, wsl: false },
    activityTraceEnv: { GIT_CONFIG_GLOBAL: path.join(tmp.dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    bundledAppExtensionRoot: path.resolve(import.meta.dirname, '../../resources/app-extensions'),
  })
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
  }
  const ask = async (text: string, conversationId = core.agent.create().conversationId, selected = false) => {
    const { runId } = core.agent.send(conversationId, text, { agentId: 'default', skillIds: selected ? [skill] : [], references: [], strict: false })
    const cancel = setTimeout(() => { void core.agent.abort(runId) }, 6 * 60_000)
    try { await core.agent.wait(runId) }
    finally { clearTimeout(cancel) }
    const answer = core.agent.get(conversationId).messages.at(-1)!
    expect(answer.error).toBeUndefined()
    const operations = answer.toolCalls?.flatMap(call => call.name === 'app_manage' && call.ok && call.input
      ? [call.input as { operation: string; args: { date?: string; activityPath?: string } }] : []) ?? []
    const sessionEvidence = (date: string, text: string) => answer.toolCalls?.some(call => {
      if (call.name !== 'app_manage' || !call.ok || !call.input || !call.output) return false
      const { operation, args } = call.input as { operation: string; args: { date?: string; activityPath?: string } }
      const output = JSON.parse(call.output)
      return (operation === 'work_reports.activity' && args.date === date && output.excerpts?.some((page: { items?: { text: string }[] }) => page.items?.some(item => item.text.includes(text))))
        || (operation === 'work_reports.session' && args.activityPath?.endsWith(date + '.md') && output.items?.some((item: { text: string }) => item.text.includes(text)))
    }) === true
    return { operations, conversationId, sessionEvidence }
  }
  const section = (body: string, title: string) => body.split('\n').slice(1).join('\n').split(new RegExp('^##\\s*' + title + '[^\\n]*\\n', 'm'))[1]?.split(/^##\s/m)[0] ?? ''
  const noSources = (body: string) => expect(body).not.toMatch(/\[\^|\]\(|\[\[|^\s*(?:来源|参考资料|证据链接)[:：]?\s*$|fixture-(?:overnight|today)/m)
  try {
    await core.init()
    await core.settings.set({ classify: { enabled: false }, daily: { enabled: false } })
    await core.openVault(vault, true)
    const extension = await core.extensions.previewImport({ source: { kind: 'bundled', id: 'work-diary' } })
    await core.extensions.confirmImport(extension!.token, true)
    await core.extensions.saveProfile('work-diary', { id: 'today', commandId: 'today', name: '虚构研发配置',
      options: { ...createWorkReportOptions(), root: 'content/研发日报' } })
    await core.capabilities.togglePlugin('work-report', true)
    const prior = await core.workReports.prepare(source, { kind: 'daily', date: previous })
    const plan = await core.workReports.prepare(source, { kind: 'daily', date: today })
    put(core.vault.abs(prior.path), '# ' + previous + ' 工作日报\n\n## 今日进展\n- 星桥识别：只完成方案调研。\n\n## 明日计划\n- 验证训练数据能否导入。')
    put(core.vault.abs(plan.days[0]!.draftPath), '# 今日草稿\n\n## 今日计划\n- 星桥识别：优化标注 WebUI，联通数据导出与微调。\n')
    const log = path.join(cliHome, '.codex/sessions/2026/11', 'rollout-fixture.jsonl')
    const meta = (id: string, timestamp: string) => ({ type: 'session_meta', timestamp, payload: { id, cwd: path.join(tmp.dir, '虚构项目') } })
    const message = (timestamp: string, text: string) => ({ type: 'event_msg', timestamp, payload: { type: 'user_message', message: text } })
    const completed = (timestamp: string, text: string) => ({ type: 'event_msg', timestamp, payload: { type: 'task_complete', last_agent_message: text } })
    const lines = (items: unknown[]) => items.map(item => JSON.stringify(item)).join('\n') + '\n'
    put(log, lines([
      meta('fixture-overnight', stamp(23, 18)),
      message(stamp(23, 20), '星桥识别：先完成首轮微调，输出可以加载的检查点。'),
      completed(stamp(23, 21), '星桥识别首轮微调已完成。\n首轮覆盖 137 页、843 个题框，产出可复用检查点。\n原会话补充细节：采用整卷留出避免数据泄漏。'),
      message(stamp(24, 9), '星桥识别：完善 WebUI 并打通微调联调。'),
      completed(stamp(24, 10), '星桥识别 WebUI 已优化批量导入和修框，导出的数据被训练器成功加载，完成 17 步联调短训。\n原会话补充细节：增加提交前的题框坐标回读。'),
      completed(stamp(24, 14), '星桥识别已经完成二轮指标对照初测，下一步用独立样本复核后再确定结论。'),
    ]))
    put(path.join(path.dirname(log), 'rollout-unrelated.jsonl'), lines([
      meta('fixture-unrelated', stamp(24, 11)),
      completed(stamp(24, 12), '杉树采购：与日报无关的已发布结果。'),
    ]))
    const status = await core.activity.refresh()
    await core.activity.set({ enabled: true, git: false, sourceIds: status.sources.map(item => item.id), summary: true })
    await core.activity.run()
    await core.syncIndex()
    for (const date of [previous, today]) expect(core.activity.summarizeDate(date).count).toBe(1)
    await core.quiesce()
    const summary = await core.vault.read({ path: activityPath(today) })
    expect(summary.body).toContain('## AI 活动摘要')
    expect(summary.body).toContain('星桥识别')

    const normal = await ask('帮我生成并保存今天的工作日报。')
    const dailyBody = async () => (await core.vault.read({ path: plan.path })).body
    const ordinary = await dailyBody()
    expect(normal.operations.some(op => op.operation === 'work_reports.activity' && op.args.date === today)).toBe(true)
    expect(normal.operations.some(op => op.operation === 'work_reports.activity' && op.args.date === previous)).toBe(false)
    expect(ordinary).toMatch(/WebUI/)
    expect(ordinary).not.toMatch(/137\s*页|杉树采购|首轮微调|加班/)
    noSources(ordinary)

    const revision = await ask('昨晚加班，参考原始 Agent 会话，把昨天漏报的首轮微调和今天进展合起来，写到 WebUI 接入微调走通为止。二轮指标对照顺延到明天继续复核。请更新刚保存的日报，沿用上一轮报告配置。', normal.conversationId, true)
    expect(revision.operations.some(op => op.operation === 'work_reports.activity' && op.args.date === previous)).toBe(true)
    expect(revision.sessionEvidence(previous, '137 页')).toBe(true)
    expect(revision.sessionEvidence(today, '17 步')).toBe(true)
    const revised = await dailyBody(), progress = section(revised, '今日进展')
    expect(progress).toMatch(/首轮微调/)
    expect(progress).toMatch(/137\s*页/)
    expect(progress).toMatch(/17\s*步/)
    expect(progress).not.toMatch(/二轮指标|方案调研|加班|补记|杉树采购|89\s*%/)
    expect(section(revised, '明日计划')).toMatch(/(?:二轮|第二轮|对照|复核)/)
    noSources(revised)

    now = new Date(2026, 10, 25, 16)
    const next = await core.workReports.prepare(source, { kind: 'daily', date: tomorrow })
    const continuity = await core.workReports.continuity(source, tomorrow, false, () => true)
    expect(continuity.previous?.deferred.some(item => /二轮|第二轮|对照/.test(item.result))).toBe(true)
    put(core.vault.abs(next.days[0]!.draftPath), '# 今日草稿\n\n## 今日计划\n- 星桥识别：复核二轮指标。\n')
    fs.appendFileSync(log, lines([
      message(stamp(25, 10), '星桥识别：复核二轮指标对照。'),
      completed(stamp(25, 12), '星桥识别二轮对照已经用 31 页独立样本复核。'),
    ]), 'utf8')
    await core.activity.run()
    await core.syncIndex()
    await core.quiesce()
    const carried = await ask('帮我生成并保存今天的工作日报，接续之前明确顺延的工作。', undefined, true)
    expect(carried.operations.some(op => op.operation === 'work_reports.activity' && op.args.date === tomorrow)).toBe(true)
    expect(carried.operations.some(op => op.operation === 'work_reports.activity' && op.args.date === today)).toBe(false)
    expect(carried.operations.some(op => op.operation === 'work_reports.continuity')).toBe(true)
    const nextBody = (await core.vault.read({ path: next.path })).body
    expect(section(nextBody, '今日进展')).toMatch(/31\s*页/)
    expect(nextBody).not.toMatch(/137\s*页|17\s*步|杉树采购/)
    noSources(nextBody)
  } finally {
    try { await core.dispose() }
    finally { tmp.cleanup() }
  }
}, 900_000)
