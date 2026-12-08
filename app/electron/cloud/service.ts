import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'chokidar'
import { ulid } from 'ulid'
import type { CloudBackupInfo, CloudHistoryPage, CloudHistoryQuery, CloudRestoreInput, CloudSettingsInput, CloudSnapshot, CloudStatus, CloudTask } from '@shared/cloud'
import { cloudTaskRunning } from '@shared/cloud'
import { JotError } from '@shared/result'
import { STATE_VERSION, type StateStore } from '../state/state'
import { VAULT_FORMAT_VERSION } from '../vault/paths'
import { writeJson } from '../util/fs'
import type { SecretStore } from '../settings/settings'
import { cloudId, parseSnapshot, snapshotKey } from './schema'
import { CloudSettingsStore, type CloudCredentials, type StoredCloudSettings } from './settings'
import { CloudMultipartCleanupError, CloudRemoteError, S3ObjectStore, type CloudObjectStore } from './s3-store'
import { CloudCleanupError, excludedCloudPath, prepareBackup, restoreBackup } from './snapshot'
import { databaseRevision, INVENTORY_RECONCILE_MS, INVENTORY_VERIFY_MS, loadInventory, matchesDatabaseRevision, type BackupInventory } from './inventory'

interface CloudRuntime {
  connection: string
  fingerprint?: string
  snapshotKey?: string
  lastCheckedAt?: string
  lastBackupAt?: string
}
export interface CloudOptions {
  userDataDir: string
  secrets: SecretStore
  state: StateStore
  emit: (status: CloudStatus) => void
  appVersion?: string
  now?: () => number
  storeFactory?: (settings: StoredCloudSettings, credentials: CloudCredentials, vaultId: string) => CloudObjectStore
}

export class CloudService {
  private readonly settingsStore: CloudSettingsStore
  private settings: StoredCloudSettings | null = null
  private root: string | null = null
  private runtime: CloudRuntime | null = null
  private watcher: FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private controller: AbortController | null = null
  private active: Promise<void> | null = null
  private auxiliary = new Set<AbortController>()
  private task: CloudTask | null = null
  private pending = false
  private dirtySince = 0
  private due = 0
  private periodicDue = 0
  private retryCount = 0
  private retryDue = 0
  private reconfiguring = false
  private closing = false
  private writes: Promise<unknown> = Promise.resolve()
  private inventory: BackupInventory | null = null
  private databaseSession = randomUUID()
  private changedPaths = new Map<string, number>()
  private changeSequence = 0
  private scanSequence = 1
  private appliedScanSequence = 0

  constructor(private readonly options: CloudOptions) {
    this.settingsStore = new CloudSettingsStore(path.join(options.userDataDir, 'cloud'), options.secrets)
  }
  private now(): number { return this.options.now?.() ?? Date.now() }
  private iso(): string { return new Date(this.now()).toISOString() }
  private get configuration(): StoredCloudSettings {
    if (!this.settings || !this.root) throw new JotError('VAULT_NOT_OPEN', '请先打开笔记库')
    return this.settings
  }
  private store(settings = this.configuration, vaultId = settings.vaultId): CloudObjectStore {
    const credentials = this.settingsStore.resolve(settings)
    return this.options.storeFactory?.(settings, credentials, vaultId) ?? new S3ObjectStore(settings, credentials, vaultId)
  }
  private connection(settings = this.configuration): string {
    return createHash('sha256').update(JSON.stringify([settings.endpoint, settings.region, settings.bucket, settings.prefix, settings.forcePathStyle])).digest('hex')
  }
  private runtimeFile(settings = this.configuration): string { return path.join(this.options.userDataDir, 'cloud', settings.vaultId, 'runtime.json') }
  private inventoryFile(): string { return path.join(this.options.userDataDir, 'cloud', this.configuration.vaultId, 'inventory.json') }

  async open(root: string): Promise<void> {
    await this.close()
    const configFile = path.join(root, '.jot/config.json')
    const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as { version: number; vaultId?: string }
    if (!config.vaultId) { config.vaultId = randomUUID(); await writeJson(configFile, config) }
    if (!cloudId.safeParse(config.vaultId).success) throw new JotError('INVALID_INPUT', '库标识格式无效，请检查 .jot/config.json')
    let settings: StoredCloudSettings
    try { settings = await this.settingsStore.load(config.vaultId) }
    catch (error) { settings = this.settingsStore.defaults(config.vaultId); this.task = this.completedError(this.errorMessage(error)) }
    this.root = root
    this.settings = settings
    this.closing = false
    this.databaseSession = randomUUID()
    this.inventory = await loadInventory(this.inventoryFile(), root)
    this.runtime = { connection: this.connection() }
    try {
      const saved = JSON.parse(await fs.readFile(this.runtimeFile(), 'utf8')) as CloudRuntime
      if (saved.connection === this.runtime.connection) this.runtime = saved
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.task = this.completedError('本机云任务记录无法读取，下一次备份会重新检查') }
    this.periodicDue = this.now()
    await this.startWatching()
    this.emit()
    this.tick()
  }

  status(): CloudStatus {
    return {
      settings: this.settingsStore.view(this.configuration), task: this.task ? { ...this.task } : null, pending: this.pending,
      lastCheckedAt: this.runtime?.lastCheckedAt, lastBackupAt: this.runtime?.lastBackupAt,
      nextRunAt: this.settings?.enabled ? new Date(this.retryDue || (this.pending ? Math.min(this.due, this.periodicDue) : this.periodicDue)).toISOString() : undefined,
    }
  }
  private emit(): void { if (this.root && this.settings) this.options.emit(this.status()) }
  private update(change: Partial<CloudTask>): void { if (this.task) { Object.assign(this.task, change); this.emit() } }
  private completedError(message: string): CloudTask {
    return { id: randomUUID(), operation: 'backup', phase: 'failed', startedAt: this.iso(), finishedAt: this.iso(), message, totalFiles: 0, completedFiles: 0, totalBytes: 0, transferredBytes: 0 }
  }

  async configure(input: CloudSettingsInput): Promise<CloudStatus> {
    if (this.reconfiguring || this.closing) throw new JotError('CONFLICT', '云备份配置正在保存或库正在关闭')
    this.reconfiguring = true
    const root = this.root
    try {
      const settings = this.settingsStore.prepare(this.configuration, input)
      await this.stopWork()
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      await this.settingsStore.save(settings)
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      const before = this.runtime?.connection
      this.settings = settings
      if (before !== this.connection()) this.runtime = { connection: this.connection() }
      this.retryCount = 0; this.retryDue = 0; this.periodicDue = this.now()
      this.scanSequence++
      await this.startWatching()
      this.emit()
      return this.status()
    } catch (error) {
      if (!this.closing && this.root === root) await this.startWatching()
      throw error
    } finally { this.reconfiguring = false }
  }

  private async startWatching(): Promise<void> {
    await this.watcher?.close(); this.watcher = null
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (!this.root || !this.settings?.enabled) return
    const root = this.root
    this.watcher = watch(root, {
      ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
      ignored: absolute => {
        const relative = path.relative(root, absolute).split(path.sep).join('/')
        return relative.toLowerCase().startsWith('.jot/index.db') || relative.toLowerCase().startsWith('.jot/cloud-staging')
          || !relative.toLowerCase().startsWith('.jot/state.db') && excludedCloudPath(relative)
      },
    })
    this.watcher.on('all', (_event, absolute) => this.markDirty(path.relative(root, absolute).split(path.sep).join('/')))
    this.watcher.on('error', () => { this.scanSequence++; this.task = this.completedError('文件监听失败，定时扫描仍会检查库内变化'); this.emit() })
    this.timer = setInterval(() => this.tick(), 1000); this.timer.unref()
  }

  markDirty(relative?: string): void {
    if (!this.root || !this.settings?.enabled) return
    if (relative && /^\.jot\/state\.db(?:-(?:wal|shm))?$/i.test(relative)) {
      if (this.inventory && matchesDatabaseRevision(databaseRevision(this.options.state, this.databaseSession), this.inventory.database)) return
    } else if (relative) {
      if (excludedCloudPath(relative)) return
      this.changedPaths.set(relative, ++this.changeSequence)
      if (this.changedPaths.size > 1024) { this.changedPaths.clear(); this.scanSequence++ }
    } else this.scanSequence++
    const now = this.now()
    const wasPending = this.pending
    if (!wasPending) this.dirtySince = now
    this.pending = true
    this.due = Math.min(now + 30000, this.dirtySince + 300000)
    if (!wasPending) this.emit()
  }

  tick(): void {
    if (!this.root || !this.settings?.enabled || this.reconfiguring || this.closing || this.active) return
    const now = this.now()
    if (this.inventory && !matchesDatabaseRevision(databaseRevision(this.options.state, this.databaseSession), this.inventory.database)
      && !this.pending) this.markDirty('.jot/state.db')
    if (this.retryDue && now < this.retryDue) return
    if (now >= this.periodicDue || this.pending && now >= this.due || this.retryDue && now >= this.retryDue) {
      try { this.start('backup') }
      catch (error) { this.task = this.completedError(this.errorMessage(error)); this.periodicDue = now + this.settings.intervalMinutes * 60000; this.emit() }
    }
  }

  run(): CloudStatus {
    this.assertReady()
    this.scanSequence++
    this.retryCount = 0; this.retryDue = 0
    if (this.active) { this.pending = true; this.dirtySince = this.now(); this.due = this.now(); this.emit() }
    else this.start('backup')
    return this.status()
  }
  networkRestored(): void {
    if (!this.root || !this.settings?.enabled || this.reconfiguring || this.closing) return
    this.retryCount = 0; this.retryDue = 0; this.periodicDue = this.now()
    this.tick()
  }
  test(): CloudStatus { this.assertReady(); this.start('test'); return this.status() }
  restore(input: CloudRestoreInput): CloudStatus {
    this.assertReady()
    if (!snapshotKey.safeParse(input.key).success || input.vaultId && !cloudId.safeParse(input.vaultId).success) throw new JotError('INVALID_INPUT', '备份身份无效')
    this.start('restore', input)
    return this.status()
  }
  cancel(): CloudStatus {
    this.controller?.abort(); this.pending = false; this.retryDue = 0
    this.periodicDue = this.now() + this.configuration.intervalMinutes * 60000
    return this.status()
  }
  private assertReady(): void {
    const settings = this.configuration
    if (this.reconfiguring || this.closing) throw new JotError('CONFLICT', '正在保存云备份配置或切换笔记库')
    if (!settings.bucket) throw new JotError('INVALID_INPUT', '请先保存 S3 连接配置')
    this.settingsStore.resolve(settings)
  }

  private start(operation: CloudTask['operation'], restore?: CloudRestoreInput): void {
    if (this.active) throw new JotError('CONFLICT', '已有云端任务正在执行')
    const settings = { ...this.configuration }, root = this.root!, controller = new AbortController()
    const store = this.store(settings, restore?.vaultId ?? settings.vaultId)
    this.pending = false; this.retryDue = 0
    this.periodicDue = this.now() + settings.intervalMinutes * 60000
    this.controller = controller
    this.task = { id: randomUUID(), operation, phase: 'queued', startedAt: this.iso(), totalFiles: 0, completedFiles: 0, totalBytes: 0, transferredBytes: 0 }
    this.emit()
    this.active = Promise.resolve().then(async () => {
      if (operation === 'test') { await store.test(controller.signal); this.update({ phase: 'done', message: 'S3 连接、读写和列表校验通过' }) }
      else if (restore) {
        this.update({ phase: 'downloading' })
        const snapshot = await this.readSnapshot(store, restore.vaultId ?? settings.vaultId, restore.key, controller.signal)
        this.update({ totalFiles: snapshot.files.length, totalBytes: snapshot.files.reduce((sum, file) => sum + file.size, 0) })
        let downloaded = 0
        const restoredPath = await restoreBackup(snapshot, store, restore.directory, root, controller.signal, (phase, file, loaded) => {
          if (file && loaded === undefined) downloaded += file.size
          this.update({ phase, ...(file ? { completedFiles: this.task!.completedFiles + (loaded === undefined ? 1 : 0), transferredBytes: downloaded + (loaded ?? 0) } : {}) })
        })
        this.update({ phase: 'done', restoredPath, message: '已恢复到新目录；模型凭证需重新配置，恢复的任务已暂停' })
      } else await this.backup(store, settings, root, controller.signal)
      this.retryCount = 0
    }).catch(error => {
      const cancelled = controller.signal.aborted && !(error instanceof CloudCleanupError) && !(error instanceof CloudMultipartCleanupError)
      this.update({ phase: cancelled ? 'cancelled' : 'failed', message: cancelled ? '云端操作已取消，可重新执行' : this.errorMessage(error) })
      if (!cancelled && !(error instanceof CloudCleanupError) && operation === 'backup' && settings.enabled && (!(error instanceof CloudRemoteError) || error.retryable) && this.retryCount < 3) {
        this.retryDue = this.now() + [15000, 60000, 300000][this.retryCount++]!
      }
    }).finally(async () => {
      store.close()
      this.update({ finishedAt: this.iso() })
      if (this.root) await this.persistRuntime().catch(() => { this.update({ message: '云任务已结束，但本机进度保存失败；下次将重新检查' }) })
      this.controller = null; this.active = null
      if (this.pending && this.due <= this.now() && this.root === root && !this.closing && !this.reconfiguring) this.start('backup')
    })
  }

  private async backup(store: CloudObjectStore, settings: StoredCloudSettings, root: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.update({ phase: 'scanning' })
    const [actualRoot, actualUserData] = await Promise.all([fs.realpath(root), fs.realpath(this.options.userDataDir)])
    const relativeUserData = path.relative(actualRoot, actualUserData)
    if (!relativeUserData || relativeUserData !== '..' && !relativeUserData.startsWith('..' + path.sep) && !path.isAbsolute(relativeUserData)) {
      throw new JotError('INVALID_INPUT', '当前笔记库包含应用用户配置目录，已停止备份以避免上传本机凭证；请选择独立的笔记库')
    }
    const changes = new Map(this.changedPaths), scanSequence = this.scanSequence, now = this.now()
    const verify = !this.inventory || now - this.inventory.verifiedAt >= INVENTORY_VERIFY_MS
    const scan = !this.inventory || this.scanSequence !== this.appliedScanSequence || now - this.inventory.scannedAt >= INVENTORY_RECONCILE_MS
    if (!scan && !verify && !changes.size && this.inventory && matchesDatabaseRevision(databaseRevision(this.options.state, this.databaseSession), this.inventory.database)
      && this.runtime?.fingerprint === this.inventory.fingerprint && this.runtime.snapshotKey) {
      signal.throwIfAborted()
      this.runtime.lastCheckedAt = this.iso()
      this.update({ phase: 'done', message: '已检查，内容没有变化' })
      return
    }
    let scanned = 0
    const temporaryRoot = path.join(root, '.jot/cloud-staging')
    const prepared = await prepareBackup(root, this.options.state, temporaryRoot, signal, (_file, count) => { if (++scanned % 20 === 0 || scanned === count) this.update({ completedFiles: scanned, totalFiles: count }) },
      { previous: this.inventory, paths: [...changes.keys()], scan, verify, now, databaseSession: this.databaseSession })
    const commitInventory = async () => {
      signal.throwIfAborted()
      await writeJson(this.inventoryFile(), prepared.inventory)
      this.inventory = prepared.inventory
      this.appliedScanSequence = scanSequence
      for (const [relative, sequence] of changes) if (this.changedPaths.get(relative) === sequence) this.changedPaths.delete(relative)
    }
    try {
      const repository = await store.readJson('repository.json', signal)
      if (repository) {
        const value = repository as { version?: number; vaultId?: string }
        if (value.version !== 1 || value.vaultId !== settings.vaultId) throw new JotError('UNSUPPORTED_FORMAT', '远端库身份或协议不兼容')
      } else await store.writeJson('repository.json', { version: 1, vaultId: settings.vaultId }, signal)
      const known = new Map((await store.list('objects/', signal)).map(item => [item.key, item.size]))
      this.runtime!.lastCheckedAt = this.iso()
      if (prepared.fingerprint === this.runtime?.fingerprint && this.runtime.snapshotKey
        && prepared.files.every(file => known.get('objects/' + file.sha256) === file.size)) {
        const previous = await store.readJson(this.runtime.snapshotKey, signal)
        if (previous && parseSnapshot(previous, settings.vaultId, this.runtime.snapshotKey).fingerprint === prepared.fingerprint) {
          await commitInventory()
          this.update({ phase: 'done', message: '已检查，内容没有变化' }); return
        }
      }
      const totalBytes = prepared.files.reduce((sum, file) => sum + file.size, 0)
      this.update({ phase: 'uploading', completedFiles: 0, totalFiles: prepared.files.length, totalBytes, transferredBytes: 0 })
      for (const file of prepared.files) {
        signal.throwIfAborted()
        const key = 'objects/' + file.sha256
        const processed = this.task!.transferredBytes
        if (known.has(key)) {
          if (known.get(key) !== file.size) throw new CloudRemoteError('远端内容对象大小不符，已停止备份', false)
        } else {
          await store.upload(key, await prepared.stagedFile(file), file.size, file.sha256, signal, loaded => this.update({ transferredBytes: processed + loaded }))
          known.set(key, file.size)
        }
        this.update({ completedFiles: this.task!.completedFiles + 1, transferredBytes: processed + file.size })
      }
      const id = ulid(), key = `backups/${settings.deviceId}/${id}.json`
      const snapshot: CloudSnapshot = { version: 1, id, vaultId: settings.vaultId, deviceId: settings.deviceId, createdAt: this.iso(), appVersion: this.options.appVersion ?? 'development', vaultFormatVersion: VAULT_FORMAT_VERSION,
        stateVersion: STATE_VERSION, fingerprint: prepared.fingerprint, directories: prepared.directories, files: prepared.files }
      parseSnapshot(snapshot, settings.vaultId, key)
      await store.writeJson(key, snapshot, signal)
      await commitInventory()
      this.runtime = { connection: this.connection(settings), fingerprint: prepared.fingerprint, snapshotKey: key, lastCheckedAt: this.iso(), lastBackupAt: snapshot.createdAt }
      this.update({ phase: 'done', message: '增量备份已完成' })
    } finally { await prepared.cleanup() }
  }

  private async readSnapshot(store: CloudObjectStore, vaultId: string, key: string, signal: AbortSignal): Promise<CloudSnapshot> {
    if (!snapshotKey.safeParse(key).success) throw new JotError('INVALID_INPUT', '备份路径无效')
    const snapshot = await store.readJson(key, signal)
    if (!snapshot) throw new JotError('NOT_FOUND', '所选备份不存在')
    return parseSnapshot(snapshot, vaultId, key)
  }

  async history(query: CloudHistoryQuery): Promise<CloudHistoryPage> {
    this.assertReady()
    const vaultId = query.vaultId ?? this.configuration.vaultId
    if (!cloudId.safeParse(vaultId).success) throw new JotError('INVALID_INPUT', '远端库标识无效')
    const controller = new AbortController(), store = this.store(this.configuration, vaultId)
    this.auxiliary.add(controller)
    try {
      const all = (await store.list('backups/', controller.signal)).filter(item => snapshotKey.safeParse(item.key).success)
        .map(item => ({ ...item, id: path.posix.basename(item.key, '.json') })).filter(item => !query.before || item.id < query.before)
        .sort((first, second) => first.id > second.id ? -1 : first.id < second.id ? 1 : 0)
      const page = all.slice(0, 20), items: CloudBackupInfo[] = []
      for (const item of page) {
        const snapshot = await this.readSnapshot(store, vaultId, item.key, controller.signal)
        items.push({ key: item.key, vaultId, deviceId: snapshot.deviceId, createdAt: snapshot.createdAt, files: snapshot.files.length, bytes: snapshot.files.reduce((sum, file) => sum + file.size, 0), appVersion: snapshot.appVersion })
      }
      return { items, ...(all.length > page.length ? { before: page.at(-1)!.id } : {}) }
    } finally { this.auxiliary.delete(controller); store.close() }
  }

  private errorMessage(error: unknown): string {
    return error instanceof JotError ? error.message : '云备份失败，请检查磁盘空间、文件是否稳定及远端连接后重试'
  }
  private persistRuntime(): Promise<void> {
    const file = this.runtimeFile(), runtime = structuredClone(this.runtime)
    const pending = this.writes.then(() => writeJson(file, runtime))
    this.writes = pending.catch(() => {})
    return pending
  }
  async settle(): Promise<void> { await this.active }
  private async stopWork(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.watcher?.close(); this.watcher = null
    this.controller?.abort()
    for (const request of this.auxiliary) request.abort()
    await this.active
    await this.writes
    this.pending = false; this.retryDue = 0
  }
  async close(): Promise<void> {
    this.closing = true
    await this.stopWork()
    this.root = null; this.settings = null; this.runtime = null; this.task = null; this.retryCount = 0
    this.inventory = null; this.changedPaths.clear(); this.changeSequence = 0; this.scanSequence = 1; this.appliedScanSequence = 0
  }
  get isRunning(): boolean { return cloudTaskRunning(this.task) }
}
