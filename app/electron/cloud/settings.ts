import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CloudSettings, CloudSettingsInput } from '@shared/cloud'
import { JotError } from '@shared/result'
import type { SecretStore } from '../settings/settings'
import { writeJson } from '../util/fs'
import { cloudId, cloudSettingsInput } from './schema'

export interface CloudCredentials { accessKeyId: string; secretAccessKey: string }
export interface StoredCloudSettings extends Omit<CloudSettings, 'hasCredentials'> { credentialsEnc?: string; deviceId: string }
const credentials = z.object({ accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1) }).strict()

export class CloudSettingsStore {
  private writes: Promise<unknown> = Promise.resolve()
  constructor(private readonly directory: string, private readonly secrets: SecretStore) {}

  defaults(vaultId: string): StoredCloudSettings {
    return { vaultId, deviceId: randomUUID(), enabled: false, intervalMinutes: 5, endpoint: '', region: 'us-east-1', bucket: '', prefix: '', forcePathStyle: false }
  }

  async load(vaultId: string): Promise<StoredCloudSettings> {
    try {
      const data = JSON.parse(await fs.readFile(this.file(vaultId), 'utf8')) as StoredCloudSettings
      const { credentialsEnc: encrypted, vaultId: savedVaultId, deviceId, ...input } = data
      if (savedVaultId !== vaultId || !cloudId.safeParse(deviceId).success || !cloudSettingsInput.safeParse(input).success
        || encrypted !== undefined && typeof encrypted !== 'string') throw new Error('格式错误')
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.defaults(vaultId)
      throw new JotError('INVALID_INPUT', '本机云备份配置损坏，请检查 cloud 目录中的配置文件')
    }
  }

  view(data: StoredCloudSettings): CloudSettings {
    const { credentialsEnc, deviceId: _deviceId, ...view } = data
    return { ...view, hasCredentials: !!credentialsEnc }
  }

  resolve(data: StoredCloudSettings): CloudCredentials {
    if (!data.credentialsEnc) throw new JotError('INVALID_INPUT', '请先配置 S3 凭证')
    try { return credentials.parse(JSON.parse(this.secrets.decrypt(data.credentialsEnc))) }
    catch { throw new JotError('IO_ERROR', 'S3 凭证无法解密，请重新配置') }
  }

  prepare(previous: StoredCloudSettings, input: CloudSettingsInput): StoredCloudSettings {
    const parsed = cloudSettingsInput.safeParse(input)
    if (!parsed.success) throw new JotError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'S3 配置无效')
    const { accessKeyId, secretAccessKey, ...settings } = parsed.data
    let encrypted = previous.credentialsEnc
    if (accessKeyId !== undefined) {
      if (!accessKeyId) encrypted = undefined
      else {
        try { encrypted = this.secrets.encrypt(JSON.stringify({ accessKeyId, secretAccessKey })) }
        catch { throw new JotError('WRITE_DENIED', '系统加密不可用，S3 凭证未保存') }
      }
    }
    if (settings.enabled && !encrypted) throw new JotError('INVALID_INPUT', '启用自动备份前请配置 S3 凭证')
    const connectionChanged = ['endpoint', 'bucket', 'prefix', 'region', 'forcePathStyle'].some(key => settings[key as keyof typeof settings] !== previous[key as keyof StoredCloudSettings])
    if (connectionChanged && accessKeyId === undefined && previous.bucket) throw new JotError('INVALID_INPUT', '更改远端连接时请重新填写凭证')
    return { ...settings, prefix: settings.prefix.replace(/^\/+|\/+$/g, ''), endpoint: settings.endpoint.replace(/\/+$/, ''), vaultId: previous.vaultId, deviceId: previous.deviceId, ...(encrypted ? { credentialsEnc: encrypted } : {}) }
  }

  save(data: StoredCloudSettings): Promise<void> {
    const pending = this.writes.then(() => writeJson(this.file(data.vaultId), data))
    this.writes = pending.catch(() => {})
    return pending
  }

  private file(vaultId: string): string {
    if (!cloudId.safeParse(vaultId).success) throw new JotError('INVALID_INPUT', '库标识无效')
    return path.join(this.directory, vaultId, 'settings.json')
  }
}
