import type { ActivityCli, ActivityRepositoryStatus, ActivitySettings, ActivitySourceStatus } from '@shared/activity'

export interface ActivitySource extends ActivitySourceStatus {
  roots: string[]
}

export interface Worktree {
  directory: string
  distribution?: string
}

export interface ActivityRepository extends ActivityRepositoryStatus {
  worktrees: Worktree[]
  /** Git 轮询最近成功的时刻，提交由文档里的 SHA 去重。 */
  checkedAt?: number
  snapshots: Record<string, string>
}

export interface ActivityEvent {
  key: string
  at: string
  description: string
  cwd?: string
  cli?: ActivityCli
  session?: string
  sessionKey?: string
  source?: string
  model?: string
  tokens?: number
  files?: string[]
  evidence?: 'assistant' | 'tool'
  sha?: string
  commitPrefix?: string
  branch?: string
  author?: string
  localCommit?: boolean
}

export interface SessionContext {
  id?: string
  cwd?: string
  model?: string
  tools?: Record<string, { name: string; files?: string[]; gitCommit?: boolean; validation?: string }>
  assistantMessage?: string
  assistantMessageCandidate?: string
  usage?: number
  usageRecords?: boolean
  userMessage?: string
}

export interface SessionCursor {
  file?: string
  offset: number
  size: number
  mtime: number
  birthtime: number
  context: SessionContext
  evidenceVersion?: number
}

export interface ActivitySessionReference {
  sessionKey: string
  cli: ActivityCli
  session: string
  firstAt: string
  lastAt: string
  files: string[]
  directories: string[]
}

export interface ActivityState {
  settings: ActivitySettings
  sources: ActivitySource[]
  repositories: ActivityRepository[]
  cursors: Record<string, SessionCursor>
  traceFiles: Record<string, SessionCursor>
  lastRunAt?: number
  error?: string
}
