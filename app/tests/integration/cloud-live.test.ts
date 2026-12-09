import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CloudSettingsInput, CloudTask } from '@shared/cloud'
import { CloudService } from '../../electron/cloud/service'
import { MULTIPART_THRESHOLD, S3ObjectStore, type CloudObjectStore } from '../../electron/cloud/s3-store'
import { StateStore } from '../../electron/state/state'
import * as fileWorker from '../../electron/cloud/file-worker'
import { VaultService } from '../../electron/vault/vault'
import type { CloudCredentials } from '../../electron/cloud/settings'
import { cleanupLivePrefix, countLiveMultipart, decryptLiveCredentials, fileDigest, loadLiveSource, probeLiveUpload, sourceSettingsUnchanged, writeRandomAttachment, type CleanupResult, type LiveSource } from '../helpers/cloud-live'

interface Transfer { bytes: number; milliseconds: number; sha256: string; succeeded: boolean; progressBytes: number[] }
interface CaseReport {
  sizeMiB: number
  extraBytes: number
  bytes: number
  status: 'running' | 'passed' | 'failed'
  uploads: Transfer[]
  downloads: Transfer[]
  assertions: string[]
  remoteObjectPrefix?: string
  expectedSha256?: string
  restoredSha256?: string
  initialBackupMilliseconds?: number
  restoreMilliseconds?: number
  maximumEventLoopDelayMilliseconds?: number
  memoryBaselineBytes?: number
  memoryPeakBytes?: number
  cleanup?: CleanupResult
  cleanupError?: string
  error?: string
  uploadResponse?: { httpStatus?: number; server?: string; contentType?: string }
  cancelledUpload?: boolean
  incompleteUploadsAfterCancel?: number
  unchangedFilesRead?: string[]
  incrementalFilesRead?: string[]
}

const runRoot = process.env.JOT_CLOUD_LIVE_ROOT!, runId = process.env.JOT_CLOUD_LIVE_RUN_ID!, reportFile = process.env.JOT_CLOUD_LIVE_REPORT!
if (process.env.JOT_CLOUD_LIVE !== '1' || !runRoot || !/^[0-9a-f-]{36}$/i.test(runId) || !reportFile) throw new Error('真实 S3 测试需通过专用入口运行')
const sizes = process.env.JOT_CLOUD_LIVE_SIZES ? process.env.JOT_CLOUD_LIVE_SIZES.split(',').map(Number) : [32, 64]
if (!sizes.length || sizes.length > 5 || sizes.some(size => !Number.isInteger(size) || size < 1 || size > 256) || new Set(sizes).size !== sizes.length) throw new Error('附件大小需为 1 至 256 MiB 的整数，最多 5 个且不能重复')
const extraBytes = Number(process.env.JOT_CLOUD_LIVE_EXTRA_BYTES ?? 0)
if (!Number.isInteger(extraBytes) || extraBytes < 0 || extraBytes >= 1024 * 1024) throw new Error('额外诊断字节需为 0 至 1048575 的整数')
const report = { startedAt: new Date().toISOString(), runId, sourceSettingsUnchanged: false, credentialsPersistedAsPlaintext: false, setupError: undefined as string | undefined, cases: [] as CaseReport[] }
let source: LiveSource, credentials: CloudCredentials
let current: { service: CloudService; state: StateStore; vault: VaultService; input: CloudSettingsInput; vaultId: string; result: CaseReport; timer?: NodeJS.Timeout } | null = null
const memorySecrets = new Map<string, string>()
const secrets = {
  encrypt: (value: string) => { const token = 'memory:' + randomUUID(); memorySecrets.set(token, value); return token },
  decrypt: (token: string) => { const value = memorySecrets.get(token); if (!value) throw new Error('临时凭证不存在'); return value },
}
const persist = async () => { await fs.writeFile(reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8') }
const assertTask = (task: CloudTask | null, label: string) => { if (task?.phase !== 'done') throw new Error(label + '失败：' + (task?.message ?? '任务未完成')) }

beforeAll(async () => {
  try {
    source = await loadLiveSource()
    credentials = await decryptLiveCredentials(source, runRoot)
    console.info('已在隔离进程中解密已配置的 S3 凭证，开始真实存储测试。')
  } catch (error) { report.setupError = error instanceof Error ? error.message : '测试初始化失败'; throw error }
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (!current) return
  const fixture = current
  current = null
  if (fixture.timer) clearInterval(fixture.timer)
  await fixture.service.close()
  fixture.state.close()
  await fixture.vault.close()
  try {
    fixture.result.cleanup = await cleanupLivePrefix(fixture.input, credentials, fixture.vaultId, runId)
    expect(fixture.result.cleanup.currentObjectsRemaining).toBe(0)
    expect(fixture.result.cleanup.incompleteUploadsRemaining).toBe(0)
    if (fixture.result.cleanup.historicalVersionsRemaining !== null) expect(fixture.result.cleanup.historicalVersionsRemaining).toBe(0)
    console.info(`${fixture.result.sizeMiB} MiB：隔离前缀中的当前对象已清理，版本检查 ${fixture.result.cleanup.versionCleanup}。`)
  } catch (error) {
    fixture.result.cleanupError = '远端隔离数据清理失败：' + ((error as { name?: string }).name ?? 'UnknownError')
    await persist()
    throw new Error(fixture.result.cleanupError + '；隔离路径见报告')
  } finally { await persist() }
})

afterAll(async () => {
  if (source) report.sourceSettingsUnchanged = await sourceSettingsUnchanged(source)
  await persist()
  if (credentials) { credentials.accessKeyId = ''; credentials.secretAccessKey = '' }
  memorySecrets.clear()
})

describe('真实 S3 隔离：大附件备份与恢复', () => {
  for (const sizeMiB of sizes) it(`${sizeMiB} MiB${extraBytes ? ' + ' + extraBytes + ' 字节' : ''} 随机附件：上传、无变化、增量、历史恢复与完整性`, async () => {
    const bytes = sizeMiB * 1024 * 1024 + extraBytes
    const result: CaseReport = { sizeMiB, extraBytes, bytes, status: 'running', uploads: [], downloads: [], assertions: [] }
    report.cases.push(result)
    const caseRoot = path.join(runRoot, sizeMiB + '-mib'), root = path.join(caseRoot, 'vault'), userDataDir = path.join(caseRoot, 'user')
    await fs.mkdir(caseRoot)
    const vault = new VaultService(), state = new StateStore()
    let lastPhase = '', cancelNextUpload = false
    const service: CloudService = new CloudService({ userDataDir, secrets, state, appVersion: 's3-live-test', emit: status => {
      const phase = (status.task?.operation ?? '') + ':' + (status.task?.phase ?? '')
      if (phase !== lastPhase) { lastPhase = phase; console.info(`${sizeMiB} MiB：${phase}`) }
    }, storeFactory: (settings, keys, vaultId): CloudObjectStore => {
      if (!settings.prefix.includes('__jot_isolated_tests/' + runId + '/')) throw new Error('真实测试禁止使用原备份前缀')
      const store = new S3ObjectStore(settings, keys, vaultId)
      return {
        readVersionedJson: store.readVersionedJson.bind(store), writeConditionalJson: store.writeConditionalJson.bind(store), testConditionalWrites: store.testConditionalWrites.bind(store),
        readJson: (key, signal) => store.readJson(key, signal), writeJson: (key, value, signal) => store.writeJson(key, value, signal),
        hasFile: (key, size, hash, signal) => store.hasFile(key, size, hash, signal), list: (prefix, signal) => store.list(prefix, signal),
        listLibraries: signal => store.listLibraries(signal), remove: (key, signal) => store.remove(key, signal),
        test: signal => store.test(signal), close: () => store.close(),
        upload: async (key, file, size, sha256, signal, progress) => {
          const transfer: Transfer = { bytes: size, milliseconds: 0, sha256, succeeded: false, progressBytes: [] }, started = performance.now()
          result.uploads.push(transfer)
          try { await store.upload(key, file, size, sha256, signal, loaded => {
            transfer.progressBytes.push(loaded); progress?.(loaded)
            if (cancelNextUpload && size > MULTIPART_THRESHOLD && loaded > 0 && loaded < size) { cancelNextUpload = false; service.cancel() }
          }); transfer.succeeded = true }
          finally { transfer.milliseconds = performance.now() - started }
        },
        download: async (key, file, size, signal, progress) => {
          const transfer: Transfer = { bytes: size, milliseconds: 0, sha256: path.posix.basename(key), succeeded: false, progressBytes: [] }, started = performance.now()
          result.downloads.push(transfer)
          try { await store.download(key, file, size, signal, loaded => { transfer.progressBytes.push(loaded); progress?.(loaded) }); transfer.succeeded = true }
          finally { transfer.milliseconds = performance.now() - started }
        },
      }
    } })
    const prefix = [source.connection.prefix, '__jot_isolated_tests', runId, sizeMiB + 'mib'].filter(Boolean).join('/')
    const input: CloudSettingsInput = { ...source.connection, prefix, enabled: false, intervalMinutes: 5, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey }
    await vault.open(root, true)
    state.open(path.join(root, '.jot/state.db'))
    await service.open(root)
    const vaultId = service.status().settings.vaultId
    current = { service, state, vault, input, vaultId, result }
    result.remoteObjectPrefix = [prefix, 'jot', vaultId].join('/') + '/'
    result.memoryBaselineBytes = process.memoryUsage().rss
    result.memoryPeakBytes = result.memoryBaselineBytes
    let previousPulse = performance.now()
    current.timer = setInterval(() => {
      const now = performance.now()
      result.maximumEventLoopDelayMilliseconds = Math.max(result.maximumEventLoopDelayMilliseconds ?? 0, now - previousPulse - 100)
      result.memoryPeakBytes = Math.max(result.memoryPeakBytes ?? 0, process.memoryUsage().rss)
      previousPulse = now
    }, 100)
    try {
      const attachment = path.join(root, 'content', `${sizeMiB}MiB-随机附件.bin`), note = path.join(root, 'content/测试笔记.md')
      result.expectedSha256 = await writeRandomAttachment(attachment, bytes)
      await fs.writeFile(attachment + '.meta.yaml', 'tags: [隔离测试, 大附件]\n', 'utf8')
      await fs.writeFile(note, '# 隔离测试\n第一版内容\n', 'utf8')
      await fs.writeFile(path.join(root, 'templates/模板.md'), '# 虚构模板\n', 'utf8')
      await fs.mkdir(path.join(root, 'content/空目录'))
      state.raw.prepare('INSERT INTO conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)').run('isolated-conversation', '虚构对话', new Date().toISOString(), new Date().toISOString())
      state.raw.prepare("INSERT INTO jobs VALUES ('isolated-job','daily','{}',NULL,'running',0,0,0,NULL,NULL,0,0)").run()
      await service.configure(input)
      service.test(); await service.settle(); assertTask(service.status().task, '连接与读写测试')
      result.assertions.push('真实 S3 连接、写入、读取、列表与探测对象清理通过')
      const backupStarted = performance.now()
      service.run(); await service.settle(); assertTask(service.status().task, '首次备份')
      result.initialBackupMilliseconds = performance.now() - backupStarted
      const firstHistory = await service.history({})
      expect(firstHistory.items).toHaveLength(1)
      expect(result.uploads.filter(item => item.bytes === bytes && item.succeeded)).toHaveLength(1)
      if (bytes > MULTIPART_THRESHOLD) expect(result.uploads.find(item => item.bytes === bytes)!.progressBytes.some(loaded => loaded > 0 && loaded < bytes)).toBe(true)
      result.assertions.push('大于 30 MiB 附件真实上传成功并发布完整快照')
      const worker = vi.spyOn(fileWorker, 'processFiles')
      const beforeUnchanged = result.uploads.length
      service.run(); await service.settle(); assertTask(service.status().task, '无变化备份')
      expect(service.status().task?.message).toContain('没有变化')
      expect(result.uploads).toHaveLength(beforeUnchanged)
      expect((await service.history({})).items).toHaveLength(1)
      result.unchangedFilesRead = worker.mock.calls.flatMap(call => call[0].map(file => file.path))
      expect(result.unchangedFilesRead).toEqual([])
      worker.mockClear()
      result.assertions.push('无变化不重复上传、不新增快照')
      await fs.writeFile(note, '# 隔离测试\n第二版增量内容\n', 'utf8')
      service.run(); await service.settle(); assertTask(service.status().task, '增量备份')
      const history = await service.history({})
      expect(history.items).toHaveLength(2)
      expect(result.uploads.filter(item => item.bytes === bytes)).toHaveLength(1)
      expect(result.uploads.length - beforeUnchanged).toBe(1)
      result.incrementalFilesRead = worker.mock.calls.flatMap(call => call[0].map(file => file.path))
      expect(result.incrementalFilesRead).toEqual(['content/测试笔记.md'])
      result.assertions.push('修改笔记仅上传新增内容，大附件不重复上传；历史快照保留')
      const destination = path.join(caseRoot, 'restored')
      await fs.mkdir(destination)
      const restoreStarted = performance.now()
      service.restore({ key: history.items[0]!.key, directory: destination }); await service.settle(); assertTask(service.status().task, '历史恢复')
      result.restoreMilliseconds = performance.now() - restoreStarted
      const restoredAttachment = path.join(destination, 'content', path.basename(attachment))
      expect((await fs.stat(restoredAttachment)).size).toBe(bytes)
      result.restoredSha256 = await fileDigest(restoredAttachment)
      expect(result.restoredSha256).toBe(result.expectedSha256)
      const transfer = result.downloads.find(item => item.bytes === bytes)!
      expect(transfer.progressBytes.at(-1)).toBe(bytes)
      expect(transfer.progressBytes.some(loaded => loaded > 0 && loaded < bytes)).toBe(true)
      expect(await fs.readFile(restoredAttachment + '.meta.yaml', 'utf8')).toContain('大附件')
      expect(await fs.readFile(path.join(destination, 'content/测试笔记.md'), 'utf8')).toContain('第二版增量内容')
      expect((await fs.stat(path.join(destination, 'content/空目录'))).isDirectory()).toBe(true)
      expect(await fs.readFile(path.join(destination, 'templates/模板.md'), 'utf8')).toContain('虚构模板')
      const restored = new Database(path.join(destination, '.jot/state.db'), { readonly: true })
      try {
        expect(restored.pragma('quick_check', { simple: true })).toBe('ok')
        expect(restored.prepare('SELECT title FROM conversations WHERE id=?').get('isolated-conversation')).toEqual({ title: '虚构对话' })
        expect(restored.prepare('SELECT state FROM jobs WHERE id=?').get('isolated-job')).toEqual({ state: 'failed' })
      } finally { restored.close() }
      result.assertions.push('恢复附件大小与 SHA-256 一致，属性、笔记、模板、空目录、对话及任务暂停通过')
      if (process.env.JOT_CLOUD_LIVE_CANCEL === '1' && bytes > MULTIPART_THRESHOLD) {
        const handle = await fs.open(attachment, 'r+')
        try {
          const first = Buffer.alloc(1); await handle.read(first, 0, 1, 0); first[0] = first[0]! ^ 0xff
          await handle.write(first, 0, 1, 0)
        } finally { await handle.close() }
        cancelNextUpload = true
        service.run(); await service.settle()
        expect(service.status().task?.phase).toBe('cancelled')
        result.cancelledUpload = true
        result.incompleteUploadsAfterCancel = await countLiveMultipart(input, credentials, vaultId, runId)
        expect(result.incompleteUploadsAfterCancel).toBe(0)
        expect((await service.history({})).items).toHaveLength(2)
        result.assertions.push('在途分片取消后应用自行清理会话，未生成新快照')
      }
      result.status = 'passed'
      console.info(`${sizeMiB} MiB：上传与恢复全部通过，附件 SHA-256 一致。`)
    } catch (error) {
      result.status = 'failed'; result.error = error instanceof Error ? error.message : '未知测试错误'
      if (result.error.includes('HTTP 413') && result.expectedSha256) {
        result.uploadResponse = await probeLiveUpload(input, credentials, vaultId, runId, path.join(root, 'content', `${sizeMiB}MiB-随机附件.bin`), bytes, result.expectedSha256)
        console.info(`${sizeMiB} MiB：上传响应 HTTP ${result.uploadResponse.httpStatus}，Server=${result.uploadResponse.server ?? '未回报'}，Content-Type=${result.uploadResponse.contentType ?? '未回报'}。`)
      }
      throw error
    } finally { await persist() }
  })
})
