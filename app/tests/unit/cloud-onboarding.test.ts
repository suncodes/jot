import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudRemoteError, S3ObjectStore } from '../../electron/cloud/s3-store'
import { startFakeS3 } from '../helpers/fake-s3'
import { deferred, testApp } from '../helpers/test-app'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

const passphrase = 'work-notes-example'
const replacement = 'rotated-notes-example'

async function fixture() {
  const remote = await startFakeS3()
  cleanup.push(() => remote.close())
  async function device() {
    const app = await testApp((event, data) => {
      if (event === 'cloud:prepareApply') app.core.cloud.acknowledgeApply({ id: (data as { id: string }).id, ready: true })
    })
    cleanup.push(() => app.close())
    const input = { endpoint: remote.endpoint, bucket: 'fixture', prefix: 'onboarding', region: 'us-east-1', forcePathStyle: true,
      enabled: false, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
    await app.core.cloud.configure(input)
    const done = async () => {
      await app.core.cloud.settle()
      expect(app.core.cloud.status().task?.phase, app.core.cloud.status().task?.message).toBe('done')
    }
    const publish = async () => { await app.call('cloud:syncPublish', undefined); await done() }
    const share = async (value = passphrase) => { await app.call('cloud:syncShare', { passphrase: value }); await done() }
    const find = (value = passphrase) => app.call('cloud:syncFindJoin', { passphrase: value })
    const empty = (name = 'joined') => { const root = path.join(app.tmp.dir, name); fs.mkdirSync(root); return root }
    return { app, done, input, publish, share, find, empty }
  }
  return { remote, device }
}

const read = (root: string, relative: string) => fs.readFileSync(path.join(root, relative), 'utf8')
const exists = (root: string, relative: string) => fs.existsSync(path.join(root, relative))

describe('独立上传、共享口令与加入云端库', () => {
  it('同一 S3 的两个本地库各自上传，口令留空且自动备份关闭时仍可自动同步', async () => {
    const { remote, device } = await fixture(), first = await device(), second = await device()
    first.app.write('content/第一份.md', 'A')
    second.app.write('content/第二份.md', 'B')
    await first.publish()
    await second.publish()
    const firstStatus = first.app.core.cloud.status(), secondStatus = second.app.core.cloud.status()
    expect(firstStatus).toMatchObject({ settings: { enabled: false }, sync: { enabled: true, canShare: true } })
    expect(firstStatus.sync!.vaultId).toBe(firstStatus.settings.vaultId)
    expect(firstStatus.sync!.vaultId).not.toBe(secondStatus.sync!.vaultId)
    expect(exists(second.app.root, 'content/第一份.md')).toBe(false)
    expect([...remote.objects.keys()].filter(key => key.endsWith('/sync/head.json'))).toHaveLength(2)
    expect([...remote.objects.keys()].some(key => key.includes('/jot/shares/') || key.includes('/backups/'))).toBe(false)
    first.app.write('content/第一份.md', 'updated')
    first.app.core.cloud.markDirty('content/第一份.md')
    first.app.clock('2026-11-19T12:00:31+08:00')
    first.app.core.cloud.tick()
    await first.done()
    expect(first.app.core.cloud.status().task?.operation).toBe('sync')
  })

  it('口令查找只读取目标库，加入空目录后从云端取文件，并建立双向同步基线', async () => {
    const { remote, device } = await fixture(), owner = await device(), guest = await device()
    owner.app.write('content/云端.md', 'shared')
    owner.app.write('content/云端.md.meta.yaml', 'tags: [共享]')
    guest.app.write('content/私人.md', 'local only')
    await owner.publish()
    await owner.share()
    const requestStart = remote.requests.length
    await expect(guest.find('wrong-passphrase')).rejects.toThrow('未找到')
    const preview = await guest.find()
    expect(preview.name).toBe(path.basename(owner.app.root))
    expect(remote.requests.slice(requestStart).every(request => request.method === 'GET' && !request.prefix)).toBe(true)
    const destination = guest.empty()
    const confirmed = await guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'new', directory: destination })
    expect(confirmed).toEqual({ path: destination, recoveryPath: undefined })
    expect(read(destination, 'content/云端.md')).toBe('shared')
    expect(read(destination, 'content/云端.md.meta.yaml')).toBe('tags: [共享]')
    expect(read(guest.app.root, 'content/私人.md')).toBe('local only')
    expect(exists(destination, 'content/私人.md')).toBe(false)
    expect([...remote.objects.keys()].some(key => key.includes(passphrase))).toBe(false)
    expect([...remote.objects.values()].some(item => item.body.includes(passphrase))).toBe(false)
    const status = guest.app.core.cloud.status()
    expect(status).toMatchObject({ settings: { enabled: false }, sync: { enabled: true, canShare: false } })
    expect(status.settings.vaultId).not.toBe(owner.app.core.cloud.status().settings.vaultId)
    expect(status.sync?.vaultId).toBe(owner.app.core.cloud.status().sync?.vaultId)
    await guest.app.core.cloud.settle()
    const before = remote.requests.length
    guest.app.core.cloud.runSync()
    await guest.done()
    expect(remote.requests.slice(before).some(request => request.method === 'PUT')).toBe(false)
    fs.writeFileSync(path.join(destination, 'content/云端.md'), 'guest edit', 'utf8')
    guest.app.core.cloud.runSync()
    await guest.done()
    owner.app.core.cloud.runSync()
    await owner.done()
    expect(read(owner.app.root, 'content/云端.md')).toBe('guest edit')
    expect(exists(owner.app.root, 'content/私人.md')).toBe(false)
  })

  it('更换口令后旧口令和旧确认失效，同一口令不能覆盖另一个库', async () => {
    const { device } = await fixture(), owner = await device(), other = await device(), guest = await device()
    await owner.publish()
    await owner.share()
    const old = await guest.find()
    await other.publish()
    await other.app.call('cloud:syncShare', { passphrase })
    await other.app.core.cloud.settle()
    expect(other.app.core.cloud.status().task?.message).toContain('已用于另一个笔记库')
    expect(other.app.core.cloud.status().sync?.shared).toBeUndefined()
    await owner.share(replacement)
    const destination = guest.empty()
    await expect(guest.app.call('cloud:syncJoin', { token: old.token, mode: 'new', directory: destination })).rejects.toThrow('已失效')
    expect(fs.readdirSync(destination)).toEqual([])
    await expect(guest.find()).rejects.toThrow('已失效')
    expect((await guest.find(replacement)).name).toBe(path.basename(owner.app.root))
    expect(owner.app.core.cloud.status().sync?.enabled).toBe(true)
  })

  it('已上传本机库也能切换目标，确认替换后原笔记和状态数据库进入恢复目录', async () => {
    const { device } = await fixture(), owner = await device(), guest = await device()
    owner.app.write('content/云端.md', 'new cloud')
    guest.app.write('content/原笔记.md', 'original')
    guest.app.core.state.raw.prepare('INSERT INTO conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('local-conversation', 'local', '2026-01-01', '2026-01-01')
    await guest.publish()
    const oldSync = guest.app.core.cloud.status().sync!.vaultId
    await owner.publish()
    await owner.share()
    const preview = await guest.find()
    await expect(guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'replace', confirmed: false } as never)).rejects.toThrow('INVALID_INPUT')
    const result = await guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'replace', confirmed: true })
    expect(result.path).toBe(guest.app.root)
    expect(path.dirname(result.recoveryPath!)).toBe(path.dirname(result.path))
    expect(read(result.recoveryPath!, 'content/原笔记.md')).toBe('original')
    expect(exists(result.recoveryPath!, '.jot/state.db')).toBe(true)
    expect(read(result.path, 'content/云端.md')).toBe('new cloud')
    expect(exists(result.path, 'content/原笔记.md')).toBe(false)
    const status = guest.app.core.cloud.status()
    expect(status.settings.vaultId).not.toBe(oldSync)
    expect(status.sync?.recoveryPath).toBe(result.recoveryPath)
    expect(guest.app.core.state.raw.prepare('SELECT id FROM conversations WHERE id=?').get('local-conversation')).toBeUndefined()
  })

  it('目的地非空或下载校验失败时，原库和目标文件不变', async () => {
    const { remote, device } = await fixture(), owner = await device(), guest = await device()
    owner.app.write('content/云端.md', 'new cloud')
    guest.app.write('content/原笔记.md', 'original')
    await owner.publish()
    await owner.share()
    const preview = await guest.find()
    const target = guest.empty()
    fs.writeFileSync(path.join(target, 'keep.txt'), 'keep', 'utf8')
    await expect(guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'new', directory: target })).rejects.toThrow()
    expect(read(target, 'keep.txt')).toBe('keep')
    const object = [...remote.objects.entries()].find(([key]) => key.includes('/objects/'))![1]
    object.body = Buffer.alloc(object.body.length, 255)
    await expect(guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'replace', confirmed: true })).rejects.toThrow('校验失败')
    expect(read(guest.app.root, 'content/原笔记.md')).toBe('original')
    expect(guest.app.core.cloud.status().sync).toBeUndefined()
    expect(fs.readdirSync(guest.app.tmp.dir).some(name => name.startsWith('.jot-recovery-') || name.startsWith('restore-'))).toBe(false)
  })

  it('取消下载后当前库保持打开，也可用同一次确认重试', async () => {
    const { device } = await fixture(), owner = await device(), guest = await device()
    owner.app.write('content/云端.md', 'new cloud')
    await owner.publish()
    await owner.share()
    const preview = await guest.find(), target = guest.empty(), started = deferred()
    const waiting = vi.spyOn(S3ObjectStore.prototype, 'download').mockImplementation(async (_key, _file, _size, signal) => {
      started.release()
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new CloudRemoteError('cancelled', true)), { once: true }))
    })
    const pending = guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'new', directory: target })
    const cancelled = expect(pending).rejects.toThrow('已取消')
    await started.promise
    guest.app.core.cloud.cancel()
    await cancelled
    expect(guest.app.core.vault.path).toBe(guest.app.root)
    expect(fs.readdirSync(target)).toEqual([])
    waiting.mockRestore()
    await guest.app.call('cloud:syncJoin', { token: preview.token, mode: 'new', directory: target })
    expect(read(target, 'content/云端.md')).toBe('new cloud')
  })

  it('暂停不会启用备份，重启后保留绑定并能继续同步', async () => {
    const { remote, device } = await fixture(), owner = await device()
    await owner.publish()
    await owner.app.core.cloud.enableSync(false)
    const before = remote.requests.length
    owner.app.write('content/暂停.md', 'retained')
    owner.app.clock('2026-11-19T12:06:00+08:00')
    owner.app.core.cloud.tick()
    await owner.app.core.cloud.settle()
    expect(remote.requests).toHaveLength(before)
    await owner.app.reopen()
    expect(owner.app.core.cloud.status().sync!.enabled).toBe(false)
    await owner.app.core.cloud.enableSync(true)
    owner.app.core.cloud.tick()
    await owner.done()
    expect(owner.app.core.cloud.status().settings.enabled).toBe(false)
  })
})
