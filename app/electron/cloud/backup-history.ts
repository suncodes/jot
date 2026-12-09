import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { ulid } from 'ulid'
import { z } from 'zod'
import type { CloudFile, CloudSnapshot } from '@shared/cloud'
import { JotError } from '@shared/result'
import { backupSnapshotKey, cloudId, parseSnapshot, snapshotKey } from './schema'
import { CloudConditionalConflict, type CloudObjectStore } from './s3-store'

export const DAY_MS = 24 * 60 * 60 * 1000
export const BACKUP_VERIFY_MS = 7 * DAY_MS
const catalogKey = 'backup/index.json'
const managedPrefix = 'backup/objects/'
const recordSchema = z.object({ key: backupSnapshotKey, createdAt: z.string().datetime(), retiredAt: z.string().datetime().optional() }).strict()
const catalogSchema = z.object({ version: z.literal(1), revision: cloudId, entries: z.array(recordSchema).max(100000) }).strict()
type Record = z.infer<typeof recordSchema>
interface Index { entries: Record[]; etag: string | null }
interface Point { key: string; createdAt: string }
type Upload = (file: CloudFile, key: string, known: number | undefined, position: number) => Promise<void>

export function backupObjectKey(snapshot: CloudSnapshot, file: CloudFile): string {
  const generation = snapshot.objects?.[file.sha256]
  return generation ? managedPrefix + generation + '/' + file.sha256 : 'objects/' + file.sha256
}

function nextCollection(entries: Record[]): number | undefined {
  let next = Infinity
  for (const item of entries) if (item.retiredAt) next = Math.min(next, Date.parse(item.retiredAt) + DAY_MS)
  return Number.isFinite(next) ? next : undefined
}

export class BackupHistory {
  constructor(private readonly store: CloudObjectStore, private readonly vaultId: string) {}

  private async index(signal: AbortSignal): Promise<Index> {
    const value = await this.store.readVersionedJson(catalogKey, signal)
    if (!value) return { entries: [], etag: null }
    const parsed = catalogSchema.safeParse(value.value)
    if (!parsed.success || !value.etag || new Set(parsed.data.entries.map(item => item.key)).size !== parsed.data.entries.length) {
      throw new JotError('UNSUPPORTED_FORMAT', '云端备份目录不完整，请检查连接和存储')
    }
    return { entries: parsed.data.entries, etag: value.etag }
  }

  private writeIndex(entries: Record[], etag: string | null, signal: AbortSignal): Promise<void> {
    return this.store.writeConditionalJson(catalogKey, { version: 1, revision: randomUUID(), entries }, etag, signal)
  }

  private async legacyKeys(signal: AbortSignal): Promise<string[]> {
    return (await this.store.list('backups/', signal)).map(item => item.key).filter(key => snapshotKey.safeParse(key).success)
  }

  async keys(signal: AbortSignal): Promise<string[]> {
    const [legacy, index] = await Promise.all([this.legacyKeys(signal), this.index(signal)])
    return [...legacy, ...index.entries.filter(item => !item.retiredAt).map(item => item.key)]
  }

  async latest(signal: AbortSignal): Promise<{ key: string; snapshot: CloudSnapshot } | undefined> {
    let latest: string | undefined
    for (const key of await this.keys(signal)) if (!latest || posix.basename(key) > posix.basename(latest)) latest = key
    return latest ? { key: latest, snapshot: await this.read(latest, signal) } : undefined
  }

  async deleteBackup(key: string, now: number, signal: AbortSignal): Promise<void> {
    if (!snapshotKey.safeParse(key).success) throw new JotError('INVALID_INPUT', '备份路径无效')
    if (key.startsWith('backups/')) {
      const value = await this.store.readJson(key, signal)
      if (value) {
        parseSnapshot(value, this.vaultId, key)
        await this.store.remove(key, signal)
      }
      return
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const index = await this.index(signal)
      try { await this.retire(index, new Set([key]), now, signal); return }
      catch (error) { if (!(error instanceof CloudConditionalConflict)) throw error }
    }
    throw new CloudConditionalConflict()
  }

  async read(key: string, signal: AbortSignal): Promise<CloudSnapshot> {
    if (!snapshotKey.safeParse(key).success) throw new JotError('INVALID_INPUT', '备份路径无效')
    if (key.startsWith('backup/') && !(await this.index(signal)).entries.some(item => item.key === key && !item.retiredAt)) {
      throw new JotError('NOT_FOUND', '所选备份已过期，请刷新备份列表')
    }
    return await this.readManifest(key, signal)
  }

  private async readManifest(key: string, signal: AbortSignal): Promise<CloudSnapshot> {
    const value = await this.store.readJson(key, signal)
    if (!value) throw new JotError('NOT_FOUND', '所选备份不存在')
    return parseSnapshot(value, this.vaultId, key)
  }

  async confirmExisting(key: string, snapshot: CloudSnapshot, known: Map<string, number>, signal: AbortSignal): Promise<boolean> {
    try {
      const previous = await this.read(key, signal)
      return snapshot.fingerprint === previous.fingerprint
        && previous.files.every(file => known.get(backupObjectKey(previous, file)) === file.size)
    } catch (error) {
      if (error instanceof JotError && error.code === 'NOT_FOUND') return false
      throw error
    }
  }

  async publish(snapshot: CloudSnapshot, known: Map<string, number>, managed: boolean, upload: Upload, signal: AbortSignal): Promise<string> {
    if (!managed) {
      const key = `backups/${snapshot.deviceId}/${snapshot.id}.json`
      for (const [position, file] of snapshot.files.entries()) await upload(file, 'objects/' + file.sha256, known.get('objects/' + file.sha256), position)
      parseSnapshot(snapshot, this.vaultId, key)
      await this.store.writeJson(key, snapshot, signal)
      return key
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = attempt ? ulid() : snapshot.id
      const key = `backup/snapshots/${snapshot.deviceId}/${id}.json`
      const generation = randomUUID()
      const index = await this.index(signal)
      const previous = await this.reusable(index.entries, snapshot.files, known, signal)
      const objects: CloudSnapshot['objects'] = {}
      for (const [position, file] of snapshot.files.entries()) {
        const hash = file.sha256, sharedKey = 'objects/' + hash
        if (known.has(sharedKey)) await upload(file, sharedKey, known.get(sharedKey), position)
        else {
          const owner = objects[hash] ?? previous.get(hash) ?? generation
          const objectKey = managedPrefix + owner + '/' + hash
          await upload(file, objectKey, known.get(objectKey), position)
          objects[hash] = owner
        }
      }
      const manifest = { ...snapshot, id, objects }
      parseSnapshot(manifest, this.vaultId, key)
      await this.store.writeJson(key, manifest, signal)
      try {
        await this.writeIndex([...index.entries, { key, createdAt: snapshot.createdAt }], index.etag, signal)
        return key
      } catch (error) {
        // 重读确认可以区分条件竞争和成功响应丢失。旧目录中的引用只随同一个 ETag 提交。
        if ((await this.index(signal)).entries.some(item => item.key === key)) return key
        if (!(error instanceof CloudConditionalConflict)) throw error
      }
    }
    throw new CloudConditionalConflict()
  }

  private async reusable(entries: Record[], files: CloudFile[], known: Map<string, number>, signal: AbortSignal): Promise<Map<string, string>> {
    const active = entries.filter(item => !item.retiredAt).reverse()
    const result = new Map<string, string>()
    const latest = active.shift()
    if (!latest) return result
    for (const [hash, generation] of Object.entries((await this.readManifest(latest.key, signal)).objects ?? {})) result.set(hash, generation)
    const present = new Set([...known.keys()].filter(key => key.startsWith(managedPrefix)).map(key => key.slice(-64)))
    const unresolved = new Set(files.map(file => file.sha256).filter(hash => !result.has(hash) && !known.has('objects/' + hash) && present.has(hash)))
    for (const item of active) {
      if (!unresolved.size) break
      for (const [hash, generation] of Object.entries((await this.readManifest(item.key, signal)).objects ?? {})) {
        if (unresolved.delete(hash)) result.set(hash, generation)
      }
    }
    return result
  }

  private async expired(entries: Record[], days: number, now: number, legacy: boolean, signal: AbortSignal): Promise<Set<string>> {
    const live: Point[] = entries.filter(item => !item.retiredAt)
    if (legacy) for (const key of await this.legacyKeys(signal)) {
      const value = await this.store.readJson(key, signal)
      if (value) live.push({ key, createdAt: parseSnapshot(value, this.vaultId, key).createdAt })
    }
    live.sort((first, second) => second.createdAt.localeCompare(first.createdAt) || second.key.localeCompare(first.key))
    return new Set(live.slice(1).filter(item => now - Date.parse(item.createdAt) >= days * DAY_MS).map(item => item.key))
  }

  async expiredKeys(days: number, now: number, signal: AbortSignal): Promise<string[]> {
    const index = await this.index(signal)
    return [...await this.expired(index.entries, days, now, true, signal)].sort()
  }

  async prune(days: number, now: number, legacy: boolean, signal: AbortSignal): Promise<number> {
    const index = await this.index(signal)
    const expired = await this.expired(index.entries, days, now, legacy, signal)
    await this.retire(index, expired, now, signal)
    for (const key of expired) if (key.startsWith('backups/')) await this.store.remove(key, signal)
    await this.collect(now, signal)
    return expired.size
  }

  private async retire(index: Index, keys: ReadonlySet<string>, now: number, signal: AbortSignal): Promise<void> {
    // CAS 先停止对外提供过期恢复点。上传者仅能复用同一目录版本里仍然可见的文件。
    const stamp = new Date(now).toISOString()
    const entries = index.entries.map(item => !item.retiredAt && keys.has(item.key) ? { ...item, retiredAt: stamp } : item)
    if (entries.some((item, position) => item !== index.entries[position])) await this.writeIndex(entries, index.etag, signal)
  }

  async collect(now: number, signal: AbortSignal): Promise<number | undefined> {
    const index = await this.index(signal)
    const ready = index.entries.filter(item => item.retiredAt && now - Date.parse(item.retiredAt) >= DAY_MS)
    if (!index.etag) return
    const [objects, manifests] = await Promise.all([this.store.list(managedPrefix, signal), this.store.list('backup/snapshots/', signal)])
    const indexed = new Set(index.entries.map(item => item.key))
    const older = (object: { modifiedAt?: number }) => object.modifiedAt !== undefined && now - object.modifiedAt >= DAY_MS
    const orphanFiles = objects.filter(item => older(item) && /^backup\/objects\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(item.key))
    const orphanManifests = manifests.filter(item => older(item) && backupSnapshotKey.safeParse(item.key).success && !indexed.has(item.key))
    if (!ready.length && !orphanFiles.length && !orphanManifests.length) return nextCollection(index.entries)
    const retired = new Set(ready.map(item => item.key)), stillUsed = new Set<string>()
    for (const item of index.entries) if (!retired.has(item.key)) {
      const snapshot = await this.readManifest(item.key, signal)
      for (const [hash, generation] of Object.entries(snapshot.objects ?? {})) stillUsed.add(managedPrefix + generation + '/' + hash)
    }
    const sweep = orphanFiles.filter(item => !stillUsed.has(item.key))
    if (!ready.length && !sweep.length && !orphanManifests.length) return nextCollection(index.entries)
    // 改变目录的 ETag，使并发上传无法提交清理开始前曾读取的引用。
    await this.writeIndex(index.entries, index.etag, signal)
    for (const item of sweep) { await this.store.remove(item.key, signal); stillUsed.add(item.key) }
    for (const item of orphanManifests) await this.store.remove(item.key, signal)
    for (const item of ready) {
      const manifest = await this.store.readJson(item.key, signal)
      if (!manifest) continue
      const snapshot = parseSnapshot(manifest, this.vaultId, item.key)
      for (const [hash, generation] of Object.entries(snapshot.objects ?? {})) {
        const key = managedPrefix + generation + '/' + hash
        if (!stillUsed.has(key)) {
          await this.store.remove(key, signal)
          stillUsed.add(key)
        }
      }
      await this.store.remove(item.key, signal)
    }
    if (ready.length) {
      const current = await this.index(signal)
      const remaining = current.entries.filter(item => !retired.has(item.key))
      await this.writeIndex(remaining, current.etag, signal)
      return nextCollection(remaining)
    }
    return nextCollection(index.entries)
  }
}
