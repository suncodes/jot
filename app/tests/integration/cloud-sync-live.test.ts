import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { expect, it } from 'vitest'
import { S3ObjectStore } from '../../electron/cloud/s3-store'
import { cleanupLivePrefix, decryptLiveCredentials, loadLiveSource, sourceSettingsUnchanged } from '../helpers/cloud-live'
import { liveSyncScenario } from '../helpers/cloud-sync-live'

it('真实 S3 条件提交、双设备大附件同步、冲突保留与删除回收', async () => {
  const root = process.env.JOT_CLOUD_LIVE_ROOT!, runId = process.env.JOT_CLOUD_LIVE_RUN_ID!, reportFile = process.env.JOT_CLOUD_LIVE_REPORT!
  if (process.env.JOT_CLOUD_LIVE !== '1' || !root || !/^[0-9a-f-]{36}$/i.test(runId)) throw new Error('请使用真实 S3 隔离测试入口')
  const source = await loadLiveSource(), credentials = await decryptLiveCredentials(source, root), vaultId = randomUUID()
  const connection = { ...source.connection, prefix: [source.connection.prefix, '__jot_isolated_tests', runId, 'sync-protocol'].filter(Boolean).join('/') }
  const store = new S3ObjectStore(connection, credentials, vaultId)
  const report = { protocol: { passed: false, cleanup: null as unknown, diagnostics: [] as unknown[] }, sync: null as unknown, sourceSettingsUnchanged: false, cases: [] }
  try {
    await store.testConditionalWrites(AbortSignal.timeout(60000))
    report.protocol.passed = true
    expect(await store.list('checks/', AbortSignal.timeout(10000))).toEqual([])
    report.sync = await liveSyncScenario(root, connection, credentials, vaultId)
  } catch (error) {
    if (report.protocol.passed) throw error
    const client = new S3Client({ endpoint: connection.endpoint, region: connection.region, forcePathStyle: connection.forcePathStyle, credentials, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })
    try {
      const key = 'checks/diagnostic.json', body = JSON.stringify({ revision: 0 })
      await store.writeConditionalJson(key, { revision: 0 }, null, AbortSignal.timeout(10000))
      const before = await store.readVersionedJson(key, AbortSignal.timeout(10000))
      report.protocol.diagnostics.push({ returnedEtag: before?.etag, expectedMd5: createHash('md5').update(body).digest('hex') })
      for (const etag of [before!.etag, before!.etag.replace(/^"|"$/g, ''), '"stale-etag"']) {
        try {
          const response = await client.send(new PutObjectCommand({ Bucket: connection.bucket, Key: [connection.prefix, 'jot', vaultId, key].join('/'),
            Body: JSON.stringify({ revision: 1 }), ContentType: 'application/json', IfMatch: etag }), { abortSignal: AbortSignal.timeout(10000) })
          report.protocol.diagnostics.push({ condition: etag, status: response.$metadata.httpStatusCode })
        } catch (problem) {
          const response = problem as { name?: string; $metadata?: { httpStatusCode?: number } }
          report.protocol.diagnostics.push({ condition: etag, status: response.$metadata?.httpStatusCode, error: response.name })
        }
      }
    } finally { client.destroy() }
    throw error
  } finally {
    store.close()
    const cleanup = await Promise.allSettled([cleanupLivePrefix(connection, credentials, vaultId, runId), cleanupLivePrefix(connection, credentials, 'shares', runId)])
    report.protocol.cleanup = { library: cleanup[0], shares: cleanup[1] }
    report.sourceSettingsUnchanged = await sourceSettingsUnchanged(source)
    await fs.writeFile(path.resolve(reportFile), JSON.stringify(report, null, 2), 'utf8')
    expect(report.sourceSettingsUnchanged).toBe(true)
    for (const result of cleanup) {
      if (result.status === 'rejected') throw result.reason
      expect(result.value.currentObjectsRemaining + result.value.incompleteUploadsRemaining + (result.value.historicalVersionsRemaining ?? 0)).toBe(0)
    }
  }
})
