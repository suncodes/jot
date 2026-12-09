import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ulid } from 'ulid'
import { afterEach, expect, it } from 'vitest'
import type { CloudSnapshot } from '@shared/cloud'
import { BackupHistory, backupObjectKey, DAY_MS } from '../../electron/cloud/backup-history'
import { S3ObjectStore } from '../../electron/cloud/s3-store'
import { startFakeS3 } from '../helpers/fake-s3'
import { deferred, testApp } from '../helpers/test-app'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const resource of close.splice(0).reverse()) await resource() })
const started = Date.parse('2026-11-19T12:00:00Z')

async function fixture(options: Parameters<typeof startFakeS3>[0] = {}) {
  const remote = await startFakeS3(options), app = await testApp()
  close.push(() => remote.close(), () => app.close())
  const credentials = { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
  const connection = { endpoint: remote.endpoint, bucket: 'fixture', prefix: 'retention', region: 'us-east-1', forcePathStyle: true }
  const cloud = app.core.cloud
  await cloud.configure({ ...connection, ...credentials, enabled: false, intervalMinutes: 5 })
  const vaultId = cloud.status().settings.vaultId
  const prefix = 'retention/jot/' + vaultId + '/'
  const makeStore = () => {
    const store = new S3ObjectStore(connection, credentials, vaultId)
    close.push(async () => store.close())
    return store
  }
  const backup = async (value: string, day: number) => {
    app.clock(new Date(started + day * DAY_MS).toISOString())
    app.write('content/笔记.md', value)
    cloud.run(); await cloud.settle()
    expect(cloud.status().task?.phase, cloud.status().task?.message).toBe('done')
    const key = (await cloud.history({})).items[0]!.key
    const snapshot = JSON.parse(remote.objects.get(prefix + key)!.body.toString()) as CloudSnapshot
    return { key, snapshot }
  }
  return { app, cloud, remote, makeStore, backup, vaultId, prefix, connection, credentials }
}

it('删除前须确认，删除最新恢复点后回收专属文件，保留共用对象和本机文件', async () => {
  const { app, cloud, remote, prefix, backup } = await fixture()
  const first = await backup('first', 0), second = await backup('second', 1)
  const obsolete = second.snapshot.files.find(item => item.path === 'content/笔记.md')!
  const shared = first.snapshot.files.find(item => item.path === '.jot/config.json')!
  expect(backupObjectKey(first.snapshot, shared)).toBe(backupObjectKey(second.snapshot, shared))
  await expect(app.call('cloud:backupDelete', { key: second.key, confirmed: false } as never)).rejects.toThrow('INVALID_INPUT')
  await expect(app.call('cloud:backupDelete', { key: 'sync/head.json', confirmed: true })).rejects.toThrow('INVALID_INPUT')
  expect((await cloud.history({})).items).toHaveLength(2)
  await cloud.settle()
  await app.call('cloud:backupDelete', { key: second.key, confirmed: true })
  expect((await cloud.history({})).items.map(item => item.key)).toEqual([first.key])
  expect(cloud.status().lastBackupAt).toBe(first.snapshot.createdAt)
  expect(remote.objects.has(prefix + backupObjectKey(second.snapshot, obsolete))).toBe(true)
  app.clock(new Date(started + 2 * DAY_MS - 1).toISOString())
  await cloud.settle()
  await app.call('cloud:backupDelete', { key: second.key, confirmed: true })
  cloud.tick(); await cloud.settle()
  expect(remote.objects.has(prefix + backupObjectKey(second.snapshot, obsolete))).toBe(true)
  app.clock(new Date(started + 2 * DAY_MS).toISOString())
  cloud.tick(); await cloud.settle()
  expect(remote.objects.has(prefix + second.key)).toBe(false)
  expect(remote.objects.has(prefix + backupObjectKey(second.snapshot, obsolete))).toBe(false)
  expect(remote.objects.has(prefix + backupObjectKey(first.snapshot, shared))).toBe(true)
  expect(fs.readFileSync(app.file('content/笔记.md'), 'utf8')).toBe('second')
  const destination = path.join(app.tmp.dir, 'remaining'); fs.mkdirSync(destination)
  cloud.restore({ key: first.key, directory: destination }); await cloud.settle()
  expect(fs.readFileSync(path.join(destination, 'content/笔记.md'), 'utf8')).toBe('first')
})

it('删除其他库的唯一恢复点后，删除设备重启仍会完成回收', async () => {
  const { cloud, remote, prefix, backup, vaultId, connection, credentials } = await fixture()
  const point = await backup('foreign', 0)
  const client = await testApp()
  close.push(() => client.close())
  client.clock(new Date(started).toISOString())
  await client.core.cloud.configure({ ...connection, ...credentials, enabled: false, intervalMinutes: 5 })
  await cloud.close()
  await client.call('cloud:backupDelete', { key: point.key, vaultId, confirmed: true })
  expect((await client.call('cloud:history', { vaultId })).items).toEqual([])
  expect(remote.objects.has(prefix + point.key)).toBe(true)
  await client.reopen()
  client.clock(new Date(started + DAY_MS).toISOString())
  client.core.cloud.tick(); await client.core.cloud.settle()
  expect(remote.objects.has(prefix + point.key)).toBe(false)
  expect([...remote.objects.keys()].some(key => key.startsWith(prefix + 'backup/objects/'))).toBe(false)
})

it('旧格式手动删除只移除所选清单', async () => {
  const { app, cloud, remote, prefix, backup } = await fixture({ ignoreConditions: true })
  const point = await backup('legacy', 0)
  expect(point.key).toMatch(/^backups\//)
  await app.call('cloud:backupDelete', { key: point.key, confirmed: true })
  expect((await cloud.history({})).items).toEqual([])
  expect(cloud.status().lastBackupAt).toBeUndefined()
  expect(remote.objects.has(prefix + point.key)).toBe(false)
  expect(point.snapshot.files.every(file => remote.objects.has(prefix + backupObjectKey(point.snapshot, file)))).toBe(true)
})

it('旧恢复点经确认才过期，仍被快照引用的新旧文件可恢复', async () => {
  const { app, cloud, remote, prefix, backup, makeStore, vaultId } = await fixture()
  expect(cloud.status().settings.retentionDays).toBe(7)
  const first = await backup('old', 0)
  const legacy = { ...first.snapshot, id: ulid(started - DAY_MS), createdAt: new Date(started - DAY_MS).toISOString() }
  delete legacy.objects
  const legacyKey = `backups/${legacy.deviceId}/${legacy.id}.json`
  for (const file of legacy.files) remote.objects.set(prefix + backupObjectKey(legacy, file), remote.objects.get(prefix + backupObjectKey(first.snapshot, file))!)
  remote.objects.set(prefix + legacyKey, { body: Buffer.from(JSON.stringify(legacy)) })
  const second = await backup('current', 1)
  const store = makeStore(), history = new BackupHistory(store, vaultId)
  await history.prune(7, started + 8 * DAY_MS, false, AbortSignal.timeout(12000))
  expect((await history.keys(AbortSignal.timeout(12000))).sort()).toEqual([legacyKey, second.key].sort())
  await expect(app.call('cloud:retentionConfirm', { token: randomUUID() })).rejects.toThrow('重新核对')
  app.clock(new Date(started + 9 * DAY_MS).toISOString())
  const plan = await app.call('cloud:retentionPreview', { days: 7 })
  expect(plan.expired).toBe(1)
  await app.call('cloud:retentionConfirm', { token: plan.token })
  expect(await history.keys(AbortSignal.timeout(12000))).toEqual([second.key])
  expect(legacy.files.every(file => remote.objects.has(prefix + backupObjectKey(legacy, file)))).toBe(true)
  const original = first.snapshot.files.find(file => file.path === 'content/笔记.md')!
  expect(remote.objects.has(prefix + backupObjectKey(first.snapshot, original))).toBe(false)
  const destination = path.join(app.tmp.dir, 'recovered'); fs.mkdirSync(destination)
  cloud.restore({ key: second.key, directory: destination }); await cloud.settle()
  expect(fs.readFileSync(path.join(destination, 'content/笔记.md'), 'utf8')).toBe('current')
})

it('并发回收使读取旧目录的写入者重试，新发布恢复点不会引用已回收的文件', async () => {
  const { app, remote, prefix, backup, makeStore, vaultId } = await fixture()
  const first = await backup('same-old-content', 0)
  const second = await backup('newer-content', 1)
  const writer = makeStore(), collector = makeStore()
  const history = new BackupHistory(writer, vaultId), maintenance = new BackupHistory(collector, vaultId)
  const signal = AbortSignal.timeout(12000), ready = deferred(), resume = deferred()
  const commit = writer.writeConditionalJson.bind(writer)
  let held = false
  writer.writeConditionalJson = async (...args) => {
    if (args[0] === 'backup/index.json' && !held) { held = true; ready.release(); await resume.promise }
    await commit(...args)
  }
  const data = new Map(first.snapshot.files.map(file => [file.sha256, remote.objects.get(prefix + backupObjectKey(first.snapshot, file))!.body]))
  const known = new Map((await writer.list('backup/objects/', signal)).map(item => [item.key, item.size]))
  const pending = history.publish({ ...first.snapshot, id: ulid(), createdAt: new Date(started + 10 * DAY_MS).toISOString() },
    known, true, async (file, key, size) => {
      if (size !== undefined) return
      const stage = path.join(app.tmp.dir, file.sha256)
      fs.writeFileSync(stage, data.get(file.sha256)!)
      await writer.upload(key, stage, file.size, file.sha256, signal)
      known.set(key, file.size)
    }, signal)
  try {
    await Promise.race([ready.promise, pending])
    await maintenance.prune(7, started + 8 * DAY_MS, false, signal)
    await maintenance.prune(7, started + 9 * DAY_MS, false, signal)
  } finally { resume.release() }
  const key = await pending
  expect(await history.keys(signal)).toEqual([second.key, key])
  const restored = await history.read(key, signal)
  const original = first.snapshot.files.find(file => file.path === 'content/笔记.md')!
  expect(backupObjectKey(restored, original)).not.toBe(backupObjectKey(first.snapshot, original))
  expect(restored.files.every(file => remote.objects.has(prefix + backupObjectKey(restored, file)))).toBe(true)
})
