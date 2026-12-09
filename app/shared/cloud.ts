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
  retentionDays: number
  legacyRetention: boolean
}

export interface CloudSettingsInput extends CloudConnection {
  enabled: boolean
  intervalMinutes: number
  accessKeyId?: string
  secretAccessKey?: string
}

export type CloudPhase = 'queued' | 'scanning' | 'uploading' | 'downloading' | 'verifying' | 'done' | 'failed' | 'cancelled'
export type CloudOperation = 'backup' | 'backup-delete' | 'restore' | 'test' | 'retention' | 'sync-connect' | 'sync-preview' | 'sync' | 'sync-publish' | 'sync-share' | 'sync-join'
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
  revision?: number
  settings: CloudSettings
  task: CloudTask | null
  pending: boolean
  lastCheckedAt?: string
  lastBackupAt?: string
  nextRunAt?: string
  connectionTestedAt?: string
  localName?: string
  sync?: CloudSyncStatus
}

export type CloudSyncEntry = (CloudFile & { kind: 'file' }) | { path: string; kind: 'directory' | 'deleted' }
export interface CloudSyncManifest {
  version: 1
  revisionId: string
  parentRevisionId: string | null
  vaultId: string
  deviceId: string
  createdAt: string
  entries: CloudSyncEntry[]
}
export interface CloudSyncConflict {
  path: string
  fingerprint: string
  reason: string
  canKeepBoth: boolean
  canResolve: boolean
  directoryRecovery?: { files: number }
}
export interface CloudSyncAction {
  path: string
  action: 'upload' | 'download' | 'delete-local' | 'delete-remote' | 'mkdir-local' | 'mkdir-remote'
}
export interface CloudSyncPlan {
  id: string
  revisionId: string | null
  firstSync: boolean
  actions: CloudSyncAction[]
  conflicts: CloudSyncConflict[]
}
export interface CloudSyncStatus {
  vaultId: string
  name?: string
  enabled: boolean
  lastSyncedAt?: string
  plan?: CloudSyncPlan
  conflicts: CloudSyncConflict[]
  canShare?: boolean
  shared?: boolean
  recoveryPath?: string
}
export interface CloudSyncSpace { vaultId: string; name: string; createdAt?: string }
export interface CloudSyncConnect { vaultId?: string; name?: string }
export interface CloudShareInput { passphrase: string }
export interface CloudJoinLookup extends CloudShareInput {
  connection?: CloudConnection & { accessKeyId?: string; secretAccessKey?: string }
}
export interface CloudJoinPreview { token: string; name: string }
export type CloudJoinInput = { token: string } & ({ mode: 'new'; directory: string } | { mode: 'replace'; confirmed: true })
export interface CloudJoinResult { path: string; recoveryPath?: string }
export interface CloudSyncResolution { path: string; fingerprint: string; choice: 'local' | 'remote' | 'both' }
export type CloudSyncResolutionInput = CloudSyncResolution | CloudSyncResolution[]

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
export interface CloudBackupDeleteInput { vaultId?: string; key: string; confirmed: true }
export interface CloudBackupLibrary { vaultId: string; name?: string; recentAt: string; files: number; legacy: boolean }
export interface CloudRetentionPreview { token: string; days: number; expired: number }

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
  objects?: Record<string, string>
}

export function cloudTaskRunning(task: CloudTask | null): boolean {
  return !!task && (!['done', 'failed', 'cancelled'].includes(task.phase) || !task.finishedAt)
}
