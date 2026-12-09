import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudService } from '../../electron/cloud/service'
import { BACKUP_VERIFY_MS, DAY_MS } from '../../electron/cloud/backup-history'
import * as fileWorker from '../../electron/cloud/file-worker'
import { S3ObjectStore } from '../../electron/cloud/s3-store'
import { StateStore } from '../../electron/state/state'
import { VaultService } from '../../electron/vault/vault'
import { startFakeS3 } from '../helpers/fake-s3'
import { makeTmpDir } from '../helpers/tmp'
import { deferred } from '../helpers/test-app'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture() {
  const tmp = makeTmpDir('cloud-incremental'), remote = await startFakeS3(), root = path.join(tmp.dir, 'vault'), userDataDir = path.join(tmp.dir, 'user')
  const vault = new VaultService(), state = new StateStore()
  let now = new Date(2026, 10, 19, 12).getTime()
  const service = new CloudService({ userDataDir, state, secrets: { encrypt: () => 'memory-fixture', decrypt: () => JSON.stringify({ accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }) }, now: () => now, emit: () => {} })
  cleanup.push(async () => { await service.close(); state.close(); await vault.close(); await remote.close(); tmp.cleanup() })
  await vault.open(root, true); state.open(path.join(root, '.jot/state.db')); await service.open(root)
  const write = (relative: string, text: string) => {
    const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8')
  }
  write('content/笔记.md', 'first'); write('templates/模板.md', 'template'); write('content/附件.bin.meta.yaml', 'tags: [资料]')
  const attachment = path.join(root, 'content/附件.bin'), handle = fs.openSync(attachment, 'wx')
  try { fs.ftruncateSync(handle, 8 * 1024 * 1024) } finally { fs.closeSync(handle) }
  await service.configure({ endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: 'incremental', forcePathStyle: true,
    accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret', enabled: true, intervalMinutes: 5 })
  service.run(); await service.settle()
  expect(service.status().task?.phase).toBe('done')
  const worker = vi.spyOn(fileWorker, 'processFiles'), backup = vi.spyOn(state.raw, 'backup')
  const processed = () => worker.mock.calls.flatMap(call => call[0].map(file => file.path))
  const advance = (milliseconds: number) => { now += milliseconds }
  const automatic = async (milliseconds = DAY_MS) => { advance(milliseconds); service.tick(); await service.settle() }
  const cache = path.join(userDataDir, 'cloud', service.status().settings.vaultId, 'inventory.json')
  return { tmp, remote, root, state, service, write, worker, backup, processed, advance, automatic, cache }
}

describe('云备份增量检查与资源开销', () => {
  it('同一天的后台检查不枚举目录、不计算文件哈希、不导出状态库、不请求远端', async () => {
    const app = await fixture(), readDirectory = vi.spyOn(fs.promises, 'readdir'), before = app.remote.requests.length
    const first = app.service.status().task!.id
    await app.automatic(5 * 60000 + 1)
    expect(app.service.status().task?.id).toBe(first)
    expect(app.processed()).toEqual([]); expect(app.backup).not.toHaveBeenCalled(); expect(readDirectory).not.toHaveBeenCalled()
    expect(app.remote.requests).toHaveLength(before)
  })

  it('每日属性校准只读取变化的正文，复用未变化附件', async () => {
    const app = await fixture(), readDirectory = vi.spyOn(fs.promises, 'readdir')
    app.write('content/笔记.md', 'second'); app.service.markDirty('content/笔记.md')
    await app.automatic()
    expect(app.service.status().task?.phase).toBe('done')
    expect(app.processed()).toEqual(['content/笔记.md'])
    expect(app.backup).not.toHaveBeenCalled(); expect(readDirectory).toHaveBeenCalled()
    expect((await app.service.history({})).items).toHaveLength(2)
  })

  it('手动备份执行轻量属性扫描，只读取属性变化的内容文件', async () => {
    const app = await fixture(), readDirectory = vi.spyOn(fs.promises, 'readdir')
    app.write('content/笔记.md', 'manual-change')
    app.service.run(); await app.service.settle()
    expect(app.processed()).toEqual(['content/笔记.md']); expect(app.backup).not.toHaveBeenCalled()
    expect(readDirectory).toHaveBeenCalled()
  })

  it('同连接写入和外部 WAL 提交都只触发状态库导出，checkpoint 不触发重复导出', async () => {
    const app = await fixture()
    app.state.raw.prepare('INSERT INTO conversations VALUES (?,?,?,?,?)').run('local', 'local', null, '2026-01-01', '2026-01-01')
    await app.automatic(); await app.automatic(31000)
    expect(app.processed()).toEqual(['.jot/state.db']); expect(app.backup).toHaveBeenCalledTimes(1)
    app.worker.mockClear(); app.backup.mockClear()
    const external = new Database(path.join(app.root, '.jot/state.db'))
    try { external.prepare('INSERT INTO conversations VALUES (?,?,?,?,?)').run('external', 'external', null, '2026-01-01', '2026-01-01') }
    finally { external.close() }
    await app.automatic(); await app.automatic(31000)
    expect(app.processed()).toEqual(['.jot/state.db']); expect(app.backup).toHaveBeenCalledTimes(1)
    app.worker.mockClear(); app.backup.mockClear()
    app.state.raw.pragma('wal_checkpoint(TRUNCATE)'); app.service.markDirty('.jot/state.db-wal')
    await app.automatic()
    expect(app.processed()).toEqual([]); expect(app.backup).not.toHaveBeenCalled()
  })

  it('每日属性校准补偿监听遗漏，只读取变化的模板和属性文件', async () => {
    const app = await fixture()
    app.write('templates/模板.md', 'missed-template'); app.write('content/附件.bin.meta.yaml', 'tags: [修改]')
    await app.automatic()
    expect(app.service.status().task?.phase).toBe('done')
    expect(app.processed().sort()).toEqual(['content/附件.bin.meta.yaml', 'templates/模板.md'])
    expect(app.backup).not.toHaveBeenCalled()
  })

  it('内容同长度且保留原修改时间时，属性校准仍根据状态变化时间发现修改', async () => {
    const app = await fixture(), file = path.join(app.root, 'content/笔记.md'), before = fs.statSync(file)
    app.write('content/笔记.md', 'other')
    fs.utimesSync(file, before.atime, before.mtime)
    app.service.run(); await app.service.settle()
    expect(app.processed()).toEqual(['content/笔记.md'])
    expect((await app.service.history({})).items).toHaveLength(2)
  })

  it('删除及目录移动只检查受影响子树，清单保留真实空目录', async () => {
    const app = await fixture()
    app.write('content/旧目录/子目录/移动.md', 'moving')
    app.service.markDirty('content/旧目录'); await app.automatic()
    app.worker.mockClear()
    fs.renameSync(path.join(app.root, 'content/旧目录'), path.join(app.root, 'content/新目录'))
    fs.unlinkSync(path.join(app.root, 'content/笔记.md'))
    fs.mkdirSync(path.join(app.root, 'content/空目录'))
    app.service.markDirty('content/旧目录'); app.service.markDirty('content/新目录'); app.service.markDirty('content/笔记.md'); app.service.markDirty('content/空目录')
    await app.automatic()
    expect(app.processed()).toEqual(['content/新目录/子目录/移动.md'])
    const inventory = JSON.parse(fs.readFileSync(app.cache, 'utf8')) as { directories: string[]; files: { path: string }[] }
    expect(inventory.files.some(file => file.path.startsWith('content/旧目录') || file.path === 'content/笔记.md')).toBe(false)
    expect(inventory.directories).toContain('content/空目录')
    expect(inventory.directories.some(name => name.startsWith('content/旧目录'))).toBe(false)
  })

  it('重启复用未变附件缓存，重新确认状态库；损坏缓存回退完整校验', async () => {
    const app = await fixture()
    app.advance(DAY_MS)
    await app.service.close(); await app.service.open(app.root); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    expect(app.processed()).toEqual(['.jot/state.db']); expect(app.backup).toHaveBeenCalledTimes(1)
    app.worker.mockClear(); app.backup.mockClear()
    await app.service.close()
    fs.writeFileSync(app.cache, '{invalid', 'utf8')
    app.advance(DAY_MS)
    await app.service.open(app.root); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    expect(app.processed()).toContain('content/附件.bin'); expect(app.processed()).toContain('.jot/state.db')
  })

  it('缓存可解析但内容指纹不一致时回退校验，不复用错误对象哈希', async () => {
    const app = await fixture()
    await app.service.close()
    const inventory = JSON.parse(fs.readFileSync(app.cache, 'utf8')) as { files: { path: string; sha256: string }[] }
    inventory.files.find(file => file.path === 'content/附件.bin')!.sha256 = '0'.repeat(64)
    fs.writeFileSync(app.cache, JSON.stringify(inventory), 'utf8')
    app.advance(DAY_MS)
    await app.service.open(app.root); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
    expect(app.processed()).toContain('content/附件.bin')
    expect((await app.service.history({})).items).toHaveLength(1)
  })

  it('显式文件事件即使属性未变也重新计算该文件哈希', async () => {
    const app = await fixture()
    app.service.markDirty('content/笔记.md'); await app.automatic()
    expect(app.processed()).toEqual(['content/笔记.md'])
    expect((await app.service.history({})).items).toHaveLength(1)
    expect(app.backup).not.toHaveBeenCalled()
  })

  it('七天完整校验重新读取内容，补充每日的属性扫描', async () => {
    const app = await fixture()
    await app.automatic(BACKUP_VERIFY_MS + 1)
    expect(app.processed()).toEqual(expect.arrayContaining(['content/附件.bin', 'content/笔记.md', 'templates/模板.md', '.jot/state.db']))
    expect(app.backup).toHaveBeenCalledTimes(1)
    expect((await app.service.history({})).items).toHaveLength(1)
  })

  it('在途修改同一路径保留至下一轮，失败任务不提交缓存', async () => {
    const app = await fixture(), entered = deferred(), release = deferred(), original = S3ObjectStore.prototype.upload
    let paused = false
    vi.spyOn(S3ObjectStore.prototype, 'upload').mockImplementation(async function (this: S3ObjectStore, ...args) {
      if (!paused) { paused = true; entered.release(); await release.promise }
      return original.apply(this, args)
    })
    app.write('content/笔记.md', 'during-one'); app.service.markDirty('content/笔记.md'); app.advance(DAY_MS); app.service.tick()
    await entered.promise
    app.write('content/笔记.md', 'during-two'); app.service.markDirty('content/笔记.md')
    release.release(); await app.service.settle(); await app.automatic()
    expect((await app.service.history({})).items).toHaveLength(3)
    const before = fs.readFileSync(app.cache, 'utf8')
    app.remote.rejectUploads(true); app.write('content/笔记.md', 'failure'); app.service.markDirty('content/笔记.md')
    await app.automatic()
    expect(app.service.status().task?.phase).toBe('failed'); expect(fs.readFileSync(app.cache, 'utf8')).toBe(before)
    app.remote.rejectUploads(false); app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done')
  })

  it('远端对象缺失时按需暂存补传，缓存中的未变文件不批量重读', async () => {
    const app = await fixture(), sha256 = createHash('sha256').update('first').digest('hex')
    const object = [...app.remote.objects.keys()].find(name => name.endsWith('/' + sha256))!
    app.remote.objects.delete(object)
    app.service.run(); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('done'); expect(app.remote.objects.has(object)).toBe(true)
    expect(app.processed()).toEqual(['content/笔记.md']); expect(app.backup).not.toHaveBeenCalled()
  })

  it('变化子目录被链接替换时仍拒绝越界，旧缓存不能绕过路径检查', async () => {
    const app = await fixture(), outside = path.join(app.tmp.dir, 'outside'), link = path.join(app.root, 'content/linked')
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'private.md'), 'private fixture')
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    app.service.markDirty('content/linked/private.md'); await app.automatic()
    expect(app.service.status().task?.phase).toBe('failed')
    expect((await app.service.history({})).items).toHaveLength(1)
    expect(app.processed()).toEqual([])
  })
})
