import fs from 'node:fs/promises'
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'chokidar'
import { ulid } from 'ulid'
import type { CloudBackupDeleteInput, CloudBackupInfo, CloudBackupLibrary, CloudHistoryPage, CloudHistoryQuery, CloudJoinInput, CloudJoinLookup, CloudJoinPreview, CloudRestoreInput, CloudRetentionPreview, CloudSettingsInput, CloudShareInput, CloudSnapshot, CloudStatus, CloudTask, CloudSyncConnect, CloudSyncEntry, CloudSyncPlan, CloudSyncResolutionInput } from '@shared/cloud'
import { cloudTaskRunning } from '@shared/cloud'
import { JotError } from '@shared/result'
import { STATE_VERSION, type StateStore } from '../state/state'
import { VAULT_FORMAT_VERSION } from '../vault/paths'
import { writeJson } from '../util/fs'
import type { SecretStore } from '../settings/settings'
import { backupSnapshotKey, cloudBackupDeleteInput, cloudId, retentionDays, snapshotKey } from './schema'
import { CloudSettingsStore, type CloudCredentials, type StoredCloudSettings } from './settings'
import { CloudCheckCleanupError, CloudConditionalUnsupported, CloudMultipartCleanupError, CloudRemoteError, S3ObjectStore, type CloudObjectStore } from './s3-store'
import { CloudCleanupError, downloadCloudFiles, excludedCloudPath, prepareBackup, restoreBackup, type PreparedBackup } from './snapshot'
import { databaseRevision, inventoryFingerprint, INVENTORY_RECONCILE_MS, INVENTORY_VERIFY_MS, loadInventory, matchesDatabaseRevision, matchesFileStamp, type BackupInventory, type CachedCloudFile } from './inventory'
import { CloudSyncEngine } from './sync-engine'
import { SyncConflictChanged } from './sync-plan'
import { cloudJoinInput, cloudJoinLookup, cloudShareInput, cloudSyncConnect, cloudSyncResolutionInput, isSyncPath } from './sync-schema'
import { checkShare, lookupShare, publishShare, shareCode, SHARE_NAMESPACE } from './share'
import { prepareJoinVault, type JoinedVault } from './join-vault'
import { BackupHistory, BACKUP_VERIFY_MS, DAY_MS } from './backup-history'
import { makeCloudInvite } from '@shared/cloud-invite'

interface CloudRuntime {
  connection: string
  fingerprint?: string
  snapshotKey?: string
  lastCheckedAt?: string
  lastBackupAt?: string
  connectionTestedAt?: string
  backupCheckedDay?: string
  backupMode?: 'managed' | 'legacy'
  lastRetentionAt?: number
  backupCleanupDue?: Record<string, number>
}
export interface CloudOptions {
  userDataDir: string
  secrets: SecretStore
  state: StateStore
  emit: (status: CloudStatus) => void
  appVersion?: string
  now?: () => number
  storeFactory?: (settings: StoredCloudSettings, credentials: CloudCredentials, vaultId: string) => CloudObjectStore
  requestApply?: (id: string) => void
  releaseApply?: (id: string) => void
  mutate?: (operation: () => Promise<void>) => Promise<void>
  changed?: (paths: string[]) => Promise<void>
}

export class CloudService {
  private readonly settingsStore: CloudSettingsStore
  private statusRevision = 0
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
  private backupRequested = false
  private dirtySince = 0
  private due = 0
  private periodicDue = 0
  private retryCount = 0
  private retryDue = 0
  private reconfiguring = false
  private joining = false
  private closing = false
  private writes: Promise<unknown> = Promise.resolve()
  private inventory: BackupInventory | null = null
  private databaseSession = randomUUID()
  private changedPaths = new Map<string, number>()
  private changeSequence = 0
  private scanSequence = 1
  private appliedScanSequence = 0
  private syncInventory: BackupInventory | null = null
  private syncPaths = new Map<string, number>()
  private appliedSyncScanSequence = 0
  private syncPlan: CloudSyncPlan | undefined
  private joinSelection: (CloudJoinPreview & { code: string; vaultId: string; expiresAt: number; settings: StoredCloudSettings }) | undefined
  private retentionSelection: (CloudRetentionPreview & { settings: StoredCloudSettings; keys: string[] }) | undefined
  private lastSyncedAt: string | undefined
  private syncApplied = new Map<string, { entry: CloudSyncEntry; cached?: CachedCloudFile; sequence: number }>()
  private waitingApply: { id: string; complete: (ready: boolean) => void } | null = null

  constructor(private readonly options: CloudOptions) {
    this.settingsStore = new CloudSettingsStore(path.join(options.userDataDir, 'cloud'), options.secrets)
  }
  private now(): number { return this.options.now?.() ?? Date.now() }
  private iso(): string { return new Date(this.now()).toISOString() }
  private day(): string {
    const now = new Date(this.now())
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-')
  }
  private automatic(settings = this.settings): boolean { return !!(settings?.enabled || settings?.sync?.enabled) }
  private canPrune(): boolean { return !!(this.settings?.legacyRetention || this.runtime?.backupMode === 'managed') }
  private localName(): string { return path.basename(this.root!).slice(0, 100) || '我的笔记' }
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
  private syncDirectory(settings = this.configuration): string {
    return path.join(this.options.userDataDir, 'cloud', settings.vaultId, 'sync', this.connection(settings), settings.sync!.vaultId)
  }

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
    if (settings.sync) {
      this.syncInventory = await loadInventory(path.join(this.syncDirectory(), 'inventory.json'), root, true)
      const store = this.store(settings, settings.sync.vaultId)
      try { this.lastSyncedAt = (await this.syncEngine(store, settings, root).baseline())?.lastSyncedAt }
      catch (error) { this.task = this.completedError(this.errorMessage(error)) }
      finally { store.close() }
    }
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
      revision: this.statusRevision,
      settings: this.settingsStore.view(this.configuration), task: this.task ? { ...this.task } : null, pending: this.pending || this.backupRequested,
      lastCheckedAt: this.runtime?.lastCheckedAt, lastBackupAt: this.runtime?.lastBackupAt,
      connectionTestedAt: this.runtime?.connectionTestedAt, localName: this.localName(),
      nextRunAt: this.automatic() ? new Date(this.retryDue || (this.pending ? Math.min(this.due, this.periodicDue) : this.periodicDue)).toISOString() : undefined,
      ...(this.settings?.sync ? { sync: { ...this.settings.sync, canShare: this.settings.sync.vaultId === this.settings.vaultId,
        lastSyncedAt: this.lastSyncedAt, plan: this.syncPlan, conflicts: this.syncPlan?.conflicts ?? [] } } : {}),
    }
  }
  private emit(): void { if (this.root && this.settings) { this.statusRevision++; this.options.emit(this.status()) } }
  private update(change: Partial<CloudTask>): void { if (this.task) { Object.assign(this.task, change); this.emit() } }
  private completedError(message: string): CloudTask {
    return { id: randomUUID(), operation: 'backup', phase: 'failed', startedAt: this.iso(), finishedAt: this.iso(), message, totalFiles: 0, completedFiles: 0, totalBytes: 0, transferredBytes: 0 }
  }

  async configure(input: CloudSettingsInput): Promise<CloudStatus> {
    if (this.reconfiguring || this.joining || this.closing) throw new JotError('CONFLICT', '云端配置正在保存或笔记库正在切换')
    this.reconfiguring = true
    const root = this.root
    try {
      const settings = this.settingsStore.prepare(this.configuration, input)
      await this.stopWork()
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      await this.settingsStore.save(settings)
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      const before = this.runtime?.connection
      const credentialsChanged = input.accessKeyId !== undefined
      this.settings = settings
      if (before !== this.connection()) {
        this.runtime = { connection: this.connection() }
        this.syncInventory = null; this.syncPlan = undefined; this.lastSyncedAt = undefined; this.syncPaths.clear()
      }
      if (credentialsChanged && this.runtime) {
        this.runtime.connectionTestedAt = undefined
        this.runtime.backupMode = undefined
      }
      this.joinSelection = undefined
      this.retentionSelection = undefined
      await this.persistRuntime()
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
    const cleanupPending = Object.keys(this.runtime?.backupCleanupDue ?? {}).length > 0
    if (!this.root || !this.automatic() && !this.canPrune() && !cleanupPending) return
    this.timer = setInterval(() => this.tick(), 1000); this.timer.unref()
    if (!this.automatic()) return
    const root = this.root
    this.watcher = watch(root, {
      ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
      ignored: absolute => {
        const relative = path.relative(root, absolute).split(path.sep).join('/')
        if (!this.settings?.enabled) return !!relative && !isSyncPath(relative)
        return relative.toLowerCase().startsWith('.jot/index.db') || relative.toLowerCase().startsWith('.jot/cloud-staging')
          || !relative.toLowerCase().startsWith('.jot/state.db') && excludedCloudPath(relative)
      },
    })
    this.watcher.on('all', (_event, absolute) => this.markDirty(path.relative(root, absolute).split(path.sep).join('/')))
    this.watcher.on('error', () => { this.scanSequence++; this.task = this.completedError('文件监听失败，定时扫描仍会检查库内变化'); this.emit() })
  }

  markDirty(relative?: string): void {
    if (!this.root || !this.automatic()) return
    if (!this.settings?.enabled && relative && !isSyncPath(relative)) return
    if (relative && /^\.jot\/state\.db(?:-(?:wal|shm))?$/i.test(relative)) {
      if (this.inventory && matchesDatabaseRevision(databaseRevision(this.options.state, this.databaseSession), this.inventory.database)) return
    } else if (relative) {
      if (excludedCloudPath(relative)) return
      this.changedPaths.set(relative, ++this.changeSequence)
      const applied = this.syncApplied.get(relative)
      let ownWrite = false
      if (applied?.cached) {
        try { ownWrite = matchesFileStamp(lstatSync(path.join(this.root, relative)), applied.cached) } catch { ownWrite = false }
      }
      if (isSyncPath(relative) && !ownWrite) this.syncPaths.set(relative, this.changeSequence)
      if (this.changedPaths.size > 1024) { this.changedPaths.clear(); this.scanSequence++ }
      if (this.syncPaths.size > 1024) { this.syncPaths.clear(); this.scanSequence++ }
      if (this.settings?.sync?.enabled && (ownWrite || !isSyncPath(relative))) return
    } else this.scanSequence++
    const now = this.now()
    const wasPending = this.pending
    if (!wasPending) this.dirtySince = now
    this.pending = true
    this.due = Math.min(now + 30000, this.dirtySince + 300000)
    if (!wasPending) this.emit()
  }

  tick(): void {
    if (!this.root || !this.runtime || !this.settings?.credentialsEnc || this.reconfiguring || this.joining || this.closing || this.active) return
    const now = this.now()
    if (this.retryDue && now < this.retryDue) return
    const retry = this.retryDue ? this.task?.operation : undefined
    const cleanup = Object.entries(this.runtime.backupCleanupDue ?? {}).find(([vaultId, due]) => cloudId.safeParse(vaultId).success && Number.isFinite(due) && due <= now)
    if (retry === 'sync' && this.settings.sync?.enabled || retry === 'backup' && this.settings.enabled) this.start(retry)
    else if (this.settings.sync?.enabled && (now >= this.periodicDue || this.pending && now >= this.due)) this.start('sync')
    else if (this.settings.enabled && this.runtime.backupCheckedDay !== this.day()) this.start('backup')
    else if (cleanup) this.cleanDeletedBackups(cleanup[0])
    else if (this.canPrune() && (this.runtime.lastRetentionAt === undefined || now - this.runtime.lastRetentionAt >= DAY_MS)) this.start('retention')
  }

  run(): CloudStatus {
    this.assertReady()
    this.scanSequence++
    this.retryCount = 0; this.retryDue = 0
    if (this.active) { this.backupRequested = true; this.emit() }
    else this.start('backup')
    return this.status()
  }
  networkRestored(): void {
    if (!this.root || !this.automatic() || this.reconfiguring || this.joining || this.closing) return
    if (this.task?.operation === 'backup' && this.task.phase === 'failed' && this.runtime) this.runtime.backupCheckedDay = undefined
    this.retryCount = 0; this.retryDue = 0; this.periodicDue = this.now()
    this.tick()
  }
  test(): CloudStatus { this.assertReady(); this.start('test'); return this.status() }

  async setBackupEnabled(enabled: boolean): Promise<CloudStatus> {
    this.assertReady()
    if (this.active) throw new JotError('CONFLICT', '请先等待当前云端任务结束')
    const source = this.configuration, settings = { ...source, enabled }
    this.reconfiguring = true
    try {
      await this.settingsStore.save(settings)
      if (this.settings !== source || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      this.settings = settings
      await this.startWatching()
      this.emit()
      return this.status()
    } finally { this.reconfiguring = false }
  }

  async previewRetention(days: number): Promise<CloudRetentionPreview> {
    this.assertReady()
    if (!retentionDays.safeParse(days).success) throw new JotError('INVALID_INPUT', '备份保留天数须在 1 至 3650 天之间')
    const settings = this.configuration
    const store = this.store(settings), controller = new AbortController()
    this.auxiliary.add(controller)
    try {
      const keys = await new BackupHistory(store, settings.vaultId).expiredKeys(days, this.now(), controller.signal)
      controller.signal.throwIfAborted()
      if (this.settings !== settings) throw new JotError('CONFLICT', '连接已变化，请重新检查备份')
      const preview = { token: randomUUID(), days, expired: keys.length }
      this.retentionSelection = { ...preview, settings, keys }
      return preview
    } finally { store.close(); this.auxiliary.delete(controller) }
  }

  async confirmRetention(token: string): Promise<CloudStatus> {
    this.assertReady()
    const plan = this.retentionSelection
    if (!plan || plan.token !== token || plan.settings !== this.settings) throw new JotError('CONFLICT', '请重新核对备份保留期限')
    const settings = { ...this.configuration, retentionDays: plan.days, legacyRetention: true }
    await this.runTask('retention', async signal => {
      const store = this.store(settings)
      try {
        const keys = await new BackupHistory(store, settings.vaultId).expiredKeys(plan.days, this.now(), signal)
        if (keys.join('\n') !== plan.keys.join('\n')) throw new JotError('CONFLICT', '备份列表已变化，请重新核对清理范围')
        this.retentionSelection = undefined
        await this.settingsStore.save(settings)
        this.settings = settings
        await this.startWatching()
        await this.pruneBackups(store, settings, signal)
      } finally { store.close() }
    })
    return this.status()
  }

  async deleteBackup(input: CloudBackupDeleteInput): Promise<CloudStatus> {
    this.assertReady()
    if (!cloudBackupDeleteInput.safeParse(input).success) throw new JotError('INVALID_INPUT', '请确认要删除的云端备份')
    const settings = this.configuration, vaultId = input.vaultId ?? settings.vaultId
    await this.runTask('backup-delete', async signal => {
      const store = this.store(settings, vaultId)
      const history = new BackupHistory(store, vaultId)
      try {
        this.update({ phase: 'verifying', message: '正在删除云端恢复点' })
        const runtime = this.runtime!, now = this.now()
        if (backupSnapshotKey.safeParse(input.key).success) {
          const due = runtime.backupCleanupDue ??= {}
          due[vaultId] = Math.min(due[vaultId] ?? Infinity, now + DAY_MS)
          await this.persistRuntime()
          if (!this.timer) await this.startWatching()
        }
        await history.deleteBackup(input.key, now, signal)
        if (vaultId === settings.vaultId && input.key === runtime.snapshotKey) {
          const latest = await history.latest(signal).catch(() => undefined)
          runtime.snapshotKey = latest?.key
          runtime.fingerprint = latest?.snapshot.fingerprint
          runtime.lastBackupAt = latest?.snapshot.createdAt
        }
        this.update({ phase: 'done', message: '云端恢复点已删除' })
      } finally { store.close() }
    })
    return this.status()
  }

  private cleanDeletedBackups(vaultId: string): void {
    const settings = this.configuration
    void this.runTask('retention', async signal => {
      const store = this.store(settings, vaultId), due = this.runtime!.backupCleanupDue!
      try {
        this.update({ phase: 'verifying', message: '正在回收已删除备份的文件' })
        const next = await new BackupHistory(store, vaultId).collect(this.now(), signal)
        if (next === undefined) delete due[vaultId]
        else due[vaultId] = next
        this.update({ phase: 'done', message: '备份清理检查完成' })
      } catch (error) {
        due[vaultId] = this.now() + (error instanceof CloudRemoteError && error.retryable ? 60000 : DAY_MS)
        throw error
      } finally { store.close() }
    }).catch(() => {})
  }

  publishSync(): CloudStatus {
    this.assertReady()
    const settings = this.configuration
    if (settings.sync && (settings.sync.vaultId !== settings.vaultId || this.lastSyncedAt)) {
      throw new JotError('CONFLICT', '当前笔记库已连接云端')
    }
    this.scanSequence++
    this.start('sync-publish')
    return this.status()
  }

  setShare(input: CloudShareInput): CloudStatus {
    this.assertReady()
    const parsed = cloudShareInput.safeParse(input)
    if (!parsed.success) throw new JotError('INVALID_INPUT', parsed.error.issues[0]!.message)
    const settings = this.configuration
    if (settings.sync?.vaultId !== settings.vaultId || !this.lastSyncedAt) throw new JotError('CONFLICT', '请先上传当前笔记库')
    void this.runTask('sync-share', async signal => {
      this.update({ phase: 'verifying' })
      const store = this.store(settings), index = this.store(settings, SHARE_NAMESPACE)
      try {
        const engine = this.syncEngine(store, settings, this.root!)
        if (!(await engine.remote(signal)).manifest) throw new JotError('NOT_FOUND', '请先完成笔记库上传')
        const code = await shareCode(parsed.data.passphrase)
        await store.testConditionalWrites(signal)
        await publishShare(index, store, settings.vaultId, code, signal)
        const updated = { ...settings, sync: { ...settings.sync!, shared: true } }
        await this.settingsStore.save(updated)
        this.settings = updated
        this.update({ phase: 'done', message: '共享口令已保存' })
      } finally { index.close(); store.close() }
    }).catch(() => {})
    return this.status()
  }

  async shareInvite(input: CloudShareInput): Promise<string> {
    this.assertReady()
    const settings = this.configuration, parsed = cloudShareInput.parse(input)
    if (settings.sync?.vaultId !== settings.vaultId || !settings.sync.shared) throw new JotError('CONFLICT', '请先设置共享口令')
    const store = this.store(settings), controller = new AbortController()
    this.auxiliary.add(controller)
    try {
      await checkShare(store, await shareCode(parsed.passphrase), controller.signal)
      return makeCloudInvite(settings, parsed.passphrase)
    } finally { store.close(); this.auxiliary.delete(controller) }
  }

  async findJoin(input: CloudJoinLookup): Promise<CloudJoinPreview> {
    this.assertAvailable()
    this.joinSelection = undefined
    const parsed = cloudJoinLookup.safeParse(input)
    if (!parsed.success) throw new JotError('INVALID_INPUT', parsed.error.issues[0]!.message)
    const source = this.configuration, root = this.root!
    const settings = parsed.data.connection
      ? this.settingsStore.prepare(source, { ...parsed.data.connection, enabled: false, intervalMinutes: source.intervalMinutes })
      : source
    if (!settings.bucket) throw new JotError('INVALID_INPUT', '请为这份云端笔记库填写 S3 连接')
    const controller = new AbortController(), index = this.store(settings, SHARE_NAMESPACE)
    this.auxiliary.add(controller)
    try {
      const code = await shareCode(parsed.data.passphrase), signal = controller.signal
      signal.throwIfAborted()
      const vaultId = await lookupShare(index, code, signal)
      if (vaultId === settings.sync?.vaultId) throw new JotError('CONFLICT', '当前笔记库已连接这份云端笔记')
      const store = this.store(settings, vaultId)
      try {
        const target = { ...settings, sync: { vaultId, enabled: false } }
        const engine = this.syncEngine(store, target, root)
        await checkShare(store, code, signal)
        const space = await engine.inspect(signal)
        if (!space || !(await engine.remote(signal, false)).manifest) throw new JotError('NOT_FOUND', '云端笔记尚未上传完成')
        signal.throwIfAborted()
        if (this.root !== root || this.settings !== source || this.reconfiguring || this.closing) throw new JotError('CONFLICT', '当前库或连接已变化，请重新查找')
        const preview = { token: randomUUID(), name: space.name }
        this.joinSelection = { ...preview, code, vaultId, expiresAt: this.now() + 15 * 60000, settings }
        return preview
      } finally { store.close() }
    } finally { index.close(); this.auxiliary.delete(controller) }
  }

  async prepareJoin(input: CloudJoinInput): Promise<JoinedVault> {
    this.assertAvailable()
    const selection = this.joinSelection
    if (!cloudJoinInput.safeParse(input).success || !selection || selection.token !== input.token || selection.expiresAt < this.now()) {
      throw new JotError('CONFLICT', '请重新输入口令并确认笔记库')
    }
    const root = this.root!, settings = selection.settings
    if (this.active) throw new JotError('CONFLICT', '请先等待当前云端任务结束')
    this.joining = true
    try {
      return await this.runTask('sync-join', signal => this.downloadJoinedVault(root, settings, input, selection, signal))
    } catch (error) {
      this.joining = false
      throw error
    }
  }

  private async downloadJoinedVault(root: string, settings: StoredCloudSettings, input: CloudJoinInput,
    selection: NonNullable<CloudService['joinSelection']>, signal: AbortSignal): Promise<JoinedVault> {
    const target = await prepareJoinVault(root, input, this.options.userDataDir)
    const store = this.store(settings, selection.vaultId)
    const recoveryPath = input.mode === 'replace' ? path.join(path.dirname(target.path), '.jot-recovery-' + randomUUID()) : undefined
    const joined: StoredCloudSettings = { ...settings, vaultId: randomUUID(), deviceId: randomUUID(), enabled: false, legacyRetention: false,
      sync: { vaultId: selection.vaultId, name: selection.name, enabled: true, recoveryPath } }
    let release: (() => void) | undefined
    let handedOff = false
    try {
      await checkShare(store, selection.code, signal)
      const engine = this.syncEngine(store, joined, target.path)
      const { manifest } = await engine.remote(signal, false)
      if (!manifest) throw new JotError('NOT_FOUND', '云端笔记尚未上传完成')
      await store.testConditionalWrites(signal)
      const files = manifest.entries.flatMap(entry => entry.kind === 'file' ? [entry] : [])
      const directories = manifest.entries.flatMap(entry => entry.kind === 'directory' ? [entry.path] : [])
      const space = await fs.statfs(path.dirname(target.path), { bigint: true })
      if (files.reduce((bytes, file) => bytes + BigInt(file.size), 0n) > space.bavail * space.bsize) throw new JotError('IO_ERROR', '目标磁盘空间不足')
      await fs.mkdir(target.vault)
      let completedFiles = 0, transferredBytes = 0
      this.update({ phase: 'downloading', totalFiles: files.length, totalBytes: files.reduce((bytes, file) => bytes + file.size, 0) })
      await downloadCloudFiles(files, directories, target.vault, store, signal, (phase, file, loaded) => {
        if (file && loaded === undefined) { completedFiles++; transferredBytes += file.size }
        this.update({ phase, completedFiles, transferredBytes: transferredBytes + (loaded ?? 0) })
      })
      for (const file of files) await fs.utimes(path.join(target.vault, file.path), new Date(), new Date(file.mtimeMs))
      await checkShare(store, selection.code, signal)
      await writeJson(path.join(target.vault, '.jot/config.json'), { version: VAULT_FORMAT_VERSION, vaultId: joined.vaultId })
      release = await this.beforeApply(signal)
      signal.throwIfAborted()
      this.update({ phase: 'done', message: '云端文件校验通过，正在打开笔记库' })
      handedOff = true
      return { ...target, install: async () => {
        const result = await target.install(recoveryPath)
        await engine.adopt(manifest, this.iso())
        await writeJson(this.runtimeFile(joined), { connection: this.connection(joined), connectionTestedAt: this.iso() } satisfies CloudRuntime)
        await this.settingsStore.save(joined)
        return result
      },
        cleanup: async () => {
          release?.()
          this.joining = false
          await target.cleanup()
        } }
    } finally {
      store.close()
      if (!handedOff) {
        release?.()
        await target.cleanup()
      }
    }
  }
  connectSync(input: CloudSyncConnect): CloudStatus {
    this.assertReady()
    if (!cloudSyncConnect.safeParse(input).success) throw new JotError('INVALID_INPUT', '同步库标识无效')
    if (this.configuration.sync && input.vaultId !== this.configuration.sync.vaultId) throw new JotError('CONFLICT', '当前库已有同步关联，请先停用并解除关联')
    this.start('sync-connect', undefined, input)
    return this.status()
  }
  previewSync(): CloudStatus {
    this.assertReady()
    if (!this.configuration.sync) throw new JotError('INVALID_INPUT', '请先开启多设备同步')
    this.scanSequence++
    this.start('sync-preview')
    return this.status()
  }
  runSync(resolution?: CloudSyncResolutionInput): CloudStatus {
    this.assertReady()
    if (!this.configuration.sync) throw new JotError('INVALID_INPUT', '请先开启多设备同步')
    if (resolution && !cloudSyncResolutionInput.safeParse(resolution).success) throw new JotError('INVALID_INPUT', '冲突处理参数无效')
    this.scanSequence++
    this.start('sync', undefined, undefined, resolution)
    return this.status()
  }
  async enableSync(enabled: boolean): Promise<CloudStatus> {
    this.assertReady()
    if (this.active || !this.configuration.sync) throw new JotError('CONFLICT', '请等待当前任务结束并先关联同步库')
    const settings = { ...this.configuration, sync: { ...this.configuration.sync, enabled } }, root = this.root
    this.reconfiguring = true
    try {
      await this.settingsStore.save(settings)
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      this.settings = settings; this.periodicDue = this.now(); this.emit()
      this.scanSequence++
      await this.startWatching()
      return this.status()
    } finally { this.reconfiguring = false }
  }
  async disconnectSync(): Promise<CloudStatus> {
    this.assertReady()
    if (this.active || this.configuration.sync?.enabled) throw new JotError('CONFLICT', '请先停止自动同步并等待当前任务结束')
    const { sync: _sync, ...settings } = this.configuration, root = this.root
    this.reconfiguring = true
    try {
      await this.settingsStore.save(settings)
      if (this.root !== root || this.closing) throw new JotError('CONFLICT', '库已切换，请在当前库重试')
      this.settings = settings; this.syncPlan = undefined; this.joinSelection = undefined; this.syncInventory = null; this.syncPaths.clear(); this.lastSyncedAt = undefined
      await this.startWatching()
      this.emit(); return this.status()
    } finally { this.reconfiguring = false }
  }
  acknowledgeApply(input: { id: string; ready: boolean }): void {
    if (this.waitingApply?.id === input.id) this.waitingApply.complete(input.ready)
  }
  private async beforeApply(signal: AbortSignal): Promise<() => void> {
    if (!this.options.requestApply) return () => {}
    signal.throwIfAborted()
    const id = randomUUID()
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (ready: boolean) => {
          clearTimeout(timer); signal.removeEventListener('abort', abort)
          if (this.waitingApply?.id === id) this.waitingApply = null
          if (ready && !signal.aborted) resolve()
          else reject(new JotError('CONFLICT', '请先保存编辑器草稿或处理编辑冲突，再重新同步'))
        }
        const abort = () => finish(false), timer = setTimeout(() => finish(false), 15000)
        this.waitingApply = { id, complete: finish }
        signal.addEventListener('abort', abort, { once: true })
        this.options.requestApply!(id)
      })
    } catch (error) { this.options.releaseApply?.(id); throw error }
    return () => this.options.releaseApply?.(id)
  }
  restore(input: CloudRestoreInput): CloudStatus {
    this.assertReady()
    if (!snapshotKey.safeParse(input.key).success || input.vaultId && !cloudId.safeParse(input.vaultId).success) throw new JotError('INVALID_INPUT', '备份身份无效')
    this.start('restore', input)
    return this.status()
  }
  cancel(): CloudStatus {
    this.controller?.abort(); this.pending = false; this.retryDue = 0
    this.backupRequested = false
    this.periodicDue = this.now() + this.configuration.intervalMinutes * 60000
    return this.status()
  }
  private assertAvailable(): void {
    if (this.reconfiguring || this.joining || this.closing) throw new JotError('CONFLICT', '正在保存云端配置或切换笔记库')
  }
  private assertReady(): void {
    this.assertAvailable()
    const settings = this.configuration
    if (!settings.bucket) throw new JotError('INVALID_INPUT', '请先保存 S3 连接配置')
    this.settingsStore.resolve(settings)
  }

  private start(operation: CloudTask['operation'], restore?: CloudRestoreInput, connect?: CloudSyncConnect, resolution?: CloudSyncResolutionInput): void {
    const settings = { ...this.configuration }, root = this.root!
    const syncVaultId = settings.sync?.vaultId ?? connect?.vaultId ?? settings.vaultId
    void this.runTask(operation, async signal => {
      const store = this.store(settings, operation.startsWith('sync') ? syncVaultId : restore?.vaultId ?? settings.vaultId)
      try {
        if (operation === 'test') {
          this.runtime!.connectionTestedAt = undefined
          await store.test(signal)
          this.runtime!.connectionTestedAt = this.iso()
          this.update({ phase: 'done', message: 'S3 连接、读写和列表校验通过' })
        } else if (operation.startsWith('sync')) {
          const syncSettings = { ...settings, sync: { ...(settings.sync ?? { vaultId: syncVaultId, enabled: false }) } }
          const engine = this.syncEngine(store, syncSettings, root)
          if (operation === 'sync-connect' || operation === 'sync-publish') {
            const space = await engine.connect(!connect?.vaultId, signal, connect?.name ?? this.localName())
            syncSettings.sync.name = space.name
            await this.settingsStore.save(syncSettings)
            this.settings = syncSettings
            this.syncInventory = null
            this.syncPlan = undefined
            this.scanSequence++
          }
          await this.synchronize(engine, syncSettings, root, signal, operation === 'sync-connect' || operation === 'sync-preview', resolution)
          if (operation === 'sync-publish') {
            const enabled = { ...syncSettings, sync: { ...syncSettings.sync, enabled: true } }
            await this.settingsStore.save(enabled)
            this.settings = enabled
            await this.startWatching()
            this.update({ phase: 'done', message: '当前笔记库已上传' })
          }
        } else if (restore) {
          this.update({ phase: 'downloading' })
          const snapshot = await new BackupHistory(store, restore.vaultId ?? settings.vaultId).read(restore.key, signal)
          this.update({ totalFiles: snapshot.files.length, totalBytes: snapshot.files.reduce((sum, file) => sum + file.size, 0) })
          let downloaded = 0
          const restoredPath = await restoreBackup(snapshot, store, restore.directory, root, signal, (phase, file, loaded) => {
            if (file && loaded === undefined) downloaded += file.size
            this.update({ phase, ...(file ? { completedFiles: this.task!.completedFiles + (loaded === undefined ? 1 : 0), transferredBytes: downloaded + (loaded ?? 0) } : {}) })
          })
          this.update({ phase: 'done', restoredPath, message: '已恢复到新目录；模型凭证需重新配置，恢复的任务已暂停' })
        } else if (operation === 'retention') {
          await this.pruneBackups(store, settings, signal)
        } else {
          await this.backup(store, settings, root, signal)
          this.runtime!.backupCheckedDay = this.day()
          if (!this.timer && this.canPrune()) await this.startWatching()
        }
      } finally { store.close() }
    }).catch(() => {})
  }

  private runTask<T>(operation: CloudTask['operation'], work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active) throw new JotError('CONFLICT', '已有云端任务正在执行')
    const settings = this.configuration, root = this.root!, controller = new AbortController()
    if (operation.startsWith('sync') || !settings.sync?.enabled && operation === 'backup') this.pending = false
    this.retryDue = 0
    if (operation.startsWith('sync')) this.periodicDue = this.now() + settings.intervalMinutes * 60000
    this.controller = controller
    this.task = { id: randomUUID(), operation, phase: 'queued', startedAt: this.iso(), totalFiles: 0, completedFiles: 0, totalBytes: 0, transferredBytes: 0 }
    const completed = Promise.resolve().then(() => work(controller.signal)).then(result => {
      this.retryCount = 0
      return result
    }).catch(error => {
      const cancelled = controller.signal.aborted && !(error instanceof CloudCleanupError) && !(error instanceof CloudMultipartCleanupError) && !(error instanceof CloudCheckCleanupError)
      const message = cancelled ? '云端操作已取消，可重新执行' : this.errorMessage(error)
      this.update({ phase: cancelled ? 'cancelled' : 'failed', message })
      if (!cancelled && !(error instanceof CloudCleanupError) && (operation === 'backup' && settings.enabled || operation === 'sync' && settings.sync?.enabled)
        && (!(error instanceof CloudRemoteError) || error.retryable) && this.retryCount < 3) {
        this.retryDue = this.now() + [15000, 60000, 300000][this.retryCount++]!
      } else if (operation === 'backup' && this.runtime && settings.enabled) {
        this.runtime.backupCheckedDay = this.day()
      }
      throw cancelled ? new JotError('CANCELLED', message) : error instanceof JotError ? error : new JotError('IO_ERROR', message)
    }).finally(async () => {
      if (this.root) await this.persistRuntime().catch(() => { this.update({ message: '云任务已结束，但本机进度保存失败；下次将重新检查' }) })
      this.controller = null
      this.active = null
      this.update({ finishedAt: this.iso() })
      if (this.root !== root || this.closing || this.reconfiguring || this.joining) return
      if (this.backupRequested) {
        this.backupRequested = false
        this.start('backup')
      } else if (this.pending && this.due <= this.now() && this.settings?.sync?.enabled && !this.retryDue) this.start('sync')
    })
    this.active = completed.then(() => {}, () => {})
    this.emit()
    return completed
  }

  private syncEngine(store: CloudObjectStore, settings: StoredCloudSettings, root: string): CloudSyncEngine {
    return new CloudSyncEngine({ root, directory: this.syncDirectory(settings), connection: this.connection(settings), vaultId: settings.sync!.vaultId,
      deviceId: settings.deviceId, name: settings.sync!.name, store, now: () => this.now(), beforeApply: signal => this.beforeApply(signal), mutate: this.options.mutate,
      applied: (relative, entry, cached) => {
        this.markDirty(relative)
        const sequence = ++this.changeSequence
        this.syncPaths.set(relative, sequence)
        this.syncApplied.set(relative, { entry, cached, sequence })
      },
      progress: (phase, completedFiles, totalFiles, transferredBytes, totalBytes) => this.update({ phase, completedFiles, totalFiles, transferredBytes, totalBytes }) })
  }
  private async synchronize(engine: CloudSyncEngine, settings: StoredCloudSettings, root: string, signal: AbortSignal, preview: boolean, resolution?: CloudSyncResolutionInput): Promise<void> {
    await this.assertSafeRoot(root)
    this.update({ phase: 'scanning' })
    this.syncApplied.clear()
    let prepared: PreparedBackup | undefined
    let message = ''
    try {
      if (!preview) await engine.recover(signal)
      const changes = new Map(this.syncPaths), scanSequence = this.scanSequence, now = this.now()
      prepared = await prepareBackup(root, this.options.state, path.join(root, '.jot/cloud-staging'), signal, () => {},
        { previous: this.syncInventory, paths: [...changes.keys()], scan: !this.syncInventory || this.appliedSyncScanSequence !== scanSequence || now - this.syncInventory.scannedAt >= INVENTORY_RECONCILE_MS,
          verify: !this.syncInventory || now - this.syncInventory.verifiedAt >= INVENTORY_VERIFY_MS, now, databaseSession: this.databaseSession, contentOnly: true })
      this.syncPlan = preview ? await engine.preview(prepared, signal) : await engine.synchronize(prepared, signal, resolution)
      const files = new Map(prepared.inventory.files.map(file => [file.path, file])), directories = new Set(prepared.inventory.directories)
      for (const [relative, applied] of this.syncApplied) {
        files.delete(relative); directories.delete(relative)
        if (applied.cached) files.set(relative, applied.cached)
        else if (applied.entry.kind === 'directory') directories.add(relative)
        if (this.syncPaths.get(relative) === applied.sequence) {
          let unchanged = !applied.cached
          if (applied.cached) {
            try { unchanged = matchesFileStamp(await fs.lstat(path.join(root, relative)), applied.cached) } catch { unchanged = false }
          }
          if (unchanged) this.syncPaths.delete(relative)
        }
      }
      prepared.inventory.files = [...files.values()].sort((first, second) => first.path.localeCompare(second.path))
      prepared.inventory.directories = [...directories].sort()
      prepared.inventory.fingerprint = inventoryFingerprint(prepared.inventory.directories, prepared.inventory.files)
      await writeJson(path.join(this.syncDirectory(settings), 'inventory.json'), prepared.inventory)
      this.syncInventory = prepared.inventory; this.appliedSyncScanSequence = scanSequence
      for (const [relative, sequence] of changes) if (this.syncPaths.get(relative) === sequence) this.syncPaths.delete(relative)
      if (!this.syncPaths.size && this.appliedSyncScanSequence === this.scanSequence) this.pending = false
      this.lastSyncedAt = (await engine.baseline())?.lastSyncedAt
      this.runtime!.lastCheckedAt = this.iso()
      message = preview ? '同步预览已生成，尚未修改本地内容' : this.syncPlan.conflicts.length
        ? `同步完成，${this.syncPlan.conflicts.length} 项冲突已保留双方内容，请手动处理` : '文件级双向同步已完成'
    } catch (error) {
      if (error instanceof SyncConflictChanged && prepared) this.syncPlan = await engine.preview(prepared, signal).catch(() => this.syncPlan)
      throw error
    } finally {
      try { if (this.syncApplied.size) await this.options.changed?.([...this.syncApplied.keys()]) }
      finally { await prepared?.cleanup() }
    }
    this.update({ phase: 'done', message })
  }

  private async backup(store: CloudObjectStore, settings: StoredCloudSettings, root: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.update({ phase: 'scanning' })
    await this.assertSafeRoot(root)
    const changes = new Map(this.changedPaths), scanSequence = this.scanSequence, now = this.now()
    const verify = !this.inventory || now - this.inventory.verifiedAt >= BACKUP_VERIFY_MS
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
      const name = this.localName()
      if (repository) {
        const value = repository as { version?: number; vaultId?: string; name?: string }
        if (value.version !== 1 || value.vaultId !== settings.vaultId) throw new JotError('UNSUPPORTED_FORMAT', '远端库身份或协议不兼容')
        if (!value.name) await store.writeJson('repository.json', { ...value, name }, signal)
      } else await store.writeJson('repository.json', { version: 1, vaultId: settings.vaultId, name }, signal)
      if (!this.runtime!.backupMode) {
        try { await store.testConditionalWrites(signal); this.runtime!.backupMode = 'managed' }
        catch (error) {
          if (!(error instanceof CloudConditionalUnsupported)) throw error
          this.runtime!.backupMode = 'legacy'
        }
        this.runtime!.lastRetentionAt ??= this.now()
      }
      const history = new BackupHistory(store, settings.vaultId)
      const managed = this.runtime!.backupMode === 'managed'
      const [shared, objects] = await Promise.all([store.list('objects/', signal), managed ? store.list('backup/objects/', signal) : []])
      const known = new Map([...shared, ...objects].map(item => [item.key, item.size]))
      this.runtime!.lastCheckedAt = this.iso()
      const snapshot: CloudSnapshot = { version: 1, id: ulid(), vaultId: settings.vaultId, deviceId: settings.deviceId,
        createdAt: this.iso(), appVersion: this.options.appVersion ?? 'development', vaultFormatVersion: VAULT_FORMAT_VERSION,
        stateVersion: STATE_VERSION, fingerprint: prepared.fingerprint, directories: prepared.directories, files: prepared.files }
      if (snapshot.fingerprint === this.runtime?.fingerprint && this.runtime.snapshotKey
        && await history.confirmExisting(this.runtime.snapshotKey, snapshot, known, signal)) {
        await commitInventory()
        this.update({ phase: 'done', message: '已检查，内容没有变化' })
        return
      }
      const totalBytes = prepared.files.reduce((sum, file) => sum + file.size, 0)
      this.update({ phase: 'uploading', completedFiles: 0, totalFiles: prepared.files.length, totalBytes, transferredBytes: 0 })
      const key = await history.publish(snapshot, known, managed, async (file, objectKey, size, position) => {
        signal.throwIfAborted()
        const processed = position ? this.task!.transferredBytes : 0
        if (size !== undefined) {
          if (size !== file.size) throw new CloudRemoteError('远端内容对象大小不符，已停止备份', false)
        } else {
          await store.upload(objectKey, await prepared.stagedFile(file), file.size, file.sha256, signal, loaded => this.update({ transferredBytes: processed + loaded }))
          known.set(objectKey, file.size)
        }
        this.update({ completedFiles: position + 1, transferredBytes: processed + file.size })
      }, signal)
      await commitInventory()
      Object.assign(this.runtime!, { fingerprint: prepared.fingerprint, snapshotKey: key, lastCheckedAt: this.iso(), lastBackupAt: snapshot.createdAt })
      this.update({ phase: 'done', message: '增量备份已完成' })
    } finally { await prepared.cleanup() }
  }

  private async pruneBackups(store: CloudObjectStore, settings: StoredCloudSettings, signal: AbortSignal): Promise<void> {
    this.runtime!.lastRetentionAt = this.now()
    this.update({ phase: 'verifying', message: '正在检查过期备份' })
    const removed = await new BackupHistory(store, settings.vaultId).prune(settings.retentionDays, this.now(), settings.legacyRetention, signal)
    this.update({ phase: 'done', message: removed ? `已清理 ${removed} 个过期恢复点` : '备份保留检查完成' })
  }
  private async assertSafeRoot(root: string): Promise<void> {
    const [actualRoot, actualUserData] = await Promise.all([fs.realpath(root), fs.realpath(this.options.userDataDir)])
    const relativeUserData = path.relative(actualRoot, actualUserData)
    if (!relativeUserData || relativeUserData !== '..' && !relativeUserData.startsWith('..' + path.sep) && !path.isAbsolute(relativeUserData)) {
      throw new JotError('INVALID_INPUT', '当前笔记库包含应用用户配置目录，已停止云端操作以避免上传本机凭证；请选择独立的笔记库')
    }
  }

  async history(query: CloudHistoryQuery): Promise<CloudHistoryPage> {
    this.assertReady()
    const vaultId = query.vaultId ?? this.configuration.vaultId
    if (!cloudId.safeParse(vaultId).success) throw new JotError('INVALID_INPUT', '远端库标识无效')
    const controller = new AbortController(), store = this.store(this.configuration, vaultId)
    this.auxiliary.add(controller)
    try {
      const history = new BackupHistory(store, vaultId)
      const all = (await history.keys(controller.signal))
        .map(key => ({ key, id: path.posix.basename(key, '.json') })).filter(item => !query.before || item.id < query.before)
        .sort((first, second) => first.id > second.id ? -1 : first.id < second.id ? 1 : 0)
      const page = all.slice(0, 20), items: CloudBackupInfo[] = []
      for (const item of page) {
        const snapshot = await history.read(item.key, controller.signal)
        items.push({ key: item.key, vaultId, deviceId: snapshot.deviceId, createdAt: snapshot.createdAt, files: snapshot.files.length, bytes: snapshot.files.reduce((sum, file) => sum + file.size, 0), appVersion: snapshot.appVersion })
      }
      return { items, ...(all.length > page.length ? { before: page.at(-1)!.id } : {}) }
    } finally { this.auxiliary.delete(controller); store.close() }
  }

  async backupLibraries(): Promise<CloudBackupLibrary[]> {
    this.assertReady()
    const settings = this.configuration, controller = new AbortController(), store = this.store(settings)
    this.auxiliary.add(controller)
    try {
      const libraries: CloudBackupLibrary[] = []
      for (const vaultId of await store.listLibraries(controller.signal)) {
        if (!cloudId.safeParse(vaultId).success) continue
        const source = this.store(settings, vaultId)
        try {
          const history = new BackupHistory(source, vaultId)
          const keys = await history.keys(controller.signal)
          if (!keys.length) continue
          const latest = keys.reduce((first, second) => path.posix.basename(first) > path.posix.basename(second) ? first : second)
          const snapshot = await history.read(latest, controller.signal)
          const metadata = await source.readJson('repository.json', controller.signal) as { name?: unknown } | null
          const name = vaultId === settings.vaultId ? this.localName() : typeof metadata?.name === 'string' ? metadata.name.slice(0, 100) : undefined
          libraries.push({ vaultId, name, recentAt: snapshot.createdAt, files: snapshot.files.length, legacy: keys.some(key => key.startsWith('backups/')) })
        } finally { source.close() }
      }
      return libraries.sort((first, second) => second.recentAt.localeCompare(first.recentAt))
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
  async settle(): Promise<void> { while (this.active) await this.active }
  private async stopWork(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.watcher?.close(); this.watcher = null
    this.controller?.abort()
    for (const request of this.auxiliary) request.abort()
    await this.active
    await this.writes
    this.pending = false; this.retryDue = 0; this.backupRequested = false
  }
  async close(): Promise<void> {
    this.closing = true
    await this.stopWork()
    this.root = null; this.settings = null; this.runtime = null; this.task = null; this.retryCount = 0
    this.inventory = null; this.changedPaths.clear(); this.changeSequence = 0; this.scanSequence = 1; this.appliedScanSequence = 0
    this.syncInventory = null; this.syncPaths.clear(); this.appliedSyncScanSequence = 0; this.syncPlan = undefined; this.lastSyncedAt = undefined
    this.joinSelection = undefined
    this.retentionSelection = undefined
    this.joining = false
    this.syncApplied.clear()
  }
  get isRunning(): boolean { return cloudTaskRunning(this.task) }
}
