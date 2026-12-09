import type { CloudSyncAction, CloudSyncConflict, CloudSyncEntry, CloudSyncPlan, CloudSyncResolutionInput } from '@shared/cloud'
import { JotError } from '@shared/result'
import { sameSyncEntry, syncDigest, syncPathKey, syncUnitPath, validateSyncEntries } from './sync-schema'

export interface SyncGroup {
  path: string
  local: CloudSyncEntry[]
  remote: CloudSyncEntry[]
  base: CloudSyncEntry[]
  direction: 'local' | 'remote' | 'same' | 'conflict'
  conflict?: CloudSyncConflict
}
export interface SyncPlan extends CloudSyncPlan { groups: SyncGroup[]; merged: CloudSyncEntry[] }
export class SyncConflictChanged extends JotError {
  constructor() { super('CONFLICT', '所选冲突已变化，请核对冲突列表后重试') }
}
const live = (entry: CloudSyncEntry): boolean => entry.kind !== 'deleted'
const unitKey = (name: string): string => syncPathKey(syncUnitPath(name))
const ordered = (entries: Iterable<CloudSyncEntry>): CloudSyncEntry[] => [...entries].sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0)
const entryMap = (entries: CloudSyncEntry[]): Map<string, CloudSyncEntry> => new Map(entries.map(entry => [syncPathKey(entry.path), entry]))
function sameGroup(first: CloudSyncEntry[], second: CloudSyncEntry[]): boolean {
  const firstMap = entryMap(first), secondMap = entryMap(second)
  return [...new Set([...firstMap.keys(), ...secondMap.keys()])].every(key => sameSyncEntry(firstMap.get(key), secondMap.get(key)))
}
function conflict(group: SyncGroup, reason: string, structural = false): void {
  group.direction = 'conflict'
  group.conflict = { path: group.path, reason, fingerprint: syncDigest([group.local, group.remote, group.base]), canResolve: !structural,
    canKeepBoth: group.local.some(entry => entry.kind === 'file') && group.remote.some(entry => entry.kind === 'file')
      && ![...group.local, ...group.remote].some(entry => entry.kind === 'directory') }
}
function groupDirectoryRecoveries(units: Map<string, SyncGroup>, remote: Map<string, CloudSyncEntry>): void {
  const candidates = new Map<string, SyncGroup[]>()
  for (const [key, group] of units) {
    if (group.remote.length || !group.base.some(entry => entry.kind === 'directory' && syncPathKey(entry.path) === key)) continue
    const parent = key.substring(0, key.lastIndexOf('/'))
    if (parent && remote.get(parent)?.kind !== 'directory') continue
    const directories = group.local.filter(entry => entry.kind === 'directory')
    if (directories.length === 1 && syncPathKey(directories[0]!.path) === key) candidates.set(key, [])
  }
  if (!candidates.size) return
  for (const [key, group] of units) {
    for (let separator = key.lastIndexOf('/'); separator > 0; separator = key.lastIndexOf('/', separator - 1)) {
      const parent = key.slice(0, separator)
      const children = candidates.get(parent)
      if (!children) continue
      // 子项的删除标记也属于远端已有记录。
      if (group.remote.length) candidates.delete(parent)
      else children.push(group)
      break
    }
  }
  for (const [key, children] of candidates) {
    const group = units.get(key)!
    for (const child of children) {
      group.local.push(...child.local)
      group.base.push(...child.base)
      units.delete(syncPathKey(child.path))
    }
    group.direction = 'conflict'
    group.conflict = {
      path: group.path, reason: '云端缺少此目录及其子项', fingerprint: syncDigest(['directory-recovery', group.local, group.base]),
      canResolve: true, canKeepBoth: false, directoryRecovery: { files: group.local.filter(entry => entry.kind === 'file').length },
    }
  }
}
function actionsFor(group: SyncGroup): CloudSyncAction[] {
  if (group.direction !== 'local' && group.direction !== 'remote') return []
  const target = group.direction === 'local' ? group.local : group.remote, source = group.direction === 'local' ? group.remote : group.local
  const targets = entryMap(target), sources = entryMap(source), actions: CloudSyncAction[] = []
  for (const key of new Set([...targets.keys(), ...sources.keys()])) {
    const desired = targets.get(key), current = sources.get(key)
    if (sameSyncEntry(desired, current)) continue
    const path = desired?.path ?? current!.path
    actions.push({ path, action: !desired || desired.kind === 'deleted' ? group.direction === 'local' ? 'delete-remote' : 'delete-local'
      : desired.kind === 'directory' ? group.direction === 'local' ? 'mkdir-remote' : 'mkdir-local' : group.direction === 'local' ? 'upload' : 'download' })
  }
  return actions
}

export function planSync(local: CloudSyncEntry[], remote: CloudSyncEntry[], base: CloudSyncEntry[] | null, revisionId: string | null,
  resolution?: CloudSyncResolutionInput, copyId = ''): SyncPlan {
  validateSyncEntries(local); validateSyncEntries(remote)
  const missingHead = revisionId === null && remote.length === 0
  const units = new Map<string, SyncGroup>()
  for (const [side, entries] of [['local', local], ['remote', remote], ['base', base ?? []]] as const) {
    for (const entry of entries) {
      const key = unitKey(entry.path)
      if (!units.has(key)) units.set(key, { path: syncUnitPath(entry.path), local: [], remote: [], base: [], direction: 'same' })
      units.get(key)![side].push(entry)
    }
  }
  const merged = entryMap(remote)
  if (!missingHead && base?.length) groupDirectoryRecoveries(units, merged)
  const groups = [...units.values()].sort((first, second) => first.path.localeCompare(second.path))
  for (const group of groups) {
    if (group.conflict?.directoryRecovery || sameGroup(group.local, group.remote)) continue
    if (!group.base.length) {
      if (!group.local.some(live) && !group.remote.some(live)) continue
      if (!group.local.some(live)) group.direction = 'remote'
      else if (!group.remote.length) group.direction = 'local'
      else conflict(group, '首次关联的同名内容不同，或本地内容对应远端删除标记')
    } else {
      const localChanged = !sameGroup(group.local, group.base), remoteChanged = !sameGroup(group.remote, group.base)
      if (!localChanged) group.direction = 'remote'
      else if (!remoteChanged) group.direction = 'local'
      else conflict(group, '双方均有修改，或删除与修改同时发生')
      if (group.base.some(live) && !group.remote.length) {
        if (missingHead && group.local.some(entry => entry.kind === 'directory')) group.direction = 'local'
        else conflict(group, '远端版本缺少原路径及删除标记，请核对远端数据')
      }
    }
  }
  const replacedDirectories: string[] = []
  for (const group of groups) {
    if (missingHead || !group.base.some(entry => entry.kind === 'directory')) continue
    const localRemoved = !group.local.some(entry => entry.kind === 'directory'), remoteRemoved = !group.remote.some(entry => entry.kind === 'directory')
    if (localRemoved && groups.some(child => unitKey(child.path).startsWith(unitKey(group.path) + '/') && !sameGroup(child.remote, child.base))
      || remoteRemoved && groups.some(child => unitKey(child.path).startsWith(unitKey(group.path) + '/') && !sameGroup(child.local, child.base))) replacedDirectories.push(unitKey(group.path))
  }
  for (const group of groups) if (replacedDirectories.some(prefix => unitKey(group.path) === prefix || unitKey(group.path).startsWith(prefix + '/'))) {
    conflict(group, '目录删除或替换与另一端子项修改冲突', true)
  }
  for (const group of groups) if (group.direction === 'local') {
    const desired = entryMap(group.local)
    for (const entry of [...group.remote, ...group.local]) merged.set(syncPathKey(entry.path), desired.get(syncPathKey(entry.path)) ?? { path: entry.path, kind: 'deleted' })
  }
  const structural: string[] = []
  for (const entry of merged.values()) {
    if (!live(entry)) continue
    const parts = syncPathKey(entry.path).split('/')
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join('/')
      if (merged.get(parent)?.kind !== 'directory') structural.push(parent)
    }
  }
  for (const prefix of structural) for (const group of groups) if (unitKey(group.path) === prefix || unitKey(group.path).startsWith(prefix + '/')) {
    conflict(group, '文件、目录或目录内内容在两端发生结构冲突', true)
    for (const entry of [...group.local, ...group.remote]) merged.delete(syncPathKey(entry.path))
    for (const entry of group.remote) merged.set(syncPathKey(entry.path), entry)
  }
  if (resolution) {
    const choices = Array.isArray(resolution) ? resolution : [resolution]
    const occupied = new Set([...local, ...remote].map(entry => syncPathKey(entry.path)))
    for (const { path, fingerprint, choice } of choices) {
      const group = units.get(syncPathKey(path))
      if (group?.path !== path || !group.conflict?.canResolve || group.conflict.fingerprint !== fingerprint
        || group.conflict.directoryRecovery && choice !== 'local'
        || choice === 'both' && !group.conflict.canKeepBoth) throw new SyncConflictChanged()
      if (choice === 'both') {
        const extension = /\.[^./]+$/.exec(path)?.[0] ?? ''
        const destination = path.slice(0, path.length - extension.length) + '.conflict-' + copyId + extension
        const copies = group.remote.filter(entry => entry.kind === 'file').map(entry => ({ ...entry, path: destination + (syncUnitPath(entry.path) !== entry.path ? '.meta.yaml' : '') }))
        for (const entry of copies) {
          const key = syncPathKey(entry.path)
          if (occupied.has(key)) throw new JotError('CONFLICT', '冲突副本已存在，请重新处理')
          occupied.add(key)
          merged.set(key, entry)
        }
        groups.push({ path: destination, local: [], remote: copies, base: [], direction: 'remote' })
      }
      group.direction = choice === 'remote' ? 'remote' : 'local'
      group.conflict = undefined
      if (group.direction === 'local') {
        const desired = entryMap(group.local)
        for (const entry of [...group.remote, ...group.local]) merged.set(syncPathKey(entry.path), desired.get(syncPathKey(entry.path)) ?? { path: entry.path, kind: 'deleted' })
      }
    }
  }
  const entries = ordered(merged.values())
  validateSyncEntries(entries)
  return { id: syncDigest([local, remote, base, resolution]), revisionId, firstSync: base === null, groups, merged: entries,
    actions: groups.flatMap(actionsFor), conflicts: groups.flatMap(group => group.conflict ? [group.conflict] : []) }
}
