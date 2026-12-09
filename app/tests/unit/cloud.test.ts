import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloudSettingsInput, CloudSnapshot, CloudStatus } from '@shared/cloud'
import { CloudService } from '../../electron/cloud/service'
import { CloudSettingsStore } from '../../electron/cloud/settings'
import { DAY_MS } from '../../electron/cloud/backup-history'
import { parseSnapshot } from '../../electron/cloud/schema'
import { S3ObjectStore } from '../../electron/cloud/s3-store'
import { StateStore } from '../../electron/state/state'
import { VaultService } from '../../electron/vault/vault'
import { makeTmpDir } from '../helpers/tmp'
import { startFakeS3 } from '../helpers/fake-s3'
import { deferred, testApp } from '../helpers/test-app'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close() })
const secrets = { encrypt: (value: string) => 'enc:' + Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value.slice(4), 'base64').toString() }

async function fixture() {
  const temporary = makeTmpDir('cloud'), remote = await startFakeS3(), vault = new VaultService(), state = new StateStore()
  const root = path.join(temporary.dir, 'vault'), userDataDir = path.join(temporary.dir, 'user')
  let now = Date.now()
  const statuses: CloudStatus[] = []
  const service = new CloudService({ userDataDir, secrets, state, appVersion: 'fixture', emit: value => statuses.push(value), now: () => now })
  cleanup.push(async () => { await service.close(); state.close(); await vault.close(); await remote.close(); temporary.cleanup() })
  await vault.open(root, true); state.open(path.join(root, '.jot/state.db')); await service.open(root)
  const input: CloudSettingsInput = { endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: '中文-prefix', forcePathStyle: true, enabled: false, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
  await service.configure(input)
  const write = (relative: string, text: string) => { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8') }
  return { temporary, remote, root, state, service, input, userDataDir, statuses, write, advance: (milliseconds: number) => { now += milliseconds } }
}

describe('S3 云端备份与恢复', () => {
  it('校验真实签名请求、S3 分页和测试对象清理，不暴露已保存凭证', async () => {
    const app = await fixture()
    expect(app.service.test().task?.phase).toBe('queued')
    await app.service.settle()
    expect(app.service.status().task).toMatchObject({ phase: 'done', operation: 'test' })
    expect([...app.remote.objects.keys()].some(key => key.includes('/checks/'))).toBe(false)
    const settingsFile = path.join(app.userDataDir, 'cloud', app.service.status().settings.vaultId, 'settings.json')
    expect(fs.readFileSync(settingsFile, 'utf8')).not.toContain('fixture-secret')
    expect(JSON.stringify(app.statuses)).not.toContain('fixture-secret')
    expect(JSON.stringify(app.statuses)).not.toContain('fixture-access')
    app.write('content/中文.md', '# 中文资料')
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    expect((await app.service.history({})).items).toHaveLength(1)
    expect(app.remote.requests.filter(request => request.key === '' && request.method === 'GET').length).toBeGreaterThan(2)
  })

  it('备份隐藏属性、模板与 WAL 状态；无变化不重复发布，修改只上传新内容', async () => {
    const app = await fixture()
    app.write('content/附件.bin', 'binary fixture'); app.write('content/附件.bin.meta.yaml', 'tags: [资料]'); app.write('content/.隐藏.md', '隐藏资料')
    app.write('templates/记录.md', '# 模板'); app.write('.jot/work-report-coverage.json', '{"done":true}')
    app.write('.jot/index.db', 'rebuildable')
    fs.mkdirSync(path.join(app.root, 'content/空目录'))
    app.state.raw.prepare('INSERT INTO conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)').run('fixture-conversation', '保留的对话', '2026-01-01', '2026-01-01')
    expect(fs.existsSync(path.join(app.root, '.jot/state.db-wal'))).toBe(true)
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    const first = await app.service.history({}), snapshotEntry = [...app.remote.objects].find(([key]) => key.endsWith(first.items[0]!.key))!
    const snapshot = JSON.parse(snapshotEntry[1].body.toString()) as CloudSnapshot
    expect(snapshot.files.map(file => file.path)).toEqual(expect.arrayContaining(['content/附件.bin.meta.yaml', 'content/.隐藏.md', 'templates/记录.md', '.jot/work-report-coverage.json', '.jot/state.db']))
    expect(snapshot.directories).toContain('content/空目录')
    expect(snapshot.files.some(file => file.path.includes('index.db') || file.path.endsWith('-wal'))).toBe(false)
    const uploadedBefore = app.remote.requests.filter(request => request.method === 'PUT' && request.key.includes('/objects/')).length
    app.advance(1000); app.service.run(); await app.service.settle()
    expect(app.service.status().task?.message).toContain('没有变化')
    expect((await app.service.history({})).items).toHaveLength(1)
    app.write('content/附件.bin', 'changed fixture')
    app.advance(1000); app.service.run(); await app.service.settle()
    expect((await app.service.history({})).items).toHaveLength(2)
    expect(app.remote.requests.filter(request => request.method === 'PUT' && request.key.includes('/objects/')).length - uploadedBefore).toBe(1)
    expect(fs.readdirSync(path.join(app.root, '.jot/cloud-staging'))).toEqual([])

    const destination = path.join(app.temporary.dir, 'restored'); fs.mkdirSync(destination)
    app.service.restore({ key: first.items[0]!.key, directory: destination }); await app.service.settle()
    expect(app.service.status().task).toMatchObject({ phase: 'done', restoredPath: fs.realpathSync(destination) })
    expect(fs.readFileSync(path.join(destination, 'content/附件.bin'), 'utf8')).toBe('binary fixture')
    expect(fs.existsSync(path.join(destination, 'content/空目录'))).toBe(true)
    expect(fs.existsSync(path.join(destination, '.jot/index.db'))).toBe(false)
    const restored = new Database(path.join(destination, '.jot/state.db'), { readonly: true })
    try { expect(restored.prepare('SELECT title FROM conversations WHERE id=?').get('fixture-conversation')).toEqual({ title: '保留的对话' }) }
    finally { restored.close() }
    expect(JSON.parse(fs.readFileSync(path.join(destination, '.jot/config.json'), 'utf8')).vaultId).not.toBe(app.service.status().settings.vaultId)
    const viewer = await testApp(); cleanup.push(() => viewer.close())
    await viewer.core.openVault(destination, false)
    expect(viewer.core.content.library({}).items.some(item => item.path === 'content/附件.bin')).toBe(true)
    expect((await viewer.call('agent:get', { conversationId: 'fixture-conversation' })).info.title).toBe('保留的对话')
  })

  it('上传失败不会发布半份快照，重试仍保留旧历史', async () => {
    const app = await fixture()
    app.write('content/备份.md', 'first'); app.service.run(); await app.service.settle()
    const before = (await app.service.history({})).items
    app.remote.rejectUploads(true); app.write('content/备份.md', 'second')
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('failed')
    expect((await app.service.history({})).items).toEqual(before)
    app.remote.rejectUploads(false); app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    expect((await app.service.history({})).items).toHaveLength(2)
  })

  it('恢复校验失败或目标非空不覆盖用户文件，恢复任务保持暂停', async () => {
    const app = await fixture()
    app.state.raw.prepare("INSERT INTO jobs VALUES ('job','daily','{}',NULL,'running',0,0,0,NULL,NULL,0,0)").run()
    app.write('content/资料.md', 'unchanged'); app.service.run(); await app.service.settle()
    const first = (await app.service.history({})).items[0]!
    const occupied = path.join(app.temporary.dir, 'occupied'); fs.mkdirSync(occupied); fs.writeFileSync(path.join(occupied, 'keep.txt'), 'keep')
    app.service.restore({ key: first.key, directory: occupied }); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('failed')
    expect(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8')).toBe('keep')
    const destination = path.join(app.temporary.dir, 'restore'); fs.mkdirSync(destination)
    app.service.restore({ key: first.key, directory: destination }); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    const restored = new Database(path.join(destination, '.jot/state.db'), { readonly: true })
    try { expect(restored.prepare('SELECT state FROM jobs WHERE id=?').get('job')).toEqual({ state: 'failed' }) }
    finally { restored.close() }
    const snapshot = JSON.parse([...app.remote.objects].find(([key]) => key.endsWith(first.key))![1].body.toString()) as CloudSnapshot
    const file = snapshot.files.find(item => item.path === 'content/资料.md')!
    const object = [...app.remote.objects].find(([key]) => key.endsWith('/' + file.sha256))![1]
    object.body = Buffer.from('corrupted')
    const damaged = path.join(app.temporary.dir, 'damaged'); fs.mkdirSync(damaged)
    app.service.restore({ key: first.key, directory: damaged }); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('failed')
    expect(fs.readdirSync(damaged)).toEqual([])
    expect(fs.readdirSync(app.temporary.dir).some(name => name.startsWith('restore-'))).toBe(false)
  })

  it('合并在途触发，取消后可重试，关闭后不再自动执行', async () => {
    const app = await fixture()
    app.write('content/资料.md', 'fixture')
    const task = app.service.run().task!.id
    expect(app.service.run()).toMatchObject({ pending: true, task: { id: task } })
    app.service.cancel(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('cancelled')
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    await app.service.close()
    app.service.tick()
    expect(() => app.service.status()).toThrow('请先打开笔记库')
  })

  it('每天最多自动执行一次备份检查，重启延续当天的备份记录', async () => {
    const app = await fixture()
    await app.service.configure({ ...app.input, enabled: true })
    app.service.tick(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    const first = app.service.status().task!.id
    app.service.markDirty(); app.advance(29000); app.service.tick()
    expect(app.service.status().task!.id).toBe(first)
    app.advance(1001); app.service.tick(); await app.service.settle()
    expect(app.service.status().task!.id).toBe(first)
    expect((await app.service.history({})).items).toHaveLength(1)
    const second = app.service.status().task!.id
    app.advance(DAY_MS); app.service.tick(); await app.service.settle()
    expect(app.service.status().task!.id).not.toBe(second)
    expect(app.service.status().task?.message).toContain('没有变化')
    await app.service.close(); await app.service.open(app.root); await app.service.settle()
    expect((await app.service.history({})).items).toHaveLength(1)
  })

  it('在途任务期间的新修改留到下一轮；上传失败后按退避时间重试', async () => {
    const app = await fixture(), entered = deferred(), release = deferred()
    const original = S3ObjectStore.prototype.upload
    let paused = false
    const upload = vi.spyOn(S3ObjectStore.prototype, 'upload').mockImplementation(async function (this: S3ObjectStore, ...args) {
      if (!paused) { paused = true; entered.release(); await release.promise }
      return original.apply(this, args)
    })
    await app.service.configure({ ...app.input, enabled: true })
    app.write('content/资料.md', 'before')
    app.service.run(); await entered.promise
    app.write('content/资料.md', 'after'); app.service.markDirty()
    release.release(); await app.service.settle()
    expect(app.service.status().pending).toBe(true)
    app.advance(DAY_MS); app.service.tick(); await app.service.settle()
    expect((await app.service.history({})).items).toHaveLength(2)
    upload.mockRestore()
    vi.spyOn(S3ObjectStore.prototype, 'upload').mockRejectedValueOnce(new Error('transient fixture'))
    app.write('content/资料.md', 'retry'); app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('failed')
    const failedTask = app.service.status().task!.id
    app.advance(14000); app.service.tick(); expect(app.service.status().task!.id).toBe(failedTask)
    app.advance(1001); app.service.tick(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    const backups = await app.service.history({})
    app.service.networkRestored(); await app.service.settle()
    expect(await app.service.history({})).toEqual(backups)
  })

  it('切库取消在途上传，旧任务和云配置不写入新库', async () => {
    const app = await fixture(), entered = deferred()
    vi.spyOn(S3ObjectStore.prototype, 'upload').mockImplementation(async (_key, _file, _size, _hash, signal) => {
      entered.release()
      await new Promise<void>((_resolve, reject) => { if (signal.aborted) reject(new Error('cancelled')); else signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }) })
    })
    app.service.run(); await entered.promise
    const next = new VaultService(), nextRoot = path.join(app.temporary.dir, 'next-vault')
    await next.open(nextRoot, true)
    try {
      await app.service.open(nextRoot)
      expect(app.service.status()).toMatchObject({ settings: { enabled: false, hasCredentials: false }, task: null })
      expect([...app.remote.objects.keys()].some(key => key.includes('/backups/'))).toBe(false)
      expect(fs.readdirSync(path.join(app.root, '.jot/cloud-staging'))).toEqual([])
    } finally { await next.close() }
  })

  it('远端对象丢失时补传并发布新快照，损坏的本机云配置不阻止打开库', async () => {
    const app = await fixture(); app.service.run(); await app.service.settle()
    const object = [...app.remote.objects.keys()].find(key => key.includes('/objects/'))!
    app.remote.objects.delete(object)
    app.service.run(); await app.service.settle()
    expect(app.remote.objects.has(object)).toBe(true)
    expect((await app.service.history({})).items).toHaveLength(2)
    const vaultId = app.service.status().settings.vaultId
    await app.service.close()
    fs.writeFileSync(path.join(app.userDataDir, 'cloud', vaultId, 'settings.json'), 'broken')
    await app.service.open(app.root)
    expect(app.service.status()).toMatchObject({ settings: { enabled: false }, task: { phase: 'failed' } })
  })
})

describe('云备份配置和远端输入边界', () => {
  it('凭证加密或落盘失败不替换内存配置，禁止把旧凭证发送到新地址', async () => {
    const app = await fixture(), before = app.service.status().settings
    await expect(app.service.configure({ ...app.input, endpoint: 'https://other.invalid', accessKeyId: undefined, secretAccessKey: undefined })).rejects.toThrow('重新填写凭证')
    expect(app.service.status().settings).toEqual(before)
    const failing = new CloudSettingsStore(path.join(app.temporary.dir, 'bad'), { ...secrets, encrypt: () => { throw new Error('secret-value') } })
    const defaults = await failing.load(randomUUID())
    expect(() => failing.prepare(defaults, app.input)).toThrow('未保存')
    const settingsFile = path.join(app.userDataDir, 'cloud', before.vaultId, 'settings.json')
    const original = fs.readFileSync(settingsFile)
    fs.unlinkSync(settingsFile); fs.mkdirSync(settingsFile)
    await expect(app.service.configure({ ...app.input, intervalMinutes: 10 })).rejects.toThrow()
    expect(app.service.status().settings).toEqual(before)
    fs.rmdirSync(settingsFile); fs.writeFileSync(settingsFile, original)
  })

  it('拒绝路径穿越、大小写冲突、缺失状态库及不兼容版本', async () => {
    const app = await fixture(); app.service.run(); await app.service.settle()
    const first = (await app.service.history({})).items[0]!
    const original = JSON.parse([...app.remote.objects].find(([key]) => key.endsWith(first.key))![1].body.toString()) as CloudSnapshot
    for (const name of ['../outside', 'C:/outside', 'content/CON.txt', 'content\\outside', '/absolute', 'content/trailing.']) {
      const changed = structuredClone(original); changed.files[0]!.path = name
      expect(() => parseSnapshot(changed, original.vaultId, first.key)).toThrow()
    }
    const duplicate = structuredClone(original); duplicate.files.push({ ...duplicate.files[0]!, path: duplicate.files[0]!.path.toUpperCase() })
    expect(() => parseSnapshot(duplicate, original.vaultId)).toThrow('冲突')
    expect(() => parseSnapshot({ ...original, stateVersion: -1 }, original.vaultId)).toThrow('不兼容')
    expect(() => parseSnapshot({ ...original, files: original.files.filter(file => file.path !== '.jot/state.db') }, original.vaultId)).toThrow('缺少')
  })

  it('链接不能扩大备份范围；S3 404 与权限失败分别处理', async () => {
    const app = await fixture(), outside = path.join(app.temporary.dir, 'outside')
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'private.txt'), 'private fixture')
    fs.symlinkSync(outside, path.join(app.root, 'content/link'), process.platform === 'win32' ? 'junction' : 'dir')
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('failed')
    expect((await app.service.history({})).items).toEqual([])
    const remote = new S3ObjectStore(app.input, { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }, app.service.status().settings.vaultId)
    try { expect(await remote.readJson('missing.json', new AbortController().signal)).toBeNull() }
    finally { remote.close() }
  })

  it('库包含本机用户配置目录时拒绝备份，避免把凭证当作普通内容上传', async () => {
    const app = await fixture(), userDataDir = path.join(app.root, 'local-settings')
    const service = new CloudService({ userDataDir, secrets, state: app.state, emit: () => {} })
    cleanup.push(() => service.close())
    await service.open(app.root); await service.configure(app.input)
    service.run(); await service.settle()
    expect(service.status().task).toMatchObject({ phase: 'failed', message: expect.stringContaining('本机凭证') })
    expect(app.remote.objects.size).toBe(0)
  })
})
