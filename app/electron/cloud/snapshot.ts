import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import type { CloudFile, CloudSnapshot } from '@shared/cloud'
import { JotError } from '@shared/result'
import type { StateStore } from '../state/state'
import { STATE_VERSION } from '../state/state'
import { atomicTemporaryTarget, writeJson } from '../util/fs'
import { VAULT_FORMAT_VERSION, resolveInVault } from '../vault/paths'
import { processFiles, type FileWork } from './file-worker'
import { validCloudPath } from './schema'
import type { CloudObjectStore } from './s3-store'
import { databaseRevision, inventoryFingerprint, inventoryPathKey, inventoryRootKey, matchesDatabaseRevision, matchesFileStamp, type BackupInventory } from './inventory'
import { isSyncPath } from './sync-schema'
import { backupObjectKey } from './backup-history'

export const excludedCloudPath = (relative: string): boolean => {
  const name = relative.toLowerCase()
  return /^\.jot\/(?:index|state)\.db(?:-(?:wal|shm))?$/.test(name)
    || name === '.jot/cloud-staging' || name.startsWith('.jot/cloud-staging/') || !!atomicTemporaryTarget(relative)
}

export interface BackupCheck {
  previous: BackupInventory | null
  paths: string[]
  scan: boolean
  verify: boolean
  now: number
  databaseSession: string
  contentOnly?: boolean
}
export interface PreparedBackup {
  files: CloudFile[]
  directories: string[]
  fingerprint: string
  inventory: BackupInventory
  stagedFile: (file: CloudFile) => Promise<string>
  cleanup: () => Promise<void>
}
export class CloudCleanupError extends JotError {
  constructor(directory: string) { super('IO_ERROR', '暂存目录未能清理，请关闭占用它的程序后重试：' + directory) }
}
export async function removeOwnedStage(directory: string, parent: string): Promise<void> {
  const absolute = path.resolve(directory)
  if (path.dirname(absolute) !== path.resolve(parent) || !/^(?:backup|restore)-[A-Za-z0-9]+$/.test(path.basename(absolute))) throw new JotError('PATH_OUTSIDE_VAULT', '暂存目录归属校验失败')
  const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
  if (!info) return
  if (!info.isDirectory() || info.isSymbolicLink()) throw new JotError('PATH_OUTSIDE_VAULT', '暂存目录已被替换，未执行清理')
  try { await fs.rm(absolute, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
  catch { throw new CloudCleanupError(absolute) }
  if (await fs.lstat(absolute).catch(() => null)) throw new CloudCleanupError(absolute)
}

export async function prepareBackup(root: string, state: StateStore, temporaryRoot: string, signal: AbortSignal, progress: (file: CloudFile, count: number) => void, check: BackupCheck): Promise<PreparedBackup> {
  await fs.mkdir(temporaryRoot, { recursive: true })
  const stage = await fs.mkdtemp(path.join(temporaryRoot, 'backup-'))
  const cleanup = () => removeOwnedStage(stage, temporaryRoot)
  try {
    const previous = check.previous?.root === inventoryRootKey(root) ? check.previous : null
    const oldFiles = new Map(previous?.files.map(file => [inventoryPathKey(file.path), file]) ?? [])
    const scanAll = !previous || check.scan || check.verify
    const cachedFiles = new Map(scanAll ? [] : oldFiles)
    const directoryMap = new Map(scanAll ? [] : previous?.directories.map(name => [inventoryPathKey(name), name]) ?? [])
    const work: FileWork[] = [], stagedFiles = new Map<string, string>(), forcedPaths = new Set(check.paths.map(inventoryPathKey))
    const remove = (relative: string): void => {
      const key = inventoryPathKey(relative)
      for (const name of cachedFiles.keys()) if (name === key || name.startsWith(key + '/')) cachedFiles.delete(name)
      for (const name of directoryMap.keys()) if (name === key || name.startsWith(key + '/')) directoryMap.delete(name)
    }
    async function inspect(relative: string): Promise<void> {
      signal.throwIfAborted()
      if (relative && (excludedCloudPath(relative) || check.contentOnly && !isSyncPath(relative))) return
      if (relative && !validCloudPath(relative)) throw new JotError('INVALID_INPUT', '文件路径不支持云备份：' + relative)
      const absolute = resolveInVault(root, relative)
      const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
      if (!info) return
      if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory()) throw new JotError('INVALID_INPUT', '请先处理库内链接或特殊文件：' + relative)
      if (info.isDirectory()) {
        if (relative) directoryMap.set(inventoryPathKey(relative), relative)
        for (const entry of await fs.readdir(absolute)) await inspect(relative ? relative + '/' + entry : entry)
      } else {
        const key = inventoryPathKey(relative), cached = oldFiles.get(key)
        if (cached && !check.verify && !forcedPaths.has(key) && matchesFileStamp(info, cached)) cachedFiles.set(key, { ...cached, path: relative })
        else work.push({ path: relative, source: absolute, root, target: path.join(stage, String(work.length)) })
      }
      if (cachedFiles.size + directoryMap.size + work.length > 100000) throw new JotError('INVALID_INPUT', '文件和目录数量超过首版备份上限（100,000）')
    }
    if (scanAll) await inspect('')
    else {
      const paths = [...new Set(check.paths.filter(name => !excludedCloudPath(name)))].sort()
      const selected: string[] = []
      for (const relative of paths) {
        const key = inventoryPathKey(relative)
        if (selected.some(parent => key.startsWith(parent + '/'))) continue
        selected.push(key)
        remove(relative)
        const parts = relative.split('/')
        let missingParent = false
        for (let index = 1; index < parts.length; index++) {
          const parent = parts.slice(0, index).join('/'), info = await fs.lstat(resolveInVault(root, parent)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
          if (!info) { remove(parent); missingParent = true; break }
          if (!info.isDirectory() || info.isSymbolicLink()) throw new JotError('INVALID_INPUT', '备份路径的父目录包含链接或已被替换：' + parent)
          directoryMap.set(inventoryPathKey(parent), parent)
        }
        if (missingParent) continue
        await inspect(relative)
      }
    }
    signal.throwIfAborted()
    const revision = databaseRevision(state, check.databaseSession), oldDatabase = oldFiles.get('.jot/state.db')
    if (!check.contentOnly && oldDatabase && previous && !check.verify && matchesDatabaseRevision(revision, previous.database)) cachedFiles.set('.jot/state.db', oldDatabase)
    else if (!check.contentOnly) {
      const database = path.join(stage, 'state.db')
      await state.raw.backup(database, { progress: () => { signal.throwIfAborted(); return 128 } })
      work.push({ path: '.jot/state.db', source: database, root: stage })
    }
    for (const file of await processFiles(work, signal, file => progress(file, work.length))) cachedFiles.set(inventoryPathKey(file.path), file)
    for (const item of work) stagedFiles.set(item.path, item.target ?? item.source)
    const order = (first: string, second: string) => first < second ? -1 : first > second ? 1 : 0
    const cached = [...cachedFiles.values()].sort((first, second) => order(first.path, second.path))
    const files = cached.map(({ path: name, sha256, size, mtimeMs }) => ({ path: name, sha256, size, mtimeMs }))
    const directories = [...directoryMap.values()].sort(order)
    if (files.length + directories.length > 100000) throw new JotError('INVALID_INPUT', '文件和目录数量超过首版备份上限（100,000）')
    const fingerprint = inventoryFingerprint(directories, files)
    const inventory: BackupInventory = { version: 1, root: inventoryRootKey(root), scannedAt: scanAll ? check.now : previous!.scannedAt,
      verifiedAt: !previous || check.verify ? check.now : previous.verifiedAt, fingerprint, directories, files: cached, database: revision }
    const stagedFile = async (file: CloudFile): Promise<string> => {
      const ready = stagedFiles.get(file.path)
      if (ready) return ready
      const target = path.join(stage, 'missing-' + stagedFiles.size)
      if (file.path === '.jot/state.db') {
        await state.raw.backup(target, { progress: () => { signal.throwIfAborted(); return 128 } })
        const [actual] = await processFiles([{ path: file.path, source: target, root: stage }], signal)
        if (actual!.sha256 !== file.sha256) throw new JotError('CONFLICT', '远端对象补传期间应用状态发生变化，请重新备份')
      } else {
        const [actual] = await processFiles([{ path: file.path, source: resolveInVault(root, file.path), root, target }], signal)
        if (actual!.sha256 !== file.sha256 || actual!.size !== file.size) throw new JotError('CONFLICT', '远端对象补传期间文件发生变化，请重新备份：' + file.path)
      }
      stagedFiles.set(file.path, target)
      return target
    }
    return { files, directories, fingerprint, inventory, stagedFile, cleanup }
  } catch (error) { await cleanup(); throw error }
}

function contains(parent: string, target: string): boolean {
  const relative = path.relative(parent, target)
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export async function downloadCloudFiles(files: CloudFile[], directories: string[], root: string, store: CloudObjectStore, signal: AbortSignal,
  progress: (phase: 'downloading' | 'verifying', file?: CloudFile, loaded?: number) => void, objectKey = (file: CloudFile) => 'objects/' + file.sha256) {
  for (const name of directories) {
    signal.throwIfAborted()
    await fs.mkdir(resolveInVault(root, name), { recursive: true })
  }
  for (const file of files) {
    signal.throwIfAborted()
    const target = resolveInVault(root, file.path)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await store.download(objectKey(file), target, file.size, signal, loaded => progress('downloading', file, loaded))
    progress('downloading', file)
  }
  progress('verifying')
  const checked = await processFiles(files.map(file => ({ path: file.path, source: resolveInVault(root, file.path), root })), signal)
  for (const [index, file] of checked.entries()) {
    if (file.sha256 !== files[index]!.sha256 || file.size !== files[index]!.size) throw new JotError('IO_ERROR', '下载文件校验失败：' + file.path)
  }
  return checked
}

export async function restoreBackup(snapshot: CloudSnapshot, store: CloudObjectStore, selection: string, currentRoot: string, signal: AbortSignal, progress: (phase: 'downloading' | 'verifying', file?: CloudFile, loaded?: number) => void): Promise<string> {
  if (!path.isAbsolute(selection)) throw new JotError('INVALID_INPUT', '恢复目录必须是完整路径')
  const selected = path.resolve(selection), selectedInfo = await fs.lstat(selected)
  if (!selectedInfo.isDirectory() || selectedInfo.isSymbolicLink()) throw new JotError('INVALID_INPUT', '请选择普通空目录')
  const [destination, source] = await Promise.all([fs.realpath(selected), fs.realpath(currentRoot)])
  if (contains(source, destination) || contains(destination, source)) throw new JotError('INVALID_INPUT', '恢复目录不能与当前库相同或互相包含')
  if ((await fs.readdir(destination)).length) throw new JotError('CONFLICT', '恢复需要空目录，已有文件不会被覆盖')
  const total = snapshot.files.reduce((sum, file) => sum + BigInt(file.size), 0n), space = await fs.statfs(destination, { bigint: true })
  if (total + BigInt(16 * 1024 * 1024) > space.bavail * space.bsize) throw new JotError('IO_ERROR', '恢复目录的磁盘空间不足')
  const parent = path.dirname(destination), stage = await fs.mkdtemp(path.join(parent, 'restore-')), vault = path.join(stage, 'vault')
  try {
    await fs.mkdir(vault)
    for (const file of snapshot.files) {
      if (excludedCloudPath(file.path) && file.path.toLowerCase() !== '.jot/state.db') throw new JotError('INVALID_INPUT', '备份清单含不允许恢复的运行文件')
    }
    await downloadCloudFiles(snapshot.files, snapshot.directories, vault, store, signal, progress, file => backupObjectKey(snapshot, file))
    const configFile = path.join(vault, '.jot/config.json')
    const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as { version?: number; vaultId?: string }
    if (config.version !== VAULT_FORMAT_VERSION) throw new JotError('UNSUPPORTED_FORMAT', '恢复库的存储格式不兼容')
    await writeJson(configFile, { ...config, vaultId: randomUUID() })
    const db = new Database(path.join(vault, '.jot/state.db'), { fileMustExist: true })
    try {
      if (db.pragma('user_version', { simple: true }) !== STATE_VERSION || db.pragma('quick_check', { simple: true }) !== 'ok') throw new JotError('UNSUPPORTED_FORMAT', '恢复的应用状态不兼容或已损坏')
      db.prepare("UPDATE jobs SET state='failed', error='从云端恢复，任务已暂停；可在任务列表中手动重试' WHERE state IN ('queued','running','waiting-model')").run()
      db.pragma('wal_checkpoint(TRUNCATE)')
    } finally { db.close() }
    for (const file of snapshot.files) if (file.path !== '.jot/config.json' && file.path !== '.jot/state.db') await fs.utimes(resolveInVault(vault, file.path), new Date(), new Date(file.mtimeMs))
    signal.throwIfAborted()
    const finalInfo = await fs.lstat(selected)
    if (finalInfo.isSymbolicLink() || finalInfo.ino !== selectedInfo.ino || finalInfo.dev !== selectedInfo.dev || await fs.realpath(selected) !== destination || (await fs.readdir(destination)).length) throw new JotError('CONFLICT', '目标目录在恢复期间发生变化，请重新选择空目录')
    await fs.rmdir(destination)
    try { await fs.rename(vault, destination) }
    catch (error) { await fs.mkdir(destination).catch(() => {}); throw error }
    return destination
  } finally { await removeOwnedStage(stage, parent) }
}
