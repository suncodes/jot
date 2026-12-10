import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ACTIVITY_SETTINGS, type ActivitySettings, type ActivityStatus, type ActivityTraceStatus } from '@shared/activity'
import { JotError } from '@shared/result'
import type { AiExecutor } from '../agent/executor'
import type { JobContext, JobQueue } from '../jobs/queue'
import type { IndexService } from '../index/index'
import { readJson, writeFileAtomic, writeJson } from '../util/fs'
import { localDay, localIso } from '../util/time'
import type { VaultService } from '../vault/vault'
import { activityDocuments, activityMaterial, activityPath, canWriteActivitySummary, isActivityAppend, prioritizeActivityMaterial, readActivity, writeActivitySummary, writeFacts } from './documents'
import { activityGit, collectRepository, discoverRepository, gitWorktreeKey } from './git'
import { collectSessions, readCollectedSession, type SessionReadPosition } from './sessions'
import { discoverSources, listDistributions, type ActivityDiscoveryOptions } from './sources'
import { activitySummaryCheckpoint, summarizeActivity } from './summary'
import { activityError, activityId, environmentPath } from './system'
import { ActivityTrace } from './trace'
import type { ActivityEvent, ActivityRepository, ActivitySessionReference, ActivitySource, ActivityState } from './types'

const WEEK = 7 * 24 * 60 * 60 * 1000
const SECOND = 1000
const blankState = (): ActivityState => ({ settings: structuredClone(DEFAULT_ACTIVITY_SETTINGS), sources: [], repositories: [], cursors: {}, traceFiles: {} })

interface ActivityDependencies {
  vault: VaultService
  index: IndexService
  jobs: JobQueue
  executor: AiExecutor
  userDataDir: string
  discovery?: ActivityDiscoveryOptions
  traceEnv?: NodeJS.ProcessEnv
  now: () => Date
  changed: () => void
  mutate: <T>(operation: () => Promise<T>) => Promise<T>
}

interface DocumentBatch { date: string; repo?: ActivityRepository; events: ActivityEvent[]; autoSummary: boolean }

export class ActivityService {
  private file: string | undefined
  private state: ActivityState = blankState()
  private distributions: string[] | undefined
  private active: { controller: AbortController; promise: Promise<void> } | undefined
  private writes: Promise<unknown> = Promise.resolve()
  private closing = true
  private configuring = 0
  private readonly trace: ActivityTrace
  private traceStatus: ActivityTraceStatus

  constructor(private readonly deps: ActivityDependencies) {
    this.trace = new ActivityTrace(deps.userDataDir, deps.traceEnv)
    this.traceStatus = { directory: this.trace.defaultDirectory, active: false, managed: false }
  }

  private statePath(directory: string): string {
    const vaultId = activityId(process.platform === 'win32' ? directory.toLowerCase() : directory)
    return path.join(this.deps.userDataDir, 'activity', vaultId + '.json')
  }

  async open(): Promise<void> {
    this.file = this.statePath(this.deps.vault.path)
    const raw = await readJson<Partial<ActivityState>>(this.file, {})
    this.state = { ...blankState(), ...raw, settings: { ...structuredClone(DEFAULT_ACTIVITY_SETTINGS), ...raw.settings } }
    this.closing = false
    if (this.state.settings.enabled && this.state.settings.trace2) await this.checkTrace(this.state.settings)
    else this.traceStatus = { directory: this.state.settings.traceDirectory ?? this.trace.defaultDirectory, active: false, managed: false }
  }

  async close(): Promise<void> {
    this.closing = true
    this.active?.controller.abort()
    await this.active?.promise.catch(() => {})
    await this.writes.catch(() => {})
    this.file = undefined
  }

  async copyStateTo(directory: string): Promise<() => Promise<void>> {
    const file = this.statePath(directory)
    const previous = await fs.readFile(file).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    await writeJson(file, this.state)
    return () => previous ? writeFileAtomic(file, previous) : fs.rm(file, { force: true })
  }

  private assertOpen(): string {
    if (this.closing || !this.file) throw new JotError('CONFLICT', '当前笔记库尚未打开或正在切换')
    return this.file
  }

  status(): ActivityStatus {
    const { settings, sources, repositories, lastRunAt, error } = this.state
    return {
      settings: structuredClone(settings),
      sources: sources.filter(source => !source.distribution || settings.distributions.includes(source.distribution))
        .map(({ id, cli, directory, installed, readable, environment, distribution, lastCollectedAt, error: sourceError }) =>
          ({ id, cli, directory, installed, readable, environment, distribution, lastCollectedAt, error: sourceError })),
      repositories: repositories.map(({ id, name, directory, environment, ignored, lastCollectedAt, error: repoError }) =>
        ({ id, name, directory, environment, ignored, lastCollectedAt, error: repoError })),
      distributions: [...(this.distributions ?? [])],
      trace: { ...this.traceStatus },
      running: !!this.active,
      lastRunAt: lastRunAt ? localIso(new Date(lastRunAt)) : undefined,
      nextRunAt: settings.enabled ? localIso(new Date(Math.max(this.deps.now().getTime(), this.dueAt()))) : undefined,
      error,
    }
  }

  async loadStatus(): Promise<ActivityStatus> {
    this.distributions ??= await listDistributions(this.deps.discovery ?? {})
    return this.status()
  }

  private dueAt(): number {
    return this.state.lastRunAt === undefined ? 0 : this.state.lastRunAt + this.state.settings.intervalMinutes * 60_000
  }

  private control<T>(operation: (file: string) => Promise<T>): Promise<T> {
    const file = this.assertOpen()
    this.configuring++
    const run = this.writes.then(async () => {
      if (file !== this.assertOpen()) throw new JotError('CONFLICT', '笔记库已经切换')
      this.active?.controller.abort()
      await this.active?.promise.catch(() => {})
      if (file !== this.assertOpen()) throw new JotError('CONFLICT', '笔记库已经切换')
      return operation(file)
    }).finally(() => { this.configuring-- })
    this.writes = run.catch(() => {})
    return run
  }

  private async save(file: string, state: ActivityState): Promise<void> {
    await writeJson(file, state)
    this.state = state
    this.deps.changed()
  }

  private async checkTrace(settings: ActivitySettings): Promise<void> {
    const directory = settings.traceDirectory ?? this.trace.defaultDirectory
    try { this.traceStatus = await this.trace.status(directory, settings.enabled && settings.git && settings.trace2, settings.traceDirectory === null) }
    catch (error) { this.traceStatus = { directory, active: false, managed: false, error: activityError(error) } }
  }

  async set(patch: Partial<ActivitySettings>): Promise<ActivityStatus> {
    const result = await this.control(async file => {
      const old = this.state.settings
      const settings = { ...old, ...patch }
      if (settings.sourceIds.some(id => !this.state.sources.some(source => source.id === id) && !old.sourceIds.includes(id))) {
        throw new JotError('INVALID_INPUT', '请刷新后选择已发现的 CLI')
      }
      const enableTrace = settings.enabled && settings.git && settings.trace2
      const usedTrace = old.enabled && old.git && old.trace2
      if (usedTrace !== enableTrace || (enableTrace && ('trace2' in patch || old.traceDirectory !== settings.traceDirectory))) {
        const directory = settings.traceDirectory ?? this.trace.defaultDirectory
        try { this.traceStatus = await this.trace.configure(enableTrace ? directory : null, settings.traceDirectory === null) }
        catch (error) {
          // 开启失败后仍可采集已发现的仓库，停用失败则保留原设置供重试。
          if (!enableTrace) throw error
          this.traceStatus = { directory, active: false, managed: false, error: activityError(error) }
        }
      } else if (!enableTrace && settings.traceDirectory !== old.traceDirectory) await this.checkTrace(settings)
      const next = { ...this.state, settings, ...(settings.traceDirectory !== old.traceDirectory ? { traceFiles: {} } : {}) }
      try { await this.save(file, next) }
      catch (error) {
        if (usedTrace !== enableTrace || settings.traceDirectory !== old.traceDirectory) {
          await this.trace.configure(usedTrace ? old.traceDirectory ?? this.trace.defaultDirectory : null, old.traceDirectory === null).catch(() => {})
        }
        await this.checkTrace(old)
        throw error
      }
      if (old.enabled && old.summary && (!settings.enabled || !settings.summary || old.includeDiff && !settings.includeDiff)) {
        this.deps.jobs.cancelType('activity-summary')
      } else if (settings.modelId !== old.modelId) this.deps.jobs.kick()
      return this.status()
    })
    void this.tick()
    return result
  }

  refresh(probe?: string): Promise<ActivityStatus> {
    return this.control(async file => {
      const options = this.deps.discovery ?? {}
      this.distributions = await listDistributions(options)
      if (probe && !this.distributions.includes(probe)) throw new JotError('INVALID_INPUT', 'WSL 发行版不可用')
      const distributions = [...new Set([...this.state.settings.distributions, ...(probe ? [probe] : [])])]
      const found = await discoverSources(distributions, options)
      const previous = new Map(this.state.sources.map(source => [source.id, source]))
      const sources: ActivitySource[] = found.sources.map(source => ({
        ...previous.get(source.id), ...source, error: undefined,
      }))
      for (const source of this.state.sources) {
        if (sources.some(current => current.id === source.id)) continue
        sources.push({ ...source, readable: false, installed: false, error: '当前来源不可用' })
      }
      await this.save(file, { ...this.state, settings: { ...this.state.settings, distributions }, sources, error: found.errors.join('；') || undefined })
      return this.status()
    })
  }

  setRepository(id: string, ignored: boolean): Promise<ActivityStatus> {
    return this.control(async file => {
      if (!this.state.repositories.some(repo => repo.id === id)) throw new JotError('NOT_FOUND', '没有找到仓库')
      await this.save(file, { ...this.state, repositories: this.state.repositories.map(repo => repo.id === id ? { ...repo, ignored } : repo) })
      return this.status()
    })
  }

  async tick(): Promise<void> {
    if (this.active) {
      await this.active.promise.catch(() => {})
      return
    }
    if (this.closing || this.configuring || !this.state.settings.enabled || this.deps.now().getTime() < this.dueAt()) return
    await this.run().catch(() => {})
  }

  async run(): Promise<ActivityStatus> {
    const file = this.assertOpen()
    if (this.active) {
      await this.active.promise
      return this.status()
    }
    if (this.configuring || !this.state.settings.enabled) throw new JotError('INVALID_INPUT', '请先开启自动采集并保存设置')
    const controller = new AbortController()
    const started = this.deps.now()
    const promise = this.collect(file, started, controller.signal).catch(async error => {
      if (controller.signal.aborted) return
      // 写文件或采集失败时保留原游标，下个周期可以重试。
      await this.save(file, { ...this.state, lastRunAt: started.getTime(), error: activityError(error) })
      throw error
    }).finally(() => { this.active = undefined; this.deps.changed() })
    this.active = { controller, promise }
    this.deps.changed()
    await promise
    return this.status()
  }

  private async collect(file: string, now: Date, signal: AbortSignal): Promise<void> {
    const next = structuredClone(this.state)
    const consumedTraceFiles = next.traceFiles
    next.error = undefined
    const { settings } = next
    const errors: string[] = []
    if (settings.trace2) await this.checkTrace(settings)
    const batches = new Map<string, DocumentBatch>()
    const known = new Map(next.repositories.map(repo => [repo.id, repo]))
    const checked = new Map<string, ActivityRepository | undefined>()
    const resolve = async (directory: string, distribution?: string): Promise<ActivityRepository | undefined> => {
      const key = distribution + '\0' + directory
      if (checked.has(key)) return checked.get(key)
      const found = await discoverRepository(directory, distribution, signal)
      const repo = found && (known.get(found.repository.id) ?? found.repository)
      if (repo && found) {
        if (!repo.worktrees.some(tree => gitWorktreeKey(tree) === gitWorktreeKey(found.worktree))) repo.worktrees.push(found.worktree)
        known.set(repo.id, repo)
      }
      checked.set(key, repo)
      return repo
    }
    const add = (event: ActivityEvent, repo: ActivityRepository | undefined, autoSummary: boolean): void => {
      if (repo?.ignored) return
      const date = localDay(event.at)
      if (!date) return
      const target = activityPath(date, repo)
      const batch = batches.get(target) ?? { date, repo, events: [], autoSummary: false }
      batch.events.push(event)
      batch.autoSummary ||= autoSummary
      batches.set(target, batch)
    }
    const firstSince = now.getTime() - WEEK
    if (settings.git && this.traceStatus.active) {
      try {
        const traceSince = next.lastRunAt ? Math.min(next.lastRunAt, firstSince) : firstSince
        const trace = await this.trace.discover(this.traceStatus.directory, next.traceFiles, traceSince, signal)
        next.traceFiles = trace.next
        for (const directory of trace.directories) await resolve(directory)
      } catch (error) { errors.push('Trace2 · ' + activityError(error)) }
    }
    for (const source of next.sources) {
      signal.throwIfAborted()
      if (!settings.sourceIds.includes(source.id) || source.distribution && !settings.distributions.includes(source.distribution)) continue
      try {
        // 对已经登记的来源重读根目录，启动后首次生成会话也能自然纳入。
        const since = source.lastCollectedAt ? Math.min(firstSince, Date.parse(source.lastCollectedAt) - SECOND) : firstSince
        const result = await collectSessions(source, next.cursors, since, signal, firstSince)
        for (const event of result.events) {
          const repo = settings.git && event.cwd ? await resolve(event.cwd, source.distribution) : undefined
          if (event.cwd) event.cwd = environmentPath(event.cwd, source.distribution)
          add(event, repo, !!source.lastCollectedAt)
        }
        Object.assign(next.cursors, result.next)
        source.lastCollectedAt = now.toISOString()
        source.readable ||= result.events.length > 0
        source.error = undefined
      } catch (error) { source.error = activityError(error) }
    }
    next.repositories = [...known.values()]
    if (settings.git) for (const repo of next.repositories) {
      signal.throwIfAborted()
      if (repo.ignored) continue
      const snapshots = { ...repo.snapshots }
      try {
        const events = await collectRepository(repo, repo.checkedAt ? repo.checkedAt - SECOND : firstSince, now, signal)
        for (const event of events) add(event, repo, !!repo.checkedAt)
        repo.checkedAt = now.getTime()
        repo.lastCollectedAt = now.toISOString()
        repo.error = undefined
      } catch (error) { repo.snapshots = snapshots; repo.error = activityError(error) }
    }
    for (const [target, batch] of batches) {
      signal.throwIfAborted()
      for (const event of batch.events) {
        if (!event.commitPrefix) continue
        const shas = batch.events.filter(item => item.sha?.startsWith(event.commitPrefix!)).map(item => item.sha!)
        if (new Set(shas).size === 1) event.description += ' · 本次会话提交 ' + shas[0]!
      }
      const written = await this.deps.mutate(() => {
        signal.throwIfAborted()
        return writeFacts(this.deps.vault, target, batch.date, batch.events, batch.repo)
      })
      if (written && batch.autoSummary && settings.summary) this.queueSummary(target)
    }
    signal.throwIfAborted()
    next.lastRunAt = now.getTime()
    next.error = errors.join('；') || undefined
    await this.save(file, next)
    if (settings.git && this.traceStatus.active) {
      await this.trace.clean(this.traceStatus, { ...consumedTraceFiles, ...next.traceFiles }, now.getTime()).catch(() => {})
    }
  }

  private queueSummary(target: string, force = false): string {
    return this.deps.jobs.enqueue('activity-summary', { path: target, force },
      { dedupeKey: 'activity-summary:' + target, target, afterRunning: true })
  }

  async readSession(reference: ActivitySessionReference, date: string, topics: readonly string[], allowed: (file: string) => boolean,
    position?: SessionReadPosition, signal?: AbortSignal) {
    const current = this.assertOpen()
    const source = this.state.sources.find(item => item.cli === reference.cli && activityId(item.id, reference.session) === reference.sessionKey)
    const selected = () => !!source && this.state.settings.enabled && this.state.settings.sourceIds.includes(source.id)
      && (!source.distribution || this.state.settings.distributions.includes(source.distribution))
    if (!source || !selected()) throw new JotError('WRITE_DENIED', '此会话的 CLI 来源未启用或不在本库的采集范围')
    const result = await readCollectedSession(source, reference, this.state.cursors, date, topics, allowed, position, signal)
    signal?.throwIfAborted()
    if (current !== this.assertOpen() || !selected()) throw new JotError('CONFLICT', '笔记库或活动来源已变化，请重新查询')
    return result
  }

  summarizeDate(date: string): { count: number } {
    this.assertOpen()
    if (!this.state.settings.enabled || !this.state.settings.summary) throw new JotError('INVALID_INPUT', '请先开启 AI 活动摘要')
    const docs = activityDocuments(this.deps.index, date)
    for (const doc of docs) this.queueSummary(doc.path, true)
    return { count: docs.length }
  }

  async summarize(target: string, force: boolean, ctx: JobContext): Promise<string> {
    this.assertOpen()
    const { signal } = ctx
    const settings = this.state.settings
    if (!settings.enabled || !settings.summary) return '活动摘要已停用'
    const document = await readActivity(this.deps.vault, target)
    if (!document) return '活动记录已不存在'
    const edited = '活动材料或摘要已被修改，已保留现有内容'
    if (!canWriteActivitySummary(document)) return edited
    const latest = activityMaterial(document, force)
    const saved = activitySummaryCheckpoint.safeParse(ctx.checkpoint).data
    const savedMaterial = saved && (saved.through === latest.through ? latest : activityMaterial(document, force, saved.through))
    const materialKey = (material: ReturnType<typeof activityMaterial>) =>
      activityId(material.through ?? '', material.text, material.previous ?? '', String(settings.includeDiff), String(force))
    const resume = saved && savedMaterial?.through === saved.through && materialKey(savedMaterial) === saved.materialKey
    const material = resume ? savedMaterial : latest
    if (!material?.text || !material.through) return '没有新的活动材料'
    const batchThrough = material.through
    const batchKey = resume ? saved.materialKey : materialKey(material)
    let input = prioritizeActivityMaterial(material.text)
    if (!input) {
      if (material.previous) return '本轮只新增模型用量'
      input = material.text
    }
    const repo = this.state.repositories.find(item => item.id === document.properties?.activity_repository)
    if (settings.includeDiff && repo && !repo.ignored) {
      const commits = /^- \d{2}:\d{2}:\d{2} · (?:本机提交|仓库提交) · .*? · SHA ([0-9a-f]{40,64}) · 分支 /gm
      const shas = [...new Set([...input.matchAll(commits)].map(match => match[1]!))]
      let remaining = 48_000
      for (const sha of shas) {
        signal.throwIfAborted()
        if (remaining <= 0) {
          input += '\n其余补丁达到材料上限'
          break
        }
        let diff = await activityGit(['show', '--no-ext-diff', '--no-textconv', '--format=', '--first-parent', '-m', sha, '--'],
          repo.worktrees[0], { signal, maxBuffer: 512 * 1024 }).catch(() => '')
        if (diff.length > remaining) diff = diff.slice(0, remaining) + '\n补丁已截断'
        input += '\n提交 ' + sha + ' 的补丁\n' + (diff || '补丁不可读或无文本差异')
        remaining -= diff.length
      }
    }
    const task = await this.deps.executor.prepare('activity-summary', signal, ctx.recordExecution, settings.modelId ?? undefined, {
      checkpoint: resume ? saved.analysis : undefined, progress: resume ? ctx.progress : undefined,
      recordProgress: ctx.recordProgress, hasOtherReadyJob: ctx.hasOtherReadyJob, defer: ctx.defer,
      save: analysis => ctx.saveCheckpoint({ through: batchThrough, materialKey: batchKey, analysis }),
    })
    const result = await summarizeActivity(task, input, material.previous)
    signal.throwIfAborted()
    const written = await this.deps.mutate(async () => {
      signal.throwIfAborted()
      if (!this.state.settings.enabled || !this.state.settings.summary) throw new JotError('CANCELLED', '活动摘要已停用')
      const current = await readActivity(this.deps.vault, target)
      if (!current) throw new JotError('NOT_FOUND', '活动记录已不存在')
      if (current.hash !== document.hash && !isActivityAppend(document, current)) {
        return false
      }
      if (!canWriteActivitySummary(current)) return false
      signal.throwIfAborted()
      const coverage = result.coverage
      const note = coverage.processed < coverage.total ? '\n\n已处理 ' + coverage.processed + ' / ' + coverage.total + ' 字符。' : ''
      const previousThrough = document.properties?.activity_summary_through
      const through = coverage.processed === coverage.total ? batchThrough
        : material.previous && typeof previousThrough === 'string' ? previousThrough : undefined
      await writeActivitySummary(this.deps.vault, current, result.value.summary + note, result.value.tags,
        [task.execution.modelUse?.channelName, task.execution.model].filter(Boolean).join(' / '), through)
      if (batchThrough !== latest.through) this.queueSummary(target)
      return true
    })
    return written ? '活动摘要已保存' : edited
  }
}
