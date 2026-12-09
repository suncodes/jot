import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CloudCheckCleanupError, S3ObjectStore } from '../../electron/cloud/s3-store'
import { startFakeS3 } from '../helpers/fake-s3'

describe('S3 条件提交能力', () => {
  it.each([false, true])('验证并发条件写入与清理，服务忽略条件：%s', async ignoreConditions => {
    const remote = await startFakeS3({ ignoreConditions })
    const store = new S3ObjectStore({ endpoint: remote.endpoint, bucket: 'fixture', prefix: 'sync', region: 'us-east-1', forcePathStyle: true },
      { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, randomUUID())
    try {
      if (ignoreConditions) await expect(store.testConditionalWrites(AbortSignal.timeout(10000))).rejects.toThrow('未遵守条件写入')
      else await store.testConditionalWrites(AbortSignal.timeout(10000))
      expect(remote.objects.size).toBe(0)
    } finally { store.close(); await remote.close() }
  })
  it('兼容要求无引号 ETag 的服务，仍拒绝过期提交和并发竞争', async () => {
    const remote = await startFakeS3({ bareConditionalEtag: true })
    const store = new S3ObjectStore({ endpoint: remote.endpoint, bucket: 'fixture', prefix: 'sync', region: 'us-east-1', forcePathStyle: true },
      { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, randomUUID())
    try { await store.testConditionalWrites(AbortSignal.timeout(10000)); expect(remote.objects.size).toBe(0) }
    finally { store.close(); await remote.close() }
  })
  it('校验对象清理被拒绝时明确报告对象路径', async () => {
    const remote = await startFakeS3(), vaultId = randomUUID()
    remote.rejectCleanup(true)
    const store = new S3ObjectStore({ endpoint: remote.endpoint, bucket: 'fixture', prefix: 'sync', region: 'us-east-1', forcePathStyle: true },
      { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, vaultId)
    try {
      await expect(store.testConditionalWrites(AbortSignal.timeout(10000))).rejects.toBeInstanceOf(CloudCheckCleanupError)
      expect([...remote.objects.keys()][0]).toContain('sync/jot/' + vaultId + '/checks/conditional-')
    } finally { store.close(); await remote.close() }
  })
})
