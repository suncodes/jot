import fs from 'node:fs/promises'
import path from 'node:path'
import { JotError } from '@shared/result'
import type { ActivityTraceStatus } from '@shared/activity'
import { exists, readJson, writeJson } from '../util/fs'
import { activityGit } from './git'
import { activityFiles, jsonObject, readLines } from './read'
import { activityId } from './system'
import type { SessionCursor } from './types'

const TRACE_KEY = 'trace2.eventTarget'
const TRACE_FILENAME = /^\d{8}T\d{6}\.\d{6}Z-H[0-9a-f]+-P[0-9a-f]+$/i
const TRACE_RETENTION = 7 * 24 * 60 * 60 * 1000
interface TraceOwnership { directory: string; previous: string | null }
const sameDirectory = (left: string, right: string): boolean => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()

export class ActivityTrace {
  readonly defaultDirectory: string
  private readonly stateFile: string

  constructor(userDataDir: string, private readonly env?: NodeJS.ProcessEnv) {
    this.defaultDirectory = path.join(userDataDir, 'git-trace2')
    this.stateFile = path.join(userDataDir, 'activity-trace2.json')
  }

  private async targets(global: boolean): Promise<string[]> {
    try {
      const output = await activityGit(['config', ...(global ? ['--global'] : []), '-z', '--get-all', TRACE_KEY], undefined, { env: this.env })
      return output.slice(0, -1).split('\0')
    } catch (error) {
      if ((error as { code?: number }).code === 1) return []
      throw error
    }
  }

  private async existingDirectory(): Promise<string | undefined> {
    const value = (await this.targets(false)).at(-1)
    if (!value || !path.isAbsolute(value)) return undefined
    return await fs.stat(value).then(stat => stat.isDirectory(), () => false) ? path.resolve(value) : undefined
  }

  /** 先持久保存恢复信息，停用时以最新配置核对归属。 */
  async configure(directory: string | null, reuseExisting = false): Promise<ActivityTraceStatus> {
    if (reuseExisting && directory) directory = await this.existingDirectory() ?? directory
    const targets = await this.targets(true)
    const owner = await readJson<TraceOwnership | null>(this.stateFile, null)
    const owned = owner && targets.length === 1 && targets[0] === owner.directory
    if (owned && (!directory || !sameDirectory(directory, owner.directory))) {
      const old = ['config', '--global', '--fixed-value']
      if (owner.previous === null) await activityGit([...old, '--unset', TRACE_KEY, owner.directory], undefined, { env: this.env })
      else await activityGit([...old, '--replace-all', TRACE_KEY, owner.previous, owner.directory], undefined, { env: this.env })
      await writeJson(this.stateFile, null)
    }
    if (!directory) return { directory: this.defaultDirectory, active: false, managed: false }
    if (!path.isAbsolute(directory) || /[\u0000\r\n]/.test(directory)) throw new JotError('INVALID_INPUT', '请选择绝对日志目录')
    const target = path.resolve(directory)
    await fs.mkdir(target, { recursive: true })
    const configured = await this.targets(false)
    const effective = configured.at(-1)
    if (effective && path.isAbsolute(effective) && sameDirectory(effective, target)) {
      return { directory: target, active: true, managed: !!owned && sameDirectory(owner.directory, target) }
    }
    const current = await this.targets(true)
    if (current.length > 1) throw new JotError('CONFLICT', '当前 Git 有多个 Trace2 输出目标，请接入现有的有效目录')
    await writeJson(this.stateFile, { directory: target, previous: current[0] ?? null })
    if (current.length) {
      await activityGit(['config', '--global', '--fixed-value', '--replace-all', TRACE_KEY, target, current[0]!], undefined, { env: this.env })
    } else {
      await activityGit(['config', '--global', TRACE_KEY, target], undefined, { env: this.env })
    }
    if (await this.targets(false).then(values => values.at(-1)) !== target) {
      await this.configure(null)
      throw new JotError('CONFLICT', '其他 Git 配置覆盖了所选 Trace2 目录')
    }
    return { directory: target, active: true, managed: true }
  }

  async status(directory: string, enabled: boolean, reuseExisting = false): Promise<ActivityTraceStatus> {
    if (!enabled) return { directory, active: false, managed: false }
    if (reuseExisting) directory = await this.existingDirectory() ?? directory
    const owner = await readJson<TraceOwnership | null>(this.stateFile, null)
    const target = (await this.targets(false)).at(-1)
    const directoryExists = await exists(directory)
    const active = !!target && path.isAbsolute(target) && sameDirectory(target, directory) && directoryExists
    return { directory, active, managed: active && owner?.directory === target,
      ...(active ? {} : { error: 'Git 当前输出目标与所选目录不一致' }) }
  }

  /** Git 诊断文件的仓库事件用于发现，其余字段直接丢弃。 */
  async discover(directory: string, cursors: Record<string, SessionCursor>, since: number, signal: AbortSignal): Promise<{
    directories: string[]; next: Record<string, SessionCursor>
  }> {
    const directories = new Set<string>()
    const next: Record<string, SessionCursor> = {}
    const files = await activityFiles(directory, name => TRACE_FILENAME.test(name), 0)
    for (const file of files) {
      signal.throwIfAborted()
      const stat = await fs.stat(file).catch(() => undefined)
      if (!stat || stat.mtimeMs < since) continue
      const key = activityId(file)
      const previous = cursors[key]
      const offset = previous && previous.size <= stat.size && previous.birthtime === stat.birthtimeMs ? previous.offset : 0
      const read = await readLines(file, offset, stat.size, line => {
        const event = jsonObject(line)
        if (event?.event === 'def_repo' && typeof event.worktree === 'string') directories.add(event.worktree)
      }, signal)
      next[key] = { offset: read, size: stat.size, mtime: stat.mtimeMs, birthtime: stat.birthtimeMs, context: {} }
    }
    return { directories: [...directories], next }
  }

  async clean(status: ActivityTraceStatus, cursors: Record<string, SessionCursor>, now: number): Promise<void> {
    if (!status.managed || !sameDirectory(status.directory, this.defaultDirectory)) return
    const expectedParent = await fs.realpath(path.dirname(this.defaultDirectory))
    const resolved = await fs.realpath(this.defaultDirectory)
    if (!sameDirectory(resolved, path.join(expectedParent, path.basename(this.defaultDirectory)))) return
    for (const file of await activityFiles(resolved, name => TRACE_FILENAME.test(name), 0)) {
      const cursor = cursors[activityId(path.join(this.defaultDirectory, path.basename(file)))]
      if (!cursor || cursor.offset !== cursor.size || now - cursor.mtime < TRACE_RETENTION) continue
      const stat = await fs.lstat(file).catch(() => undefined)
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.mtimeMs !== cursor.mtime || stat.size !== cursor.size) continue
      await fs.unlink(file).catch(() => {})
    }
  }
}
