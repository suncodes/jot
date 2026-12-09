import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'
import type { CloudConnection } from '@shared/cloud'
import { CloudService } from '../../electron/cloud/service'
import type { CloudCredentials } from '../../electron/cloud/settings'
import { StateStore } from '../../electron/state/state'
import { VaultService } from '../../electron/vault/vault'
import * as worker from '../../electron/cloud/file-worker'
import { fileDigest, writeRandomAttachment } from './cloud-live'

export async function liveSyncScenario(runRoot: string, connection: CloudConnection, credentials: CloudCredentials, vaultId: string) {
  const tokens = new Map<string, string>(), resources: (() => Promise<void>)[] = []
  const secrets = { encrypt: (value: string) => { const token = 'memory:' + randomUUID(); tokens.set(token, value); return token },
    decrypt: (token: string) => { const value = tokens.get(token); if (!value) throw new Error('临时凭证无效'); return value } }
  const sizes = (process.env.JOT_CLOUD_LIVE_SYNC_SIZES ?? '64,256').split(',').map(Number)
  if (!sizes.length || sizes.length > 2 || sizes.some(size => !Number.isInteger(size) || size < 1 || size > 256)) throw new Error('同步附件测试大小无效')
  async function device(name: string, id?: string) {
    let root = path.join(runRoot, name, 'vault')
    const userDataDir = path.join(runRoot, name, 'user'), state = new StateStore(), vault = new VaultService()
    const service = new CloudService({ userDataDir, state, secrets, emit: () => {} })
    resources.push(async () => { await service.close(); state.close(); await vault.close() })
    await vault.open(root, true)
    if (id) {
      const configFile = path.join(root, '.jot/config.json'), config = JSON.parse(await fs.readFile(configFile, 'utf8')) as object
      await fs.writeFile(configFile, JSON.stringify({ ...config, vaultId: id }), 'utf8')
    }
    state.open(path.join(root, '.jot/state.db')); await service.open(root)
    await service.configure({ ...connection, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey, enabled: false, intervalMinutes: 5 })
    const assertDone = () => { if (service.status().task?.phase !== 'done') throw new Error('真实双设备同步失败：' + service.status().task?.message) }
    const finish = async () => { await service.settle(); assertDone() }
    const run = async () => { service.runSync(); await finish() }
    const publish = async () => { service.publishSync(); await finish() }
    const share = async (passphrase: string) => { service.setShare({ passphrase }); await finish() }
    const join = async (token: string) => {
      const directory = path.join(path.dirname(root), 'joined')
      await fs.mkdir(directory)
      const prepared = await service.prepareJoin({ token, mode: 'new', directory })
      try {
        await service.close(); state.close(); await vault.close()
        root = (await prepared.install()).path
        await vault.open(root, false)
        state.open(path.join(root, '.jot/state.db')); await service.open(root)
        await service.settle()
      } finally { await prepared.cleanup() }
    }
    const write = (relative: string, text: string) => fs.writeFile(path.join(root, relative), text, 'utf8')
    const read = (relative: string) => fs.readFile(path.join(root, relative), 'utf8')
    return { get root() { return root }, service, write, read, run, publish, share, join }
  }
  try {
    const first = await device('sync-device-A', vaultId), second = await device('sync-device-B')
    const attachments: { sizeMiB: number; sha256: string; path: string }[] = []
    await first.write('content/同步笔记.md', 'initial')
    await first.write('content/同步笔记.md.meta.yaml', 'tags: [双设备]')
    await first.write('content/删除测试.md', 'will delete')
    await fs.mkdir(path.join(first.root, 'content/空目录'))
    for (const size of sizes) {
      const relative = `content/${size}MiB-同步附件.bin`
      attachments.push({ sizeMiB: size, path: relative, sha256: await writeRandomAttachment(path.join(first.root, relative), size * 1024 * 1024) })
    }
    const uploadingAt = Date.now(); await first.publish(); const uploadMilliseconds = Date.now() - uploadingAt
    expect(first.service.status().sync?.shared).toBeUndefined()
    const passphrase = randomUUID()
    await first.share(passphrase)
    const preview = await second.service.findJoin({ passphrase })
    expect(preview.name).toBe(path.basename(first.root))
    expect(await fs.access(path.join(second.root, 'content/同步笔记.md')).then(() => true, () => false)).toBe(false)
    const downloadingAt = Date.now(); await second.join(preview.token); const downloadMilliseconds = Date.now() - downloadingAt
    for (const file of attachments) expect(await fileDigest(path.join(second.root, file.path))).toBe(file.sha256)
    expect((await fs.stat(path.join(second.root, 'content/空目录'))).isDirectory()).toBe(true)
    expect(second.service.status().settings.vaultId).not.toBe(vaultId)
    const readFiles = vi.spyOn(worker, 'processFiles')
    try {
      await first.write('content/同步笔记.md', 'A version'); await first.run()
      await second.write('content/同步笔记.md', 'B version'); await second.run()
      const conflict = second.service.status().sync!.conflicts[0]!
      expect(conflict.path).toBe('content/同步笔记.md')
      second.service.runSync({ path: conflict.path, fingerprint: conflict.fingerprint, choice: 'both' }); await second.service.settle()
      expect(second.service.status().task?.phase).toBe('done')
      await first.run()
      expect(await first.read('content/同步笔记.md')).toBe('B version')
      const copies = (await fs.readdir(path.join(first.root, 'content'))).filter(name => name.includes('.conflict-') && name.endsWith('.md'))
      expect(copies).toHaveLength(1)
      expect(await first.read('content/' + copies[0]!)).toBe('A version')
      await fs.unlink(path.join(first.root, 'content/删除测试.md')); await first.run(); await second.run()
      expect(await fs.access(path.join(second.root, 'content/删除测试.md')).then(() => true, () => false)).toBe(false)
      const unchangedAttachmentReads = readFiles.mock.calls.flatMap(call => call[0]).filter(file => file.path.endsWith('.bin')).map(file => file.path)
      expect(unchangedAttachmentReads).toEqual([])
      return { passed: true, attachments: attachments.map(file => ({ sizeMiB: file.sizeMiB, hashMatches: true })), uploadMilliseconds, downloadMilliseconds,
        conflictCopies: copies.length, deletionPropagated: true, unchangedAttachmentReads, joinedWithPassphrase: true,
        syncIndependentOfBackup: first.service.status().sync?.enabled && !first.service.status().settings.enabled }
    } finally { readFiles.mockRestore() }
  } finally { for (const close of resources.reverse()) await close(); tokens.clear() }
}
