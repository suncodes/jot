import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { Channel } from '@shared/ipc'
import { ACTIVITY_DIRECTORY } from '@shared/activity'
import type { VaultLocation } from '@shared/types'
import { activityId } from '../../electron/activity/system'
import type { ActivityState } from '../../electron/activity/types'
import { createHandlers } from '../../electron/ipc/handlers'
import { registerIpc } from '../../electron/ipc/register'
import { deferred, testApp } from '../helpers/test-app'

let app: Awaited<ReturnType<typeof testApp>>

afterEach(async () => {
  vi.restoreAllMocks()
  await app?.close()
})

function directory(name: string): string {
  const dir = path.join(app.tmp.dir, name)
  fs.mkdirSync(dir)
  return fs.realpathSync(dir)
}

function stateFile(vault: string): string {
  return path.join(app.tmp.dir, 'user', 'activity', activityId(process.platform === 'win32' ? vault.toLowerCase() : vault) + '.json')
}

describe('笔记库位置', () => {
  it('通过选择器确认空目录，仅切换后用新库，并可切回原库', async () => {
    app = await testApp()
    const target = directory('新笔记库')
    app.platform.pickDirectory = vi.fn(async () => target)
    const original = await app.call('agent:create', undefined)
    const plan = await app.call('vault:pickLocation', undefined)
    expect(app.platform.pickDirectory).toHaveBeenCalledWith('vault-location')
    expect(plan).toEqual({ path: target, kind: 'empty' })
    await app.call('vault:changeLocation', { ...plan!, source: app.root, mode: 'switch' })
    expect(app.core.settings.vaultPath).toBe(target)
    expect((await app.call('agent:conversations', {})).total).toBe(0)
    await app.reopen()
    expect(app.core.vault.path).toBe(target)
    app.platform.pickDirectory = async () => app.root
    const previous = await app.call('vault:pickLocation', undefined)
    expect(previous).toEqual({ path: app.root, kind: 'existing' })
    await app.call('vault:changeLocation', { ...previous!, source: target, mode: 'switch' })
    expect((await app.call('agent:get', { conversationId: original.conversationId })).info.conversationId).toBe(original.conversationId)
  })

  it('迁移保留库文件、附件、对话、后台任务及活动游标，重开新库可继续使用', async () => {
    app = await testApp()
    const target = directory('迁移目标')
    const activityDoc = ACTIVITY_DIRECTORY + '/示例/2026/2026-11/2026-11-19.md'
    app.write(activityDoc, '---\njot_activity: true\n---\n已采集的虚构活动')
    const attachment = Buffer.from([0, 42, 127, 255])
    app.write('content/附件.bin', attachment)
    const original = await app.call('agent:create', undefined)
    const job = app.core.jobs.enqueue('activity-summary', { path: activityDoc }, { target: activityDoc, runAt: Date.now() + 3_600_000 })
    await app.core.activity.set({ summary: true, intervalMinutes: 17 })
    const sourceState = stateFile(app.root)
    const snapshot = JSON.parse(fs.readFileSync(sourceState, 'utf8')) as ActivityState
    snapshot.cursors.fixture = { offset: 29, size: 29, mtime: 17, birthtime: 10, context: {} }
    fs.writeFileSync(sourceState, JSON.stringify(snapshot), 'utf8')
    await app.reopen()
    const model = app.core.settings.get().models.defaultModelId
    const copyDirectory = fs.promises.cp
    const copy = vi.spyOn(fs.promises, 'cp').mockImplementationOnce(async (source, destination, options) => {
      expect(fs.existsSync(destination)).toBe(false)
      await copyDirectory(source, destination, options)
    })
    await app.call('vault:changeLocation', { path: target, source: app.root, kind: 'empty', mode: 'migrate' })
    expect(copy).toHaveBeenCalledOnce()
    expect(fs.readdirSync(app.tmp.dir).some(name => name.startsWith('.jot-vault-'))).toBe(false)
    expect(fs.readFileSync(path.join(target, activityDoc), 'utf8')).toBe(fs.readFileSync(app.file(activityDoc), 'utf8'))
    expect(fs.readFileSync(path.join(target, 'content/附件.bin'))).toEqual(attachment)
    expect(fs.readFileSync(app.file('content/附件.bin'))).toEqual(attachment)
    expect(JSON.parse(fs.readFileSync(stateFile(target), 'utf8'))).toEqual(snapshot)
    expect(app.core.jobs.info(job).state).toBe('queued')
    await app.reopen()
    expect(app.core.vault.path).toBe(target)
    expect(app.core.settings.get().models.defaultModelId).toBe(model)
    expect(app.core.activity.status().settings).toMatchObject({ summary: true, intervalMinutes: 17 })
    expect((await app.call('agent:get', { conversationId: original.conversationId })).info.conversationId).toBe(original.conversationId)
  })

  it('拒绝嵌套路径、非库目录以及确认后发生变化的目标', async () => {
    app = await testApp()
    const target = directory('普通目录')
    fs.mkdirSync(app.file('content/子目录'))
    app.platform.pickDirectory = async () => app.file('content/子目录')
    await expect(app.call('vault:pickLocation', undefined)).rejects.toThrow('互相包含')
    app.platform.pickDirectory = async () => target
    const plan = (await app.call('vault:pickLocation', undefined)) as VaultLocation
    const existing = path.join(target, '已有文件.txt')
    fs.writeFileSync(existing, '原有资料', 'utf8')
    await expect(app.call('vault:changeLocation', { ...plan, source: app.root, mode: 'migrate' })).rejects.toThrow('空目录或已有的 Jot 笔记库')
    expect(fs.readFileSync(existing, 'utf8')).toBe('原有资料')
    expect(fs.readdirSync(target)).toEqual(['已有文件.txt'])
    expect(app.core.vault.path).toBe(app.root)
  })

  it('复制失败后恢复原库和后台服务，清理暂存副本', async () => {
    app = await testApp()
    const target = directory('复制失败')
    await app.core.activity.set({ summary: true, intervalMinutes: 23 })
    vi.spyOn(fs.promises, 'cp').mockRejectedValueOnce(new Error('测试复制失败'))
    await expect(app.call('vault:changeLocation', { path: target, source: app.root, kind: 'empty', mode: 'migrate' })).rejects.toThrow('测试复制失败')
    expect(app.core.vault.path).toBe(app.root)
    expect(app.core.settings.vaultPath).toBe(app.root)
    expect(fs.readdirSync(target)).toEqual([])
    expect(fs.readdirSync(app.tmp.dir).some(name => name.startsWith('.jot-vault-'))).toBe(false)
    expect(await app.core.activity.set({ intervalMinutes: 24 })).toMatchObject({ settings: { intervalMinutes: 24, summary: true } })
    await app.call('agent:create', undefined)
    expect((await app.call('agent:conversations', {})).total).toBe(1)
  })

  it('目标状态库校验失败时保留原库路径和对话', async () => {
    app = await testApp()
    const original = await app.call('agent:create', undefined)
    const target = directory('旧状态库')
    const metadata = path.join(target, '.jot')
    fs.mkdirSync(metadata)
    fs.writeFileSync(path.join(metadata, 'config.json'), '{"version":3}', 'utf8')
    const database = new Database(path.join(metadata, 'state.db'))
    database.pragma('user_version = 1')
    database.close()
    await expect(app.call('vault:changeLocation', { path: target, source: app.root, kind: 'existing', mode: 'switch' })).rejects.toThrow('此状态库属于其他格式')
    expect(app.core.settings.vaultPath).toBe(app.root)
    expect(app.core.vault.path).toBe(app.root)
    expect((await app.call('agent:get', { conversationId: original.conversationId })).info).toEqual(original)
  })

  it('切换时等待在途 IPC，阻止其间的新请求，保留原库正在执行的任务', async () => {
    app = await testApp()
    const target = directory('并发切换')
    const started = deferred(), stopped = deferred(), release = deferred()
    const run = vi.fn(async (_payload, context) => {
      started.release()
      await new Promise<void>(resolve => context.signal.addEventListener('abort', () => { stopped.release(); resolve() }, { once: true }))
    })
    app.core.jobs.register('reindex', run)
    app.core.jobs.start()
    const first = app.core.jobs.enqueue('reindex', {})
    const second = app.core.jobs.enqueue('reindex', {})
    await started.promise
    const handlers = createHandlers(app.core, app.platform)
    handlers['vault:status'] = async () => { await release.promise; return app.core.vault.status() }
    const listeners = new Map<string, (event: unknown, args: unknown) => Promise<unknown>>()
    registerIpc({ handle: (channel, listener) => listeners.set(channel, listener) }, handlers)
    const invoke = (channel: Channel, args?: unknown) => listeners.get(channel)!(null, args)
    const inFlight = invoke('vault:status')
    const switching = invoke('vault:changeLocation', { path: target, source: app.root, kind: 'empty', mode: 'switch' })
    expect(await invoke('agent:create')).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(app.core.vault.path).toBe(app.root)
    release.release()
    await expect(inFlight).resolves.toMatchObject({ ok: true, data: { path: app.root } })
    await stopped.promise
    await expect(switching).resolves.toMatchObject({ ok: true, data: { path: target } })
    expect(run).toHaveBeenCalledTimes(1)
    app.core.jobs.register('reindex', async () => '恢复')
    await app.call('vault:open', { path: app.root, create: false })
    await app.core.quiesce()
    expect(app.core.jobs.info(first).note).toBe('恢复')
    expect(app.core.jobs.info(second).note).toBe('恢复')
  })
})
