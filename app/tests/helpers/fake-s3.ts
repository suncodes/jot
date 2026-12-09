import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
interface FakeRequest { method: string; key: string; operation: string; partNumber?: number; uploadId?: string; bytes?: number; range?: string; prefix?: string; delimiter?: string }
interface FakeUpload { key: string; sha256?: string; parts: Map<number, { body: Buffer; etag: string }> }
export async function startFakeS3(options: { partDelayMs?: number; createDelayMs?: number; downloadDelayMs?: number; ignoreConditions?: boolean; bareConditionalEtag?: boolean } = {}) {
  const objects = new Map<string, { body: Buffer; sha256?: string }>()
  const requests: FakeRequest[] = [], uploads = new Map<string, FakeUpload>()
  const failedParts = new Map<number, { remaining: number; status: number }>()
  const created = new Set<() => void>(), partStarted = new Set<(partNumber: number) => void>()
  let rejectObjects = false, rejectAborts = false, rejectCompletion = false, rejectCleanup = false, activeParts = 0, maximumActiveParts = 0
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, 'http://localhost')
      const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean)
      const key = segments.slice(1).join('/')
      const partNumber = url.searchParams.has('partNumber') ? Number(url.searchParams.get('partNumber')) : undefined
      const uploadId = url.searchParams.get('uploadId') ?? undefined
      const entry: FakeRequest = { method: request.method!, key, operation: request.method!.toLowerCase(), partNumber, uploadId, range: request.headers.range }
      requests.push(entry)
      if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) { response.writeHead(403); response.end(); return }
      if (request.method === 'POST' && url.searchParams.has('uploads')) {
        entry.operation = 'create-multipart'
        const id = randomUUID()
        uploads.set(id, { key, sha256: request.headers['x-amz-meta-sha256'] as string | undefined, parts: new Map() })
        for (const listener of created) listener()
        if (options.createDelayMs) await delay(options.createDelayMs)
        response.writeHead(200, { 'content-type': 'application/xml' })
        response.end(`<InitiateMultipartUploadResult><Bucket>fixture</Bucket><Key>${xml(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
        return
      }
      if (uploadId) {
        const upload = uploads.get(uploadId)
        if (request.method === 'DELETE') {
          entry.operation = 'abort-multipart'
          if (rejectAborts) { response.writeHead(403); response.end(); return }
          if (!upload || upload.key !== key) { response.writeHead(404); response.end(); return }
          uploads.delete(uploadId); response.writeHead(204); response.end(); return
        }
        if (!upload || upload.key !== key) { response.writeHead(404); response.end(); return }
        if (request.method === 'PUT' && partNumber) {
          entry.operation = 'upload-part'; activeParts++; maximumActiveParts = Math.max(maximumActiveParts, activeParts)
          try {
            const chunks: Buffer[] = []
            for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
            const body = Buffer.concat(chunks); entry.bytes = body.length
            for (const listener of partStarted) listener(partNumber)
            if (options.partDelayMs) await delay(options.partDelayMs)
            const failure = failedParts.get(partNumber)
            if (failure && failure.remaining > 0) { failure.remaining--; response.writeHead(failure.status); response.end(); return }
            if (rejectObjects) { response.writeHead(403); response.end(); return }
            if (!uploads.has(uploadId)) { response.writeHead(404); response.end(); return }
            const etag = '"' + createHash('md5').update(body).digest('hex') + '"'
            upload.parts.set(partNumber, { body, etag })
            response.writeHead(200, { etag }); response.end(); return
          } finally { activeParts-- }
        }
        if (request.method === 'POST') {
          entry.operation = 'complete-multipart'
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
          if (rejectCompletion) { response.writeHead(500); response.end(); return }
          const payload = Buffer.concat(chunks).toString('utf8')
          const parts = [...payload.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(match => ({ number: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(match[1]!)?.[1]), etag: /<ETag>([^<]+)<\/ETag>/.exec(match[1]!)?.[1]?.replace(/&quot;/g, '"') }))
          if (!parts.length || parts.some((part, index) => part.number !== index + 1 || upload.parts.get(part.number)?.etag !== part.etag
            || index < parts.length - 1 && upload.parts.get(part.number)!.body.length < 5 * 1024 * 1024)) { response.writeHead(400); response.end(); return }
          const body = Buffer.concat(parts.map(part => upload.parts.get(part.number)!.body))
          if (upload.sha256 && createHash('sha256').update(body).digest('hex') !== upload.sha256) { response.writeHead(400); response.end(); return }
          const etag = '"' + createHash('md5').update(body).digest('hex') + '-' + parts.length + '"'
          objects.set(key, { body, sha256: upload.sha256 }); uploads.delete(uploadId)
          response.writeHead(200, { 'content-type': 'application/xml' })
          response.end(`<CompleteMultipartUploadResult><Location>http://localhost/fixture/${xml(key)}</Location><Bucket>fixture</Bucket><Key>${xml(key)}</Key><ETag>${xml(etag)}</ETag></CompleteMultipartUploadResult>`)
          return
        }
      }
      if (url.searchParams.has('list-type')) {
        const prefix = url.searchParams.get('prefix') ?? ''
        const delimiter = url.searchParams.get('delimiter') ?? ''
        entry.prefix = prefix; entry.delimiter = delimiter
        const offset = Number(url.searchParams.get('continuation-token') ?? 0)
        const grouped = new Map<string, { body: Buffer } | null>()
        for (const [name, item] of objects) {
          if (!name.startsWith(prefix)) continue
          const remainder = name.slice(prefix.length), boundary = delimiter ? remainder.indexOf(delimiter) : -1
          if (boundary >= 0) grouped.set(prefix + remainder.slice(0, boundary + delimiter.length), null)
          else grouped.set(name, item)
        }
        const items = [...grouped].sort(([first], [second]) => first < second ? -1 : 1)
        const page = items.slice(offset, offset + 2), more = offset + page.length < items.length
        response.writeHead(200, { 'content-type': 'application/xml' })
        response.end(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture</Name><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${offset + 2}</NextContinuationToken>` : ''}${page.map(([name, item]) => item ? `<Contents><Key>${xml(name)}</Key><Size>${item.body.length}</Size></Contents>` : `<CommonPrefixes><Prefix>${xml(name)}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`)
        return
      }
      if (request.method === 'PUT') {
        if (rejectObjects && key.includes('/objects/')) { response.writeHead(403); response.end(); return }
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
        const body = Buffer.concat(chunks)
        entry.bytes = body.length
        const existing = objects.get(key), etag = existing ? '"' + createHash('sha256').update(existing.body).digest('hex') + '"' : null
        if (!options.ignoreConditions && (request.headers['if-none-match'] === '*' && existing
          || request.headers['if-match'] && request.headers['if-match'] !== (options.bareConditionalEtag ? etag?.replace(/^"|"$/g, '') : etag))) { response.writeHead(412); response.end(); return }
        const sha256 = request.headers['x-amz-meta-sha256'] as string | undefined
        if (sha256 && createHash('sha256').update(body).digest('hex') !== sha256) { response.writeHead(400); response.end(); return }
        objects.set(key, { body, sha256 }); response.writeHead(200, { etag: '"' + createHash('sha256').update(body).digest('hex') + '"' }); response.end(); return
      }
      if (request.method === 'DELETE') {
        if (rejectCleanup) { response.writeHead(403); response.end(); return }
        objects.delete(key); response.writeHead(204); response.end(); return
      }
      const item = objects.get(key)
      if (!item) { response.writeHead(404); response.end(); return }
      response.writeHead(200, { 'content-length': item.body.length, etag: '"' + createHash('sha256').update(item.body).digest('hex') + '"', ...(item.sha256 ? { 'x-amz-meta-sha256': item.sha256 } : {}) })
      if (request.method === 'GET' && options.downloadDelayMs) {
        for (let offset = 0; offset < item.body.length; offset += 256 * 1024) {
          if (response.destroyed) return
          if (!response.write(item.body.subarray(offset, offset + 256 * 1024))) await once(response, 'drain')
          await delay(options.downloadDelayMs)
        }
        response.end(); return
      }
      response.end(request.method === 'HEAD' ? undefined : item.body)
    } catch { if (!response.destroyed) { if (!response.headersSent) response.writeHead(500); response.end() } }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects, requests, uploads, rejectUploads: (value: boolean) => { rejectObjects = value },
    rejectAborts: (value: boolean) => { rejectAborts = value }, rejectCompletion: (value: boolean) => { rejectCompletion = value },
    rejectCleanup: (value: boolean) => { rejectCleanup = value },
    failPart: (partNumber: number, remaining = 1, status = 500) => { failedParts.set(partNumber, { remaining, status }) },
    onCreate: (listener: () => void) => { created.add(listener) }, onPart: (listener: (partNumber: number) => void) => { partStarted.add(listener) },
    get maximumActiveParts() { return maximumActiveParts },
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }),
  }
}
