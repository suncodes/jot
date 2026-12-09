import { scrypt } from 'node:crypto'
import { z } from 'zod'
import { JotError } from '@shared/result'
import { cloudId } from './schema'
import { CloudConditionalConflict, type CloudObjectStore } from './s3-store'

export const SHARE_NAMESPACE = 'shares'
const markerKey = 'sync/share.json'
const sharedCode = z.object({ version: z.literal(1), code: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const sharedVault = z.object({ version: z.literal(1), vaultId: cloudId }).strict()

export async function shareCode(passphrase: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, 'jot-s3-sync-share-v1', 32, (error, bytes) => {
      if (error) reject(error)
      else resolve(bytes.toString('hex'))
    })
  })
}

export async function lookupShare(index: CloudObjectStore, code: string, signal: AbortSignal): Promise<string> {
  const reference = sharedVault.safeParse(await index.readJson(code + '.json', signal))
  if (!reference.success) throw new JotError('NOT_FOUND', '未找到对应的云端笔记库，请核对共享口令和 S3 设置')
  return reference.data.vaultId
}

export async function checkShare(store: CloudObjectStore, code: string, signal: AbortSignal): Promise<void> {
  const marker = sharedCode.safeParse(await store.readJson(markerKey, signal))
  if (!marker.success || marker.data.code !== code) throw new JotError('NOT_FOUND', '共享口令已失效，请输入当前口令')
}

export async function publishShare(index: CloudObjectStore, store: CloudObjectStore, vaultId: string, code: string, signal: AbortSignal): Promise<void> {
  const current = await store.readVersionedJson(markerKey, signal)
  const previous = current ? sharedCode.parse(current.value) : undefined
  try { await index.writeConditionalJson(code + '.json', { version: 1, vaultId }, null, signal) }
  catch (error) {
    if (!(error instanceof CloudConditionalConflict)) throw error
    const owner = await lookupShare(index, code, signal)
    if (owner !== vaultId) throw new JotError('CONFLICT', '这个口令已用于另一个笔记库，请设置不同的口令')
  }
  if (previous?.code === code) return
  await store.writeConditionalJson(markerKey, { version: 1, code }, current?.etag ?? null, signal)
}
