import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { S3Client, AbortMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3ClientConfig } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { CloudConnection } from '@shared/cloud'
import { JotError } from '@shared/result'
import type { CloudCredentials } from './settings'

export interface RemoteObject { key: string; size: number; modifiedAt?: number }
export interface RemoteJson { value: unknown; etag: string }
export interface CloudObjectStore {
  readJson(key: string, signal: AbortSignal): Promise<unknown | null>
  writeJson(key: string, value: unknown, signal: AbortSignal): Promise<void>
  readVersionedJson(key: string, signal: AbortSignal): Promise<RemoteJson | null>
  writeConditionalJson(key: string, value: unknown, etag: string | null, signal: AbortSignal): Promise<void>
  testConditionalWrites(signal: AbortSignal): Promise<void>
  hasFile(key: string, size: number, sha256: string, signal: AbortSignal): Promise<boolean>
  upload(key: string, file: string, size: number, sha256: string, signal: AbortSignal, progress?: (loaded: number) => void): Promise<void>
  download(key: string, file: string, size: number, signal: AbortSignal, progress?: (loaded: number) => void): Promise<void>
  list(prefix: string, signal: AbortSignal): Promise<RemoteObject[]>
  listLibraries(signal: AbortSignal): Promise<string[]>
  remove(key: string, signal: AbortSignal): Promise<void>
  test(signal: AbortSignal): Promise<void>
  close(): void
}

const JSON_LIMIT = 16 * 1024 * 1024
export const MULTIPART_THRESHOLD = 32 * 1024 * 1024
export const MULTIPART_PART_SIZE = 8 * 1024 * 1024
export const MULTIPART_CONCURRENCY = 3
export class CloudRemoteError extends JotError {
  constructor(message: string, readonly retryable: boolean) { super('IO_ERROR', message) }
}
export class CloudMultipartCleanupError extends CloudRemoteError {
  constructor(key: string, uploadId: string) { super(`未完成分片会话清理失败，请核对 S3 权限并清理 ${key}（UploadId: ${uploadId}）`, false) }
}
export class CloudConditionalConflict extends CloudRemoteError {
  constructor() { super('远端版本已变化，请重新读取后计算同步计划', true) }
}
export class CloudConditionalUnsupported extends CloudRemoteError {
  constructor(message: string) { super(message, false) }
}
export class CloudCheckCleanupError extends CloudRemoteError {
  constructor(key: string) { super('连接校验对象清理未确认，请检查 DeleteObject 权限并核对：' + key, false) }
}
function missing(error: unknown): boolean {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } }
  return value.$metadata?.httpStatusCode === 404 || ['NotFound', 'NoSuchKey'].includes(value.name ?? '')
}

function reportProgress(size: number, notify?: (loaded: number) => void): (loaded: number) => void {
  let latest = 0, reported = -1, at = 0
  return loaded => {
    latest = Math.max(latest, Math.min(size, Math.max(0, loaded)))
    const now = Date.now()
    if (notify && latest !== reported && (reported < 0 || latest === size || now - at >= 100)) {
      reported = latest; at = now; notify(latest)
    }
  }
}

export class S3ObjectStore implements CloudObjectStore {
  private readonly client: S3Client
  private readonly bucket: string
  private readonly prefix: string
  private readonly librariesPrefix: string
  private readonly options: S3ClientConfig
  private bareConditionalEtag = false
  constructor(connection: CloudConnection, credentials: CloudCredentials, vaultId: string) {
    this.bucket = connection.bucket
    this.librariesPrefix = [connection.prefix, 'jot'].filter(Boolean).join('/') + '/'
    this.prefix = this.librariesPrefix + vaultId + '/'
    this.options = {
      region: connection.region, endpoint: connection.endpoint || undefined, forcePathStyle: connection.forcePathStyle, credentials,
      maxAttempts: 2, requestHandler: { connectionTimeout: 10000, socketTimeout: 60000, requestTimeout: 0 },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    }
    this.client = new S3Client(this.options)
  }

  private async request<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) {
      if (missing(error)) throw error
      if (error instanceof JotError) throw error
      const value = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      if (value.name === 'AbortError' || value.name === 'TimeoutError') throw new CloudRemoteError(value.name === 'AbortError' ? '云端操作已取消' : 'S3 请求超时，可稍后重试', true)
      const status = value.$metadata?.httpStatusCode
      if (status === 401 || status === 403) throw new CloudRemoteError('S3 认证或权限不足，请检查凭证及 Bucket / Prefix 权限', false)
      if (status === 409 || status === 412) throw new CloudConditionalConflict()
      if (status && status < 500 && status !== 429) throw new CloudRemoteError(`S3 请求失败（HTTP ${status}），请检查连接配置和服务兼容性`, false)
      throw new CloudRemoteError('无法连接 S3 服务，请检查网络或稍后重试', true)
    }
  }

  async readJson(key: string, signal: AbortSignal): Promise<unknown | null> {
    return (await this.readVersionedJson(key, signal))?.value ?? null
  }

  async readVersionedJson(key: string, signal: AbortSignal): Promise<RemoteJson | null> {
    return this.readAbsoluteJson(this.prefix + key, signal)
  }

  private async readAbsoluteJson(key: string, signal: AbortSignal): Promise<RemoteJson | null> {
    try {
      return await this.request(async () => {
        const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal })
        if (!result.Body || (result.ContentLength ?? 0) > JSON_LIMIT) { (result.Body as Readable | undefined)?.destroy(); throw new CloudRemoteError('云端清单超过允许大小', false) }
        const chunks: Buffer[] = []
        let size = 0
        try {
          for await (const chunk of result.Body as Readable) {
            signal.throwIfAborted()
            const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length
            if (size > JSON_LIMIT) throw new CloudRemoteError('云端清单超过允许大小', false)
            chunks.push(bytes)
          }
          try { return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, etag: result.ETag ?? '' } }
          catch { throw new CloudRemoteError('云端 JSON 清单已损坏，未执行恢复或覆盖', false) }
        } finally { (result.Body as Readable).destroy() }
      })
    } catch (error) { if (missing(error)) return null; throw error }
  }

  async writeJson(key: string, value: unknown, signal: AbortSignal): Promise<void> {
    const body = JSON.stringify(value)
    if (Buffer.byteLength(body) > JSON_LIMIT) throw new JotError('INVALID_INPUT', '备份清单超过 16 MiB，请拆分笔记库')
    await this.request(() => this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, Body: body, ContentType: 'application/json' }), { abortSignal: signal }))
  }

  async writeConditionalJson(key: string, value: unknown, etag: string | null, signal: AbortSignal): Promise<void> {
    if (etag === '') throw new CloudRemoteError('S3 未返回 ETag，无法安全提交同步版本', false)
    const body = JSON.stringify(value)
    if (Buffer.byteLength(body) > JSON_LIMIT) throw new JotError('INVALID_INPUT', '同步清单超过 16 MiB，请拆分笔记库')
    const bare = etag?.replace(/^"|"$/g, '') ?? null
    const send = (match: string | null) => this.request(() => this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, Body: body,
      ContentType: 'application/json', ...(match === null ? { IfNoneMatch: '*' } : { IfMatch: match }) }), { abortSignal: signal }))
    try { await send(this.bareConditionalEtag ? bare : etag) }
    catch (error) {
      if (!(error instanceof CloudConditionalConflict) || this.bareConditionalEtag || !etag || bare === etag) throw error
      const current = await this.readVersionedJson(key, signal)
      if (current?.etag !== etag) throw error
      await send(bare)
      this.bareConditionalEtag = true
    }
  }

  async testConditionalWrites(signal: AbortSignal): Promise<void> {
    const key = 'checks/conditional-' + randomUUID() + '.json'
    const rejected = async (operation: () => Promise<void>): Promise<void> => {
      try { await operation() }
      catch (error) { if (error instanceof CloudConditionalConflict) return; throw error }
      throw new CloudConditionalUnsupported('此 S3 服务未遵守条件写入，不能启用双向同步')
    }
    try {
      await this.writeConditionalJson(key, { revision: 0 }, null, signal)
      const first = await this.readVersionedJson(key, signal)
      if (!first?.etag) throw new CloudConditionalUnsupported('S3 未返回 ETag，不能启用双向同步')
      await rejected(() => this.writeConditionalJson(key, { revision: 1 }, null, signal))
      await this.writeConditionalJson(key, { revision: 2 }, first.etag, signal)
      await rejected(() => this.writeConditionalJson(key, { revision: 3 }, first.etag, signal))
      const current = await this.readVersionedJson(key, signal)
      if (!current?.etag) throw new CloudConditionalUnsupported('S3 未返回 ETag，不能启用双向同步')
      const competitors = await Promise.allSettled([4, 5].map(revision => this.writeConditionalJson(key, { revision }, current.etag, signal)))
      if (competitors.filter(item => item.status === 'fulfilled').length !== 1
        || competitors.some(item => item.status === 'rejected' && !(item.reason instanceof CloudConditionalConflict))) {
        throw new CloudConditionalUnsupported('S3 并发条件写入校验失败，不能启用双向同步')
      }
    } finally {
      try { await this.request(() => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }), { abortSignal: AbortSignal.timeout(10000) })) }
      catch { throw new CloudCheckCleanupError(this.prefix + key) }
    }
  }

  async hasFile(key: string, size: number, sha256: string, signal: AbortSignal): Promise<boolean> {
    try {
      const result = await this.request(() => this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }), { abortSignal: signal }))
      if (result.ContentLength !== size || result.Metadata?.sha256 !== sha256) throw new CloudRemoteError('云端同名内容对象校验不符，已停止发布备份', false)
      return true
    } catch (error) { if (missing(error)) return false; throw error }
  }

  private multipartClient(signal: AbortSignal): S3Client {
    const handler = this.client.config.requestHandler
    return new S3Client({ ...this.options, requestHandler: {
      metadata: handler.metadata,
      handle: (...parameters: Parameters<typeof handler.handle>) => {
        const [request, options] = parameters
        const controlRequest = request.method === 'POST' && Object.hasOwn(request.query ?? {}, 'uploads')
          || request.method === 'DELETE' && Object.hasOwn(request.query ?? {}, 'uploadId')
        return handler.handle(request, { ...options, abortSignal: controlRequest ? AbortSignal.timeout(30000) : signal })
      },
      destroy: () => {},
    } })
  }

  private async uploadParts(key: string, body: Readable, size: number, sha256: string, signal: AbortSignal, progress: (loaded: number) => void): Promise<void> {
    const client = this.multipartClient(signal)
    const upload = new Upload({ client, params: { Bucket: this.bucket, Key: this.prefix + key, Body: body, ContentLength: size, Metadata: { sha256 } },
      partSize: MULTIPART_PART_SIZE, queueSize: MULTIPART_CONCURRENCY, leavePartsOnError: false })
    upload.on('httpUploadProgress', event => progress(event.loaded ?? 0))
    const abort = () => { body.destroy() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      await upload.done()
    } catch (error) {
      if (upload.uploadId) {
        try {
          await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: this.prefix + key, UploadId: upload.uploadId }), { abortSignal: AbortSignal.timeout(30000) })
        } catch (cleanupError) { if (!missing(cleanupError)) throw new CloudMultipartCleanupError(this.prefix + key, upload.uploadId) }
      }
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      upload.removeAllListeners('httpUploadProgress')
      client.destroy()
    }
  }

  async upload(key: string, file: string, size: number, sha256: string, signal: AbortSignal, progress?: (loaded: number) => void): Promise<void> {
    signal.throwIfAborted()
    const body = fs.createReadStream(file)
    const report = reportProgress(size, progress)
    try {
      report(0)
      if (size > MULTIPART_THRESHOLD) await this.request(() => this.uploadParts(key, body, size, sha256, signal, report))
      else await this.request(() => this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, Body: body, ContentLength: size, Metadata: { sha256 }, ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64') }), { abortSignal: signal }))
      if (!await this.hasFile(key, size, sha256, signal)) throw new CloudRemoteError('上传后的对象不存在，未发布备份', true)
      report(size)
    } finally { body.destroy() }
  }

  async download(key: string, file: string, size: number, signal: AbortSignal, progress?: (loaded: number) => void): Promise<void> {
    signal.throwIfAborted()
    const report = reportProgress(size, progress)
    await this.request(async () => {
      report(0)
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }), { abortSignal: signal })
      const body = result.Body as Readable | undefined
      if (!body) throw new CloudRemoteError('云端备份对象为空', false)
      if (result.ContentLength !== undefined && result.ContentLength !== size) { body.destroy(); throw new CloudRemoteError('云端备份对象大小不符', false) }
      let received = 0
      const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        if (received <= size) report(received)
        callback(received > size ? new CloudRemoteError('备份对象大小不符', false) : null, chunk)
      } })
      await pipeline(body, limit, fs.createWriteStream(file, { flags: 'wx' }), { signal })
      if (received !== size) throw new CloudRemoteError('云端备份对象下载不完整', true)
      report(size)
    })
  }

  async list(prefix: string, signal: AbortSignal): Promise<RemoteObject[]> {
    const items: RemoteObject[] = []
    let token: string | undefined
    const tokens = new Set<string>()
    do {
      const page = await this.request(() => this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.prefix + prefix, ContinuationToken: token, MaxKeys: 1000 }), { abortSignal: signal }))
      for (const item of page.Contents ?? []) if (item.Key?.startsWith(this.prefix + prefix)) {
        items.push({ key: item.Key.slice(this.prefix.length), size: item.Size ?? 0, modifiedAt: item.LastModified?.getTime() })
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
      if (page.IsTruncated && (!token || tokens.has(token))) throw new CloudRemoteError('S3 返回了无效的分页游标', false)
      if (token) tokens.add(token)
      if (items.length > 100000) throw new CloudRemoteError('远端清单过大，请缩小备份范围', false)
    } while (token)
    return items
  }

  async listLibraries(signal: AbortSignal): Promise<string[]> {
    const libraries = new Set<string>(), tokens = new Set<string>()
    let token: string | undefined
    do {
      const page = await this.request(() => this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.librariesPrefix,
        Delimiter: '/', MaxKeys: 1000, ContinuationToken: token }), { abortSignal: signal }))
      for (const { Prefix: prefix } of page.CommonPrefixes ?? []) {
        if (!prefix?.startsWith(this.librariesPrefix) || !prefix.endsWith('/')) throw new CloudRemoteError('S3 返回了无效的笔记库目录', false)
        const name = prefix.slice(this.librariesPrefix.length, -1)
        if (/^[0-9a-f-]{36}$/i.test(name)) libraries.add(name)
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
      if (page.IsTruncated && (!token || tokens.has(token))) throw new CloudRemoteError('S3 返回了无效的分页游标', false)
      if (token) tokens.add(token)
      if (libraries.size > 10000 || tokens.size > 10000) throw new CloudRemoteError('笔记库列表过大，请缩小 Prefix 范围', false)
    } while (token)
    return [...libraries]
  }

  async remove(key: string, signal: AbortSignal): Promise<void> {
    try {
      await this.request(() => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }), { abortSignal: signal }))
    } catch (error) { if (!missing(error)) throw error }
  }

  async test(signal: AbortSignal): Promise<void> {
    const key = 'checks/' + randomUUID() + '.json'
    let created = false
    let cleanupError: unknown
    try {
      created = true
      await this.writeJson(key, { check: key }, signal)
      const read = await this.readJson(key, signal) as { check?: string } | null
      if (read?.check !== key || !(await this.list(key, signal)).some(item => item.key === key)) throw new CloudRemoteError('S3 读写或列表校验失败', false)
    } finally {
      if (created) {
        const cleanup = new AbortController(), timer = setTimeout(() => cleanup.abort(), 10000)
        try { await this.request(() => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }), { abortSignal: cleanup.signal })) }
        catch (error) { cleanupError = error }
        finally { clearTimeout(timer) }
      }
      if (cleanupError) throw new CloudCheckCleanupError(this.prefix + key)
    }
  }

  close(): void { this.client.destroy() }
}
