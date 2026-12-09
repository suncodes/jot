import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CloudJoinInput, CloudJoinResult } from '@shared/cloud'
import { JotError } from '@shared/result'
import { inspectVaultLocation } from '../vault/location'
import { writeFileAtomic, writeJson } from '../util/fs'
import { removeOwnedStage } from './snapshot'

export interface JoinedVault {
  path: string
  vault: string
  install(recoveryPath?: string): Promise<CloudJoinResult>
  rollback(): Promise<void>
  cleanup(): Promise<void>
}

function contains(parent: string, target: string): boolean {
  const relative = path.relative(parent, target)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export async function prepareJoinVault(root: string, input: CloudJoinInput, userDataDir: string): Promise<JoinedVault> {
  const replacing = input.mode === 'replace'
  const source = await fs.realpath(root)
  const destination = replacing ? source : (await inspectVaultLocation(source, input.directory)).path
  const userData = await fs.realpath(userDataDir)
  if (contains(userData, destination) || contains(destination, userData)) throw new JotError('INVALID_INPUT', '请选择与应用配置目录分开的笔记库位置')
  const parent = path.dirname(destination)
  if (parent === destination) throw new JotError('INVALID_INPUT', '请选择与当前笔记库分开的空文件夹')
  const info = await fs.lstat(destination)
  if (!info.isDirectory() || info.isSymbolicLink() || (!replacing && (await fs.readdir(destination)).length)) throw new JotError('INVALID_INPUT', '请选择空文件夹')
  const stage = await fs.mkdtemp(path.join(parent, 'restore-'))
  const vault = path.join(stage, 'vault')
  const configPath = '.jot/config.json'
  let recovery: string | undefined
  let originalConfig: Buffer | undefined
  let installed = false
  return {
    path: destination,
    vault,
    async install(recoveryPath) {
      const current = await fs.lstat(destination)
      if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== info.ino || current.dev !== info.dev
        || await fs.realpath(destination) !== destination) throw new JotError('CONFLICT', '目标目录已变化，请重新选择')
      if (replacing) {
        if (!recoveryPath || path.dirname(recoveryPath) !== parent) throw new JotError('INVALID_INPUT', '恢复目录无效')
        const config = await fs.readFile(path.join(source, configPath))
        const detached = { ...(JSON.parse(config.toString('utf8')) as object), vaultId: randomUUID() }
        // 原库搬到同一磁盘，保留数据库及全部文件，使用新的本机库身份打开恢复副本。
        await fs.rename(source, recoveryPath)
        recovery = recoveryPath
        originalConfig = config
        await writeJson(path.join(recovery, configPath), detached)
      } else {
        if ((await fs.readdir(destination)).length) throw new JotError('CONFLICT', '目标已写入文件，请重新选择空文件夹')
        await fs.rmdir(destination)
      }
      try {
        await fs.rename(vault, destination)
        installed = true
      } catch (error) {
        if (!replacing) await fs.mkdir(destination).catch(() => {})
        throw error
      }
      return { path: destination, recoveryPath: recovery }
    },
    async rollback() {
      if (!recovery) {
        if (installed) {
          await fs.rename(destination, vault)
          await fs.mkdir(destination)
        }
        return
      }
      try {
        if (installed) await fs.rename(destination, vault)
        if (originalConfig) await writeFileAtomic(path.join(recovery, configPath), originalConfig)
        await fs.rename(recovery, source)
        recovery = undefined
      } catch {
        // 恢复目录留给用户，避免把唯一原件作为暂存文件处理。
        throw new JotError('IO_ERROR', '原笔记库保存在 ' + recovery + '，请从该目录打开')
      }
    },
    cleanup: () => removeOwnedStage(stage, parent),
  }
}
