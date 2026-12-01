import fs from 'node:fs/promises'
import path from 'node:path'
import { localIso } from '../util/time'
import { activityCommand, activityId, activityText, environmentPath, windowsPath } from './system'
import type { ActivityEvent, ActivityRepository, Worktree } from './types'

const gitEnvironment: NodeJS.ProcessEnv = {
  ...process.env, GIT_TRACE2_EVENT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
}
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete gitEnvironment[key]

export function activityGit(args: string[], worktree?: Worktree, options: { signal?: AbortSignal; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const parameters = ['--no-pager', '-c', 'core.fsmonitor=false', ...(worktree ? ['-C', worktree.directory] : []), ...args]
  if (worktree?.distribution) {
    return activityCommand('wsl.exe', ['--distribution', worktree.distribution, '--cd', '/', '--exec', 'env',
      'GIT_TRACE2_EVENT=0', 'GIT_OPTIONAL_LOCKS=0', 'GIT_TERMINAL_PROMPT=0', 'git', ...parameters], options)
  }
  return activityCommand('git', parameters, { ...options, env: { ...gitEnvironment, ...options.env } })
}

export async function discoverRepository(directory: string, distribution: string | undefined, signal: AbortSignal): Promise<{
  repository: ActivityRepository; worktree: Worktree
} | undefined> {
  const mounted = windowsPath(directory)
  if (mounted) distribution = undefined
  else if (distribution ? !directory.startsWith('/') : !path.isAbsolute(directory)) return undefined
  const candidate: Worktree = { directory: mounted ?? directory, distribution }
  const output = await activityGit(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], candidate, { signal }).catch(() => '')
  if (signal.aborted) signal.throwIfAborted()
  const [root, common] = output.trimEnd().split(/\r?\n/)
  if (!root || !common) return undefined
  const local = environmentPath(common, distribution)
  const resolved = await fs.realpath(local).catch(() => local)
  const id = activityId('git', process.platform === 'win32' && !distribution ? resolved.toLowerCase() : resolved)
  const worktree: Worktree = { directory: windowsPath(root) ?? root, distribution }
  return { worktree, repository: {
    id, name: activityText(path.posix.basename(root.replaceAll('\\', '/')), 90) || 'Git 仓库',
    directory: worktree.directory, environment: distribution ?? 'Windows',
    worktrees: [worktree], ignored: false, snapshots: {},
  } }
}

export function gitWorktreeKey(tree: Worktree): string {
  return activityId(tree.distribution ?? 'Windows', tree.distribution ? tree.directory : tree.directory.toLowerCase())
}

interface ReflogCommit { branch?: string }

/** HEAD 日志包含游离 HEAD，分支日志提供可核实的当时分支。 */
export function parseReflog(output: string, since: number): Map<string, ReflogCommit> {
  const result = new Map<string, ReflogCommit>()
  for (const line of output.split(/\r?\n/)) {
    const [sha, ref, subject] = line.split('\0')
    if (!sha || !ref || !subject || !/^(?:commit(?:\s+\([^)]*\))?|cherry-pick|revert|merge [^:]+):/.test(subject)) continue
    const match = /^(.*)@\{([^}]+)\}$/.exec(ref)
    if (!match) continue
    const at = new Date(match[2]!)
    if (!Number.isFinite(at.getTime()) || at.getTime() < since) continue
    const branch = ref.startsWith('refs/heads/') ? match[1]!.slice('refs/heads/'.length) : undefined
    if (!branch && match[1] !== 'HEAD') continue
    const previous = result.get(sha)
    if (!previous || (!previous.branch && branch)) result.set(sha, { branch })
  }
  return result
}

function gitNames(output: string): string[] {
  const tokens = output.split('\0')
  const files: string[] = []
  for (let index = 0; index + 1 < tokens.length;) {
    const state = tokens[index++]!.trim()
    const first = tokens[index++]!
    if (!first) continue
    const next = /^[RC]/.test(state) ? tokens[index++] : undefined
    files.push(state + ' ' + activityText(first, 1000) + (next ? ' → ' + activityText(next, 1000) : ''))
  }
  return files
}

export async function collectRepository(repository: ActivityRepository, since: number, now: Date, signal: AbortSignal): Promise<ActivityEvent[]> {
  const tree = repository.worktrees[0]!
  const reflog = new Map<string, ReflogCommit>()
  for (const worktree of repository.worktrees) {
    const output = await activityGit(['reflog', 'show', '--all', '--date=iso-strict', '--format=%H%x00%gD%x00%gs'], worktree, { signal })
    for (const [sha, commit] of parseReflog(output, since)) {
      if (!reflog.get(sha)?.branch) reflog.set(sha, commit)
    }
  }
  const history = await activityGit(['log', '--all', '--since=' + new Date(since).toISOString(), '--format=%H'], tree, { signal })
  const shas = new Set(history.split(/\r?\n/).filter(line => /^[0-9a-f]{40,64}$/.test(line)))
  for (const sha of reflog.keys()) shas.add(sha)
  const events: ActivityEvent[] = []
  for (const sha of shas) {
    const entry = await activityGit(['show', '--no-ext-diff', '--no-textconv', '-m', '--first-parent', '--format=%cI%x00%an%x00%s%x00', '--name-status', '-z', '-M', sha, '--'], tree, { signal })
    const [time, author, subject] = entry.split('\0', 3)
    if (!time || !subject || !Number.isFinite(Date.parse(time))) continue
    const files = gitNames(entry.slice(time.length + author!.length + subject.length + 3).replace(/^\0*\r?\n/, ''))
    const local = reflog.get(sha)
    events.push({
      key: activityId(repository.id, sha), at: localIso(new Date(time)), sha,
      author: activityText(author, 100), description: activityText(subject, 320), localCommit: !!local,
      branch: activityText(local?.branch, 120) || undefined, files,
    })
  }
  for (const worktree of repository.worktrees) {
    const output = await activityGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], worktree, { signal })
    const key = gitWorktreeKey(worktree)
    const digest = activityId(output)
    if (repository.snapshots[key] === digest) continue
    repository.snapshots[key] = digest
    if (!output) continue
    const files: string[] = []
    const entries = output.split('\0')
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (!entry) continue
      const renamedFrom = /[RC]/.test(entry.slice(0, 2)) ? entries[++index] : undefined
      files.push(entry.slice(0, 2) + ' ' + (renamedFrom ? activityText(renamedFrom, 1000) + ' → ' : '') + activityText(entry.slice(3), 1000))
    }
    events.push({ key: activityId(repository.id, 'status', key, now.toISOString(), digest), at: localIso(now),
      description: '观察到工作区变更（前两列为暂存区／工作区状态）', files, source: path.posix.basename(worktree.directory.replaceAll('\\', '/')) })
  }
  return events
}
