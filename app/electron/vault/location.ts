import fs from 'node:fs/promises'
import path from 'node:path'
import { JotError } from '@shared/result'
import type { VaultLocation } from '@shared/types'
import { DIRS, VAULT_FORMAT_VERSION } from './paths'
import { readJson } from '../util/fs'

function contains(parent: string, directory: string): boolean {
  const relative = path.relative(parent, directory)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export async function inspectVaultLocation(source: string, selection: string): Promise<VaultLocation> {
  if (!path.isAbsolute(selection)) throw new JotError('INVALID_INPUT', '请选择完整目录路径')
  const directory = path.resolve(selection)
  const info = await fs.lstat(directory)
  if (!info.isDirectory()) throw new JotError('INVALID_INPUT', '请选择普通文件夹')
  const [current, target] = await Promise.all([fs.realpath(source), fs.realpath(directory)])
  if (contains(current, target) || contains(target, current)) {
    throw new JotError('INVALID_INPUT', '目标目录须与当前库分开，不能是同一目录或互相包含')
  }
  if (!(await fs.readdir(target)).length) return { path: target, kind: 'empty' }

  const metadata = path.join(target, DIRS.meta)
  const config = path.join(metadata, 'config.json')
  if (!(await fs.lstat(metadata).catch(() => null))?.isDirectory() || !(await fs.lstat(config).catch(() => null))?.isFile()) {
    throw new JotError('INVALID_INPUT', '请选择空目录或已有的 Jot 笔记库')
  }
  const saved = await readJson<{ version?: number } | null>(config, null)
  if (saved?.version !== VAULT_FORMAT_VERSION) throw new JotError('INVALID_INPUT', '目标库格式与当前版本不兼容')
  return { path: target, kind: 'existing' }
}

interface Entry { path: string; size: number | null; modified: number }

async function inventory(root: string, relative = '', entries: Entry[] = []): Promise<Entry[]> {
  const directory = path.join(root, relative)
  for (const name of (await fs.readdir(directory)).sort()) {
    const item = path.join(relative, name)
    const info = await fs.lstat(path.join(root, item))
    if (info.isDirectory()) {
      entries.push({ path: item, size: null, modified: info.mtimeMs })
      await inventory(root, item, entries)
    } else if (info.isFile()) {
      entries.push({ path: item, size: info.size, modified: info.mtimeMs })
    } else {
      throw new JotError('INVALID_INPUT', '迁移需要普通文件和文件夹，请检查库内的链接或特殊文件：' + item)
    }
  }
  return entries
}

function matches(source: Entry[], target: Entry[], checkModified = false): boolean {
  return source.length === target.length && source.every((entry, index) => {
    const other = target[index]!
    return entry.path === other.path && entry.size === other.size && (!checkModified || entry.modified === other.modified)
  })
}

export async function copyVaultToEmptyDirectory(source: string, destination: string): Promise<void> {
  const expected = await inventory(source)
  const space = await fs.statfs(destination, { bigint: true })
  const bytes = expected.reduce((total, entry) => total + BigInt(entry.size ?? 0), 0n)
  if (bytes > space.bavail * space.bsize) throw new JotError('IO_ERROR', '目标磁盘空间不足')

  const stage = await fs.mkdtemp(path.join(path.dirname(destination), '.jot-vault-'))
  const stagedVault = path.join(stage, 'vault')
  try {
    await fs.cp(source, stagedVault, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: true })
    if (!matches(expected, await inventory(stagedVault))) throw new JotError('IO_ERROR', '复制结果校验失败')
    if (!matches(expected, await inventory(source), true)) throw new JotError('CONFLICT', '迁移期间原库文件发生变化，请稍后重试')
    const target = await inspectVaultLocation(source, destination)
    if (target.kind !== 'empty' || target.path !== destination) throw new JotError('CONFLICT', '目标目录已变化，请重新选择')
    await fs.rmdir(destination)
    try { await fs.rename(stagedVault, destination) }
    catch (error) {
      await fs.mkdir(destination).catch(() => {})
      throw error
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true }).catch(error => console.warn('[vault] 清理迁移暂存目录失败：', error))
  }
}
