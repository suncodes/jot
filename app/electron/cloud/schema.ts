import { z } from 'zod'
import { JotError } from '@shared/result'
import type { CloudSnapshot } from '@shared/cloud'
import { VAULT_FORMAT_VERSION } from '../vault/paths'
import { STATE_VERSION } from '../state/state'

export const cloudId = z.string().uuid()
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
export const snapshotKey = z.string().regex(/^(?:backups|backup\/snapshots)\/[0-9a-f-]{36}\/[0-9A-HJKMNP-TV-Z]{26}\.json$/)
export const backupSnapshotKey = z.string().refine(key => snapshotKey.safeParse(key).success && key.startsWith('backup/snapshots/'))
export const retentionDays = z.number().int().min(1).max(3650)
export const cloudRetentionInput = z.object({ days: retentionDays }).strict()
export const cloudRetentionConfirmation = z.object({ token: cloudId }).strict()
const endpoint = z.string().trim().max(2000).refine(value => {
  if (!value) return true
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
      && (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  } catch { return false }
}, 'Endpoint 请使用 HTTPS；本机测试可使用 HTTP')

export const cloudConnection = z.object({
  endpoint, region: z.string().trim().min(1).max(100), bucket: z.string().trim().min(1).max(255).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  prefix: z.string().trim().max(500).refine(value => !value.includes('\\') && !value.split('/').some(part => part === '..' || part === '.') && !/[\p{Cc}]/u.test(value), 'Prefix 不能包含相对路径或控制字符'),
  forcePathStyle: z.boolean(),
}).strict()

const connectionWithKeys = cloudConnection.extend({
  accessKeyId: z.string().trim().max(500).optional(), secretAccessKey: z.string().max(2000).optional(),
})
const pairedKeys = (value: { accessKeyId?: string; secretAccessKey?: string }) => (value.accessKeyId === undefined) === (value.secretAccessKey === undefined)
  && (value.accessKeyId === undefined || !!value.accessKeyId === !!value.secretAccessKey)
export const joinConnection = connectionWithKeys.refine(pairedKeys, '请同时填写 Access Key 和 Secret Key')
export const cloudSettingsInput = connectionWithKeys.extend({
  enabled: z.boolean(), intervalMinutes: z.number().int().min(1).max(1440),
}).refine(pairedKeys, '请同时填写 Access Key 和 Secret Key')

export const cloudHistoryQuery = z.object({ vaultId: cloudId.optional(), before: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/).optional() }).strict()
export const cloudRestoreInput = z.object({ vaultId: cloudId.optional(), key: snapshotKey, directory: z.string().min(1).max(1000) }).strict()
export const cloudBackupDeleteInput = z.object({ vaultId: cloudId.optional(), key: snapshotKey, confirmed: z.literal(true) }).strict()

export function validCloudPath(value: string): boolean {
  return value.length > 0 && value.length <= 1000 && value.split('/').every(part => !!part && part !== '.' && part !== '..'
    && !/[\\:*?"<>|\p{Cc}]/u.test(part) && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

const relativePath = z.string().refine(validCloudPath, '备份含不安全或不兼容的路径')
const snapshot = z.object({
  version: z.literal(1), id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/), vaultId: cloudId, deviceId: cloudId,
  createdAt: z.string().datetime(), appVersion: z.string().min(1).max(100),
  vaultFormatVersion: z.literal(VAULT_FORMAT_VERSION), stateVersion: z.literal(STATE_VERSION), fingerprint: sha256,
  directories: z.array(relativePath).max(100000),
  files: z.array(z.object({ path: relativePath, sha256, size: z.number().int().min(0).max(5 * 1024 ** 3), mtimeMs: z.number().min(0).max(8640000000000000) }).strict()).max(100000),
  objects: z.record(sha256, cloudId).optional(),
}).strict()

export function parseSnapshot(value: unknown, vaultId: string, key?: string): CloudSnapshot {
  const parsed = snapshot.safeParse(value)
  if (!parsed.success) throw new JotError('UNSUPPORTED_FORMAT', '备份清单格式、路径或数据版本不兼容')
  const data = parsed.data
  const prefix = data.objects ? 'backup/snapshots' : 'backups'
  if (data.vaultId !== vaultId || key && key !== `${prefix}/${data.deviceId}/${data.id}.json`) throw new JotError('INVALID_INPUT', '备份身份与所选远端库不一致')
  const names = new Set<string>()
  const fileNames = new Set(data.files.map(file => file.path.toLowerCase()))
  for (const name of [...data.directories, ...data.files.map(file => file.path)]) {
    const folded = name.toLowerCase()
    if (names.has(folded)) throw new JotError('INVALID_INPUT', '备份包含重复或大小写冲突的路径')
    names.add(folded)
    const parts = folded.split('/')
    for (let index = 1; index < parts.length; index++) if (fileNames.has(parts.slice(0, index).join('/'))) throw new JotError('INVALID_INPUT', '备份中文件与目录路径冲突')
  }
  for (const required of ['.jot/config.json', '.jot/state.db']) if (!fileNames.has(required)) throw new JotError('INVALID_INPUT', '备份缺少必要的库配置或应用状态')
  if (data.objects) {
    const hashes = new Set(data.files.map(file => file.sha256))
    if (Object.keys(data.objects).some(hash => !hashes.has(hash))) throw new JotError('INVALID_INPUT', '备份包含无效的文件对象引用')
  }
  return data
}
