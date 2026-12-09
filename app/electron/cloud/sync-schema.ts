import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { CloudSyncEntry, CloudSyncManifest } from '@shared/cloud'
import { JotError } from '@shared/result'
import { cloudId, joinConnection, validCloudPath } from './schema'

const roots = new Set(['content', 'ideas', 'inbox', 'journal', 'wiki', 'templates'])
export const isSyncPath = (name: string): boolean => validCloudPath(name) && roots.has(name.split('/')[0]!)
export const syncPathKey = (name: string): string => name.toLowerCase()
export const syncUnitPath = (name: string): string => name.split('/').at(-1)!.length > 10 && /\.meta\.yaml$/i.test(name) ? name.slice(0, -10) : name
export const syncDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const syncManifestKey = (revisionId: string): string => `sync/manifests/${revisionId}.json`
const syncPath = z.string().refine(isSyncPath)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
export const syncEntrySchema = z.discriminatedUnion('kind', [
  z.object({ path: syncPath, kind: z.literal('file'), sha256: digest, size: z.number().int().min(0).max(5 * 1024 ** 3), mtimeMs: z.number().finite().min(0).max(8640000000000000) }).strict(),
  z.object({ path: syncPath, kind: z.enum(['directory', 'deleted']) }).strict(),
])
export const syncEntriesSchema = z.array(syncEntrySchema).max(100000)
export const syncHeadSchema = z.object({ version: z.literal(1), vaultId: cloudId, revisionId: cloudId, manifestSha256: digest }).strict()
export const syncSpaceName = z.string().trim().min(1).max(100).refine(value => !/[\p{Cc}]/u.test(value), '同步名称不能包含控制字符')
export const syncRepositorySchema = z.object({ version: z.literal(1), vaultId: cloudId, name: syncSpaceName.optional(), createdAt: z.string().datetime().optional() }).strict()
export const syncManifestSchema = z.object({ version: z.literal(1), revisionId: cloudId, parentRevisionId: cloudId.nullable(), vaultId: cloudId,
  deviceId: cloudId, createdAt: z.string().datetime(), entries: syncEntriesSchema }).strict()
export const cloudSyncConnect = z.object({ vaultId: cloudId.optional(), name: syncSpaceName.optional() }).strict()
export const cloudShareInput = z.object({ passphrase: z.string().trim().min(8, '共享口令至少需要 8 个字符').max(128, '共享口令最多 128 个字符') }).strict()
export const cloudJoinLookup = cloudShareInput.extend({ connection: joinConnection.optional() })
export const cloudJoinInput = z.discriminatedUnion('mode', [
  z.object({ token: cloudId, mode: z.literal('new'), directory: z.string().min(1).max(1000) }).strict(),
  z.object({ token: cloudId, mode: z.literal('replace'), confirmed: z.literal(true) }).strict(),
])
export const syncSpaceLabel = (vaultId: string, name?: string): string => name ?? '旧版笔记库 · ' + vaultId.slice(0, 8)
const cloudSyncResolution = z.object({ path: syncPath, fingerprint: digest, choice: z.enum(['local', 'remote', 'both']) }).strict()
export const cloudSyncResolutionInput = z.union([cloudSyncResolution, z.array(cloudSyncResolution).min(1).max(100000)
  .refine(items => new Set(items.map(item => syncPathKey(item.path))).size === items.length, '冲突选择包含重复路径')])

export function validateSyncEntries(entries: CloudSyncEntry[]): void {
  const names = new Map<string, CloudSyncEntry>()
  for (const entry of entries) {
    if (!isSyncPath(entry.path)) throw new JotError('INVALID_INPUT', '路径不在文件同步范围内：' + entry.path)
    const key = syncPathKey(entry.path)
    if (names.has(key)) throw new JotError('INVALID_INPUT', '同步清单含重复或大小写冲突路径：' + entry.path)
    names.set(key, entry)
  }
  for (const entry of entries) {
    if (entry.kind === 'deleted') continue
    const parts = syncPathKey(entry.path).split('/')
    for (let index = 1; index < parts.length; index++) {
      if (names.get(parts.slice(0, index).join('/'))?.kind !== 'directory') throw new JotError('INVALID_INPUT', '同步清单的父目录缺失或与文件冲突：' + entry.path)
    }
  }
}

export function parseSyncManifest(value: unknown, vaultId: string, revisionId: string): CloudSyncManifest {
  const parsed = syncManifestSchema.safeParse(value)
  if (!parsed.success || parsed.data.vaultId !== vaultId || parsed.data.revisionId !== revisionId || parsed.data.parentRevisionId === revisionId) {
    throw new JotError('UNSUPPORTED_FORMAT', '同步版本格式或远端库身份不兼容')
  }
  validateSyncEntries(parsed.data.entries)
  return parsed.data
}

export function sameSyncEntry(first: CloudSyncEntry | undefined, second: CloudSyncEntry | undefined): boolean {
  if ((!first || first.kind === 'deleted') && (!second || second.kind === 'deleted')) return true
  if (!first || !second || first.kind !== second.kind || syncPathKey(first.path) !== syncPathKey(second.path)) return false
  return first.kind !== 'file' || second.kind === 'file' && first.sha256 === second.sha256 && first.size === second.size
}
