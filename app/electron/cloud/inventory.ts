import fs from 'node:fs/promises'
import path from 'node:path'
import type { Stats } from 'node:fs'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { CloudFile } from '@shared/cloud'
import type { StateStore } from '../state/state'
import { validCloudPath } from './schema'

export const INVENTORY_RECONCILE_MS = 30 * 60 * 1000
export const INVENTORY_VERIFY_MS = 24 * 60 * 60 * 1000
export interface CachedCloudFile extends CloudFile { ctimeMs: number; ino: number; dev: number }
export interface DatabaseRevision { session: string; changes: number; dataVersion: number }
export interface BackupInventory {
  version: 1
  root: string
  scannedAt: number
  verifiedAt: number
  fingerprint: string
  directories: string[]
  files: CachedCloudFile[]
  database: DatabaseRevision
}

const relativePath = z.string().max(1000).refine(validCloudPath)
const time = z.number().finite().min(0)
const cachedFile = z.object({ path: relativePath, sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(0).max(5 * 1024 ** 3),
  mtimeMs: time, ctimeMs: time, ino: time, dev: time }).strict()
const inventorySchema = z.object({
  version: z.literal(1), root: z.string().min(1), scannedAt: time, verifiedAt: time, fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  directories: z.array(relativePath).max(100000), files: z.array(cachedFile).max(100000),
  database: z.object({ session: z.string().uuid(), changes: time, dataVersion: time }).strict(),
}).strict()

export const inventoryPathKey = (relative: string): string => process.platform === 'win32' ? relative.toLowerCase() : relative
export const inventoryRootKey = (root: string): string => inventoryPathKey(path.resolve(root))
export function matchesFileStamp(info: Stats, cached: CachedCloudFile): boolean {
  return info.isFile() && !info.isSymbolicLink() && info.size === cached.size && info.mtimeMs === cached.mtimeMs
    && info.ctimeMs === cached.ctimeMs && info.ino === cached.ino && info.dev === cached.dev
}
export function databaseRevision(state: StateStore, session: string): DatabaseRevision {
  const row = state.raw.prepare('SELECT total_changes() AS changes, data_version AS dataVersion FROM pragma_data_version').get() as { changes: number; dataVersion: number }
  return { session, ...row }
}
export function matchesDatabaseRevision(first: DatabaseRevision, second: DatabaseRevision): boolean {
  return first.session === second.session && first.changes === second.changes && first.dataVersion === second.dataVersion
}
export function inventoryFingerprint(directories: string[], files: CloudFile[]): string {
  return createHash('sha256').update(JSON.stringify({ directories, files: files.map(file => ({ path: file.path, sha256: file.sha256, size: file.size,
    ...(file.path === '.jot/state.db' ? {} : { mtimeMs: file.mtimeMs }) })) })).digest('hex')
}

export async function loadInventory(file: string, root: string, contentOnly = false): Promise<BackupInventory | null> {
  try {
    const bytes = await fs.readFile(file, 'utf8')
    const parsed = inventorySchema.safeParse(JSON.parse(bytes))
    if (!parsed.success || parsed.data.root !== inventoryRootKey(root) || parsed.data.files.length + parsed.data.directories.length > 100000) return null
    const names = [...parsed.data.directories, ...parsed.data.files.map(entry => entry.path)].map(inventoryPathKey)
    if (new Set(names).size !== names.length || !contentOnly && !parsed.data.files.some(entry => entry.path === '.jot/state.db')) return null
    if (parsed.data.fingerprint !== inventoryFingerprint(parsed.data.directories, parsed.data.files)) return null
    return parsed.data
  } catch { return null }
}
