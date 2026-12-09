import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloudSettingsInput, CloudSyncManifest } from '@shared/cloud'
import { CloudService } from '../../electron/cloud/service'
import { S3ObjectStore, CloudRemoteError } from '../../electron/cloud/s3-store'
import { StateStore } from '../../electron/state/state'
import { VaultService } from '../../electron/vault/vault'
import * as worker from '../../electron/cloud/file-worker'
import { startFakeS3 } from '../helpers/fake-s3'
import { makeTmpDir } from '../helpers/tmp'
import { deferred } from '../helpers/test-app'
import { syncDigest } from '../../electron/cloud/sync-schema'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close() })
const secrets = { encrypt: (text: string) => 'fixture:' + Buffer.from(text).toString('base64'), decrypt: (text: string) => Buffer.from(text.slice(8), 'base64').toString('utf8') }

async function fixture(automatic = false) {
  const temporary = makeTmpDir('cloud-sync'), remote = await startFakeS3()
  cleanup.push(async () => { await remote.close(); temporary.cleanup() })
  async function device(name: string) {
    const root = path.join(temporary.dir, name, 'vault'), userDataDir = path.join(temporary.dir, name, 'user'), state = new StateStore(), vault = new VaultService()
    let now = Date.now()
    const options = { userDataDir, secrets, state, emit: () => {}, now: () => now }
    const service = new CloudService(options)
    cleanup.push(async () => { await service.close(); state.close(); await vault.close() })
    await vault.open(root, true); state.open(path.join(root, '.jot/state.db')); await service.open(root)
    const input: CloudSettingsInput = { endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: 'sync-fixture', forcePathStyle: true,
      enabled: automatic, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
    await service.configure(input)
    const write = (relative: string, text: string | Buffer) => { const absolute = path.join(root, relative); fs.mkdirSync(path.dirname(absolute), { recursive: true }); fs.writeFileSync(absolute, text); service.markDirty(relative) }
    const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8')
    const run = async () => { service.runSync(); await service.settle(); expect(service.status().task?.phase, service.status().task?.message).toBe('done') }
    const connect = async (vaultId?: string) => { service.connectSync(vaultId ? { vaultId } : {}); await service.settle(); expect(service.status().task?.phase, service.status().task?.message).toBe('done') }
    return { root, userDataDir, options, input, state, vault, service, write, read, run, connect, advance: (milliseconds: number) => { now += milliseconds } }
  }
  const first = await device('A'), second = await device('B')
  const pair = async () => {
    first.write('content/笔记.md', 'initial'); first.write('content/笔记.md.meta.yaml', 'tags: [初始]')
    await first.connect(); await first.run(); await second.connect(first.service.status().sync!.vaultId); await second.run()
  }
  const manifest = () => {
    const head = [...remote.objects].find(([key]) => key.endsWith('/sync/head.json'))!
    const revision = (JSON.parse(head[1].body.toString()) as { revisionId: string }).revisionId
    return JSON.parse([...remote.objects].find(([key]) => key.endsWith(`/sync/manifests/${revision}.json`))![1].body.toString()) as CloudSyncManifest
  }
  return { temporary, remote, device, first, second, pair, manifest }
}

describe('文件级双向同步与恢复', () => {
  it('首次关联仅预览，保持本机身份和数据库独立；执行后对齐文件、属性和空目录', async () => {
    const app = await fixture(), { first, second } = app
    first.write('content/笔记.md', 'initial'); first.write('content/笔记.md.meta.yaml', 'tags: [初始]')
    fs.mkdirSync(path.join(first.root, 'content/空目录'))
    const secondId = second.service.status().settings.vaultId
    await first.connect(); await first.run(); await second.connect(first.service.status().sync!.vaultId)
    expect(second.service.status().sync?.plan?.actions).toContainEqual({ path: 'content/笔记.md', action: 'download' })
    expect(fs.existsSync(path.join(second.root, 'content/笔记.md'))).toBe(false)
    await second.run()
    expect(second.read('content/笔记.md')).toBe('initial'); expect(second.read('content/笔记.md.meta.yaml')).toContain('初始')
    expect(fs.statSync(path.join(second.root, 'content/空目录')).isDirectory()).toBe(true)
    expect(second.service.status().settings.vaultId).toBe(secondId)
    expect(second.service.status().sync?.vaultId).not.toBe(secondId)
    expect(JSON.parse(second.read('.jot/config.json')).vaultId).toBe(secondId)
    expect(app.manifest().entries.some(entry => entry.path.startsWith('.jot/'))).toBe(false)
    expect(fs.existsSync(path.join(second.userDataDir, 'cloud', secondId, 'inventory.json'))).toBe(false)
  })
  it('取消与校验清理失败同时发生时保持失败状态，不保存同步绑定', async () => {
    const app = await fixture(), original = S3ObjectStore.prototype.testConditionalWrites
    app.remote.rejectCleanup(true)
    vi.spyOn(S3ObjectStore.prototype, 'testConditionalWrites').mockImplementation(async function (this: S3ObjectStore, signal) {
      try { await original.call(this, signal) }
      finally { app.first.service.cancel() }
    })
    app.first.service.connectSync({}); await app.first.service.settle()
    expect(app.first.service.status().task).toMatchObject({ phase: 'failed', message: expect.stringContaining('清理未确认') })
    expect(app.first.service.status().sync).toBeUndefined()
  })
  it('单端修改传播并保留被替换的回收副本，双方独立新增自动合并', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'first update'); app.second.write('content/独立.md', 'second added')
    await app.first.run(); await app.second.run(); await app.first.run()
    expect(app.second.read('content/笔记.md')).toBe('first update')
    expect(app.first.read('content/独立.md')).toBe('second added')
    const trash = await app.second.vault.trashList()
    expect(trash.items.some(item => item.originalPath === 'content/笔记.md')).toBe(true)
  })
  it('新下载附件的暂存硬链接释放后记录最终属性，下轮不重复读取附件', async () => {
    const app = await fixture()
    app.first.write('content/附件.bin', Buffer.alloc(1024 * 1024, 42))
    await app.first.connect(); await app.first.run(); await app.second.connect(app.first.service.status().sync!.vaultId); await app.second.run()
    const read = vi.spyOn(worker, 'processFiles')
    await app.second.run()
    expect(read.mock.calls.flatMap(call => call[0]).filter(file => file.path.endsWith('.bin'))).toEqual([])
  })
  it('双方修改保留冲突，可生成并同步两份内容和关联属性', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'A version'); app.second.write('content/笔记.md', 'B version')
    await app.first.run(); await app.second.run()
    expect(app.first.read('content/笔记.md')).toBe('A version'); expect(app.second.read('content/笔记.md')).toBe('B version')
    const conflict = app.second.service.status().sync!.conflicts[0]!
    expect(conflict.canKeepBoth).toBe(true)
    app.second.service.runSync({ path: conflict.path, fingerprint: conflict.fingerprint, choice: 'both' }); await app.second.service.settle()
    expect(app.second.service.status().task?.phase, app.second.service.status().task?.message).toBe('done')
    await app.first.run()
    expect(app.first.read('content/笔记.md')).toBe('B version')
    const copy = fs.readdirSync(path.join(app.first.root, 'content')).find(name => name.includes('.conflict-') && name.endsWith('.md'))!
    expect(app.first.read('content/' + copy)).toBe('A version')
    expect(app.second.read('content/' + copy + '.meta.yaml')).toContain('初始')
  })

  it('批量处理在一轮发布多个冲突并保留各自属性，过期的选择会更新列表', async () => {
    const app = await fixture(), { first, second, remote } = app
    await app.pair()
    const firstPath = 'content/笔记.md', secondPath = 'content/另一份.md'
    first.write(secondPath, 'initial')
    first.write(secondPath + '.meta.yaml', 'tags: [初始]')
    await first.run(); await second.run()
    for (const note of [firstPath, secondPath]) {
      first.write(note, 'cloud ' + note)
      first.write(note + '.meta.yaml', 'tags: [云端]')
      second.write(note, 'local ' + note)
    }
    await first.run(); await second.run()
    const decisions = () => second.service.status().sync!.conflicts.map(item => ({ path: item.path, fingerprint: item.fingerprint, choice: 'both' as const }))
    const choice = decisions()
    expect(choice).toHaveLength(2)
    expect(() => second.service.runSync([choice[0]!, choice[0]!])).toThrow('冲突处理参数无效')
    first.write(secondPath, 'updated remotely')
    await first.run()
    const publishedHeads = () => remote.requests.filter(request => request.method === 'PUT' && request.key.endsWith('/sync/head.json')).length
    const before = publishedHeads()
    second.service.runSync(choice); await second.service.settle()
    expect(second.service.status().task).toMatchObject({ phase: 'failed', message: expect.stringContaining('已变化') })
    expect(publishedHeads()).toBe(before)
    expect(decisions().find(item => item.path === secondPath)?.fingerprint).not.toBe(choice.find(item => item.path === secondPath)?.fingerprint)
    expect(second.read(firstPath)).toBe('local ' + firstPath)
    expect(second.read(secondPath)).toBe('local ' + secondPath)
    second.service.runSync(decisions()); await second.service.settle()
    expect(publishedHeads() - before).toBe(1)
    expect(second.service.status().sync!.conflicts).toEqual([])
    const copies = fs.readdirSync(path.join(second.root, 'content')).filter(name => name.includes('.conflict-') && name.endsWith('.md'))
    expect(copies).toHaveLength(2)
    const files = copies.map(name => second.read('content/' + name))
    expect(files).toEqual(expect.arrayContaining(['cloud ' + firstPath, 'updated remotely']))
    for (const copy of copies) expect(second.read('content/' + copy + '.meta.yaml')).toBe('tags: [云端]')
  })
  it('删除传播为标记并回收本地文件；离线修改和无基线旧文件不会复活已删除内容', async () => {
    const app = await fixture(); await app.pair()
    const offline = await app.device('offline'); await offline.connect(app.first.service.status().sync!.vaultId); await offline.run()
    fs.unlinkSync(path.join(app.first.root, 'content/笔记.md')); fs.unlinkSync(path.join(app.first.root, 'content/笔记.md.meta.yaml'))
    await app.first.run(); await app.second.run()
    expect(fs.existsSync(path.join(app.second.root, 'content/笔记.md'))).toBe(false)
    expect(app.manifest().entries.find(entry => entry.path === 'content/笔记.md')?.kind).toBe('deleted')
    expect((await app.second.vault.trashList()).items).toHaveLength(1)
    offline.write('content/笔记.md', 'offline changed'); await offline.run()
    expect(offline.service.status().sync!.conflicts).toHaveLength(1)
    const restored = await app.device('restored'); restored.write('content/笔记.md', 'old backup'); await restored.connect(app.first.service.status().sync!.vaultId)
    expect(restored.service.status().sync!.conflicts).toHaveLength(1)
    await restored.run(); expect(app.manifest().entries.find(entry => entry.path === 'content/笔记.md')?.kind).toBe('deleted')
  })
  it('两个设备竞争同一 head 时重新计算，独立修改最终收敛', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/A.md', 'A'); app.second.write('content/B.md', 'B')
    const gate = deferred(), original = S3ObjectStore.prototype.writeConditionalJson
    let arrivals = 0
    vi.spyOn(S3ObjectStore.prototype, 'writeConditionalJson').mockImplementation(async function (this: S3ObjectStore, key, value, etag, signal) {
      if (key === 'sync/head.json' && arrivals < 2) { if (++arrivals === 2) gate.release(); await gate.promise }
      await original.call(this, key, value, etag, signal)
    })
    await Promise.all([app.first.run(), app.second.run()]); await app.first.run(); await app.second.run()
    for (const device of [app.first, app.second]) { expect(device.read('content/A.md')).toBe('A'); expect(device.read('content/B.md')).toBe('B') }
    expect(app.manifest().entries.filter(entry => entry.path.endsWith('/A.md') || entry.path.endsWith('/B.md'))).toHaveLength(2)
  })
  it('head 已提交但确认丢失后，重开服务识别提交并完成下载', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'remote changed'); await app.first.run()
    app.second.write('content/B.md', 'local added')
    const original = S3ObjectStore.prototype.writeConditionalJson
    const broken = vi.spyOn(S3ObjectStore.prototype, 'writeConditionalJson').mockImplementation(async function (this: S3ObjectStore, key, value, etag, signal) {
      await original.call(this, key, value, etag, signal)
      if (key === 'sync/head.json') throw new CloudRemoteError('提交响应丢失', true)
    })
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('failed')
    expect(app.second.read('content/笔记.md')).toBe('initial')
    broken.mockRestore(); await app.second.service.close()
    const reopened = new CloudService(app.second.options)
    cleanup.push(() => reopened.close())
    await reopened.open(app.second.root); reopened.runSync(); await reopened.settle()
    expect(reopened.status().task?.phase, reopened.status().task?.message).toBe('done')
    expect(app.second.read('content/笔记.md')).toBe('remote changed')
    expect(app.second.read('content/B.md')).toBe('local added')
  })
  it('下载期间的新本地编辑不会被覆盖，下轮转为冲突', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'remote changed'); await app.first.run()
    const original = S3ObjectStore.prototype.download
    const change = vi.spyOn(S3ObjectStore.prototype, 'download').mockImplementation(async function (this: S3ObjectStore, ...args) {
      await original.apply(this, args)
      app.second.write('content/笔记.md', 'new local edit')
    })
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('failed')
    expect(app.second.read('content/笔记.md')).toBe('new local edit')
    change.mockRestore(); await app.second.run()
    expect(app.second.service.status().sync!.conflicts).toHaveLength(1)
  })
  it('正文已落盘但属性应用中断后按逐项记录恢复，保持关联版本', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'remote body'); app.first.write('content/笔记.md.meta.yaml', 'tags: [remote]'); await app.first.run()
    const rename = fs.promises.rename.bind(fs.promises), target = path.join(app.second.root, 'content/笔记.md.meta.yaml')
    const interrupted = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (String(destination) === target) throw new Error('模拟属性落盘中断')
      await rename(source, destination)
    })
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('failed')
    expect(app.second.read('content/笔记.md')).toBe('remote body')
    expect(app.second.read('content/笔记.md.meta.yaml')).toContain('初始')
    const local = path.join(app.second.userDataDir, 'cloud', app.second.service.status().settings.vaultId, 'sync')
    const pendingFile = path.join(local, fs.readdirSync(local)[0]!, app.second.service.status().sync!.vaultId, 'pending.json')
    const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as { stage: string }
    pending.stage = 'restore-ownedFixture'
    const interruptedStage = path.join(app.second.root, '.jot/cloud-staging', pending.stage)
    fs.mkdirSync(interruptedStage); fs.writeFileSync(path.join(interruptedStage, 'partial'), 'interrupted fixture')
    fs.writeFileSync(pendingFile, JSON.stringify(pending), 'utf8')
    interrupted.mockRestore(); await app.second.service.close(); await app.second.service.open(app.second.root)
    await app.second.run()
    expect(app.second.read('content/笔记.md.meta.yaml')).toContain('remote')
    expect(app.second.service.status().sync!.conflicts).toEqual([])
    expect(fs.existsSync(interruptedStage)).toBe(false)
  })
  it('远端已提交后取消下载，重新执行恢复本地应用', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'remote body'); await app.first.run()
    app.second.write('content/B.md', 'local added')
    const original = S3ObjectStore.prototype.download
    const cancelled = vi.spyOn(S3ObjectStore.prototype, 'download').mockImplementation(async function (this: S3ObjectStore, ...args) {
      await original.apply(this, args); app.second.service.cancel()
    })
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('cancelled')
    expect(app.second.read('content/笔记.md')).toBe('initial')
    cancelled.mockRestore(); await app.second.run()
    expect(app.second.read('content/笔记.md')).toBe('remote body')
  })
  it('拒绝远端同步清单中的本机配置路径，保持内容和身份不变', async () => {
    const app = await fixture(); await app.pair()
    const head = [...app.remote.objects].find(([key]) => key.endsWith('/sync/head.json'))![1]
    const value = JSON.parse(head.body.toString()) as { revisionId: string; manifestSha256: string }
    const remote = [...app.remote.objects].find(([key]) => key.endsWith(`/sync/manifests/${value.revisionId}.json`))![1]
    const manifest = app.manifest(); manifest.entries.push({ path: '.jot/config.json', kind: 'deleted' })
    remote.body = Buffer.from(JSON.stringify(manifest)); value.manifestSha256 = syncDigest(manifest); head.body = Buffer.from(JSON.stringify(value))
    const config = app.second.read('.jot/config.json')
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('failed')
    expect(app.second.read('.jot/config.json')).toBe(config); expect(app.second.read('content/笔记.md')).toBe('initial')
  })
  it('下载 SHA-256 不符时保留原文件，修复对象后恢复同步', async () => {
    const app = await fixture(); await app.pair()
    app.first.write('content/笔记.md', 'remote changed'); await app.first.run()
    const entry = app.manifest().entries.find(entry => entry.path === 'content/笔记.md')!
    if (entry.kind !== 'file') throw new Error('缺少测试文件')
    const object = [...app.remote.objects].find(([key]) => key.endsWith('/objects/' + entry.sha256))![1], body = object.body
    object.body = Buffer.alloc(body.length, 42)
    app.second.service.runSync(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('failed'); expect(app.second.read('content/笔记.md')).toBe('initial')
    object.body = body; await app.second.run()
    expect(app.second.read('content/笔记.md')).toBe('remote changed')
  })
  it('自动模式本地无变化仍检查远端；未变化文件不重新读取，不导出同步数据库', async () => {
    const app = await fixture(true)
    await app.first.service.setBackupEnabled(false)
    await app.pair()
    await app.second.service.enableSync(true)
    app.second.advance(300001); app.second.service.tick(); await app.second.service.settle()
    app.second.advance(300001); app.second.service.tick(); await app.second.service.settle()
    const read = vi.spyOn(worker, 'processFiles'), backup = vi.spyOn(app.second.state.raw, 'backup'), before = app.remote.requests.length
    app.second.advance(300001); app.second.service.tick(); await app.second.service.settle()
    expect(app.second.service.status().task?.phase).toBe('done')
    expect(app.remote.requests.slice(before).some(request => request.method === 'GET' && request.key.endsWith('/sync/head.json'))).toBe(true)
    expect(app.remote.requests.slice(before).some(request => request.method === 'GET' && request.key.includes('/sync/manifests/'))).toBe(false)
    expect(read.mock.calls.flatMap(call => call[0])).toEqual([]); expect(backup).not.toHaveBeenCalled()
    app.first.write('content/笔记.md', 'remote tick'); await app.first.run()
    app.second.advance(300001); app.second.service.tick(); await app.second.service.settle()
    expect(app.second.read('content/笔记.md')).toBe('remote tick')
  })
})
