export const ACTIVITY_DIRECTORY = 'content/活动记录'
export const ACTIVITY_PROPERTY = 'jot_activity'
export const ACTIVITY_CLIS = ['Codex', 'Claude Code', 'Gemini CLI', 'Pi', 'Grok'] as const
export type ActivityCli = typeof ACTIVITY_CLIS[number]

export interface ActivitySettings {
  enabled: boolean
  intervalMinutes: number
  sourceIds: string[]
  distributions: string[]
  git: boolean
  trace2: boolean
  traceDirectory: string | null
  summary: boolean
  modelId: string | null
  includeDiff: boolean
}

export const DEFAULT_ACTIVITY_SETTINGS: Readonly<ActivitySettings> = {
  enabled: false, intervalMinutes: 30, sourceIds: [], distributions: [], git: true,
  trace2: false, traceDirectory: null, summary: false, modelId: null, includeDiff: false,
}

export interface ActivitySourceStatus {
  id: string
  cli: ActivityCli
  environment: string
  distribution?: string
  directory: string
  installed: boolean
  readable: boolean
  lastCollectedAt?: string
  error?: string
}

export interface ActivityRepositoryStatus {
  id: string
  name: string
  directory: string
  environment: string
  ignored: boolean
  lastCollectedAt?: string
  error?: string
}

export interface ActivityTraceStatus {
  directory: string
  active: boolean
  managed: boolean
  error?: string
}

export interface ActivityStatus {
  settings: ActivitySettings
  sources: ActivitySourceStatus[]
  distributions: string[]
  repositories: ActivityRepositoryStatus[]
  trace: ActivityTraceStatus
  running: boolean
  lastRunAt?: string
  nextRunAt?: string
  error?: string
}

export function isActivityDocument(properties?: Record<string, unknown>): boolean {
  return properties?.[ACTIVITY_PROPERTY] === true
}
