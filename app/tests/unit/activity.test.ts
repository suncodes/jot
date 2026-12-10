import { afterEach, describe, expect, test, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ACTIVITY_DIRECTORY } from '@shared/activity'
import { JotError } from '@shared/result'
import type { ModelProtocol } from '@shared/model-protocol'
import { Core } from '../../electron/core'
import { collectSessions } from '../../electron/activity/sessions'
import { activityPath, activityReportMaterial, writeFacts } from '../../electron/activity/documents'
import { ModelStepRequest, modelStepRetry } from '../../electron/llm/model-step-request'
import { activityId } from '../../electron/activity/system'
import type { ActivitySource } from '../../electron/activity/types'
import { localDay } from '../../electron/util/time'
import { makeTmpDir } from '../helpers/tmp'
import { startFakeLlm, type FakeLlm } from '../helpers/fake-llm'
import { startProtocolLlm } from '../helpers/fake-protocols'
import { modelSettings } from '../helpers/models'
import { deferred } from '../helpers/test-app'

const scratch: ReturnType<typeof makeTmpDir>[] = []
const apps: Core[] = []
const models: FakeLlm[] = []
const now = new Date()
now.setHours(12, 0, 0, 0)
const textAt = (offset = 0) => new Date(now.getTime() + offset).toISOString()
const jsonl = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'

afterEach(async () => {
  for (const app of apps.splice(0)) await app.dispose()
  for (const fake of models.splice(0)) await fake.close()
  for (const tmp of scratch.splice(0)) tmp.cleanup()
})

function fixture(name: string): string {
  const temp = makeTmpDir('activity-' + name)
  scratch.push(temp)
  return temp.dir
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

function gitFixture(directory: string, date: Date, args: string[], input?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(path.dirname(directory), 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Activity Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Activity Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: date.toISOString(), GIT_COMMITTER_DATE: date.toISOString(),
  }
  delete env.GIT_TRACE2_EVENT
  return execFileSync('git', ['-C', directory, ...args], { env, input, encoding: 'utf8', windowsHide: true }).trim()
}

function prepareRepo(base: string): { repo: string; sha: string } {
  const repo = path.join(base, '示例 仓库')
  const eventDate = new Date(now.getTime() - 60_000)
  fs.mkdirSync(repo)
  const git = (args: string[], input?: string) => gitFixture(repo, eventDate, args, input)
  git(['init', '-q', '--initial-branch=main'])
  write(path.join(repo, 'config.txt'), 'feature-enabled\n')
  git(['add', '--', 'config.txt'])
  const tree = git(['write-tree'])
  const sha = git(['commit-tree', tree], 'Add feature setting\n')
  git(['update-ref', '-m', 'commit (initial): Add feature setting', 'refs/heads/main', sha])
  return { repo, sha }
}

async function openApp(base: string, fake?: FakeLlm, clock = () => now, protocol?: ModelProtocol): Promise<Core> {
  const app = new Core({
    userDataDir: path.join(base, 'profile'), secrets: { encrypt: value => value, decrypt: value => value },
    devModel: fake ? { baseUrl: fake.baseUrl, apiKey: 'fixture', model: 'fixture', protocol } : null,
    now: clock, emit: () => {},
    activityDiscovery: { home: path.join(base, 'cli-home'), env: {}, wsl: false },
    activityTraceEnv: { GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  })
  apps.push(app)
  await app.init()
  await app.settings.set({ classify: { enabled: false }, daily: { enabled: false } })
  if (!app.vault.isOpen) await app.openVault(path.join(base, 'vault'), true)
  return app
}

function codexEvents(repo: string): unknown[] {
  return [
    { type: 'session_meta', timestamp: textAt(-120_000), payload: { id: 'fixture-codex', cwd: repo } },
    { type: 'turn_context', timestamp: textAt(-119_000), payload: { model: 'fixture-model', cwd: repo } },
    { type: 'response_item', timestamp: textAt(-118_000), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '为模块增加配置项' }] } },
    { type: 'response_item', timestamp: textAt(-117_000), payload: { type: 'function_call', call_id: 'test', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pnpm test' }) } },
    { type: 'response_item', timestamp: textAt(-116_000), payload: { type: 'function_call_output', call_id: 'test', output: 'Process exited with code 0' } },
    { type: 'token_usage_record', timestamp: textAt(-115_000), payload: { usage: { total_tokens: 42 } } },
    { type: 'event_msg', timestamp: textAt(-115_000), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 42 } } } },
  ]
}

describe('活动记录', () => {
  test('自动发现仓库，把会话、真实提交及工作区状态落盘，重启后增量去重且保留人工正文', async () => {
    const base = fixture('collection')
    const { repo, sha } = prepareRepo(base)
    const log = path.join(base, 'cli-home', '.codex', 'sessions', 'rollout-1.jsonl')
    write(log, jsonl(codexEvents(repo)))
    write(path.join(repo, '草稿.txt'), '手动修改\n')
    let app = await openApp(base)
    expect(app.activity.status().settings.enabled).toBe(false)
    expect(app.index.allDocs()).toEqual([])
    const { sources } = await app.activity.refresh()
    expect(sources).toMatchObject([{ cli: 'Codex', readable: true }])
    await app.activity.set({ enabled: true, intervalMinutes: 15, sourceIds: [sources[0]!.id] })
    const status = await app.activity.run()
    await app.idle()
    expect(status.repositories).toMatchObject([{ name: '示例 仓库', ignored: false }])
    expect(Date.parse(status.nextRunAt!) - Date.parse(status.lastRunAt!)).toBe(900_000)
    const [entry] = app.index.allDocs()
    expect(entry!.path.startsWith(ACTIVITY_DIRECTORY)).toBe(true)
    const rel = entry!.path
    const note = await app.vault.read({ path: rel })
    expect(note.body).toContain('为模块增加配置项')
    expect(note.body).toContain('执行检查 · pnpm test · 成功')
    expect(note.body).toContain('42 Token')
    expect(note.body).toContain('本机提交')
    expect(note.body).toContain(sha)
    expect(note.body).toContain('分支 main')
    expect(note.body).toContain('A config.txt')
    expect(note.body).toContain('草稿.txt')
    expect(app.index.search({ text: '配置项' }).items[0]?.doc.path).toBe(rel)
    expect((await app.daily.view(localDay(now))).entries).toEqual([])
    await app.vault.saveBody({ path: rel }, note.body + '\n人工记录\n', note.hash)
    await app.dispose()
    app = await openApp(base)
    fs.appendFileSync(log, jsonl([{ type: 'event_msg', timestamp: textAt(), payload: { type: 'user_message', message: '再次检查配置' } }]))
    await app.activity.run()
    await app.activity.run()
    const updated = await app.vault.read({ path: rel })
    expect(updated.body.match(/为模块增加配置项/g)).toHaveLength(1)
    expect(updated.body.match(/再次检查配置/g)).toHaveLength(1)
    expect(updated.body.match(new RegExp(sha, 'g'))).toHaveLength(1)
    expect(updated.body).toContain('人工记录')
    expect(app.activity.status().settings.sourceIds).toEqual([sources[0]!.id])
    write(path.join(base, 'cli-home', 'bin', 'pi.cmd'), '@echo off\n')
    const reload = await app.activity.refresh()
    expect(reload.settings.sourceIds).toEqual([sources[0]!.id])
    expect(reload.sources.find(source => source.cli === 'Pi')).toMatchObject({ installed: true, readable: false })
  }, 30_000)

  test('隔离的 Trace2 自动发现纯 Git 仓库，停用后恢复原有目标', async () => {
    const base = fixture('trace')
    const { repo, sha } = prepareRepo(base)
    const previous = path.join(base, 'previous target')
    write(path.join(base, 'gitconfig'), '[trace2]\n\teventTarget = ' + previous.replaceAll('\\', '/') + '\n')
    const app = await openApp(base)
    const traceDirectory = path.join(base, 'new output')
    const planned = await app.activity.set({ trace2: true, traceDirectory })
    expect(planned.trace).toMatchObject({ active: false, directory: traceDirectory })
    expect(gitFixture(repo, now, ['config', '--global', '--get', 'trace2.eventTarget'])).toBe(previous.replaceAll('\\', '/'))
    await app.activity.set({ enabled: true })
    await app.activity.run()
    expect(app.activity.status().trace).toMatchObject({ active: true, managed: true, directory: traceDirectory })
    gitFixture(repo, now, ['rev-parse', '--show-toplevel'])
    const result = await app.activity.run()
    expect(result.repositories).toMatchObject([{ name: '示例 仓库' }])
    await app.idle()
    expect((await app.vault.read({ path: app.index.allDocs()[0]!.path })).body).toContain(sha)
    await app.activity.set({ trace2: false })
    expect(gitFixture(repo, now, ['config', '--global', '--get', 'trace2.eventTarget'])).toBe(previous.replaceAll('\\', '/'))
    expect(app.activity.status().trace.active).toBe(false)
  }, 30_000)

  test('可选摘要使用选定模型，手动生成可以提供提交补丁', async () => {
    const base = fixture('summary')
    const { repo } = prepareRepo(base)
    const log = path.join(base, 'cli-home', '.codex', 'sessions', 'rollout-main.jsonl')
    write(log, jsonl(codexEvents(repo)))
    const fake = await startFakeLlm(() => JSON.stringify({ summary: '新增模块配置项', tags: ['模块配置'] }))
    models.push(fake)
    let current = now
    const app = await openApp(base, fake, () => current)
    const { hasApiKey: _hasApiKey, ...profile } = app.settings.get().models.channels[0]!
    const model = profile.models[0]!
    await app.settings.set({ models: {
      defaultModelId: model.id, channels: [{ ...profile, models: [...profile.models, { ...model, id: 'activity-fixture', model: 'activity-fixture', name: '活动摘要测试' }] }],
    } })
    const { sources } = await app.activity.refresh()
    await app.activity.set({ enabled: true, sourceIds: [sources[0]!.id], summary: true, includeDiff: true, modelId: 'activity-fixture' })
    await app.activity.run()
    await app.idle()
    expect(fake.requests).toHaveLength(0)
    expect(app.activity.summarizeDate(localDay(now))).toEqual({ count: 1 })
    await app.quiesce()
    const [entry] = app.index.allDocs()
    const note = await app.vault.read({ path: entry!.path })
    expect(note.body).toContain('新增模块配置项')
    expect(note.classification.tags).toContain('模块配置')
    expect(fake.requests.some(request => request.model === 'activity-fixture' && JSON.stringify(request.messages).includes('+feature-enabled'))).toBe(true)
    expect(JSON.stringify(fake.requests[0]?.messages)).toContain('任务技能：jot-core:activity-summary')

    const skill = 'fixture-activity'
    write(app.vault.abs('.jot/skills/' + skill + '/SKILL.md'),
      '---\nname: fixture-activity\ntitle: 汇总导入的活动\ndescription: 测试活动摘要\nrequired_tools: []\n---\n只按虚构证据排序。\n')
    const assistant = await app.vault.getAssistantConfiguration()
    await app.vault.saveAssistantConfiguration({ ...assistant, taskSkills: { ...assistant.taskSkills, 'activity-summary': skill } })

    const completed = fake.requests.length
    fs.appendFileSync(log, jsonl([{ type: 'event_msg', timestamp: textAt(1_000), payload: { type: 'user_message', message: '检查新的任务入口' } }]))
    current = new Date(now.getTime() + 29 * 60_000)
    await app.activity.tick()
    expect(fake.requests).toHaveLength(completed)
    current = new Date(now.getTime() + 31 * 60_000)
    await app.activity.tick()
    await app.quiesce()
    const increment = JSON.stringify(fake.requests.slice(completed))
    expect(increment).toContain('任务技能：fixture-activity')
    expect(increment).toContain('只按虚构证据排序。')
    expect(increment).toContain('检查新的任务入口')
    expect(increment).not.toContain('+feature-enabled')
    expect(increment).not.toContain('为模块增加配置项')
    const collected = fake.requests.length
    await app.activity.run()
    await app.quiesce()
    expect(fake.requests).toHaveLength(collected)
  }, 30_000)

  test('活动摘要超长时使用压缩提示并保存结果', async () => {
    const base = fixture('summary-overflow')
    const { repo } = prepareRepo(base)
    const log = path.join(base, 'cli-home', '.codex', 'sessions', 'rollout-main.jsonl')
    write(log, jsonl(codexEvents(repo)))
    const fake = await startFakeLlm(request => {
      const text = JSON.stringify(request.messages)
      if (text.includes('上一份 JSON 的 summary 超过')) return JSON.stringify({ summary: '压缩后的活动摘要', tags: ['压缩'] })
      if (String(request.messages[0]?.content).includes('{"items"')) return JSON.stringify({ items: ['完成模块配置项并通过验证'] })
      return JSON.stringify({ summary: '超长'.repeat(4000), tags: [] })
    })
    models.push(fake)
    const app = await openApp(base, fake)
    const { sources } = await app.activity.refresh()
    await app.activity.set({ enabled: true, sourceIds: [sources[0]!.id], summary: true, includeDiff: false })
    await app.activity.run()
    await app.quiesce()
    expect(app.activity.summarizeDate(localDay(now))).toEqual({ count: 1 })
    await app.quiesce()
    const [entry] = app.index.allDocs()
    const note = await app.vault.read({ path: entry!.path })
    expect(note.body).toContain('压缩后的活动摘要')
    expect(fake.requests.some(request => JSON.stringify(request.messages).includes('summary 目标控制在 4800 个字符以内'))).toBe(true)
    expect(fake.requests.some(request => JSON.stringify(request.messages).includes('上一份 JSON 的 summary 超过'))).toBe(true)
    expect(fake.requests).toHaveLength(2)
    expect(note.properties?.activity_summary_through).toBeDefined()

    const failedReply = JSON.stringify({ summary: '超长'.repeat(4000), tags: [] })
    fake.setResponder(() => failedReply)
    expect(app.activity.summarizeDate(localDay(now))).toEqual({ count: 1 })
    await app.quiesce()
    expect(fake.requests).toHaveLength(4)
    expect(app.jobs.latestByKey('activity-summary:' + entry!.path)).toMatchObject({ state: 'failed', attempts: 1 })
    expect((await app.vault.read({ path: entry!.path })).hash).toBe(note.hash)
  }, 30_000)

  test('分段证据的第 4、7 项超过 240 字符，预算内与旧摘要一起汇总', async () => {
    const base = fixture('summary-batches')
    const firstFact = '此前已验证的成果'
    const lastFact = '新材料结尾已验证的成果'
    const fourth = '保留关键验证链路'.repeat(35) + '第四项结尾的定位信息'
    const seventh = '逐项复核项目进展'.repeat(33) + lastFact
    const fake = await startFakeLlm(() => JSON.stringify({ summary: firstFact, tags: [] }))
    models.push(fake)
    const app = await openApp(base, fake)
    await app.activity.set({ enabled: true, git: false, summary: true })
    const date = localDay(now)
    const target = activityPath(date)
    const firstKey = activityId('first')
    await writeFacts(app.vault, target, date, [{ key: firstKey, at: textAt(-60_000), cli: 'Codex', description: firstFact }])
    await app.idle()
    const key = 'activity-summary:' + target
    app.jobs.enqueue('activity-summary', { path: target, force: false }, { target, dedupeKey: key })
    await app.quiesce()
    expect((await app.vault.read({ path: target })).properties?.activity_summary_through).toBe(firstKey)

    const events = Array.from({ length: 60 }, (_, index) => ({
      key: activityId('new', String(index)), at: textAt(-59_000 + index), cli: 'Codex' as const,
      description: '会话结论 · ' + '可回溯证据'.repeat(130) + (index === 59 ? lastFact : ''),
    }))
    await writeFacts(app.vault, target, date, events)
    const before = fake.requests.length
    fake.setResponder(request => {
      const text = JSON.stringify(request.messages)
      if (String(request.messages[0]?.content).includes('{"items"')) {
        return JSON.stringify({ items: text.includes(lastFact)
          ? ['事项一', '事项二', '事项三', fourth, '事项五', '事项六', seventh]
          : ['新的事项线索'] })
      }
      return JSON.stringify({ summary: text.includes(firstFact) && text.includes(lastFact) ? firstFact + '\n' + lastFact : '证据不完整', tags: [] })
    })
    app.jobs.enqueue('activity-summary', { path: target, force: false }, { target, dedupeKey: key })
    await app.quiesce()
    const requests = fake.requests.slice(before)
    const extracts = requests.filter(request => JSON.stringify(request.messages).includes('提取这段活动记录中的核心事项'))
    expect(extracts.length).toBeGreaterThan(1)
    expect(extracts.every(request => !JSON.stringify(request.messages).includes(firstFact))).toBe(true)
    expect(requests).toHaveLength(extracts.length + 1)
    const finalInput = JSON.stringify(requests.at(-1)?.messages)
    expect(finalInput).toContain(fourth)
    expect(finalInput).toContain(seventh)
    const saved = await app.vault.read({ path: target })
    expect(saved.body).toContain('## AI 活动摘要\n\n' + firstFact + '\n' + lastFact)
    expect(saved.properties?.activity_summary_through).toBe(events.at(-1)?.key)
    expect(app.jobs.latestByKey(key)).toMatchObject({ state: 'done' })
  }, 30_000)

  test('单条证据超出汇总预算时按上下文拆分压缩，保留首尾证据和上一版摘要', async () => {
    const base = fixture('summary-evidence-budget')
    const oldFact = '上一轮已保存的验证结果'
    const firstFact = '保留长证据的开头成果'
    const lastFact = '保留长证据的结尾指标'
    const evidence = firstFact + '核对各项进展。'.repeat(650) + lastFact
    const final = [oldFact, firstFact, lastFact].join('\n')
    const fake = await startFakeLlm(() => JSON.stringify({ summary: oldFact, tags: [] }))
    models.push(fake)
    const app = await openApp(base, fake)
    await app.settings.set(modelSettings({ contextWindow: 8192 }, app.settings.get()))
    await app.activity.set({ enabled: true, git: false, summary: true })
    const date = localDay(now), target = activityPath(date), dedupeKey = 'activity-summary:' + target
    const firstKey = activityId('budget-before')
    await writeFacts(app.vault, target, date, [{ key: firstKey, at: textAt(-60_000), cli: 'Codex', description: oldFact }])
    app.jobs.enqueue('activity-summary', { path: target }, { target, dedupeKey })
    await app.quiesce()
    expect((await app.vault.read({ path: target })).properties?.activity_summary_through).toBe(firstKey)

    const marker = '本轮长证据起点'
    const nextKey = activityId('budget-after')
    const description = '会话结论 · ' + marker + '模拟活动素材。'.repeat(650)
    await writeFacts(app.vault, target, date, [{ key: nextKey, at: textAt(), cli: 'Codex', description }])
    const before = fake.requests.length
    const preserved = [oldFact, firstFact, lastFact]
    fake.setResponder(request => {
      const input = JSON.stringify(request.messages)
      if (input.includes('提取这段活动记录中的核心事项')) {
        return JSON.stringify({ items: input.includes(marker) ? [evidence] : [] })
      }
      if (input.includes('压缩并合并这些事项')) return JSON.stringify({ items: preserved.filter(fact => input.includes(fact)) })
      return JSON.stringify({ summary: preserved.every(fact => input.includes(fact)) ? final : '证据缺失', tags: [] })
    })
    const id = app.jobs.enqueue('activity-summary', { path: target }, { target, dedupeKey })
    await app.quiesce()

    const requests = fake.requests.slice(before).map(request => JSON.stringify(request.messages))
    const compression = requests.filter(request => request.includes('压缩并合并这些事项'))
    expect(compression.length).toBeGreaterThan(1)
    for (const fact of preserved) expect(compression.some(request => request.includes(fact))).toBe(true)
    expect(compression.every(request => !request.includes(evidence))).toBe(true)
    expect(requests.at(-1)).toContain('归并后的活动证据')
    expect(requests.some(request => request.includes('上一份输出未通过结构校验'))).toBe(false)
    expect(app.jobs.info(id)).toMatchObject({ state: 'done', attempts: 0 })
    const saved = await app.vault.read({ path: target })
    expect(saved.body).toContain('## AI 活动摘要\n\n' + final)
    expect(saved.properties?.activity_summary_through).toBe(nextKey)
  }, 30_000)

  test('活动摘要重启续跑已失败的分段，并继续处理等待期间追加的材料', async () => {
    const base = fixture('summary-resume')
    const savedEvidence = '首段提取结果'
    const fake = await startFakeLlm((_request, index) => index === 1
      ? { status: 503, body: '{"error":{"message":"Service temporarily unavailable"}}', headers: { 'retry-after': '120' } }
      : JSON.stringify({ items: [savedEvidence] }))
    models.push(fake)
    let app = await openApp(base, fake)
    await app.activity.set({ enabled: true, git: false, summary: true })
    const date = localDay(now)
    const target = activityPath(date)
    const events = Array.from({ length: 60 }, (_, index) => ({
      key: activityId('resume', String(index)), at: textAt(-60_000 + index), cli: 'Codex' as const,
      description: '会话结论 · ' + '待分析线索'.repeat(130) + '事件编号 ' + index,
    }))
    await writeFacts(app.vault, target, date, events)
    const dedupeKey = 'activity-summary:' + target
    const sessions = vi.spyOn(app.executor, 'session')
    const prompts = vi.spyOn(app.executor, 'prompt')
    const jobId = app.jobs.enqueue('activity-summary', { path: target, force: false }, { target, dedupeKey })
    await app.quiesce()
    const pending = app.jobs.info(jobId)
    expect(pending).toMatchObject({
      state: 'queued', attempts: 0, progress: { step: 2, retries: 1, httpStatus: 503, phase: 'request' },
    })
    expect(Date.parse(pending.nextRunAt!) - Date.now()).toBeGreaterThan(115_000)
    expect(fake.requests).toHaveLength(2)
    const contract = sessions.mock.calls[0]![0].systemPrompt.split('\n\n返回格式（程序校验）：\n')[1]!
    expect(contract).toContain('每条目标 240 个字符')
    const previousContract = contract.replace('每条目标 240 个字符', '每条最多 240 个字符')
    const firstInput = prompts.mock.calls[0]![1]
    const savedPayload = app.state.raw.prepare('SELECT payload FROM jobs WHERE id=?').get(jobId) as { payload: string }
    expect(JSON.parse(savedPayload.payload).checkpoint.analysis.results[activityId(previousContract, firstInput)])
      .toEqual({ items: [savedEvidence] })
    sessions.mockRestore()
    prompts.mockRestore()
    const [firstStep, failedStep] = fake.requests.map(request => JSON.stringify(request.messages.at(-1)?.content))
    app.jobs.register('reindex', async () => {})
    const otherJob = app.jobs.enqueue('reindex', {})
    app.jobs.kick()
    await app.quiesce()
    expect(app.jobs.info(otherJob).state).toBe('done')
    expect(app.jobs.info(jobId).nextRunAt).toBe(pending.nextRunAt)
    expect(fake.requests).toHaveLength(2)

    const appended = '等待期间的新活动证据'
    const appendedKey = activityId('appended')
    await writeFacts(app.vault, target, date, [{ key: appendedKey, at: textAt(), cli: 'Codex', description: appended }])
    await app.dispose()
    apps.splice(apps.indexOf(app), 1)
    fake.setResponder(request => {
      if (String(request.messages[0]?.content).includes('{"items"')) return JSON.stringify({ items: ['续跑的分段结果'] })
      const input = JSON.stringify(request.messages)
      return JSON.stringify({ summary: input.includes(appended) ? '已经纳入追加的证据' : '已汇总原批次', tags: [] })
    })
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => Date.parse(pending.nextRunAt!) + 1000)
    try {
      app = await openApp(base, fake)
      await app.quiesce()
    } finally { clock.mockRestore() }

    const resumed = fake.requests.slice(2)
    const resumedSteps = resumed.map(request => JSON.stringify(request.messages.at(-1)?.content))
    expect(resumedSteps[0]).toBe(failedStep)
    expect(resumedSteps).not.toContain(firstStep)
    expect(resumed.some(request => JSON.stringify(request.messages).includes(savedEvidence))).toBe(true)
    expect(JSON.stringify(resumed.at(-1)?.messages)).toContain(appended)
    expect(JSON.stringify(resumed.at(-1)?.messages)).toContain('已汇总原批次')
    expect(app.jobs.info(jobId).state).toBe('done')
    const saved = await app.vault.read({ path: target })
    expect(saved.properties?.activity_summary_through).toBe(appendedKey)
    expect(saved.body).toContain('已经纳入追加的证据')
    const finished = app.state.raw.prepare('SELECT payload FROM jobs WHERE id=?').get(jobId) as { payload: string }
    expect(JSON.parse(finished.payload)).not.toHaveProperty('checkpoint')
  }, 30_000)

  test('HTTP 错误和流内上游错误在同一步短重试，不重复排队', async () => {
    const base = fixture('step-retry')
    const fake = await startProtocolLlm('openai-responses', (_request, index) => {
      if (index === 0) return { status: 502, body: '{"error":{"message":"Bad gateway"}}' }
      if (index === 1) return {
        status: 200, headers: { 'content-type': 'text/event-stream' },
        body: 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"upstream_error","message":"Upstream request failed"}}}\n\n',
      }
      return JSON.stringify({ summary: '完成模拟验证', tags: [] })
    })
    models.push(fake)
    const app = await openApp(base, fake, undefined, 'openai-responses')
    await app.activity.set({ enabled: true, git: false, summary: true })
    const date = localDay(now), target = activityPath(date)
    await writeFacts(app.vault, target, date, [{ key: activityId('step'), at: textAt(), cli: 'Codex', description: '完成模拟验证' }])
    const updates: { state: string; retries?: number; httpStatus?: number; phase?: string }[] = []
    const off = app.jobs.onUpdate((_summary, job) => {
      if (job?.type === 'activity-summary') updates.push({ state: job.state, retries: job.progress?.retries,
        httpStatus: job.progress?.httpStatus, phase: job.progress?.phase })
    })
    try {
      const id = app.jobs.enqueue('activity-summary', { path: target }, { target, dedupeKey: 'activity-summary:' + target })
      await app.quiesce()
      expect(app.jobs.info(id)).toMatchObject({ state: 'done', attempts: 0 })
      expect(fake.requests).toHaveLength(3)
      expect(fake.wireRequests[0]?.body.input).toEqual(fake.wireRequests[2]?.body.input)
      expect(updates.filter(update => update.state === 'queued')).toHaveLength(1)
      expect(updates).toContainEqual({ state: 'running', retries: 1, httpStatus: 502, phase: 'request' })
      expect(updates).toContainEqual({ state: 'running', retries: 2, httpStatus: 200, phase: 'stream' })
    } finally { off() }
  })

  test('长摘要每段保存后让其他已到期任务先运行，并从下一段接续', async () => {
    const base = fixture('summary-fair-queue')
    const firstRequest = deferred(), finishFirst = deferred()
    const fake = await startFakeLlm(async (request, index) => {
      if (index === 0) {
        firstRequest.release()
        await finishFirst.promise
      }
      if (String(request.messages[0]?.content).includes('{"items"')) return JSON.stringify({ items: ['已分析活动证据'] })
      return JSON.stringify({ summary: '已汇总活动记录', tags: [] })
    })
    models.push(fake)
    const app = await openApp(base, fake)
    await app.activity.set({ enabled: true, git: false, summary: true })
    const date = localDay(now), target = activityPath(date)
    const otherTime = new Date(now.getTime() - 86_400_000)
    const otherDay = localDay(otherTime), otherPath = activityPath(otherDay)
    await writeFacts(app.vault, target, date, Array.from({ length: 60 }, (_, index) => ({
      key: activityId('rotation', String(index)), at: textAt(-60_000 + index), cli: 'Codex' as const,
      description: '会话结论 · ' + '活动证据'.repeat(160) + '长任务编号 ' + index,
    })))
    const distinctFact = '短任务先保存'
    await writeFacts(app.vault, otherPath, otherDay, [{
      key: activityId('other'), at: otherTime.toISOString(), cli: 'Codex', description: distinctFact,
    }])
    const id = app.jobs.enqueue('activity-summary', { path: target }, { target, dedupeKey: 'activity-summary:' + target })
    let otherId: string
    try {
      await firstRequest.promise
      otherId = app.jobs.enqueue('activity-summary', { path: otherPath }, { target: otherPath, dedupeKey: 'activity-summary:' + otherPath })
    } finally { finishFirst.release() }
    await expect.poll(() => app.jobs.info(id).state).toBe('done')
    expect(app.jobs.info(otherId).state).toBe('done')
    const inputs = fake.requests.map(request => JSON.stringify(request.messages.at(-1)?.content))
    expect(inputs[1]).toContain(distinctFact)
    expect(inputs.filter(input => input === inputs[0])).toHaveLength(1)
    expect(fake.requests.length).toBeGreaterThan(3)
  })

  test('明确的 HTTP 故障可延期，原因不明和永久错误有独立的停止条件', () => {
    const request = new ModelStepRequest()
    const upstream = new JotError('LLM_UNAVAILABLE', 'upstream_error: Upstream request failed')
    request.status = 200
    expect(modelStepRetry(upstream, request, 1)).toBeTypeOf('number')
    expect(modelStepRetry(upstream, request, 2)).toMatchObject({ code: 'LLM_REQUEST_FAILED' })
    request.status = 503
    request.retryAfterMs = 120_000
    expect(modelStepRetry(upstream, request, 2)).toBe(120_000)
    expect(modelStepRetry(upstream, request, 3)).toMatchObject({ code: 'LLM_REQUEST_FAILED' })
    request.retryAdvice = false
    expect(modelStepRetry(upstream, request, 0)).toMatchObject({ code: 'LLM_REQUEST_FAILED' })
    request.status = 401
    expect(modelStepRetry(upstream, request, 0)).toMatchObject({ code: 'INVALID_INPUT' })
  })

  test('活动摘要分别监测首个有效响应和流式空闲', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const request = new ModelStepRequest()
    const timeout = vi.fn()
    try {
      request.start(timeout)
      vi.advanceTimersByTime(85_000)
      request.onEvent({ type: 'response.created' })
      vi.advanceTimersByTime(5000)
      expect(timeout).toHaveBeenLastCalledWith('等待模型首个有效响应超时')

      request.start(timeout)
      vi.advanceTimersByTime(85_000)
      request.onEvent({ type: 'response.output_text.delta', delta: '片段' })
      vi.advanceTimersByTime(59_000)
      expect(timeout).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1000)
      expect(timeout).toHaveBeenLastCalledWith('模型响应流空闲超时')
    } finally { request.stop(); vi.useRealTimers() }
  })

  test('两轮采集把进行中的微调更新为可核对的成果，摘要在途时仍能跟进', async () => {
    const base = fixture('incremental-evidence')
    const cwd = path.join(base, 'AutoCut')
    const log = path.join(base, 'cli-home', '.codex', 'sessions', 'rollout-training.jsonl')
    const response = (offset: number, payload: object) => ({ type: 'response_item', timestamp: textAt(offset), payload })
    const toolCall = (offset: number, id: string) => response(offset, { type: 'custom_tool_call', call_id: id, name: 'functions.exec', input: '仅用于虚构测试' })
    const toolResult = (offset: number, id: string, output: string, running = false) => response(offset, { type: 'custom_tool_call_output',
      call_id: id, output: [{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: JSON.stringify({
        chunk_id: 'fixture', ...(running ? { session_id: 42 } : { exit_code: 0 }), output,
      }) }] })
    write(log, jsonl([
      { type: 'session_meta', timestamp: textAt(-60_000), payload: { id: 'autocut', cwd } },
      toolCall(-59_000, 'start'), toolResult(-58_000, 'start', 'train: 2094 pages, 11482 boxes\nAPI_KEY=fixture-secret tests 9999', true),
    ]))
    const started = deferred(), resume = deferred()
    const outcome = '首轮微调完成：2,094 页、11,482 个题框、3,000 步，约 28 分钟，已导出权重。136 页独立测试集 AP75 从 61.79 到 91.60。历史试卷仍有漏切和合题。'
    const finalMessage = '完成首轮微调并导出权重。独立测试集 AP75 从 61.79 提升至 91.60，历史试卷仍有漏切和合题。'
    const fake = await startFakeLlm(async request => {
      const input = JSON.stringify(request.messages)
      if (input.includes('任务技能：jot-core:daily-review')) {
        return JSON.stringify({ oneLine: '你完成了首轮微调', done: [outcome], followUps: ['复核历史试卷的漏切和合题'] })
      }
      if (!input.includes('candidate test')) {
        started.release()
        await resume.promise
        return JSON.stringify({ summary: 'AutoCut 首轮微调进行中，训练集 2,094 页、11,482 个题框。', tags: ['AutoCut'] })
      }
      return JSON.stringify({ summary: outcome, tags: ['AutoCut'] })
    })
    models.push(fake)
    const app = await openApp(base, fake)
    const { sources } = await app.activity.refresh()
    await app.activity.set({ enabled: true, git: false, sourceIds: [sources[0]!.id], summary: true })
    await app.activity.run()
    await app.idle()
    const date = localDay(now), target = app.index.allDocs()[0]!.path
    expect(app.activity.summarizeDate(date)).toEqual({ count: 1 })
    try {
      await started.promise
      fs.appendFileSync(log, jsonl([
        toolCall(-4_000, 'evaluation'), toolResult(-3_000, 'evaluation', 'Total training time: 0:27:53 (0:01:02 on hooks)\n' + JSON.stringify({
          training: { steps: 3000, artifact: 'output/model_final.pth' },
          baseline_test: { pages: 136, AP75: 61.79 }, candidate_test: { pages: 136, AP75: 91.60 },
        })),
        response(-2_000, { type: 'message', role: 'assistant', phase: 'commentary', content: '前台过程消息不进入报告材料' }),
        response(-1_000, { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: finalMessage }] }),
        { type: 'event_msg', timestamp: textAt(), payload: { type: 'task_complete', last_agent_message: finalMessage } },
      ]))
      await app.activity.run()
      await app.activity.run()
    } finally { resume.release() }
    await app.quiesce()
    const record = await app.vault.read({ path: target })
    expect(record.body).toContain('工作目录')
    expect(record.body).toContain('AutoCut')
    expect(record.body.match(/会话结论 · 完成首轮微调/g)).toHaveLength(1)
    expect(record.body).not.toContain('fixture-secret')
    expect(record.body).not.toContain('前台过程消息')
    expect(record.body).toContain('output/model')
    expect(activityReportMaterial(record)).toContain(outcome)
    expect(fake.requests).toHaveLength(2)
    expect(JSON.stringify(fake.requests[0]?.messages)).toContain('train: 2094 pages, 11482 boxes')
    const followUp = JSON.stringify(fake.requests[1]?.messages)
    for (const item of ['首轮微调进行中', 'steps 3000', 'Total training time: 0:27:53', 'pages 136', 'AP75 61.79', 'AP75 91.6', '漏切和合题']) {
      expect(followUp).toContain(item)
    }
    expect(await app.daily.view(date)).toMatchObject({ entries: [], hasActivity: true })
    const { jobId } = await app.daily.request(date)
    await app.quiesce()
    expect(app.jobs.info(jobId).state).toBe('done')
    const daily = (await app.daily.view(date)).daily
    expect(daily?.body).toContain(outcome)
    expect(daily?.body).toContain(encodeURIComponent('活动记录'))
    expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain(outcome)
  }, 30_000)

  test('摘要保护人工修改，只新增模型用量时保留已有成果', async () => {
    const base = fixture('summary-edit')
    const log = path.join(base, 'cli-home', '.codex', 'sessions', 'rollout-edit.jsonl')
    write(log, jsonl([{ type: 'event_msg', timestamp: textAt(), payload: { type: 'task_complete', last_agent_message: '完成内部检查' } }]))
    const fake = await startFakeLlm(() => JSON.stringify({ summary: '完成内部检查，范围待核对。', tags: [] }))
    models.push(fake)
    const app = await openApp(base, fake)
    const { sources } = await app.activity.refresh()
    await app.activity.set({ enabled: true, git: false, sourceIds: [sources[0]!.id], summary: true })
    await app.activity.run()
    await app.idle()
    app.activity.summarizeDate(localDay(now))
    await app.quiesce()
    const target = app.index.allDocs()[0]!.path
    const original = await app.vault.read({ path: target })
    const count = fake.requests.length
    fs.appendFileSync(log, jsonl([{ type: 'token_usage_record', timestamp: textAt(), payload: { usage: { total_tokens: 32 } } }]))
    await app.activity.run()
    await app.quiesce()
    expect(fake.requests).toHaveLength(count)
    const current = await app.vault.read({ path: target })
    expect(current.properties?.activity_summary_body).toBe(original.properties?.activity_summary_body)
    const human = current.body.replace('完成内部检查，范围待核对。', '用户复核了检查范围。')
    await app.vault.saveBody({ path: target }, human, current.hash)
    app.activity.summarizeDate(localDay(now))
    await app.quiesce()
    expect(fake.requests).toHaveLength(count)
    expect((await app.vault.read({ path: target })).body).toBe(human)
  }, 30_000)

  test('旧游标对未变化的日志补采成果，新游标继续读取末尾的半条记录', async () => {
    const base = fixture('legacy-cursor')
    const source: ActivitySource = { cli: 'Codex', id: activityId('old-codex'), directory: base,
      environment: 'Windows', roots: [base], readable: true, installed: true }
    const file = path.join(base, 'rollout-legacy.jsonl')
    const existing = codexEvents(base)
    const final = JSON.stringify({ type: 'event_msg', timestamp: textAt(), payload: { type: 'task_complete', last_agent_message: '完成旧会话的验收' } })
    write(file, jsonl(existing) + final + '\n')
    const since = now.getTime() - 7 * 86400_000, signal = new AbortController().signal
    const initial = await collectSessions(source, {}, since, signal)
    const cursor = Object.values(initial.next)[0]!
    delete cursor.evidenceVersion
    const replay = await collectSessions(source, initial.next, since, signal)
    expect(replay.events.map(event => event.description)).toEqual(['会话结论 · 完成旧会话的验收'])
    fs.appendFileSync(file, '{"type":"event_msg","timestamp":' + JSON.stringify(textAt()) + ',')
    const partial = await collectSessions(source, replay.next, since, signal)
    expect(partial.events).toEqual([])
    fs.appendFileSync(file, '"payload":{"type":"user_message","message":"安排后续"}}\n')
    const next = await collectSessions(source, partial.next, since, signal)
    expect(next.events.map(event => event.description)).toEqual(['用户任务 · 安排后续'])
    expect((await collectSessions(source, next.next, since, signal)).events).toEqual([])
  })

  test('Claude、Gemini、Pi 和 Grok 读取各自的本地记录格式', async () => {
    const base = fixture('formats')
    const common = { installed: true, readable: true, environment: 'Windows' }
    const fixtures: { cli: ActivitySource['cli']; file: string; text?: string; expected: string }[] = [
      { cli: 'Claude Code', file: 'conversation.jsonl', expected: 'Claude 任务', text: jsonl([
        { type: 'user', timestamp: textAt(), sessionId: 'claude', cwd: base, message: { role: 'user', content: 'Claude 任务' } },
        { type: 'assistant', timestamp: textAt(1000), sessionId: 'claude', cwd: base, message: { role: 'assistant', stop_reason: 'end_turn', content: [
          { type: 'thinking', thinking: '模型内部思考' }, { type: 'text', text: '完成验证' },
        ] } },
      ]) },
      { cli: 'Gemini CLI', file: 'session-1.json', expected: 'Gemini 任务', text: JSON.stringify({
        sessionId: 'gemini', cwd: base, messages: [
          { type: 'user', timestamp: textAt(), content: 'Gemini 任务' },
          { type: 'gemini', timestamp: textAt(1000), content: [{ text: '完成验证' }] },
        ],
      }) },
      { cli: 'Pi', file: 'pi.jsonl', expected: 'Pi 任务', text: jsonl([
        { type: 'session', id: 'pi', cwd: base, timestamp: textAt() },
        { type: 'message', timestamp: textAt(), message: { role: 'user', content: [{ type: 'text', text: 'Pi 任务' }] } },
        { type: 'message', timestamp: textAt(1000), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '完成验证' }] } },
      ]) },
      { cli: 'Grok', file: 'session_search.sqlite', expected: 'Grok 任务' },
    ]
    for (const entry of fixtures) {
      const dir = path.join(base, entry.cli)
      const file = path.join(dir, entry.file)
      if (entry.text) write(file, entry.text)
      else {
        fs.mkdirSync(dir)
        const db = new Database(file)
        db.exec('CREATE TABLE session_docs(session_id TEXT, cwd TEXT, updated_at INTEGER, title TEXT)')
        db.prepare('INSERT INTO session_docs VALUES (?,?,?,?)').run('grok', base, Math.floor(now.getTime() / 1000), 'Grok 任务')
        db.close()
      }
      const { events } = await collectSessions({ ...common, id: activityId(entry.cli), cli: entry.cli, directory: dir, roots: [dir] }, {}, now.getTime() - 86_400_000, new AbortController().signal)
      expect(events).toHaveLength(entry.cli === 'Grok' ? 1 : 2)
      expect(events[0]).toMatchObject({ cli: entry.cli, cwd: base })
      expect(events[0]!.description).toContain(entry.expected)
      if (entry.cli !== 'Grok') expect(events[1]?.description).toBe('会话结论 · 完成验证')
    }
  })
})
