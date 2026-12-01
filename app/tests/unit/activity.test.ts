import { afterEach, describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ACTIVITY_DIRECTORY } from '@shared/activity'
import { Core } from '../../electron/core'
import { collectSessions } from '../../electron/activity/sessions'
import { activityId } from '../../electron/activity/system'
import type { ActivitySource } from '../../electron/activity/types'
import { localDay } from '../../electron/util/time'
import { makeTmpDir } from '../helpers/tmp'
import { startFakeLlm, type FakeLlm } from '../helpers/fake-llm'

const scratch: ReturnType<typeof makeTmpDir>[] = []
const apps: Core[] = []
const models: FakeLlm[] = []
const now = new Date()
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

async function openApp(base: string, fake?: FakeLlm, clock = () => now): Promise<Core> {
  const app = new Core({
    userDataDir: path.join(base, 'profile'), secrets: { encrypt: value => value, decrypt: value => value },
    devModel: fake ? { baseUrl: fake.baseUrl, apiKey: 'fixture', model: 'fixture' } : null,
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

  test('Claude、Gemini、Pi 和 Grok 读取各自的本地记录格式', async () => {
    const base = fixture('formats')
    const common = { installed: true, readable: true, environment: 'Windows' }
    const fixtures: { cli: ActivitySource['cli']; file: string; text?: string; expected: string }[] = [
      { cli: 'Claude Code', file: 'conversation.jsonl', expected: 'Claude 任务', text: jsonl([
        { type: 'user', timestamp: textAt(), sessionId: 'claude', cwd: base, message: { role: 'user', content: 'Claude 任务' } },
      ]) },
      { cli: 'Gemini CLI', file: 'session-1.json', expected: 'Gemini 任务', text: JSON.stringify({
        sessionId: 'gemini', cwd: base, messages: [{ type: 'user', timestamp: textAt(), content: 'Gemini 任务' }],
      }) },
      { cli: 'Pi', file: 'pi.jsonl', expected: 'Pi 任务', text: jsonl([
        { type: 'session', id: 'pi', cwd: base, timestamp: textAt() },
        { type: 'message', timestamp: textAt(), message: { role: 'user', content: [{ type: 'text', text: 'Pi 任务' }] } },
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
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ cli: entry.cli, cwd: base })
      expect(events[0]!.description).toContain(entry.expected)
    }
  })
})
