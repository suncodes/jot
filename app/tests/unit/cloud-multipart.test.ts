import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { CloudStatus } from '@shared/cloud'
import { CloudMultipartCleanupError, MULTIPART_CONCURRENCY, MULTIPART_PART_SIZE, MULTIPART_THRESHOLD, S3ObjectStore } from '../../electron/cloud/s3-store'
import { CloudService } from '../../electron/cloud/service'
import { StateStore } from '../../electron/state/state'
import { VaultService } from '../../electron/vault/vault'
import { makeTmpDir } from '../helpers/tmp'
import { startFakeS3 } from '../helpers/fake-s3'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes as Buffer)
  return hash.digest('hex')
}

async function fixture(size = MULTIPART_THRESHOLD + 123, options: Parameters<typeof startFakeS3>[0] = {}) {
  const tmp = makeTmpDir('cloud-multipart'), remote = await startFakeS3(options), vaultId = randomUUID()
  const connection = { endpoint: remote.endpoint, bucket: 'fixture', region: 'us-east-1', prefix: 'isolated-multipart', forcePathStyle: true }
  const credentials = { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
  const store = new S3ObjectStore(connection, credentials, vaultId), file = path.join(tmp.dir, 'attachment.bin')
  cleanup.push(async () => { store.close(); await remote.close(); tmp.cleanup() })
  const handle = await fs.open(file, 'wx')
  try { await handle.truncate(size) } finally { await handle.close() }
  const sha256 = await digest(file), key = 'objects/' + sha256, remoteKey = `${connection.prefix}/jot/${vaultId}/${key}`
  return { tmp, remote, store, file, size, sha256, key, remoteKey, connection, credentials }
}

async function libraryFixture(options: Parameters<typeof startFakeS3>[0] = {}, emit: (status: CloudStatus) => void = () => {}) {
  const app = await fixture(undefined, options), vault = new VaultService(), state = new StateStore(), root = path.join(app.tmp.dir, 'vault')
  const service = new CloudService({ userDataDir: path.join(app.tmp.dir, 'user'), state,
    secrets: { encrypt: () => 'fixture-memory-token', decrypt: () => JSON.stringify(app.credentials) }, emit })
  cleanup.push(async () => { await service.close(); state.close(); await vault.close() })
  await vault.open(root, true); state.open(path.join(root, '.jot/state.db')); await service.open(root)
  await fs.copyFile(app.file, path.join(root, 'content/attachment.bin'))
  await service.configure({ ...app.connection, ...app.credentials, enabled: false, intervalMinutes: 5 })
  return { ...app, service, root }
}

describe('S3 分片上传', () => {
  it('空文件与恰好 32 MiB 的文件继续单次 PUT', async () => {
    for (const size of [0, MULTIPART_THRESHOLD]) {
      const app = await fixture(size), progress: number[] = []
      await app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal, loaded => progress.push(loaded))
      expect(app.remote.requests.filter(request => request.operation === 'put')).toHaveLength(1)
      expect(app.remote.requests.some(request => request.operation === 'create-multipart')).toBe(false)
      expect(app.remote.objects.get(app.remoteKey)).toMatchObject({ sha256: app.sha256, body: expect.any(Buffer) })
      expect(app.remote.objects.get(app.remoteKey)!.body.length).toBe(size)
      expect(progress[0]).toBe(0); expect(progress.at(-1)).toBe(size)
    }
  })

  it('超过阈值使用 8 MiB 分片及最多 3 并发，单流下载后完整哈希一致', async () => {
    const app = await fixture(undefined, { partDelayMs: 30, downloadDelayMs: 2 }), uploaded: number[] = [], downloaded: number[] = []
    await app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal, loaded => uploaded.push(loaded))
    const parts = app.remote.requests.filter(request => request.operation === 'upload-part').sort((first, second) => first.partNumber! - second.partNumber!)
    expect(parts.map(part => part.bytes)).toEqual([MULTIPART_PART_SIZE, MULTIPART_PART_SIZE, MULTIPART_PART_SIZE, MULTIPART_PART_SIZE, 123])
    expect(app.remote.maximumActiveParts).toBeGreaterThan(1)
    expect(app.remote.maximumActiveParts).toBeLessThanOrEqual(MULTIPART_CONCURRENCY)
    expect(app.remote.requests.filter(request => request.operation === 'complete-multipart')).toHaveLength(1)
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.objects.get(app.remoteKey)?.sha256).toBe(app.sha256)
    expect(uploaded[0]).toBe(0); expect(uploaded.at(-1)).toBe(app.size)
    expect(uploaded.some(loaded => loaded > 0 && loaded < app.size)).toBe(true)
    expect(uploaded.every((loaded, index) => index === 0 || loaded >= uploaded[index - 1]!)).toBe(true)
    const destination = path.join(app.tmp.dir, 'downloaded.bin')
    await app.store.download(app.key, destination, app.size, new AbortController().signal, loaded => downloaded.push(loaded))
    expect(await digest(destination)).toBe(app.sha256)
    expect(downloaded[0]).toBe(0); expect(downloaded.at(-1)).toBe(app.size)
    expect(downloaded.some(loaded => loaded > 0 && loaded < app.size)).toBe(true)
    const gets = app.remote.requests.filter(request => request.method === 'GET')
    expect(gets).toHaveLength(1); expect(gets[0]!.range).toBeUndefined()
  })

  it('仅重试临时失败的分片，已完成分片不重复上传', async () => {
    const app = await fixture()
    app.remote.failPart(2)
    await app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal)
    const parts = app.remote.requests.filter(request => request.operation === 'upload-part')
    expect(parts.filter(part => part.partNumber === 2)).toHaveLength(2)
    for (const number of [1, 3, 4, 5]) expect(parts.filter(part => part.partNumber === number)).toHaveLength(1)
    expect(app.remote.requests.filter(request => request.operation === 'create-multipart')).toHaveLength(1)
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.objects.has(app.remoteKey)).toBe(true)
  })

  it('永久失败时清理会话，不生成完整对象', async () => {
    const app = await fixture()
    app.remote.failPart(2, 4, 503)
    await expect(app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal)).rejects.toThrow()
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.objects.has(app.remoteKey)).toBe(false)
    expect(app.remote.requests.some(request => request.operation === 'abort-multipart')).toBe(true)
    expect(app.remote.requests.some(request => request.operation === 'complete-multipart')).toBe(false)
  })

  it('取消在途分片后等待清理完成', async () => {
    const app = await fixture(undefined, { partDelayMs: 100 }), controller = new AbortController()
    app.remote.onPart(() => controller.abort())
    await expect(app.store.upload(app.key, app.file, app.size, app.sha256, controller.signal)).rejects.toThrow()
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.objects.has(app.remoteKey)).toBe(false)
    expect(app.remote.requests.some(request => request.operation === 'complete-multipart')).toBe(false)
  })

  it('创建会话期间取消仍取得并清理 UploadId', async () => {
    const app = await fixture(undefined, { createDelayMs: 50 }), controller = new AbortController()
    app.remote.onCreate(() => controller.abort())
    await expect(app.store.upload(app.key, app.file, app.size, app.sha256, controller.signal)).rejects.toThrow()
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.requests.some(request => request.operation === 'abort-multipart')).toBe(true)
    expect(app.remote.objects.has(app.remoteKey)).toBe(false)
  })

  it('Complete 失败也清理分片，不发布完整对象', async () => {
    const app = await fixture()
    app.remote.rejectCompletion(true)
    await expect(app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal)).rejects.toThrow()
    expect(app.remote.uploads.size).toBe(0)
    expect(app.remote.objects.has(app.remoteKey)).toBe(false)
    expect(app.remote.requests.some(request => request.operation === 'complete-multipart')).toBe(true)
  })

  it('清理权限失败时保留明确错误和会话标识', async () => {
    const app = await fixture()
    app.remote.failPart(2, 2, 403); app.remote.rejectAborts(true)
    await expect(app.store.upload(app.key, app.file, app.size, app.sha256, new AbortController().signal)).rejects.toBeInstanceOf(CloudMultipartCleanupError)
    expect(app.remote.uploads.size).toBe(1)
    expect(app.remote.objects.has(app.remoteKey)).toBe(false)
  })

  it('用户取消但清理失败时任务显示失败，不发布备份快照', async () => {
    const app = await libraryFixture({ partDelayMs: 50 })
    app.remote.rejectAborts(true); app.remote.onPart(() => app.service.cancel())
    app.service.run(); await app.service.settle()
    expect(app.service.status().task).toMatchObject({ phase: 'failed', message: expect.stringContaining('分片会话清理失败') })
    expect([...app.remote.objects.keys()].some(key => key.includes('/backups/'))).toBe(false)
  })

  it('字节进度不重复累计，取消流式恢复后目标目录保持为空', async () => {
    const states: CloudStatus[] = []
    let cancelDownload = false
    const app = await libraryFixture({ partDelayMs: 30, downloadDelayMs: 2 }, status => {
      states.push(status)
      if (cancelDownload && status.task?.phase === 'downloading' && status.task.transferredBytes > 100000) app.service.cancel()
    })
    app.service.run(); await app.service.settle()
    const task = app.service.status().task!
    expect(task.phase).toBe('done'); expect(task.transferredBytes).toBe(task.totalBytes)
    expect(states.some(status => status.task?.phase === 'uploading' && status.task.transferredBytes > MULTIPART_PART_SIZE && status.task.completedFiles < status.task.totalFiles)).toBe(true)
    expect(states.filter(status => status.task?.totalBytes).every(status => status.task!.transferredBytes <= status.task!.totalBytes)).toBe(true)
    const backup = (await app.service.history({})).items[0]!, destination = path.join(app.tmp.dir, 'restore')
    await fs.mkdir(destination)
    cancelDownload = true
    app.service.restore({ key: backup.key, directory: destination }); await app.service.settle()
    expect(app.service.status().task?.phase).toBe('cancelled')
    expect(await fs.readdir(destination)).toEqual([])
    expect((await fs.readdir(app.tmp.dir)).some(name => name.startsWith('restore-'))).toBe(false)
  })
})
