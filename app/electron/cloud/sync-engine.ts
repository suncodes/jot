import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ulid } from 'ulid'
import { z } from 'zod'
import type { CloudSyncEntry, CloudSyncManifest, CloudSyncPlan, CloudSyncResolutionInput, CloudSyncSpace } from '@shared/cloud'
import { JotError } from '@shared/result'
import { writeJson } from '../util/fs'
import { resolveInVault } from '../vault/paths'
import { processFiles } from './file-worker'
import { inventoryRootKey, type CachedCloudFile } from './inventory'
import { CloudConditionalConflict, CloudRemoteError, type CloudObjectStore } from './s3-store'
import { removeOwnedStage, type PreparedBackup } from './snapshot'
import { planSync, type SyncPlan } from './sync-plan'
import { isSyncPath, parseSyncManifest, sameSyncEntry, syncDigest, syncEntriesSchema, syncHeadSchema, syncManifestKey, syncPathKey, syncRepositorySchema, syncSpaceLabel } from './sync-schema'

const baselineSchema = z.object({ version: z.literal(1), root: z.string(), connection: z.string(), vaultId: z.string().uuid(),
  revisionId: z.string().uuid().nullable(), lastSyncedAt: z.string().datetime().optional(), entries: syncEntriesSchema }).strict()
type SyncBaseline = z.infer<typeof baselineSchema>
const actionSchema = z.object({ path: z.string().refine(isSyncPath), expected: syncEntriesSchema.max(1), target: syncEntriesSchema.max(1), done: z.boolean(), removing: z.boolean() }).strict()
const groupSchema = z.object({ path: z.string().refine(isSyncPath), targets: syncEntriesSchema, writable: z.boolean(), actions: z.array(actionSchema).max(100000),
  trash: z.string().regex(/^\.jot\/trash\/\d{4}\/\d{2}\/[0-9A-HJKMNP-TV-Z]{26}$/), protected: z.boolean() }).strict()
const journalSchema = z.object({ version: z.literal(1), root: z.string(), connection: z.string(), vaultId: z.string().uuid(),
  revisionId: z.string().uuid().nullable(), committed: z.boolean(), stage: z.string().regex(/^restore-[A-Za-z0-9]+$/).optional(), groups: z.array(groupSchema).max(100000) }).strict()
type SyncJournal = z.infer<typeof journalSchema>
type ApplyGroup = SyncJournal['groups'][number]

export interface SyncEngineOptions {
  root: string
  directory: string
  connection: string
  vaultId: string
  deviceId: string
  name?: string
  store: CloudObjectStore
  beforeApply?: (signal: AbortSignal) => Promise<() => void>
  mutate?: (operation: () => Promise<void>) => Promise<void>
  applied?: (relative: string, entry: CloudSyncEntry, cached?: CachedCloudFile) => void
  progress?: (phase: 'uploading' | 'downloading' | 'verifying', completed: number, total: number, bytes: number, totalBytes: number) => void
  now?: () => number
}

export class CloudSyncEngine {
  constructor(private readonly options: SyncEngineOptions) {}
  private get identity() { return { root: inventoryRootKey(this.options.root), connection: this.options.connection, vaultId: this.options.vaultId } }
  private get baselineFile() { return path.join(this.options.directory, 'baseline.json') }
  private get journalFile() { return path.join(this.options.directory, 'pending.json') }
  private async readLocal(file: string): Promise<unknown | null> {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) as unknown }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new JotError('IO_ERROR', '本机同步记录损坏，请保留记录后检查：' + file) }
  }
  private matchesIdentity(value: { root: string; connection: string; vaultId: string }): boolean {
    return value.root === this.identity.root && value.connection === this.identity.connection && value.vaultId === this.identity.vaultId
  }
  async baseline(): Promise<SyncBaseline | null> {
    const value = await this.readLocal(this.baselineFile)
    if (value === null) return null
    const parsed = baselineSchema.safeParse(value)
    if (!parsed.success || !this.matchesIdentity(parsed.data)) throw new JotError('CONFLICT', '本机同步基线与当前库不一致，请检查同步关联')
    return parsed.data
  }
  async adopt(manifest: CloudSyncManifest, syncedAt: string): Promise<void> {
    await writeJson(this.baselineFile, { version: 1, ...this.identity, revisionId: manifest.revisionId,
      entries: manifest.entries, lastSyncedAt: syncedAt } satisfies SyncBaseline)
  }
  async inspect(signal: AbortSignal): Promise<CloudSyncSpace | null> {
    const value = await this.options.store.readJson('sync/repository.json', signal)
    if (value === null) return null
    const parsed = syncRepositorySchema.safeParse(value)
    if (!parsed.success || parsed.data.vaultId !== this.options.vaultId) throw new JotError('UNSUPPORTED_FORMAT', '云端同步数据格式或笔记库身份不兼容')
    return { vaultId: parsed.data.vaultId, name: syncSpaceLabel(parsed.data.vaultId, parsed.data.name), createdAt: parsed.data.createdAt }
  }
  async connect(create: boolean, signal: AbortSignal, name?: string): Promise<CloudSyncSpace> {
    await this.options.store.testConditionalWrites(signal)
    return this.ensureRepository(create, signal, name)
  }
  private async ensureRepository(create: boolean, signal: AbortSignal, name?: string): Promise<CloudSyncSpace> {
    const existing = await this.options.store.readJson('sync/repository.json', signal)
    if (existing === null && create) {
      try { await this.options.store.writeConditionalJson('sync/repository.json', { version: 1, vaultId: this.options.vaultId,
        ...(name ? { name, createdAt: new Date(this.options.now?.() ?? Date.now()).toISOString() } : {}) }, null, signal) }
      catch (error) { if (!(error instanceof CloudConditionalConflict)) throw error }
    }
    const parsed = syncRepositorySchema.safeParse(existing ?? await this.options.store.readJson('sync/repository.json', signal))
    if (!parsed.success || parsed.data.vaultId !== this.options.vaultId) throw new JotError('NOT_FOUND', '没有找到兼容的远端同步库，请核对库标识、Bucket 与 Prefix')
    return { vaultId: parsed.data.vaultId, name: syncSpaceLabel(parsed.data.vaultId, parsed.data.name), createdAt: parsed.data.createdAt }
  }
  async remote(signal: AbortSignal, cache = true): Promise<{ manifest: CloudSyncManifest | null; etag: string | null }> {
    const head = await this.options.store.readVersionedJson('sync/head.json', signal)
    if (!head) return { manifest: null, etag: null }
    const parsed = syncHeadSchema.safeParse(head.value)
    if (!parsed.success || parsed.data.vaultId !== this.options.vaultId || !head.etag) throw new JotError('UNSUPPORTED_FORMAT', '远端同步 head 格式、库身份或 ETag 无效')
    const cacheFile = cache ? path.join(this.options.directory, 'remote-manifest.json') : undefined
    let value: unknown
    if (cacheFile) try {
      const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as unknown
      if (syncDigest(cached) === parsed.data.manifestSha256) value = cached
    } catch { value = undefined }
    if (!value) {
      value = await this.options.store.readJson(syncManifestKey(parsed.data.revisionId), signal)
      if (cacheFile && value && syncDigest(value) === parsed.data.manifestSha256) {
        parseSyncManifest(value, this.options.vaultId, parsed.data.revisionId)
        await writeJson(cacheFile, value)
      }
    }
    if (!value || syncDigest(value) !== parsed.data.manifestSha256) throw new JotError('IO_ERROR', '远端同步清单缺失或哈希不符，已停止同步')
    return { manifest: parseSyncManifest(value, this.options.vaultId, parsed.data.revisionId), etag: head.etag }
  }
  private entries(prepared: PreparedBackup): CloudSyncEntry[] {
    return [...prepared.directories.filter(isSyncPath).map(name => ({ path: name, kind: 'directory' as const })),
      ...prepared.files.filter(file => isSyncPath(file.path)).map(file => ({ ...file, kind: 'file' as const }))].sort((first, second) => first.path.localeCompare(second.path))
  }
  async preview(prepared: PreparedBackup, signal: AbortSignal): Promise<CloudSyncPlan> {
    const remote = await this.remote(signal), baseline = await this.baseline()
    return this.view(planSync(this.entries(prepared), remote.manifest?.entries ?? [], baseline?.entries ?? null, remote.manifest?.revisionId ?? null))
  }
  private view(plan: SyncPlan): CloudSyncPlan {
    const { groups: _groups, merged: _merged, ...view } = plan
    return view
  }
  private async published(journal: SyncJournal, signal: AbortSignal): Promise<boolean> {
    if (journal.committed) return true
    const remote = await this.remote(signal)
    let manifest = remote.manifest
    const visited = new Set<string>()
    for (let count = 0; manifest && count < 1000; count++) {
      if (manifest.revisionId === journal.revisionId) return true
      if (!manifest.parentRevisionId) return false
      if (visited.has(manifest.revisionId)) throw new JotError('IO_ERROR', '远端同步版本链含循环，未应用恢复记录')
      visited.add(manifest.revisionId)
      const revisionId = manifest.parentRevisionId
      manifest = parseSyncManifest(await this.options.store.readJson(syncManifestKey(revisionId), signal), this.options.vaultId, revisionId)
    }
    if (manifest) throw new JotError('CONFLICT', '同步中断后远端版本变化过多，请先检查恢复记录')
    return false
  }
  async recover(signal: AbortSignal): Promise<void> {
    const value = await this.readLocal(this.journalFile)
    if (value === null) return
    const parsed = journalSchema.safeParse(value)
    if (!parsed.success || !this.matchesIdentity(parsed.data)) throw new JotError('IO_ERROR', '本机同步恢复记录无效，未覆盖任何文件')
    const journal = parsed.data
    if (!await this.published(journal, signal)) { await writeJson(this.journalFile, null); return }
    journal.committed = true
    await writeJson(this.journalFile, journal)
    await this.apply(journal, signal)
  }
  private journal(plan: SyncPlan, revisionId: string | null, committed: boolean): SyncJournal {
    const merged = new Map(plan.merged.map(entry => [syncPathKey(entry.path), entry]))
    const now = new Date(this.options.now?.() ?? Date.now()).toISOString()
    const groups = plan.groups.filter(group => group.direction !== 'conflict').map(group => {
      const expected = new Map(group.local.map(entry => [syncPathKey(entry.path), entry]))
      const keys = new Set([...group.local, ...group.remote].map(entry => syncPathKey(entry.path)))
      const targets = [...keys].map(key => merged.get(key) ?? { path: expected.get(key)!.path, kind: 'deleted' as const })
      const actions = targets.map(target => ({ path: target.path, expected: expected.has(syncPathKey(target.path)) ? [expected.get(syncPathKey(target.path))!] : [],
        target: [target], done: sameSyncEntry(expected.get(syncPathKey(target.path)), target), removing: false }))
      return { path: group.path, targets, writable: group.direction === 'remote', actions,
        trash: `.jot/trash/${now.slice(0, 4)}/${now.slice(5, 7)}/${ulid()}`, protected: false }
    })
    return { version: 1, ...this.identity, revisionId, committed, groups }
  }
  async synchronize(prepared: PreparedBackup, signal: AbortSignal, resolution?: CloudSyncResolutionInput): Promise<CloudSyncPlan> {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted()
      const remote = await this.remote(signal), baseline = await this.baseline()
      const plan = planSync(this.entries(prepared), remote.manifest?.entries ?? [], baseline?.entries ?? null,
        remote.manifest?.revisionId ?? null, resolution, this.options.deviceId.slice(0, 8) + '-' + randomUUID().slice(0, 8))
      const changed = syncDigest(plan.merged) !== syncDigest(remote.manifest?.entries ?? [])
      const revisionId = changed ? randomUUID() : remote.manifest?.revisionId ?? null
      const journal = this.journal(plan, revisionId, !changed)
      if (changed) {
        if (!remote.manifest && baseline) await this.ensureRepository(true, signal, this.options.name)
        const available = new Map(prepared.files.map(file => [syncPathKey(file.path), file]))
        const remoteHashes = new Set(remote.manifest?.entries.flatMap(entry => entry.kind === 'file' ? [entry.sha256] : []) ?? [])
        const files = plan.groups.filter(group => group.direction === 'local').flatMap(group => group.local)
          .filter((entry): entry is Extract<CloudSyncEntry, { kind: 'file' }> => entry.kind === 'file' && !remoteHashes.has(entry.sha256))
        let completed = 0, transferred = 0
        const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
        for (const file of files) {
          signal.throwIfAborted()
          if (!await this.options.store.hasFile('objects/' + file.sha256, file.size, file.sha256, signal)) {
            const local = available.get(syncPathKey(file.path))
            if (!local || local.sha256 !== file.sha256) throw new CloudRemoteError('远端同步引用的内容对象缺失，已停止发布', false)
            await this.options.store.upload('objects/' + file.sha256, await prepared.stagedFile(local), file.size, file.sha256, signal,
              loaded => this.options.progress?.('uploading', completed, files.length, transferred + loaded, totalBytes))
          }
          transferred += file.size
          this.options.progress?.('uploading', ++completed, files.length, transferred, totalBytes)
        }
        const manifest: CloudSyncManifest = { version: 1, revisionId: revisionId!, parentRevisionId: remote.manifest?.revisionId ?? null,
          vaultId: this.options.vaultId, deviceId: this.options.deviceId, createdAt: new Date(this.options.now?.() ?? Date.now()).toISOString(), entries: plan.merged }
        parseSyncManifest(manifest, this.options.vaultId, manifest.revisionId)
        await this.options.store.writeConditionalJson(syncManifestKey(manifest.revisionId), manifest, null, signal)
        await writeJson(this.journalFile, journal)
        try { await this.options.store.writeConditionalJson('sync/head.json', { version: 1, vaultId: this.options.vaultId, revisionId: manifest.revisionId, manifestSha256: syncDigest(manifest) }, remote.etag, signal) }
        catch (error) {
          if (error instanceof CloudConditionalConflict) { await writeJson(this.journalFile, null); continue }
          throw error
        }
        journal.committed = true
      }
      await writeJson(this.journalFile, journal)
      await this.apply(journal, signal)
      return this.view(plan)
    }
    throw new CloudConditionalConflict()
  }
  private async actual(relative: string, signal: AbortSignal): Promise<CloudSyncEntry | undefined> {
    const absolute = resolveInVault(this.options.root, relative)
    for (const [index] of relative.split('/').entries()) {
      const ancestor = relative.split('/').slice(0, index + 1).join('/')
      const info = await fs.lstat(resolveInVault(this.options.root, ancestor)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
      if (info?.isSymbolicLink()) throw new JotError('PATH_OUTSIDE_VAULT', '同步目标包含链接：' + ancestor)
    }
    const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
    if (!info) return undefined
    if (info.isDirectory()) return { path: relative, kind: 'directory' }
    const [file] = await processFiles([{ path: relative, source: absolute, root: this.options.root }], signal)
    return { path: relative, kind: 'file', sha256: file!.sha256, size: file!.size, mtimeMs: file!.mtimeMs }
  }
  private async protect(group: ApplyGroup, signal: AbortSignal): Promise<void> {
    if (group.protected) return
    const files = group.actions.flatMap(action => action.expected.filter((entry): entry is Extract<CloudSyncEntry, { kind: 'file' }> => entry.kind === 'file'))
    if (files.length) {
      const directory = resolveInVault(this.options.root, group.trash)
      await fs.mkdir(directory, { recursive: true })
      const entries = files.map((file, index) => ({ originalPath: file.path, storedName: index + '-' + path.posix.basename(file.path) }))
      for (const [index, file] of files.entries()) {
        signal.throwIfAborted()
        const target = path.join(directory, entries[index]!.storedName)
        try { await fs.copyFile(resolveInVault(this.options.root, file.path), target, constants.COPYFILE_EXCL) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        const [checked] = await processFiles([{ path: file.path, source: target, root: directory }], signal)
        if (checked!.sha256 !== file.sha256) throw new JotError('CONFLICT', '同步回收保护期间文件发生变化：' + file.path)
      }
      await writeJson(path.join(directory, 'meta.json'), { originalPath: files.find(file => !file.path.endsWith('.meta.yaml'))?.path ?? files[0]!.path,
        deletedAt: new Date(this.options.now?.() ?? Date.now()).toISOString(), entries })
    }
    group.protected = true
  }
  private async apply(journal: SyncJournal, signal: AbortSignal): Promise<void> {
    const temporaryRoot = resolveInVault(this.options.root, '.jot/cloud-staging')
    await fs.mkdir(temporaryRoot, { recursive: true })
    if (journal.stage) await removeOwnedStage(path.join(temporaryRoot, journal.stage), temporaryRoot)
    const stage = await fs.mkdtemp(path.join(temporaryRoot, 'restore-'))
    let release: (() => void) | undefined
    try {
      journal.stage = path.basename(stage)
      await writeJson(this.journalFile, journal)
      const downloads = new Map<string, string>(), writable = journal.groups.filter(group => group.writable)
      const files = writable.flatMap(group => group.actions.filter(action => !action.done).flatMap(action => action.target.filter((entry): entry is Extract<CloudSyncEntry, { kind: 'file' }> => entry.kind === 'file')))
      let downloaded = 0, completed = 0
      const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
      for (const file of files) {
        signal.throwIfAborted()
        const target = path.join(stage, String(downloads.size))
        await this.options.store.download('objects/' + file.sha256, target, file.size, signal, loaded => this.options.progress?.('downloading', completed, files.length, downloaded + loaded, totalBytes))
        const [checked] = await processFiles([{ path: file.path, source: target, root: stage }], signal)
        if (checked!.sha256 !== file.sha256) throw new JotError('IO_ERROR', '同步下载 SHA-256 校验失败：' + file.path)
        downloads.set(syncPathKey(file.path), target)
        downloaded += file.size; this.options.progress?.('downloading', ++completed, files.length, downloaded, totalBytes)
      }
      if (writable.some(group => group.actions.some(action => !action.done))) release = await this.options.beforeApply?.(signal)
      const rejected = new Set<ApplyGroup>()
      const execute = async () => {
        for (const group of writable) {
          for (const action of group.actions) {
            const current = await this.actual(action.path, signal), desired = action.target[0]
            if (sameSyncEntry(current, desired)) { action.done = true; continue }
            if (action.done) { rejected.add(group); continue }
            if (!sameSyncEntry(current, action.expected[0]) && !(action.removing && !current && group.protected)) rejected.add(group)
          }
        }
        for (const group of [...rejected]) if (group.actions.some(action => [...action.expected, ...action.target].some(entry => entry.kind === 'directory'))) {
          for (const child of writable) if (syncPathKey(child.path).startsWith(syncPathKey(group.path) + '/')) rejected.add(child)
        }
        for (const group of writable) if (!rejected.has(group) && group.actions.some(action => !action.done)) {
          try { await this.protect(group, signal) }
          catch (error) { if (error instanceof JotError && error.code === 'CONFLICT') { rejected.add(group); continue }; throw error }
          await writeJson(this.journalFile, journal)
        }
        const actions = writable.filter(group => !rejected.has(group)).flatMap(group => group.actions.filter(action => !action.done).map(action => ({ group, action })))
        for (const { group, action } of [...actions].sort((first, second) => second.action.path.length - first.action.path.length)) {
          const expected = action.expected[0], target = action.target[0]
          if (!expected || expected.kind === 'deleted' || target?.kind === expected.kind) continue
          signal.throwIfAborted()
          const current = await this.actual(action.path, signal)
          if (sameSyncEntry(current, target)) { action.done = true; continue }
          if (!sameSyncEntry(current, expected) && !(action.removing && !current && group.protected)) { rejected.add(group); continue }
          action.removing = true; await writeJson(this.journalFile, journal)
          if (current) {
            if (current.kind === 'directory') {
              try { await fs.rmdir(resolveInVault(this.options.root, action.path)) }
              catch (error) { if (['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) { rejected.add(group); continue }; throw error }
            }
            else await fs.unlink(resolveInVault(this.options.root, action.path))
            this.options.applied?.(action.path, { path: action.path, kind: 'deleted' })
          }
          if (target?.kind === 'deleted' || !target) action.done = true
          await writeJson(this.journalFile, journal)
        }
        for (const { group, action } of actions.sort((first, second) => first.action.path.length - second.action.path.length)) {
          if (rejected.has(group) || action.done) continue
          signal.throwIfAborted()
          const target = action.target[0], current = await this.actual(action.path, signal)
          if (sameSyncEntry(current, target)) { action.done = true; continue }
          const expected = action.removing ? undefined : action.expected[0]
          if (!sameSyncEntry(current, expected)) { rejected.add(group); continue }
          const absolute = resolveInVault(this.options.root, action.path)
          if (target?.kind === 'directory') await fs.mkdir(absolute)
          else if (target?.kind === 'file') {
            await fs.mkdir(path.dirname(absolute), { recursive: true })
            const download = downloads.get(syncPathKey(action.path))!
            if (!current) { await fs.link(download, absolute); await fs.unlink(download) }
            else await fs.rename(download, absolute)
            await fs.utimes(absolute, new Date(), new Date(target.mtimeMs))
          }
          action.done = true
          const info = await fs.lstat(absolute)
          this.options.applied?.(action.path, target!, target?.kind === 'file' ? { path: target.path, sha256: target.sha256, size: target.size,
            mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev } : undefined)
          await writeJson(this.journalFile, journal)
        }
        const baseline = await this.baseline(), entries = new Map(baseline?.entries.map(entry => [syncPathKey(entry.path), entry]) ?? [])
        for (const group of journal.groups) if (!group.writable || !rejected.has(group) && group.actions.every(action => action.done)) {
          for (const entry of group.targets) entries.set(syncPathKey(entry.path), entry)
        }
        await writeJson(this.baselineFile, { version: 1, ...this.identity, revisionId: journal.revisionId,
          entries: [...entries.values()].sort((first, second) => first.path.localeCompare(second.path)), lastSyncedAt: new Date(this.options.now?.() ?? Date.now()).toISOString() } satisfies SyncBaseline)
        await writeJson(this.journalFile, null)
        if (rejected.size) throw new JotError('CONFLICT', '落盘前发现新的本地修改，已保留内容；请重新预览并处理冲突')
      }
      if (this.options.mutate) await this.options.mutate(execute)
      else await execute()
    } finally { release?.(); await removeOwnedStage(stage, temporaryRoot) }
  }
}
