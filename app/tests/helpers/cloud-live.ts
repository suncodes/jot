import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomFillSync } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { AbortMultipartUploadCommand, DeleteObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { CloudConnection, CloudSettingsInput } from '@shared/cloud'
import type { CloudCredentials } from '../../electron/cloud/settings'
import { cloudSettingsInput } from '../../electron/cloud/schema'

export interface LiveSource { connection: CloudConnection; file: string; userData: string; settingsHash: string }
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

export async function loadLiveSource(): Promise<LiveSource> {
  if (process.env.JOT_CLOUD_LIVE !== '1') throw new Error('未启用真实 S3 隔离测试')
  const userData = path.join(process.env.APPDATA ?? '', 'jot'), base = path.join(userData, 'cloud')
  const requested = process.env.JOT_CLOUD_SOURCE_VAULT_ID
  if (requested && !/^[0-9a-f-]{36}$/i.test(requested)) throw new Error('来源库标识无效')
  const candidates: LiveSource[] = []
  for (const entry of await fs.readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name) || requested && requested !== entry.name) continue
    const file = path.join(base, entry.name, 'settings.json')
    const bytes = await fs.readFile(file).catch(() => null)
    if (!bytes) continue
    const stored = JSON.parse(bytes.toString('utf8')) as CloudSettingsInput & { credentialsEnc?: string }
    if (!stored.credentialsEnc || !stored.bucket) continue
    const connection = { endpoint: stored.endpoint, region: stored.region, bucket: stored.bucket, prefix: stored.prefix, forcePathStyle: stored.forcePathStyle }
    if (!cloudSettingsInput.safeParse({ ...connection, enabled: false, intervalMinutes: 5 }).success) throw new Error('已保存的 S3 连接配置无效')
    candidates.push({ connection, file, userData, settingsHash: digest(bytes) })
  }
  if (candidates.length !== 1) throw new Error('需要唯一的已配置 S3 连接；多库时请设置 JOT_CLOUD_SOURCE_VAULT_ID')
  return candidates[0]!
}

export async function decryptLiveCredentials(source: LiveSource, runRoot: string): Promise<CloudCredentials> {
  const userData = await fs.mkdtemp(path.join(runRoot, 'credential-helper-'))
  const state = JSON.parse(await fs.readFile(path.join(source.userData, 'Local State'), 'utf8')) as { os_crypt?: { encrypted_key?: string } }
  if (!state.os_crypt?.encrypted_key) throw new Error('无法读取系统加密的 S3 凭证主密钥')
  await fs.writeFile(path.join(userData, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: state.os_crypt.encrypted_key } }), { encoding: 'utf8', mode: 0o600 })
  const require = createRequire(import.meta.url), electron = require('electron') as string
  const helper = path.resolve(import.meta.dirname, '../../scripts/cloud-credentials.mjs')
  return new Promise<CloudCredentials>((resolve, reject) => {
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE
    const child = spawn(electron, ['--user-data-dir=' + userData, helper, '--source-settings', source.file, '--isolated-user-data', userData], {
      stdio: ['ignore', 'pipe', 'pipe'], env: environment, windowsHide: true,
    })
    let output = '', stage = 'starting'
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('系统凭证解密进程超时（' + stage + '）')) }, 30000)
    child.stdout.on('data', (bytes: Buffer) => {
      output += bytes.toString('utf8')
      if (output.length > 65536) { child.kill('SIGTERM'); reject(new Error('系统凭证进程响应异常')) }
    })
    child.stderr.on('data', (bytes: Buffer) => { const match = /JOT_CLOUD_HELPER_STAGE (loaded|ready)/.exec(bytes.toString('utf8')); if (match) stage = match[1]! })
    child.once('error', () => { clearTimeout(timer); reject(new Error('无法启动系统凭证解密进程')) })
    child.once('close', () => {
      clearTimeout(timer)
      try {
        const line = output.split(/\r?\n/).find(value => value.startsWith('JOT_CLOUD_CREDENTIALS '))
        const result = line ? JSON.parse(line.slice('JOT_CLOUD_CREDENTIALS '.length)) as { ok?: boolean; credentials?: CloudCredentials } : null
        output = ''
        if (!result?.ok || !result.credentials?.accessKeyId || !result.credentials.secretAccessKey) throw new Error('解密失败')
        resolve(result.credentials)
      } catch { output = ''; reject(new Error('系统无法在隔离进程中解密已保存的 S3 凭证')) }
    })
  })
}

export async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes as Buffer)
  return hash.digest('hex')
}

export async function writeRandomAttachment(file: string, size: number): Promise<string> {
  const handle = await fs.open(file, 'wx'), hash = createHash('sha256'), chunk = Buffer.allocUnsafe(1024 * 1024)
  try {
    for (let remaining = size; remaining > 0;) {
      const length = Math.min(remaining, chunk.length), bytes = randomFillSync(chunk.subarray(0, length))
      let written = 0
      while (written < length) written += (await handle.write(bytes, written, length - written)).bytesWritten
      hash.update(bytes); remaining -= length
    }
  } finally { await handle.close(); chunk.fill(0) }
  return hash.digest('hex')
}

function livePrefix(connection: CloudConnection, vaultId: string, runId: string): string {
  const marker = '__jot_isolated_tests/' + runId + '/'
  const isolatedSyncIndex = vaultId === 'shares' && connection.prefix.endsWith(marker + 'sync-protocol')
  if (!connection.prefix.includes(marker) || !/^[0-9a-f-]{36}$/i.test(runId) || (!isolatedSyncIndex && !/^[0-9a-f-]{36}$/i.test(vaultId))) throw new Error('远端测试前缀归属不符，拒绝清理')
  return [connection.prefix, 'jot', vaultId].filter(Boolean).join('/') + '/'
}

function liveClient(connection: CloudConnection, credentials: CloudCredentials, maxAttempts = 2): S3Client {
  return new S3Client({ region: connection.region, endpoint: connection.endpoint || undefined, forcePathStyle: connection.forcePathStyle, credentials,
    maxAttempts, requestHandler: { connectionTimeout: 10000, socketTimeout: 60000, requestTimeout: 0 }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })
}

async function listLiveMultipart(client: S3Client, bucket: string, prefix: string): Promise<{ Key: string; UploadId: string }[]> {
  const uploads: { Key: string; UploadId: string }[] = [], markers = new Set<string>()
  let keyMarker: string | undefined, uploadMarker: string | undefined
  do {
    const response = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker: keyMarker, UploadIdMarker: uploadMarker }))
    for (const item of response.Uploads ?? []) if (item.Key && item.UploadId) {
      if (!item.Key.startsWith(prefix)) throw new Error('分片会话超出本次隔离前缀')
      uploads.push({ Key: item.Key, UploadId: item.UploadId })
    }
    keyMarker = response.IsTruncated ? response.NextKeyMarker : undefined
    uploadMarker = response.IsTruncated ? response.NextUploadIdMarker : undefined
    const marker = `${keyMarker}:${uploadMarker}`
    if (response.IsTruncated && (!keyMarker || markers.has(marker))) throw new Error('分片会话分页异常')
    markers.add(marker)
  } while (keyMarker)
  return uploads
}

export async function countLiveMultipart(connection: CloudConnection, credentials: CloudCredentials, vaultId: string, runId: string): Promise<number> {
  const prefix = livePrefix(connection, vaultId, runId), client = liveClient(connection, credentials)
  try { return (await listLiveMultipart(client, connection.bucket, prefix)).length }
  finally { client.destroy() }
}

export interface CleanupResult { currentObjectsRemaining: number; historicalVersionsRemaining: number | null; incompleteUploadsRemaining: number; abortedMultipartUploads: number; removed: number; versionCleanup: 'checked' | 'unsupported-or-denied' }
export async function cleanupLivePrefix(connection: CloudConnection, credentials: CloudCredentials, vaultId: string, runId: string): Promise<CleanupResult> {
  const prefix = livePrefix(connection, vaultId, runId), client = liveClient(connection, credentials)
  let removed = 0
  const deleteItems = async (items: { Key: string; VersionId?: string }[]) => {
    if (items.some(item => !item.Key.startsWith(prefix))) throw new Error('对象超出本次测试前缀，拒绝清理')
    for (const item of items) {
      await client.send(new DeleteObjectCommand({ Bucket: connection.bucket, ...item }))
      removed++
    }
  }
  const listCurrent = async () => {
    const items: { Key: string }[] = []
    let continuation: string | undefined
    do {
      const response = await client.send(new ListObjectsV2Command({ Bucket: connection.bucket, Prefix: prefix, ContinuationToken: continuation }))
      for (const item of response.Contents ?? []) if (item.Key) items.push({ Key: item.Key })
      continuation = response.IsTruncated ? response.NextContinuationToken : undefined
      if (response.IsTruncated && !continuation) throw new Error('远端清理分页异常')
    } while (continuation)
    return items
  }
  try {
    const unfinished = await listLiveMultipart(client, connection.bucket, prefix)
    for (const upload of unfinished) await client.send(new AbortMultipartUploadCommand({ Bucket: connection.bucket, ...upload }))
    await deleteItems(await listCurrent())
    let versionCleanup: CleanupResult['versionCleanup'] = 'checked', historicalVersionsRemaining: number | null = 0
    try {
      const versions: { Key: string; VersionId: string }[] = []
      let keyMarker: string | undefined, versionMarker: string | undefined
      do {
        const response = await client.send(new ListObjectVersionsCommand({ Bucket: connection.bucket, Prefix: prefix, KeyMarker: keyMarker, VersionIdMarker: versionMarker }))
        for (const item of [...(response.Versions ?? []), ...(response.DeleteMarkers ?? [])]) if (item.Key && item.VersionId) versions.push({ Key: item.Key, VersionId: item.VersionId })
        keyMarker = response.IsTruncated ? response.NextKeyMarker : undefined
        versionMarker = response.IsTruncated ? response.NextVersionIdMarker : undefined
        if (response.IsTruncated && !keyMarker) throw new Error('远端版本清理分页异常')
      } while (keyMarker)
      await deleteItems(versions)
      const remaining = await client.send(new ListObjectVersionsCommand({ Bucket: connection.bucket, Prefix: prefix, MaxKeys: 1 }))
      historicalVersionsRemaining = (remaining.Versions?.length ?? 0) + (remaining.DeleteMarkers?.length ?? 0)
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      if (![400, 403, 405, 501].includes(status ?? 0)) throw error
      versionCleanup = 'unsupported-or-denied'; historicalVersionsRemaining = null
    }
    return { currentObjectsRemaining: (await listCurrent()).length, historicalVersionsRemaining,
      incompleteUploadsRemaining: (await listLiveMultipart(client, connection.bucket, prefix)).length, abortedMultipartUploads: unfinished.length, removed, versionCleanup }
  } finally { client.destroy() }
}

export async function sourceSettingsUnchanged(source: LiveSource): Promise<boolean> { return digest(await fs.readFile(source.file)) === source.settingsHash }

export async function probeLiveUpload(connection: CloudConnection, credentials: CloudCredentials, vaultId: string, runId: string, file: string, size: number, sha256: string): Promise<{ httpStatus?: number; server?: string; contentType?: string }> {
  if (!connection.prefix.includes('__jot_isolated_tests/' + runId + '/')) throw new Error('诊断上传超出隔离前缀')
  const key = [connection.prefix, 'jot', vaultId, 'diagnostics', 'size-limit-probe.bin'].join('/')
  const body = createReadStream(file)
  const client = liveClient(connection, credentials, 1)
  try {
    const result = await client.send(new PutObjectCommand({ Bucket: connection.bucket, Key: key, Body: body, ContentLength: size, Metadata: { sha256 }, ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64') }))
    return { httpStatus: result.$metadata.httpStatusCode }
  } catch (error) {
    const response = error as { $metadata?: { httpStatusCode?: number }; $response?: { statusCode?: number; headers?: Record<string, string> } }
    return { httpStatus: response.$metadata?.httpStatusCode ?? response.$response?.statusCode,
      server: response.$response?.headers?.server, contentType: response.$response?.headers?.['content-type'] }
  } finally { body.destroy(); client.destroy() }
}
