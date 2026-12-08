export interface CloudConnection {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  forcePathStyle: boolean
}

export interface CloudSettings extends CloudConnection {
  vaultId: string
  enabled: boolean
  intervalMinutes: number
  hasCredentials: boolean
}

export interface CloudSettingsInput extends CloudConnection {
  enabled: boolean
  intervalMinutes: number
  accessKeyId?: string
  secretAccessKey?: string
}

export type CloudPhase = 'queued' | 'scanning' | 'uploading' | 'downloading' | 'verifying' | 'done' | 'failed' | 'cancelled'
export type CloudOperation = 'backup' | 'restore' | 'test'
export interface CloudTask {
  id: string
  operation: CloudOperation
  phase: CloudPhase
  totalFiles: number
  completedFiles: number
  totalBytes: number
  transferredBytes: number
  startedAt: string
  finishedAt?: string
  message?: string
  restoredPath?: string
}

export interface CloudStatus {
  settings: CloudSettings
  task: CloudTask | null
  pending: boolean
  lastCheckedAt?: string
  lastBackupAt?: string
  nextRunAt?: string
}

export interface CloudBackupInfo {
  key: string
  vaultId: string
  deviceId: string
  createdAt: string
  files: number
  bytes: number
  appVersion: string
}
export interface CloudHistoryPage { items: CloudBackupInfo[]; before?: string }
export interface CloudHistoryQuery { vaultId?: string; before?: string }
export interface CloudRestoreInput { vaultId?: string; key: string; directory: string }

export interface CloudFile {
  path: string
  sha256: string
  size: number
  mtimeMs: number
}
export interface CloudSnapshot {
  version: 1
  id: string
  vaultId: string
  deviceId: string
  createdAt: string
  appVersion: string
  vaultFormatVersion: number
  stateVersion: number
  fingerprint: string
  directories: string[]
  files: CloudFile[]
}

export function cloudTaskRunning(task: CloudTask | null): boolean {
  return !!task && !['done', 'failed', 'cancelled'].includes(task.phase)
}
