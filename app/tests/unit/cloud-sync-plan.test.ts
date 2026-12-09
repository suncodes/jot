import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CloudSyncEntry } from '@shared/cloud'
import { planSync } from '../../electron/cloud/sync-plan'

const root: CloudSyncEntry = { path: 'content', kind: 'directory' }
const file = (text: string, path = 'content/笔记.md'): CloudSyncEntry => ({ path, kind: 'file', sha256: createHash('sha256').update(text).digest('hex'), size: Buffer.byteLength(text), mtimeMs: 1 })
const tree = (...entries: CloudSyncEntry[]) => [root, ...entries]

describe('文件同步三方比较', () => {
  it.each([
    { local: [file('new')], remote: [], base: null, action: 'upload' },
    { local: [], remote: [file('new')], base: null, action: 'download' },
    { local: [file('local')], remote: [file('base')], base: [file('base')], action: 'upload' },
    { local: [file('base')], remote: [file('remote')], base: [file('base')], action: 'download' },
    { local: [], remote: [file('base')], base: [file('base')], action: 'delete-remote' },
    { local: [file('base')], remote: [{ path: 'content/笔记.md', kind: 'deleted' } as CloudSyncEntry], base: [file('base')], action: 'delete-local' },
  ])('$action：只处理相对于共同版本变化的一端', ({ local, remote, base, action }) => {
    const plan = planSync(tree(...local), tree(...remote), base ? tree(...base) : null, null)
    expect(plan.conflicts).toEqual([])
    expect(plan.actions).toEqual([{ path: 'content/笔记.md', action }])
  })
  it.each([
    { local: [file('local')], remote: [file('remote')], base: null },
    { local: [file('local')], remote: [file('remote')], base: [file('base')] },
    { local: [], remote: [file('remote')], base: [file('base')] },
    { local: [file('old')], remote: [{ path: 'content/笔记.md', kind: 'deleted' } as CloudSyncEntry], base: null },
  ])('首次重名、双方修改及删除修改冲突均保留内容：%s', ({ local, remote, base }) => {
    const plan = planSync(tree(...local), tree(...remote), base ? tree(...base) : null, null)
    expect(plan.conflicts).toHaveLength(1)
    expect(plan.actions).toEqual([])
    expect(plan.merged).toEqual(tree(...remote))
  })
  it('源文件和属性作为关联单元，避免跨端拼接版本', () => {
    const original = file('base'), properties = file('base-meta', 'content/笔记.md.meta.yaml')
    const plan = planSync(tree(file('changed'), properties), tree(original, file('changed-meta', properties.path)), tree(original, properties), null)
    expect(plan.conflicts.map(item => item.path)).toEqual(['content/笔记.md'])
    expect(plan.actions).toEqual([])
  })
  it('修改时间不同但哈希一致不产生覆盖或冲突', () => {
    const local = file('same'), remote = { ...file('same'), mtimeMs: 9999 }
    expect(planSync(tree(local), tree(remote), tree(file('old')), null).actions).toEqual([])
  })
  it('按 Windows 路径身份比较大小写，不因同内容的大小写差异反复提交', () => {
    const plan = planSync(tree(file('same', 'content/Note.md')), tree(file('same', 'content/note.md')), null, null)
    expect(plan.actions).toEqual([]); expect(plan.conflicts).toEqual([])
  })
  it('目录被一端删除、另一端新增子项时保护整个子树', () => {
    const directory: CloudSyncEntry = { path: 'content/目录', kind: 'directory' }
    const original = tree(directory, file('base', 'content/目录/笔记.md'))
    const remote = tree(directory, file('base', 'content/目录/笔记.md'), file('new', 'content/目录/新增.md'))
    const plan = planSync(tree(), remote, original, null)
    expect(plan.actions).toEqual([])
    expect(plan.conflicts.length).toBeGreaterThanOrEqual(2)
    expect(plan.merged).toEqual([...remote].sort((first, second) => first.path < second.path ? -1 : 1))
  })
  it('云端已有版本且完全缺少原目录时，整组确认后补传当前本地目录', () => {
    const directory: CloudSyncEntry = { path: 'content/目录', kind: 'directory' }
    const nested: CloudSyncEntry = { path: 'content/目录/子目录', kind: 'directory' }
    const note = 'content/目录/子目录/笔记.md'
    const existing = file('other', 'content/已同步.md')
    const files = [file('changed', note), file('meta', note + '.meta.yaml'), file('new', 'content/目录/新增.md')]
    const local = tree(directory, nested, ...files, existing)
    const remote = tree(existing), base = tree(directory, nested, file('old', note), existing)
    const revision = '00000000-0000-4000-8000-000000000001'
    const waiting = planSync(local, remote, base, revision)
    expect(waiting.merged).toEqual(remote)
    expect(waiting.actions).toEqual([])
    expect(waiting.conflicts).toEqual([expect.objectContaining({ path: directory.path, canResolve: true, directoryRecovery: { files: 3 } })])

    const { path, fingerprint } = waiting.conflicts[0]!
    const keepLocal = { path, fingerprint, choice: 'local' as const }
    expect(() => planSync(local, remote, base, revision, { path, fingerprint, choice: 'remote' })).toThrow('已变化')
    expect(() => planSync([...local, file('newer', 'content/目录/又一份.md')], remote, base, revision, keepLocal)).toThrow('已变化')
    expect(() => planSync(local, [...remote, directory], base, revision, keepLocal)).toThrow('已变化')

    const repaired = planSync(local, remote, base, revision, keepLocal)
    expect(repaired.conflicts).toEqual([])
    expect(repaired.merged).toHaveLength(local.length)
    expect(repaired.merged).toEqual(expect.arrayContaining(local))
    expect(repaired.actions).toHaveLength(5)
    expect(repaired.actions).toEqual(expect.arrayContaining([
      { path: directory.path, action: 'mkdir-remote' }, { path: nested.path, action: 'mkdir-remote' },
      ...files.map(entry => ({ path: entry.path, action: 'upload' })),
    ]))
  })
  it.each<CloudSyncEntry>([
    { path: 'content/目录', kind: 'deleted' },
    file('cloud replacement', 'content/目录'),
    { path: 'content/目录/笔记.md', kind: 'deleted' },
  ])('云端存在明确删除标记或替换文件时维持目录保护：%s', (remoteEntry) => {
    const directory: CloudSyncEntry = { path: 'content/目录', kind: 'directory' }
    const note = 'content/目录/笔记.md', remote = tree(remoteEntry)
    const plan = planSync(tree(directory, file('changed', note)), remote, tree(directory, file('old', note)), '00000000-0000-4000-8000-000000000001')
    expect(plan.conflicts).toHaveLength(2)
    expect(plan.conflicts.every(item => !item.canResolve && !item.directoryRecovery)).toBe(true)
    expect(plan.actions).toEqual([])
    expect(plan.merged).toEqual(remote)
  })
  it('拒绝忽略路径、路径大小写碰撞、父目录文件冲突与过期冲突选择', () => {
    expect(() => planSync(tree(file('x', '.jot/state.db')), [], null, null)).toThrow()
    expect(() => planSync(tree(file('x'), file('y', 'content/笔记.MD')), [], null, null)).toThrow('重复')
    expect(() => planSync(tree(file('x'), file('y', 'content/笔记.md/child')), [], null, null)).toThrow('父目录')
    const plan = planSync(tree(file('a')), tree(file('b')), null, null)
    expect(() => planSync(tree(file('c')), tree(file('b')), null, null, { ...plan.conflicts[0]!, choice: 'local' })).toThrow('已变化')
  })
})
